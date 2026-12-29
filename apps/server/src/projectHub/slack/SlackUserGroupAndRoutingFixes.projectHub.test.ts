import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { RpcScopeAuthorization, WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../../cloud/config.ts";
import * as ServerConfig from "../../config.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectArtifactService from "../ProjectArtifactService.ts";
import * as ProjectBoardService from "../ProjectBoardService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "../ProjectHubEventFeeders.ts";
import * as ProjectHubTransferService from "../ProjectHubTransferService.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectMemoryService from "../ProjectMemoryService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import * as ProjectTimerService from "../ProjectTimerService.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";
import { SLACK_APP_MANIFEST_YAML } from "./SlackRouting.ts";

interface RecordedPost {
  readonly channel: string;
  readonly threadTs?: string | undefined;
  readonly text: string;
  readonly confirmThreadRoute?: boolean | undefined;
}

const makeMockHttpClient = (
  handler: (req: {
    readonly method: string;
    readonly url: string;
    readonly bodyText: string;
  }) => Response,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.promise(async () => {
        let bodyText = "";
        if (request.body._tag === "Uint8Array") {
          bodyText = new TextDecoder().decode(request.body.body);
        }
        const webResponse = handler({
          method: request.method,
          url: request.url,
          bodyText,
        });
        return HttpClientResponse.fromWeb(request, webResponse);
      }),
    ),
  );

const makeHarness = (options: {
  readonly suffix: string;
  readonly posts?: Array<RecordedPost>;
  readonly onPost?: (post: RecordedPost) => void;
  readonly usergroupsCreate?: SlackClient.SlackClient["Service"]["usergroupsCreate"];
  readonly httpHandler?: (req: {
    readonly method: string;
    readonly url: string;
    readonly bodyText: string;
  }) => Response;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-slack-r81-${options.suffix}`);
      const dbLayer = ProjectHubDb.layerMemory(rootDir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
      const feedersLayer = ProjectHubEventFeeders.layer.pipe(Layer.provideMerge(inboxLayer));
      const coreLayer = Layer.mergeAll(
        ProjectMemoryService.layer,
        ProjectArtifactService.layer,
        ProjectBoardService.layer,
      ).pipe(Layer.provideMerge(feedersLayer));
      const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(coreLayer));
      const extraLayer = Layer.mergeAll(
        ProjectTimerService.layer,
        ProjectHubTransferService.layer,
      ).pipe(Layer.provideMerge(outboxLayer));

      const secretLayer = ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(rootDir, { prefix: "slack-r81-" })),
      );
      const ownershipLayer = StateOwnership.layerCopiedFrom(null);
      const policyLayer = Layer.effect(
        ManagedPolicy.ManagedPolicy,
        ManagedPolicy.fromDocument("/etc/t3/policy.json", undefined).pipe(Effect.orDie),
      );
      const projectLayer = Layer.succeed(ProjectService.ProjectService, {
        snapshot: Effect.succeed({
          projects: [
            { id: ProjectId.make("project-growth"), title: "Growth Hub" },
            { id: ProjectId.make("project-infra"), title: "Infra Hub" },
          ],
        }),
      } as unknown as ProjectService.ProjectService["Service"]);

      let postSeq = 0;
      const fakeSlackClient = Layer.succeed(
        SlackClient.SlackClient,
        SlackClient.SlackClient.of({
          authTest: () =>
            Effect.succeed({
              teamId: "T01TEAM",
              teamName: "Pangram Labs",
              botUserId: "U01BOT",
              botId: "B01BOT",
            }),
          botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A01APP" }),
          conversationsHistory: () => Effect.succeed({ messages: [] }),
          conversationsReplies: () => Effect.succeed({ messages: [] }),
          usersInfo: (input) =>
            Effect.succeed({
              id: input.user,
              displayName: input.user,
              teamId: "T01TEAM",
              deleted: false,
              isBot: false,
              isAppUser: false,
              isStranger: false,
              isRestricted: false,
              isUltraRestricted: false,
            }),
          usergroupsCreate:
            options.usergroupsCreate ??
            ((input) =>
              Effect.succeed({
                id: "S09CREATED",
                handle: input.handle,
                name: input.name,
              })),
          openSocketConnection: () =>
            Effect.succeed({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
          chatPostMessage: (input) =>
            Effect.sync(() => {
              postSeq += 1;
              const recorded: RecordedPost = {
                channel: input.channel,
                threadTs: input.threadTs,
                text: input.text,
                confirmThreadRoute: input.confirmThreadRoute,
              };
              options.posts?.push(recorded);
              options.onPost?.(recorded);
              return { channel: input.channel, ts: `1733690000.000${postSeq}` };
            }),
          chatUpdate: (input) => Effect.succeed({ channel: input.channel, ts: input.ts }),
          addReaction: () => Effect.void,
          removeReaction: () => Effect.void,
          runSocketSession: () => Effect.never,
        }),
      );

      const httpLayer = makeMockHttpClient(
        options.httpHandler ??
          (() =>
            new Response(
              JSON.stringify({
                ok: true,
                hasEnabledHubs: true,
                homeChannelIds: [],
                sharedChannelIds: [],
                subteamAliases: [],
                conflicts: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )),
      );

      const outboundLayer = SlackOutboundMirror.layer.pipe(
        Layer.provideMerge(fakeSlackClient),
        Layer.provideMerge(secretLayer),
        Layer.provideMerge(ownershipLayer),
        Layer.provideMerge(policyLayer),
        Layer.provideMerge(extraLayer),
      );
      const slackLayer = ProjectHubSlackService.layer.pipe(
        Layer.provideMerge(outboundLayer),
        Layer.provideMerge(projectLayer),
        Layer.provideMerge(httpLayer),
        Layer.provideMerge(NodeCrypto.layer),
      );

      return slackLayer.pipe(
        Layer.tap(() =>
          Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              yield* fs.remove(rootDir, { recursive: true, force: true }).pipe(Effect.ignore);
            }),
          ),
        ),
      );
    }),
  ).pipe(Layer.provide(NodeServices.layer));

const seedRelaySecrets = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const enc = (s: string) => new TextEncoder().encode(s);
  yield* secrets.set(RELAY_URL_SECRET, enc("https://relay.example.com"));
  yield* secrets.set(RELAY_ISSUER_SECRET, enc("https://relay.example.com"));
  yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, enc("env-cred-token"));
  yield* secrets.set(CLOUD_LINKED_USER_ID, enc("user_ben"));
  yield* secrets.set(CLOUD_MINT_PUBLIC_KEY, enc("fake-jwk"));
  yield* secrets.set(
    CLOUD_ENDPOINT_RUNTIME_CONFIG,
    enc(
      JSON.stringify({
        providerKind: "cloudflare_tunnel",
        connectorToken: "cf-connector-token",
      }),
    ),
  );
});

it.effect(
  "SlackClient.usergroupsCreate sends 0-member payload (Relay & Socket Mode), validates response invariants, and chatPostMessage sends confirmThreadRoute: false only in Relay mode",
  () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
      let nextUsergroupResponse: Record<string, unknown> = {
        ok: true,
        usergroup: { id: "S09NEWGRP1", handle: "growth", name: "Growth Hub", user_count: "0" },
      };
      const clientLayer = SlackClient.layer.pipe(
        Layer.provide(
          makeMockHttpClient((req) => {
            const body = req.bodyText ? (JSON.parse(req.bodyText) as Record<string, unknown>) : {};
            requests.push({ url: req.url, body });
            if (req.url.includes("usergroups.create")) {
              return new Response(JSON.stringify(nextUsergroupResponse), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({ ok: true, channel: "C01TEST001", ts: "1700000000.0001" }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }),
        ),
      );
      const client = yield* SlackClient.SlackClient.pipe(Effect.provide(clientLayer));

      const relayAuth: SlackClient.SlackApiAuth = {
        mode: "relay",
        relayBaseUrl: "https://relay.example.com",
        environmentCredential: "env-cred",
      };

      // Relay usergroups.create
      const relayCreated = yield* client.usergroupsCreate!({
        botToken: relayAuth,
        name: "Growth Hub",
        handle: "growth",
      });
      expect(relayCreated).toEqual({ id: "S09NEWGRP1", handle: "growth", name: "Growth Hub" });
      expect(requests[0]?.url).toBe(
        "https://relay.example.com/v1/server/slack/api/usergroups.create",
      );
      expect(requests[0]?.body).toEqual({ name: "Growth Hub", handle: "growth" });
      expect(requests[0]?.body).not.toHaveProperty("users");

      // Direct Socket Mode usergroups.create
      const directCreated = yield* client.usergroupsCreate!({
        botToken: "xoxb-direct",
        name: "Growth Hub",
        handle: "growth",
      });
      expect(directCreated.id).toBe("S09NEWGRP1");
      expect(requests[1]?.url).toBe("https://slack.com/api/usergroups.create");
      expect(requests[1]?.body).toEqual({ name: "Growth Hub", handle: "growth" });

      // Strict response validation (P2-1): reject handle mismatch and non-zero members.
      for (const badResponse of [
        { ok: true, usergroup: { id: "S09NEWGRP1", handle: "wrong-handle", name: "Growth Hub" } },
        {
          ok: true,
          usergroup: { id: "S09NEWGRP1", handle: "growth", name: "Growth Hub", user_count: 1 },
        },
        {
          ok: true,
          usergroup: { id: "S09NEWGRP1", handle: "growth", name: "Growth Hub", user_count: "1" },
        },
        {
          ok: true,
          usergroup: {
            id: "S09NEWGRP1",
            handle: "growth",
            name: "Growth Hub",
            users: ["U_VICTIM"],
          },
        },
      ]) {
        nextUsergroupResponse = badResponse;
        const err = yield* Effect.flip(
          client.usergroupsCreate!({
            botToken: "xoxb-direct",
            name: "Growth Hub",
            handle: "growth",
          }),
        );
        expect(err._tag).toBe("SlackClientError");
        if (err._tag === "SlackClientError") {
          expect(err.slackError).toBe("invalid_usergroup_response");
        }
      }

      // Relay chat.postMessage with confirmThreadRoute: false includes the flag; direct mode omits it.
      yield* client.chatPostMessage({
        botToken: relayAuth,
        channel: "C01TEST001",
        threadTs: "1700000000.0001",
        text: "Hint",
        confirmThreadRoute: false,
      });
      expect(requests.at(-1)?.body.confirmThreadRoute).toBe(false);

      yield* client.chatPostMessage({
        botToken: "xoxb-direct",
        channel: "C01TEST001",
        threadTs: "1700000000.0001",
        text: "Hint",
        confirmThreadRoute: false,
      });
      expect(requests.at(-1)?.body).not.toHaveProperty("confirmThreadRoute");
    }),
);

it.effect(
  "createSlackUserGroup requires saved-enabled Hub, creates 0-member group, auto-binds aliasSubteamId, surfaces Relay sync warnings, and maps errors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const routingSyncBodies: Array<Record<string, unknown>> = [];
        let routingSyncStatus = 200;
        let createMode: "ok" | "paid_teams_only" | "permission_denied" | "handle_already_exists" =
          "ok";
        let nextCreatedId = "S09GROWTH9";

        const layer = makeHarness({
          suffix: "create-ug",
          usergroupsCreate: (input) => {
            if (createMode !== "ok") {
              return Effect.fail(
                new SlackClient.SlackClientError({
                  operation: "usergroups.create",
                  slackError: createMode,
                }),
              );
            }
            return Effect.succeed({
              id: nextCreatedId,
              handle: input.handle,
              name: input.name,
            });
          },
          httpHandler: (req) => {
            if (req.url.endsWith("/v1/server/slack/routing")) {
              routingSyncBodies.push(JSON.parse(req.bodyText) as Record<string, unknown>);
              if (routingSyncStatus !== 200) {
                return new Response(JSON.stringify({ code: "internal_error" }), {
                  status: routingSyncStatus,
                  headers: { "content-type": "application/json" },
                });
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  hasEnabledHubs: true,
                  homeChannelIds: [],
                  sharedChannelIds: [],
                  subteamAliases: [],
                  conflicts: [],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ connected: true, installation: null }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });

        yield* Effect.gen(function* () {
          expect(SLACK_APP_MANIFEST_YAML).toContain("- usergroups:write");
          yield* seedRelaySecrets;

          const db = yield* ProjectHubDb.ProjectHubDb;
          const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
          const slackSvc = yield* ProjectHubSlackService.ProjectHubSlackService;
          const growthId = ProjectId.make("project-growth");
          const infraId = ProjectId.make("project-infra");

          yield* configSvc.upsert({ projectId: growthId, goal: "Growth", enabled: true });
          yield* configSvc.upsert({ projectId: infraId, goal: "Infra", enabled: true });

          const now = "2026-12-29T20:00:00.000Z";
          // Start with Relay workspace WITHOUT usergroups:write.
          yield* db.sql`
            INSERT INTO hub_slack_workspace (
              team_id, team_name, app_id, bot_user_id, enabled, transport_mode,
              installed_by_user_id, reauth_reason, granted_scopes_json, updated_at
            ) VALUES (
              'T01TEAM', 'Pangram Labs', 'A01APP', 'U01BOT', 1, 'relay',
              'U01BEN', NULL, ${JSON.stringify(["app_mentions:read", "chat:write", "usergroups:read"])}, ${now}
            )
          `;

          // P1-2: Disabled Hub (not yet enabled & saved in hub_slack_hubs) must be rejected without flipping enabled.
          const disabledErr = yield* Effect.flip(
            slackSvc.createSlackUserGroup({
              projectId: growthId,
              name: "Growth Hub",
              handle: "growth",
            }),
          );
          expect(disabledErr._tag).toBe("ProjectHubValidationError");
          if (disabledErr._tag === "ProjectHubValidationError") {
            expect(disabledErr.field).toBe("slackUserGroup:hub_disabled");
          }

          // Enable and save Slack for growthId first.
          yield* slackSvc.updateHub({
            projectId: growthId,
            enabled: true,
          });

          // Without usergroups:write scope -> fails with missing_scope.
          const missingScopeErr = yield* Effect.flip(
            slackSvc.createSlackUserGroup({
              projectId: growthId,
              name: "Growth Hub",
              handle: "growth",
            }),
          );
          expect(missingScopeErr._tag).toBe("ProjectHubValidationError");
          if (missingScopeErr._tag === "ProjectHubValidationError") {
            expect(missingScopeErr.field).toBe("slackUserGroup:missing_scope");
          }

          // Upgrade granted scopes to include usergroups:write.
          yield* db.sql`
            UPDATE hub_slack_workspace
            SET granted_scopes_json = ${JSON.stringify([
              "app_mentions:read",
              "chat:write",
              "chat:write.customize",
              "channels:read",
              "groups:read",
              "files:read",
              "usergroups:read",
              "usergroups:write",
            ])}
          `;

          const result = yield* slackSvc.createSlackUserGroup({
            projectId: growthId,
            name: "Growth Hub",
            handle: "@Growth",
          });
          expect(result.userGroup).toEqual({
            id: "S09GROWTH9",
            handle: "growth",
            name: "Growth Hub",
            userCount: 0,
          });
          expect(result.routingSyncWarning).toBeUndefined();
          const growthHub = result.status.hubs.find((h) => h.projectId === growthId);
          expect(growthHub?.aliasSubteamId).toBe("S09GROWTH9");
          expect(growthHub?.enabled).toBe(true);
          expect(result.status.capabilities?.userGroupsWrite).toBe(true);

          // Relay syncRouting received the new subteam alias (and no untrusted boundThreads).
          expect(routingSyncBodies.length).toBeGreaterThanOrEqual(1);
          const lastSync = routingSyncBodies.at(-1)!;
          expect(lastSync.subteamAliases).toEqual([
            { subteamId: "S09GROWTH9", projectId: growthId },
          ]);
          expect(lastSync).not.toHaveProperty("boundThreads");

          // P2-2: If Relay routing sync returns 503 after local bind, return explicit routingSyncWarning (not silent success).
          routingSyncStatus = 503;
          nextCreatedId = "S09GROWTH8";
          const degradedResult = yield* slackSvc.createSlackUserGroup({
            projectId: growthId,
            name: "Growth Hub",
            handle: "growth-v2",
          });
          expect(degradedResult.userGroup.id).toBe("S09GROWTH8");
          expect(degradedResult.routingSyncWarning).toContain("@growth-v2");
          expect(degradedResult.routingSyncWarning).toContain("S09GROWTH8");
          routingSyncStatus = 200;

          // P2-2: Local collision after Slack creation includes created @handle and S... ID in the error.
          yield* slackSvc.updateHub({ projectId: infraId, enabled: true });
          const collisionErr = yield* Effect.flip(
            slackSvc.createSlackUserGroup({
              projectId: infraId,
              name: "Infra Hub",
              handle: "infra",
            }),
          );
          expect(collisionErr._tag).toBe("ProjectHubConflictError");
          expect(collisionErr.message).toContain("@infra");
          expect(collisionErr.message).toContain("S09GROWTH8");

          // Error mappings produce typed fields.
          for (const errCode of [
            "paid_teams_only",
            "permission_denied",
            "handle_already_exists",
          ] as const) {
            createMode = errCode;
            const err = yield* Effect.flip(
              slackSvc.createSlackUserGroup({
                projectId: growthId,
                name: "Growth Hub",
                handle: "growth",
              }),
            );
            expect(err._tag).toBe("ProjectHubValidationError");
            if (err._tag === "ProjectHubValidationError") {
              expect(err.field).toBe(`slackUserGroup:${errCode}`);
            }
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("stateless error/hint replies always pass confirmThreadRoute: false", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const posts: Array<RecordedPost> = [];
      const postedDeferred = yield* Deferred.make<RecordedPost>();
      const layer = makeHarness({
        suffix: "stateless-hint",
        posts,
        onPost: (post) => {
          Deferred.doneUnsafe(postedDeferred, Exit.succeed(post));
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
        const slackSvc = yield* ProjectHubSlackService.ProjectHubSlackService;
        const growthId = ProjectId.make("project-growth");
        yield* configSvc.upsert({ projectId: growthId, goal: "Growth", enabled: true });

        const now = "2026-12-29T20:00:00.000Z";
        yield* db.sql`
          INSERT INTO hub_slack_workspace (
            team_id, team_name, app_id, bot_user_id, enabled, transport_mode,
            installed_by_user_id, reauth_reason, granted_scopes_json, updated_at
          ) VALUES (
            'T01TEAM', 'Pangram Labs', 'A01APP', 'U01BOT', 1, 'socket_mode',
            'U01BEN', NULL, NULL, ${now}
          )
        `;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(
          "project-hub-slack-bot-token",
          new TextEncoder().encode("xoxb-test-token"),
        );
        yield* db.sql`
          INSERT INTO hub_slack_users (team_id, user_id, display_name, added_by, added_at)
          VALUES ('T01TEAM', 'U01BEN', 'Ben', 'manual', ${now})
        `;
        yield* slackSvc.updateHub({
          projectId: growthId,
          enabled: true,
          handle: "growth",
        });

        // Unknown handle in channel -> stateless error hint reply must pass confirmThreadRoute: false.
        const outcome = yield* slackSvc.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event_id: "EvUnknown1",
          event: {
            type: "app_mention",
            user: "U01BEN",
            channel: "C01KATH001",
            ts: "1700000000.0005",
            text: "<@U01BOT> nonexistent: hello",
          },
        });
        expect(outcome.outcome).toBe("hint_replied");

        const firstPost = yield* Deferred.await(postedDeferred);
        expect(firstPost.confirmThreadRoute).toBe(false);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect(
  "requires AuthAccessWriteScope and AuthSettingsWriteScope for projectHub.slackCreateUserGroup",
  () =>
    Effect.gen(function* () {
      const input = {
        projectId: ProjectId.make("project-growth"),
        name: "Growth Hub",
        handle: "growth",
      };
      expect(clientRpcRequiredScopes(WS_METHODS.projectHubSlackCreateUserGroup, input)).toEqual([
        AuthAccessWriteScope,
        AuthSettingsWriteScope,
      ]);
      expect(
        RpcAuthorization.requiredScopeForRpcMethod(WS_METHODS.projectHubSlackCreateUserGroup),
      ).toBe(AuthAccessWriteScope);

      const rpcCtx = {
        rpc: { _tag: WS_METHODS.projectHubSlackCreateUserGroup } as never,
        payload: input,
        headers: {} as never,
        client: {} as never,
        requestId: {} as never,
        remoteParentSpan: undefined,
      };
      const operateOnlyExit = yield* Effect.exit(
        Effect.gen(function* () {
          const auth = yield* RpcScopeAuthorization;
          return yield* auth(Effect.succeed("ok" as never), rpcCtx);
        }).pipe(Effect.provide(RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
      );
      expect(Exit.isFailure(operateOnlyExit)).toBe(true);

      const authorizedResult = yield* Effect.gen(function* () {
        const auth = yield* RpcScopeAuthorization;
        return yield* auth(Effect.succeed("ok" as never), rpcCtx);
      }).pipe(
        Effect.provide(RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope])),
      );
      expect(authorizedResult).toBe("ok");
    }),
);

it.effect(
  "preserves omitted capabilities.userGroupsWrite and needsScopeUpgrade: false when connected to an older Relay (P2-2)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const twelveLegacyScopes = [
          "app_mentions:read",
          "channels:history",
          "channels:read",
          "chat:write",
          "chat:write.customize",
          "files:read",
          "groups:history",
          "groups:read",
          "im:history",
          "im:read",
          "reactions:write",
          "usergroups:read",
        ];
        let relayAdvertisesWrite = false;

        const layer = makeHarness({
          suffix: "older-relay-caps",
          httpHandler: (req) => {
            if (req.url.endsWith("/v1/server/slack/status")) {
              return new Response(
                JSON.stringify({
                  connected: true,
                  installation: {
                    installationId: "inst-legacy",
                    teamId: "T01TEAM",
                    teamName: "Pangram Labs",
                    appId: "A01APP",
                    botUserId: "U01BOT",
                    slackUserId: "U01BEN",
                    status: "active",
                    dmChannelId: null,
                    homeChannelIds: [],
                    completedAttemptId: null,
                    updatedAt: "2026-12-29T20:00:00.000Z",
                    grantedScopes: twelveLegacyScopes,
                    capabilities: {
                      customPersona: true,
                      userGroups: true,
                      ...(relayAdvertisesWrite ? { userGroupsWrite: false } : {}),
                      channelPicker: true,
                    },
                    needsScopeUpgrade: relayAdvertisesWrite,
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              JSON.stringify({
                ok: true,
                hasEnabledHubs: false,
                homeChannelIds: [],
                sharedChannelIds: [],
                subteamAliases: [],
                conflicts: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        });

        yield* Effect.gen(function* () {
          yield* seedRelaySecrets;
          const db = yield* ProjectHubDb.ProjectHubDb;
          const slackSvc = yield* ProjectHubSlackService.ProjectHubSlackService;
          const now = "2026-12-29T20:00:00.000Z";
          yield* db.sql`
            INSERT INTO hub_slack_workspace (
              team_id, team_name, app_id, bot_user_id, enabled, transport_mode,
              installed_by_user_id, reauth_reason, granted_scopes_json, updated_at
            ) VALUES (
              'T01TEAM', 'Pangram Labs', 'A01APP', 'U01BOT', 1, 'relay',
              'U01BEN', NULL, ${JSON.stringify(twelveLegacyScopes)}, ${now}
            )
          `;

          // Older Relay omits capabilities.userGroupsWrite -> server preserves undefined and needsScopeUpgrade: false.
          const olderStatus = yield* slackSvc.getStatus();
          expect(olderStatus.capabilities?.userGroupsWrite).toBeUndefined();
          expect(olderStatus.needsScopeUpgrade).toBe(false);

          // Upgraded Relay advertises capabilities.userGroupsWrite: false -> server exposes false and needsScopeUpgrade: true.
          relayAdvertisesWrite = true;
          const upgradedStatus = yield* slackSvc.getStatus();
          expect(upgradedStatus.capabilities?.userGroupsWrite).toBe(false);
          expect(upgradedStatus.needsScopeUpgrade).toBe(true);
        }).pipe(Effect.provide(layer));
      }),
    ),
);
