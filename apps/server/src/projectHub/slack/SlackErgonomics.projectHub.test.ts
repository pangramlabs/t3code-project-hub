import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { RpcScopeAuthorization, WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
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
import { formatInboxBatchPrompt } from "../ProjectHubRuntime.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import { parseStoredActionHandles } from "./SlackBlocks.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";
import { resolveSlackRoute, SLACK_APP_MANIFEST_YAML } from "./SlackRouting.ts";

interface RecordedPost {
  readonly channel: string;
  readonly threadTs?: string | undefined;
  readonly text: string;
  readonly username?: string | undefined;
  readonly iconEmoji?: string | undefined;
}

interface RecordedReaction {
  readonly op: "add" | "remove";
  readonly channel: string;
  readonly timestamp: string;
  readonly name: string;
}

const makeHarness = (options: {
  readonly suffix: string;
  readonly posts?: Array<RecordedPost>;
  readonly reactions?: Array<RecordedReaction>;
  readonly authTestTeamId?: () => string;
  readonly chatPostMessage?: SlackClient.SlackClient["Service"]["chatPostMessage"];
  readonly usersInfo?: SlackClient.SlackClient["Service"]["usersInfo"];
  readonly usergroupsUsersList?: SlackClient.SlackClient["Service"]["usergroupsUsersList"];
  readonly usersList?: SlackClient.SlackClient["Service"]["usersList"];
  readonly usergroupsList?: SlackClient.SlackClient["Service"]["usergroupsList"];
  readonly usersConversations?: SlackClient.SlackClient["Service"]["usersConversations"];
  readonly conversationsReplies?: SlackClient.SlackClient["Service"]["conversationsReplies"];
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-slack-ergo-${options.suffix}`);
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
        Layer.provide(ServerConfig.ServerConfig.layerTest(rootDir, { prefix: "slack-ergo-" })),
      );
      const ownershipLayer = StateOwnership.layerCopiedFrom(null);
      const policyLayer = Layer.effect(
        ManagedPolicy.ManagedPolicy,
        ManagedPolicy.fromDocument("/etc/t3/policy.json", undefined).pipe(Effect.orDie),
      );
      const projectLayer = Layer.succeed(ProjectService.ProjectService, {
        snapshot: Effect.succeed({
          projects: [
            { id: ProjectId.make("project-growth"), title: "Growth Experiments" },
            { id: ProjectId.make("project-infra"), title: "Infra" },
            { id: ProjectId.make("project-ops"), title: "Ops" },
          ],
        }),
      } as unknown as ProjectService.ProjectService["Service"]);

      let postSeq = 0;
      const fakeSlackClient = Layer.succeed(
        SlackClient.SlackClient,
        SlackClient.SlackClient.of({
          authTest: () =>
            Effect.succeed({
              teamId: options.authTestTeamId ? options.authTestTeamId() : "T01TEAM",
              teamName: "Pangram Labs",
              botUserId: "U01BOT",
              botId: "B01BOT",
            }),
          botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A01APP" }),
          conversationsHistory: () => Effect.succeed({ messages: [] }),
          conversationsReplies:
            options.conversationsReplies ?? (() => Effect.succeed({ messages: [] })),
          usersInfo:
            options.usersInfo ??
            ((input) =>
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
              })),
          ...(options.usergroupsUsersList !== undefined
            ? { usergroupsUsersList: options.usergroupsUsersList }
            : {}),
          ...(options.usersList !== undefined ? { usersList: options.usersList } : {}),
          ...(options.usergroupsList !== undefined
            ? { usergroupsList: options.usergroupsList }
            : {}),
          ...(options.usersConversations !== undefined
            ? { usersConversations: options.usersConversations }
            : {}),
          openSocketConnection: () =>
            Effect.succeed({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
          chatPostMessage:
            options.chatPostMessage ??
            ((input) =>
              Effect.sync(() => {
                postSeq += 1;
                options.posts?.push({
                  channel: input.channel,
                  threadTs: input.threadTs,
                  text: input.text,
                  username: input.username,
                  iconEmoji: input.iconEmoji,
                });
                return { channel: input.channel, ts: `1733690000.000${postSeq}` };
              })),
          chatUpdate: (input) => Effect.succeed({ channel: input.channel, ts: input.ts }),
          addReaction: (input) =>
            Effect.sync(() => {
              options.reactions?.push({
                op: "add",
                channel: input.channel,
                timestamp: input.timestamp,
                name: input.name,
              });
            }),
          removeReaction: (input) =>
            Effect.sync(() => {
              options.reactions?.push({
                op: "remove",
                channel: input.channel,
                timestamp: input.timestamp,
                name: input.name,
              });
            }),
          runSocketSession: () => Effect.never,
        }),
      );

      const baseEnv = Layer.mergeAll(
        extraLayer,
        secretLayer,
        ownershipLayer,
        policyLayer,
        projectLayer,
        fakeSlackClient,
      );
      const mirrorLayer = SlackOutboundMirror.layer.pipe(Layer.provideMerge(baseEnv));
      return ProjectHubSlackService.layer.pipe(Layer.provideMerge(mirrorLayer));
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it("routes <!subteam^S...> aliases without @bot and leading <#C...|> links by homeChannelId before #label fallback", () => {
  const growthId = ProjectId.make("project-growth");
  const infraId = ProjectId.make("project-infra");
  const hubs = [
    {
      projectId: growthId,
      projectTitle: "Growth Experiments",
      handle: "growth",
      homeChannelId: "C09GROWTH1",
      aliasSubteamId: "S09GROWTH1",
    },
    {
      projectId: infraId,
      projectTitle: "Infra",
      handle: "infra",
      homeChannelId: "C09INFRA01",
      aliasSubteamId: null,
    },
  ];

  // Subteam mention works with zero @B3 Hub mention.
  const subteamRoute = resolveSlackRoute({
    rawText: "<!subteam^S09GROWTH1|@hub-growth> check signup funnel",
    botUserId: "U01BOT",
    channelId: "C99GENERAL",
    isDm: false,
    boundProjectId: null,
    enabledHubs: hubs,
  });
  expect(subteamRoute).toEqual({
    kind: "route",
    projectId: growthId,
    handle: "growth",
    body: "check signup funnel",
    matchedBy: "subteam_alias",
  });

  // Empty-label <#C09GROWTH1|> matches by homeChannelId.
  const emptyLabelChannelTag = resolveSlackRoute({
    rawText: "<@U01BOT> <#C09GROWTH1|> review Q4 retention",
    botUserId: "U01BOT",
    channelId: "C99GENERAL",
    isDm: false,
    boundProjectId: null,
    enabledHubs: hubs,
  });
  expect(emptyLabelChannelTag).toEqual({
    kind: "route",
    projectId: growthId,
    handle: "growth",
    body: "review Q4 retention",
    matchedBy: "channel_tag",
  });

  // Labeled <#C09GROWTH1|growth-general> matches homeChannelId even though label != handle ("growth").
  const mismatchedLabelChannelTag = resolveSlackRoute({
    rawText: "<@U01BOT> <#C09GROWTH1|growth-general> audit onboarding",
    botUserId: "U01BOT",
    channelId: "C99GENERAL",
    isDm: false,
    boundProjectId: null,
    enabledHubs: hubs,
  });
  expect(mismatchedLabelChannelTag).toEqual({
    kind: "route",
    projectId: growthId,
    handle: "growth",
    body: "audit onboarding",
    matchedBy: "channel_tag",
  });

  // BYO Socket Mode manifest includes all 4 new ergonomic scopes.
  expect(SLACK_APP_MANIFEST_YAML).toContain("usergroups:read");
  expect(SLACK_APP_MANIFEST_YAML).toContain("chat:write.customize");
  expect(SLACK_APP_MANIFEST_YAML).toContain("channels:read");
  expect(SLACK_APP_MANIFEST_YAML).toContain("groups:read");
});

it.effect(
  "migration 029_SlackErgonomics adds ergonomics columns and backfills hubs with existing collaborators to selected",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const migrationRows = yield* db.sql<{ readonly version: number; readonly name: string }>`
        SELECT version, name FROM hub_schema_migrations WHERE version = 29
      `;
      expect(migrationRows).toEqual([{ version: 29, name: "029_SlackErgonomics" }]);

      const hubColumns = yield* db.sql<{ readonly name: string }>`
        PRAGMA table_info(hub_slack_hubs)
      `;
      const hubColNames = new Set(hubColumns.map((c) => c.name));
      for (const expected of [
        "access_policy_mode",
        "include_guests",
        "shared_home_channel",
        "access_user_group_ids_json",
        "alias_subteam_id",
        "persona_name",
        "persona_emoji",
      ]) {
        expect(hubColNames.has(expected)).toBe(true);
      }

      const threadColumns = yield* db.sql<{ readonly name: string }>`
        PRAGMA table_info(hub_slack_threads)
      `;
      expect(threadColumns.some((c) => c.name === "last_delivered_ts")).toBe(true);

      // Re-run migration 29 backfill query against seeded projects with and without collaborators.
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const now = "2026-12-22T20:00:00.000Z";
      yield* config.upsert({
        projectId: ProjectId.make("p-with-collab"),
        goal: "With Collab",
        coordinatorThreadId: ThreadId.make("thread-with-collab"),
      });
      yield* config.upsert({
        projectId: ProjectId.make("p-owner-only"),
        goal: "Owner Only",
        coordinatorThreadId: ThreadId.make("thread-owner-only"),
      });
      yield* db.sql`
        INSERT INTO hub_slack_hubs (project_id, enabled, access_policy_mode, updated_at)
        VALUES ('p-with-collab', 1, 'owner_only', ${now}),
               ('p-owner-only', 1, 'owner_only', ${now})
      `;
      yield* db.sql`
        INSERT INTO hub_slack_hub_users (project_id, team_id, user_id, display_name, role, added_by, added_at)
        VALUES ('p-with-collab', 'T01', 'U02BOB01', 'Bob', 'chat', 'settings', ${now})
      `;
      yield* db.sql`
        UPDATE hub_slack_hubs
        SET access_policy_mode = 'selected'
        WHERE access_policy_mode = 'owner_only'
          AND EXISTS (
            SELECT 1 FROM hub_slack_hub_users u
            WHERE u.project_id = hub_slack_hubs.project_id
          )
      `;
      const rows = yield* db.sql<{
        readonly project_id: string;
        readonly access_policy_mode: string;
      }>`
        SELECT project_id, access_policy_mode FROM hub_slack_hubs ORDER BY project_id ASC
      `;
      expect(rows).toEqual([
        { project_id: "p-owner-only", access_policy_mode: "owner_only" },
        { project_id: "p-with-collab", access_policy_mode: "selected" },
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        ProjectHubConfigService.layer.pipe(
          Layer.provideMerge(
            ProjectHubDb.layerMemory(`${NodeOS.tmpdir()}/t3-slack-mig29-backfill`),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "fetches missed intervening unauthorized teammate replies on follow-up explicit mentions in an owner_only bound thread",
  () => {
    const repliesCalls: Array<{
      readonly ts: string;
      readonly oldest?: string | undefined;
      readonly latest: string;
    }> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });

      // Turn 1: Owner mentions Hub in thread root 1733690000.000100.
      const turn1 = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733690000.000100",
          text: "<@U01BOT> growth: check this metric",
        },
      });
      expect(turn1.outcome).toBe("enqueued");

      // Intervening reply from unauthorized teammate U02TEAMM1 is ignored by owner_only Hub.
      const teammateReply = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02TEAMM1",
          channel: "C09GEN001",
          ts: "1733690000.000200",
          thread_ts: "1733690000.000100",
          text: "Actually conversion jumped 18% after we fixed the checkout CTA",
        },
      });
      expect(teammateReply.outcome).toBe("ignored_unauthorized");

      // Turn 2: Owner explicitly mentions @B3 Hub in the SAME bound thread -> catches up missed reply!
      const turn2 = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733690000.000300",
          thread_ts: "1733690000.000100",
          text: "<@U01BOT> what do you make of that?",
        },
      });
      expect(turn2.outcome).toBe("enqueued");
      if (turn2.outcome !== "enqueued") throw new Error("expected enqueued");

      expect(repliesCalls).toHaveLength(1);
      expect(repliesCalls[0]).toEqual({
        ts: "1733690000.000100",
        oldest: "1733690000.000100",
        latest: "1733690000.000300",
      });

      const events = yield* inbox.listRecent(growthId, 10);
      const secondEvent = events.find((e) => e.id === turn2.inboxEventId);
      const recent = (
        secondEvent?.payload as {
          readonly slack?: {
            readonly recentContext?: {
              readonly source: string;
              readonly messages: ReadonlyArray<{ readonly author: string; readonly text: string }>;
            };
          };
        }
      )?.slack?.recentContext;
      expect(recent?.source).toBe("thread");
      expect(recent?.messages).toEqual([
        {
          author: "Alex",
          ts: "1733690000.000200",
          text: "Actually conversion jumped 18% after we fixed the checkout CTA",
        },
      ]);

      const threadRows = yield* db.sql<{ readonly last_delivered_ts: string | null }>`
        SELECT last_delivered_ts FROM hub_slack_threads
        WHERE channel_id = 'C09GEN001' AND thread_ts = '1733690000.000100'
      `;
      expect(threadRows[0]?.last_delivered_ts).toBe("1733690000.000300");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "intervening-replies",
          conversationsReplies: (input) =>
            Effect.sync(() => {
              repliesCalls.push({
                ts: input.ts,
                oldest: input.oldest,
                latest: input.latest,
              });
              return {
                messages: [
                  {
                    ts: "1733690000.000100",
                    user: "U01OWNER1",
                    botId: null,
                    username: null,
                    text: "<@U01BOT> growth: check this metric",
                    team: "T01TEAM",
                    userTeam: null,
                    sourceTeam: null,
                    subtype: null,
                    attachments: [],
                  },
                  {
                    ts: "1733690000.000200",
                    user: "U02TEAMM1",
                    botId: null,
                    username: null,
                    text: "Actually conversion jumped 18% after we fixed the checkout CTA",
                    team: "T01TEAM",
                    userTeam: null,
                    sourceTeam: null,
                    subtype: null,
                    attachments: [],
                  },
                ],
              };
            }),
          usersInfo: (input) =>
            Effect.succeed({
              id: input.user,
              displayName: input.user === "U02TEAMM1" ? "Alex" : "Ben",
              teamId: "T01TEAM",
            }),
        }),
      ),
    );
  },
);

it.effect(
  "enforces fail-closed 4-mode access policy, usergroup fail-closed, operator Outbox buttons, and per-Hub non-owner aggregate rate limit",
  () => {
    let failUsergroupLookup = false;
    const posts: Array<RecordedPost> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });

      // 1. Selected policy with userGroupIds + aliasSubteamId + custom persona.
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        sharedHomeChannel: true,
        aliasSubteamId: "S09HUBGRP1",
        personaName: "Growth Experiments",
        personaEmoji: ":chart_with_upwards_trend:",
        accessPolicy: { mode: "selected", userGroupIds: ["S09TEAM01"] },
      });

      // Group member invokes via native @hub subteam mention without @B3 Hub!
      const groupHit = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02GRPMEM",
          channel: "C09OTHER1",
          ts: "1733691000.000100",
          text: "<!subteam^S09HUBGRP1|@hub-growth> pull weekly retention",
        },
      });
      expect(groupHit.outcome).toBe("enqueued");

      // External team user, bot, stranger, guest are all blocked fail-closed!
      for (const [idx, badUser] of ["U09EXT001", "U09BOT001", "U09STR001", "U09GST001"].entries()) {
        const res = yield* slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event: {
            type: "app_mention",
            channel_type: "channel",
            user: badUser,
            channel: "C09GROWTH1",
            ts: `1733691001.000${idx}00`,
            text: "<@U01BOT> growth: hi",
          },
        });
        expect(res.outcome).toBe("ignored_unauthorized");
      }

      // Usergroup API failure fails closed on a fresh usergroup.
      failUsergroupLookup = true;
      yield* slack.updateHub({
        projectId: growthId,
        accessPolicy: { mode: "selected", userGroupIds: ["S09FAIL01"] },
      });
      const failClosedGroup = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02GRPMEM",
          channel: "C09OTHER1",
          ts: "1733691002.000100",
          text: "<@U01BOT> growth: should fail closed",
        },
      });
      expect(failClosedGroup.outcome).toBe("ignored_unauthorized");
      failUsergroupLookup = false;

      // 2. Shared channel policy: blocks guests by default, allows when includeGuests = true.
      yield* slack.updateHub({
        projectId: growthId,
        accessPolicy: { mode: "shared_channel", includeGuests: false },
        sharedHomeChannel: true,
      });
      const guestBlocked = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U09GST001",
          channel: "C09GROWTH1",
          ts: "1733691003.000100",
          text: "<@U01BOT> guest question",
        },
      });
      expect(guestBlocked.outcome).toBe("ignored_unauthorized");

      const fullMemberWrongChannel = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02FULL01",
          channel: "C09OTHER1",
          ts: "1733691003.000200",
          text: "<@U01BOT> growth: from outside home channel",
        },
      });
      expect(fullMemberWrongChannel.outcome).toBe("ignored_unauthorized");

      const fullMemberSharedChannel = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02FULL01",
          channel: "C09GROWTH1",
          ts: "1733691003.000300",
          text: "<@U01BOT> question inside shared home channel",
        },
      });
      expect(fullMemberSharedChannel.outcome).toBe("enqueued");
      if (fullMemberSharedChannel.outcome === "enqueued") {
        const evts = yield* inbox.listRecent(growthId, 10);
        const evt = evts.find((e) => e.id === fullMemberSharedChannel.inboxEventId)!;
        const prompt = formatInboxBatchPrompt([evt]).prompt;
        expect(prompt).toContain("role=shared_channel_member/chat");
        expect(prompt).toContain("route repo mutations");
      }

      yield* slack.updateHub({
        projectId: growthId,
        accessPolicy: { mode: "shared_channel", includeGuests: true },
      });
      const guestAllowed = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U09GST001",
          channel: "C09GROWTH1",
          ts: "1733691003.000400",
          text: "<@U01BOT> guest question when allowed",
        },
      });
      expect(guestAllowed.outcome).toBe("enqueued");

      // 3. Collaborator chat vs operator Outbox buttons + Outbound custom persona.
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02CHAT01",
        displayName: "ChatUser",
        role: "chat",
      });
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02OPER01",
        displayName: "OperUser",
        role: "operator",
      });

      const outboxMsg = yield* outbox.publish({
        projectId: growthId,
        level: "attention",
        title: "Launch experiment?",
        body: "Pick rollout percentage.",
        replyToInboxEventId:
          fullMemberSharedChannel.outcome === "enqueued"
            ? fullMemberSharedChannel.inboxEventId
            : null,
        slackReplyEligible: true,
        options: [
          { id: "ten", label: "10% rollout", recommended: true },
          { id: "fifty", label: "50% rollout" },
        ],
      });
      const delivery = yield* mirror.deliverOutboxMessage(outboxMsg);
      expect(delivery.delivered).toBe(true);
      if (!delivery.delivered) throw new Error("expected delivered");

      // Outbound post carried Hub custom persona username + icon_emoji!
      const lastPost = posts.at(-1);
      expect(lastPost?.username).toBe("Growth Experiments");
      expect(lastPost?.iconEmoji).toBe(":chart_with_upwards_trend:");

      const outboundRows = yield* db.sql<{ readonly action_handles_json: string | null }>`
        SELECT action_handles_json FROM hub_slack_messages
        WHERE outbox_id = ${outboxMsg.id} AND direction = 'outbound'
        LIMIT 1
      `;
      const handles = parseStoredActionHandles(outboundRows[0]?.action_handles_json ?? null);
      const tenHandle = Object.entries(handles?.handles ?? {}).find(([, id]) => id === "ten")?.[0];
      expect(tenHandle).toBeDefined();

      // Chat collaborator CANNOT click Outbox button.
      const chatClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02CHAT01" },
        channel: { id: delivery.channelId },
        message: { ts: delivery.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: tenHandle! }],
      });
      expect(chatClick.outcome).toBe("ignored_unauthorized");

      // Operator collaborator CAN click ordinary Outbox button for that Hub!
      const operClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02OPER01" },
        channel: { id: delivery.channelId },
        message: { ts: delivery.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: tenHandle! }],
      });
      expect(operClick.outcome).toBe("answered");

      // Read-only Hub Slack status summary for Coordinator diagnostics.
      const summary = yield* slack.getHubStatusSummary(growthId);
      expect(summary).toMatchObject({
        transportMode: "socket_mode",
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        sharedHomeChannel: true,
        aliasSubteamId: "S09HUBGRP1",
        accessPolicyMode: "shared_channel",
        needsScopeUpgrade: false,
      });

      // 5. Per-Hub non-owner aggregate rate limit (20/min across multiple non-owner users).
      yield* slack.updateHub({
        projectId: growthId,
        accessPolicy: { mode: "workspace_members", includeGuests: false },
      });
      // We already delivered 3 non-owner messages to growthId above; send 17 more across 3 users -> 20 total, 21st rate-limited!
      let lastOutcome = "";
      for (let i = 0; i < 18; i += 1) {
        const sender = `U05RATE${String(Math.floor(i / 6)).padStart(2, "0")}`;
        const r = yield* slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event: {
            type: "app_mention",
            channel_type: "channel",
            user: sender,
            channel: "C09OTHER1",
            ts: `1733692000.${String(i + 1).padStart(6, "0")}`,
            text: `<@U01BOT> growth: burst ${i}`,
          },
        });
        lastOutcome = r.outcome;
      }
      expect(lastOutcome).toBe("rate_limited");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "access-policy-persona-ratelimit",
          posts,
          usersInfo: (input) => {
            if (input.user === "U09EXT001") {
              return Effect.succeed({ id: input.user, displayName: "Ext", teamId: "T99OTHER" });
            }
            if (input.user === "U09BOT001") {
              return Effect.succeed({
                id: input.user,
                displayName: "Bot",
                teamId: "T01TEAM",
                isBot: true,
              });
            }
            if (input.user === "U09STR001") {
              return Effect.succeed({
                id: input.user,
                displayName: "Stranger",
                teamId: "T01TEAM",
                isStranger: true,
              });
            }
            if (input.user === "U09GST001") {
              return Effect.succeed({
                id: input.user,
                displayName: "Guest",
                teamId: "T01TEAM",
                isRestricted: true,
              });
            }
            return Effect.succeed({
              id: input.user,
              displayName: `User ${input.user}`,
              teamId: "T01TEAM",
              deleted: false,
              isBot: false,
              isAppUser: false,
              isStranger: false,
              isRestricted: false,
              isUltraRestricted: false,
            });
          },
          usergroupsUsersList: (input) => {
            if (failUsergroupLookup) {
              return Effect.fail(
                new SlackClient.SlackClientError({
                  operation: "usergroups.users.list",
                  slackError: "missing_scope",
                }),
              );
            }
            return Effect.succeed({
              users: input.usergroup === "S09TEAM01" ? ["U02GRPMEM"] : [],
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "lists BYO Socket Mode workspace directory filtering out bots, deleted, guests marked, and external users",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });

      const dir = yield* slack.listDirectory({ refresh: true });
      expect(dir.users.map((u) => [u.userId, u.isGuest])).toEqual([
        ["U01ALICE1", false],
        ["U02GUEST1", true],
      ]);
      expect(dir.userGroups).toEqual([
        { id: "S01GROWTH", handle: "hub-growth", name: "Growth Hub", userCount: 2 },
      ]);
      expect(dir.channels).toEqual([{ id: "C01GROWTH", name: "growth-general", isPrivate: false }]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "byo-directory",
          usersList: () =>
            Effect.succeed({
              members: [
                {
                  userId: "U01ALICE1",
                  teamId: "T01TEAM",
                  displayName: "Alice",
                  realName: "Alice Smith",
                  handle: "alice",
                  avatarUrl: "https://example.com/a.png",
                  deleted: false,
                  isBot: false,
                  isAppUser: false,
                  isStranger: false,
                  isGuest: false,
                },
                {
                  userId: "U02GUEST1",
                  teamId: "T01TEAM",
                  displayName: "Gina",
                  realName: "Gina Guest",
                  handle: "gina",
                  avatarUrl: null,
                  deleted: false,
                  isBot: false,
                  isAppUser: false,
                  isStranger: false,
                  isGuest: true,
                },
                {
                  userId: "U03BOT001",
                  teamId: "T01TEAM",
                  displayName: "Bot",
                  realName: "Bot",
                  handle: "bot",
                  avatarUrl: null,
                  deleted: false,
                  isBot: true,
                  isAppUser: false,
                  isStranger: false,
                  isGuest: false,
                },
                {
                  userId: "U04EXT001",
                  teamId: "T99OTHER",
                  displayName: "External",
                  realName: "External",
                  handle: "ext",
                  avatarUrl: null,
                  deleted: false,
                  isBot: false,
                  isAppUser: false,
                  isStranger: false,
                  isGuest: false,
                },
              ],
            }),
          usergroupsList: () =>
            Effect.succeed({
              usergroups: [
                {
                  id: "S01GROWTH",
                  handle: "hub-growth",
                  name: "Growth Hub",
                  userCount: 2,
                  disabled: false,
                },
                { id: "S02OLDGRP", handle: "old", name: "Old", userCount: 0, disabled: true },
              ],
            }),
          usersConversations: () =>
            Effect.succeed({
              channels: [
                { id: "C01GROWTH", name: "growth-general", isPrivate: false, isArchived: false },
                { id: "C02ARCHIV", name: "archived", isPrivate: false, isArchived: true },
              ],
            }),
        }),
      ),
    ),
);

it.effect(
  "P1-1: enforces users.info verification and channel/guest policy boundaries for explicit collaborators and operator Outbox buttons",
  () => {
    let operatorLookupMode: "ok" | "deleted" | "stranger" | "error" = "deleted";
    const posts: Array<RecordedPost> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        sharedHomeChannel: true,
        aliasSubteamId: "S09HUBGRP1",
        accessPolicy: { mode: "shared_channel", includeGuests: false },
      });
      // Explicit guest collaborator + explicit operator collaborator.
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U09GST001",
        displayName: "Guest Collab",
        role: "chat",
      });
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02OPER01",
        displayName: "Oper Collab",
        role: "operator",
      });

      // (a) Explicit guest collaborator cannot invoke shared_channel Hub from another channel via subteam alias.
      const crossChannelSubteam = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U09GST001",
          channel: "C09OTHER1",
          ts: "1733695000.000100",
          text: "<!subteam^S09HUBGRP1|@hub-growth> bypass shared channel",
        },
      });
      expect(crossChannelSubteam.outcome).toBe("ignored_unauthorized_hub");

      // Nor inside the shared home channel when includeGuests = false (users.info marks guest).
      const inChannelGuest = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U09GST001",
          channel: "C09GROWTH1",
          ts: "1733695000.000200",
          text: "<@U01BOT> guest inside home channel",
        },
      });
      expect(inChannelGuest.outcome).toBe("ignored_unauthorized_hub");

      // Even non-guest explicit operator cannot bypass shared_channel boundary from another channel.
      const operWrongChannel = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02OPER01",
          channel: "C09OTHER1",
          ts: "1733695000.000300",
          text: "<!subteam^S09HUBGRP1|@hub-growth> from outside home channel",
        },
      });
      expect(operWrongChannel.outcome).toBe("ignored_unauthorized_hub");

      expect(yield* inbox.listRecent(growthId, 10)).toHaveLength(0);

      // (b) Publish an Outbox card in C09GROWTH1 and verify operator button clicks run users.info fail-closed.
      const ownerMsg = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GROWTH1",
          ts: "1733695000.000400",
          text: "<@U01BOT> start rollout",
        },
      });
      expect(ownerMsg.outcome).toBe("enqueued");
      if (ownerMsg.outcome !== "enqueued") throw new Error("expected enqueued");

      const outboxMsg = yield* outbox.publish({
        projectId: growthId,
        level: "attention",
        title: "Approve rollout?",
        body: "Choose option.",
        replyToInboxEventId: ownerMsg.inboxEventId,
        slackReplyEligible: true,
        options: [
          { id: "go", label: "Go", recommended: true },
          { id: "hold", label: "Hold" },
        ],
      });
      const delivery = yield* mirror.deliverOutboxMessage(outboxMsg);
      expect(delivery.delivered).toBe(true);
      if (!delivery.delivered) throw new Error("expected delivered");

      const outboundRows = yield* db.sql<{ readonly action_handles_json: string | null }>`
        SELECT action_handles_json FROM hub_slack_messages
        WHERE outbox_id = ${outboxMsg.id} AND direction = 'outbound'
        LIMIT 1
      `;
      const handles = parseStoredActionHandles(outboundRows[0]?.action_handles_json ?? null);
      const goHandle = Object.entries(handles?.handles ?? {}).find(([, id]) => id === "go")?.[0];
      expect(goHandle).toBeDefined();

      // Deleted operator -> blocked fail-closed.
      operatorLookupMode = "deleted";
      const deletedClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02OPER01" },
        channel: { id: delivery.channelId },
        message: { ts: delivery.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: goHandle! }],
      });
      expect(deletedClick.outcome).toBe("ignored_unauthorized");

      // Stranger operator -> blocked fail-closed (fresh user id so cache doesn't mask).
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02OPER02",
        displayName: "Stranger Oper",
        role: "operator",
      });
      operatorLookupMode = "stranger";
      const strangerClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02OPER02" },
        channel: { id: delivery.channelId },
        message: { ts: delivery.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: goHandle! }],
      });
      expect(strangerClick.outcome).toBe("ignored_unauthorized");

      // users.info lookup error -> blocked fail-closed (not cached, so succeeds once healthy).
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02OPER03",
        displayName: "Flaky Oper",
        role: "operator",
      });
      operatorLookupMode = "error";
      const errorClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02OPER03" },
        channel: { id: delivery.channelId },
        message: { ts: delivery.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: goHandle! }],
      });
      expect(errorClick.outcome).toBe("ignored_unauthorized");

      // Once users.info succeeds, operator button click is accepted.
      operatorLookupMode = "ok";
      const okClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02OPER03" },
        channel: { id: delivery.channelId },
        message: { ts: delivery.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: goHandle! }],
      });
      expect(okClick.outcome).toBe("answered");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "p1-1-users-info-policy",
          posts,
          usersInfo: (input) => {
            if (input.user === "U09GST001") {
              return Effect.succeed({
                id: input.user,
                displayName: "Guest",
                teamId: "T01TEAM",
                isRestricted: true,
              });
            }
            if (input.user.startsWith("U02OPER")) {
              if (operatorLookupMode === "error") {
                return Effect.fail(
                  new SlackClient.SlackClientError({
                    operation: "users.info",
                    slackError: "internal_error",
                  }),
                );
              }
              return Effect.succeed({
                id: input.user,
                displayName: "Oper",
                teamId: "T01TEAM",
                deleted: operatorLookupMode === "deleted",
                isStranger: operatorLookupMode === "stranger",
              });
            }
            return Effect.succeed({
              id: input.user,
              displayName: "Ben",
              teamId: "T01TEAM",
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "P1-2: explicit target for an owner_only Hub rejects silently instead of falling back to an authorized workspace_members Hub",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* config.upsert({
        projectId: infraId,
        goal: "Infra",
        coordinatorThreadId: ThreadId.make("thread-infra"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
        accessPolicy: { mode: "workspace_members", includeGuests: false },
      });

      // Subteam alias targeting owner_only Growth -> ignored_unauthorized, Infra gets 0 messages.
      const subteamAttempt = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02TEAMM1",
          channel: "C09GEN001",
          ts: "1733696000.000100",
          text: "<!subteam^S09GROWTH1|@hub-growth> hello",
        },
      });
      expect(subteamAttempt).toEqual({ outcome: "ignored_unauthorized" });

      // Channel tag targeting Growth's home channel -> ignored_unauthorized, Infra gets 0 messages.
      const channelTagAttempt = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02TEAMM1",
          channel: "C09GEN001",
          ts: "1733696000.000200",
          text: "<@U01BOT> <#C09GROWTH1|growth-general> hello",
        },
      });
      expect(channelTagAttempt).toEqual({ outcome: "ignored_unauthorized" });

      // Handle prefix targeting Growth -> ignored_unauthorized, Infra gets 0 messages.
      const handleAttempt = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02TEAMM1",
          channel: "C09GEN001",
          ts: "1733696000.000300",
          text: "<@U01BOT> growth: hello",
        },
      });
      expect(handleAttempt).toEqual({ outcome: "ignored_unauthorized" });

      expect(yield* inbox.listRecent(infraId, 10)).toHaveLength(0);
      expect(yield* inbox.listRecent(growthId, 10)).toHaveLength(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarness({ suffix: "p1-2-no-fallback-to-other-hub" }))),
);

it.effect(
  "P1-3: preserves last_delivered_ts across ordinary replies and failed thread fetches so missed teammate replies are never skipped",
  () => {
    let failReplies = false;
    const repliesCalls: Array<{ readonly oldest?: string | undefined; readonly latest: string }> =
      [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });

      // 1. Owner mentions Hub in existing thread root .000100 at .000200 -> full fetch succeeds -> cursor = .000200.
      const turn1 = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733697000.000200",
          thread_ts: "1733697000.000100",
          text: "<@U01BOT> growth: check this thread",
        },
      });
      expect(turn1.outcome).toBe("enqueued");

      // 2. Ignored teammate reply at .000300.
      const ignored = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02TEAMM1",
          channel: "C09GEN001",
          ts: "1733697000.000300",
          thread_ts: "1733697000.000100",
          text: "Important teammate context at 000300",
        },
      });
      expect(ignored.outcome).toBe("ignored_unauthorized");

      // 3. Ordinary owner reply at .000400 (no @bot mention, no history fetch) MUST NOT advance cursor!
      const ordinaryReply = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733697000.000400",
          thread_ts: "1733697000.000100",
          text: "Thanks, checking now",
        },
      });
      expect(ordinaryReply.outcome).toBe("enqueued");

      const cursorAfterOrdinary = yield* db.sql<{ readonly last_delivered_ts: string | null }>`
        SELECT last_delivered_ts FROM hub_slack_threads
        WHERE channel_id = 'C09GEN001' AND thread_ts = '1733697000.000100'
      `;
      expect(cursorAfterOrdinary[0]?.last_delivered_ts).toBe("1733697000.000200");

      // 4. Failed conversations.replies on explicit owner mention at .000450 MUST NOT advance cursor!
      failReplies = true;
      const failedFetchTurn = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733697000.000450",
          thread_ts: "1733697000.000100",
          text: "<@U01BOT> retry catch-up",
        },
      });
      expect(failedFetchTurn.outcome).toBe("enqueued");
      const cursorAfterFailure = yield* db.sql<{ readonly last_delivered_ts: string | null }>`
        SELECT last_delivered_ts FROM hub_slack_threads
        WHERE channel_id = 'C09GEN001' AND thread_ts = '1733697000.000100'
      `;
      expect(cursorAfterFailure[0]?.last_delivered_ts).toBe("1733697000.000200");

      // 5. Next explicit owner mention at .000500 succeeds -> fetches from oldest=.000200 and delivers .000300!
      failReplies = false;
      const catchUpTurn = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733697000.000500",
          thread_ts: "1733697000.000100",
          text: "<@U01BOT> what did Alex say?",
        },
      });
      expect(catchUpTurn.outcome).toBe("enqueued");
      if (catchUpTurn.outcome !== "enqueued") throw new Error("expected enqueued");

      expect(repliesCalls.at(-1)).toEqual({
        oldest: "1733697000.000200",
        latest: "1733697000.000500",
      });
      const events = yield* inbox.listRecent(growthId, 10);
      const evt = events.find((e) => e.id === catchUpTurn.inboxEventId);
      const recentMessages = (
        evt?.payload as {
          readonly slack?: {
            readonly recentContext?: {
              readonly messages: ReadonlyArray<{ readonly ts: string; readonly text: string }>;
            };
          };
        }
      )?.slack?.recentContext?.messages;
      expect(recentMessages?.some((m) => m.ts === "1733697000.000300")).toBe(true);

      const cursorAfterSuccess = yield* db.sql<{ readonly last_delivered_ts: string | null }>`
        SELECT last_delivered_ts FROM hub_slack_threads
        WHERE channel_id = 'C09GEN001' AND thread_ts = '1733697000.000100'
      `;
      expect(cursorAfterSuccess[0]?.last_delivered_ts).toBe("1733697000.000500");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "p1-3-cursor-coverage",
          conversationsReplies: (input) => {
            repliesCalls.push({ oldest: input.oldest, latest: input.latest });
            if (failReplies) {
              return Effect.fail(
                new SlackClient.SlackClientError({
                  operation: "conversations.replies",
                  slackError: "internal_error",
                }),
              );
            }
            return Effect.succeed({
              messages: [
                {
                  ts: "1733697000.000100",
                  user: "U01OWNER1",
                  botId: null,
                  username: null,
                  text: "Thread root",
                  team: "T01TEAM",
                  userTeam: null,
                  sourceTeam: null,
                  subtype: null,
                  attachments: [],
                },
                {
                  ts: "1733697000.000300",
                  user: "U02TEAMM1",
                  botId: null,
                  username: null,
                  text: "Important teammate context at 000300",
                  team: "T01TEAM",
                  userTeam: null,
                  sourceTeam: null,
                  subtype: null,
                  attachments: [],
                },
              ],
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "P1-4: requires AuthAccessWriteScope and AuthSettingsWriteScope for projectHub.slackUpdateHub",
  () =>
    Effect.gen(function* () {
      const input = {
        projectId: ProjectId.make("project-growth"),
        accessPolicy: { mode: "workspace_members" as const, includeGuests: true },
      };
      const clientScopes = clientRpcRequiredScopes(WS_METHODS.projectHubSlackUpdateHub, input);
      expect(clientScopes).toEqual([AuthAccessWriteScope, AuthSettingsWriteScope]);
      expect(RpcAuthorization.requiredScopeForRpcMethod(WS_METHODS.projectHubSlackUpdateHub)).toBe(
        AuthAccessWriteScope,
      );

      // Server RpcScopeAuthorization rejects an orchestration:operate-only principal and an access:write-only principal.
      const rpcCtx = {
        rpc: { _tag: WS_METHODS.projectHubSlackUpdateHub } as never,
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

      const accessOnlyExit = yield* Effect.exit(
        Effect.gen(function* () {
          const auth = yield* RpcScopeAuthorization;
          return yield* auth(Effect.succeed("ok" as never), rpcCtx);
        }).pipe(Effect.provide(RpcAuthorization.layer([AuthAccessWriteScope]))),
      );
      expect(Exit.isFailure(accessOnlyExit)).toBe(true);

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
  "P1-5: resets broad Hub access policy and workspace bindings on disconnect(clearTokens) so Team B starts owner_only",
  () => {
    let currentTeamId = "T01TEAMA";
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09TEAMA1",
        sharedHomeChannel: true,
        aliasSubteamId: "S09TEAMA1",
        accessPolicy: { mode: "workspace_members", includeGuests: true },
      });

      // Disconnect Team A with clearTokens: true -> resets policy + channel/subteam bindings.
      yield* slack.disconnect({ clearTokens: true });

      // Connect Team B.
      currentTeamId = "T02TEAMB";
      const statusB = yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      const hubB = statusB.hubs.find((h) => h.projectId === growthId);
      expect(hubB?.accessPolicy).toEqual({ mode: "owner_only" });
      expect(hubB?.sharedHomeChannel).toBe(false);
      expect(hubB?.homeChannelId).toBeNull();
      expect(hubB?.aliasSubteamId).toBeNull();

      // Team B member cannot invoke previously workspace_members Hub!
      const teamBAttempt = yield* slack.handleEventsApiEnvelope({
        team_id: "T02TEAMB",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02TEAMB1",
          channel: "C09TEAMB1",
          ts: "1733698000.000100",
          text: "<@U01BOT> growth: hello from Team B",
        },
      });
      expect(teamBAttempt).toEqual({ outcome: "ignored_unauthorized" });

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "p1-5-reset-on-disconnect-and-team-switch",
          authTestTeamId: () => currentTeamId,
          usersInfo: (input) =>
            Effect.succeed({
              id: input.user,
              displayName: input.user,
              teamId: currentTeamId,
            }),
        }),
      ),
    );
  },
);

it.effect(
  "P2-1: retries outbound chat.postMessage without custom persona when BYO Slack app returns missing_scope",
  () => {
    const attempts: Array<{
      readonly username?: string | undefined;
      readonly iconEmoji?: string | undefined;
    }> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        mirrorOutboxMode: "attention",
        personaName: "Growth Bot",
        personaEmoji: ":rocket:",
      });

      const outboxMsg = yield* outbox.publish({
        projectId: growthId,
        level: "attention",
        title: "Alert",
        body: "Something needs attention.",
        slackReplyEligible: true,
      });
      const result = yield* mirror.deliverOutboxMessage(outboxMsg);
      expect(result.delivered).toBe(true);
      expect(attempts).toEqual([
        { username: "Growth Bot", iconEmoji: ":rocket:" },
        { username: undefined, iconEmoji: undefined },
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "p2-1-persona-missing-scope-fallback",
          chatPostMessage: (input) => {
            attempts.push({ username: input.username, iconEmoji: input.iconEmoji });
            if (input.username !== undefined || input.iconEmoji !== undefined) {
              return Effect.fail(
                new SlackClient.SlackClientError({
                  operation: "chat.postMessage",
                  slackError: "missing_scope",
                }),
              );
            }
            return Effect.succeed({ channel: input.channel, ts: "1733699000.000100" });
          },
        }),
      ),
    );
  },
);

it.effect(
  "P2-2, P2-3, P2-4: validates sharedHomeChannel=false under shared_channel, refreshes subteam aliases across Hub disable/re-enable, and upserts hub_slack_hubs on collaborator add",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");

      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* config.upsert({
        projectId: infraId,
        goal: "Infra",
        coordinatorThreadId: ThreadId.make("thread-infra"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });

      // P2-4: Adding collaborator BEFORE first updateHub initializes hub_slack_hubs row with access_policy_mode='selected'.
      const afterCollab = yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02BOB01",
        displayName: "Bob",
        role: "chat",
      });
      expect(afterCollab.hubs.find((h) => h.projectId === growthId)?.accessPolicy).toEqual({
        mode: "selected",
        userGroupIds: [],
      });

      // P2-2 (server): Explicitly passing sharedHomeChannel: false under shared_channel with a home channel fails validation.
      const invalidSharedExit = yield* Effect.exit(
        slack.updateHub({
          projectId: growthId,
          enabled: true,
          handle: "growth",
          homeChannelId: "C09GROWTH1",
          sharedHomeChannel: false,
          accessPolicy: { mode: "shared_channel", includeGuests: false },
        }),
      );
      expect(Exit.isFailure(invalidSharedExit)).toBe(true);

      // P2-3: Disable Growth -> save Infra -> re-enable Growth -> @hub-growth routes cleanly!
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "owner_only" },
      });
      yield* config.updateExisting({ projectId: growthId, enabled: false });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
      });
      yield* config.updateExisting({ projectId: growthId, enabled: true });

      const reenabledHit = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733699500.000100",
          text: "<!subteam^S09GROWTH1|@hub-growth> welcome back",
        },
      });
      expect(reenabledHit.outcome).toBe("enqueued");
      if (reenabledHit.outcome === "enqueued") {
        expect(reenabledHit.projectId).toBe(growthId);
      }

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarness({ suffix: "p2-2-3-4-validation-aliases-upsert" }))),
);

it.effect(
  "fans out same-installation 2-Hub subteam messages, preserves thread isolation, delivers both replies, and coordinates reactions",
  () => {
    const posts: Array<RecordedPost> = [];
    const reactions: Array<RecordedReaction> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");
      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* config.upsert({
        projectId: infraId,
        goal: "Infra",
        coordinatorThreadId: ThreadId.make("thread-infra"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
        aliasSubteamId: "S09INFRA01",
        accessPolicy: { mode: "owner_only" },
      });

      const ts = "1733700000.000100";
      const fanoutRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts,
          text: "<!subteam^S09GROWTH1|@hub-growth> <!subteam^S09INFRA01|@hub-infra> compare deploys",
        },
      });
      expect(fanoutRes.outcome).toBe("enqueued_many");
      if (fanoutRes.outcome !== "enqueued_many") return;
      expect(fanoutRes.deliveries.map((d) => d.projectId)).toEqual([growthId, infraId]);

      // Multi-target fan-out does NOT hijack/bind hub_slack_threads to one Hub.
      const threadBindings = yield* db.sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_slack_threads
        WHERE team_id = 'T01TEAM' AND channel_id = 'C09GEN001' AND thread_ts = ${ts}
      `;
      expect(threadBindings).toHaveLength(0);

      // Each Hub's inbox payload preserves the sibling subteam mention so it sees who else was tagged.
      const growthInbox = yield* inbox.listRecent(growthId, 5);
      const infraInbox = yield* inbox.listRecent(infraId, 5);
      expect((growthInbox[0]?.payload as { readonly text?: string } | undefined)?.text).toBe(
        "<!subteam^S09INFRA01|@hub-infra> compare deploys",
      );
      expect((infraInbox[0]?.payload as { readonly text?: string } | undefined)?.text).toBe(
        "<!subteam^S09GROWTH1|@hub-growth> compare deploys",
      );

      // Both Hubs reply cleanly back into the same Slack thread via replyToInboxEventId.
      const growthReply = yield* outbox.publish({
        projectId: growthId,
        level: "attention",
        title: "Growth reply",
        body: "Growth rollout looks healthy.",
        replyToInboxEventId: fanoutRes.deliveries[0]!.inboxEventId,
        slackReplyEligible: true,
      });
      const infraReply = yield* outbox.publish({
        projectId: infraId,
        level: "attention",
        title: "Infra reply",
        body: "Infra latency is nominal.",
        replyToInboxEventId: fanoutRes.deliveries[1]!.inboxEventId,
        slackReplyEligible: true,
      });
      const growthDeliver = yield* mirror.deliverOutboxMessage(growthReply);
      const infraDeliver = yield* mirror.deliverOutboxMessage(infraReply);
      expect(growthDeliver).toMatchObject({
        delivered: true,
        channelId: "C09GEN001",
        threadTs: ts,
      });
      expect(infraDeliver).toMatchObject({
        delivered: true,
        channelId: "C09GEN001",
        threadTs: ts,
      });
      expect(posts).toHaveLength(2);
      expect(posts.map((p) => p.threadTs)).toEqual([ts, ts]);

      // Reaction coordination: finishing Hub A while Hub B is still `accepted` keeps :eyes:.
      const runGrowth = RunId.make("run-growth-1");
      const runInfra = RunId.make("run-infra-1");
      yield* db.sql`
        UPDATE hub_inbox_events SET coordinator_run_id = ${runGrowth}
        WHERE id = ${fanoutRes.deliveries[0]!.inboxEventId}
      `;
      yield* db.sql`
        UPDATE hub_inbox_events SET coordinator_run_id = ${runInfra}
        WHERE id = ${fanoutRes.deliveries[1]!.inboxEventId}
      `;

      reactions.length = 0;
      yield* mirror.onInboundAccepted({ teamId: "T01TEAM", channelId: "C09GEN001", ts });
      expect(reactions).toEqual([{ op: "add", channel: "C09GEN001", timestamp: ts, name: "eyes" }]);

      reactions.length = 0;
      yield* mirror.onCoordinatorRunSettled({
        projectId: growthId,
        runId: runGrowth,
        status: "completed",
      });
      expect(reactions).toEqual([]);

      // Once Hub B also finishes, :eyes: is removed and :white_check_mark: is added.
      yield* mirror.onCoordinatorRunSettled({
        projectId: infraId,
        runId: runInfra,
        status: "completed",
      });
      expect(reactions).toEqual([
        { op: "remove", channel: "C09GEN001", timestamp: ts, name: "eyes" },
        { op: "add", channel: "C09GEN001", timestamp: ts, name: "white_check_mark" },
      ]);

      // Mixed settlement (one failure + one completion) settles to :warning: only after both finish.
      const tsMixed = "1733700000.000200";
      const mixedRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: tsMixed,
          text: "<!subteam^S09GROWTH1> <!subteam^S09INFRA01> run diagnostics",
        },
      });
      expect(mixedRes.outcome).toBe("enqueued_many");
      if (mixedRes.outcome !== "enqueued_many") return;
      const runGrowth2 = RunId.make("run-growth-2");
      const runInfra2 = RunId.make("run-infra-2");
      yield* db.sql`
        UPDATE hub_inbox_events SET coordinator_run_id = ${runGrowth2}
        WHERE id = ${mixedRes.deliveries[0]!.inboxEventId}
      `;
      yield* db.sql`
        UPDATE hub_inbox_events SET coordinator_run_id = ${runInfra2}
        WHERE id = ${mixedRes.deliveries[1]!.inboxEventId}
      `;

      reactions.length = 0;
      yield* mirror.onCoordinatorRunSettled({
        projectId: growthId,
        runId: runGrowth2,
        status: "failed",
      });
      // Hub B is still `accepted`: no terminal reaction or :eyes: removal yet.
      expect(reactions.filter((r) => r.op === "remove" || r.name !== "eyes")).toEqual([]);

      reactions.length = 0;
      yield* mirror.onCoordinatorRunSettled({
        projectId: infraId,
        runId: runInfra2,
        status: "completed",
      });
      expect(reactions.filter((r) => r.op === "remove" || r.name !== "eyes")).toEqual([
        { op: "remove", channel: "C09GEN001", timestamp: tsMixed, name: "eyes" },
        { op: "add", channel: "C09GEN001", timestamp: tsMixed, name: "warning" },
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarness({
          suffix: "multi-hub-fanout-replies-reactions",
          posts,
          reactions,
        }),
      ),
    );
  },
);

it.effect(
  "enforces strict per-Hub authorization on multi-Hub fan-out and supports non-B3 bot co-mentions",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");
      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* config.upsert({
        projectId: infraId,
        goal: "Infra",
        coordinatorThreadId: ThreadId.make("thread-infra"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "selected", userGroupIds: [] },
      });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
        aliasSubteamId: "S09INFRA01",
        accessPolicy: { mode: "owner_only" },
      });
      // Bob is authorized ONLY for Growth (selected), NOT for Infra (owner_only).
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02BOB01",
        displayName: "Bob",
        role: "chat",
      });

      // 1. Mixed auth: Bob tags BOTH Growth (authorized) and Infra (unauthorized) -> delivers ONLY to Growth!
      const mixedAuthRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C09GEN001",
          ts: "1733700100.000100",
          text: "<!subteam^S09GROWTH1|@hub-growth> <!subteam^S09INFRA01|@hub-infra> help me",
        },
      });
      expect(mixedAuthRes.outcome).toBe("enqueued");
      if (mixedAuthRes.outcome === "enqueued") {
        expect(mixedAuthRes.projectId).toBe(growthId);
      }
      expect(yield* inbox.listRecent(growthId, 5)).toHaveLength(1);
      expect(yield* inbox.listRecent(infraId, 5)).toHaveLength(0);

      // 2. All-unauthorized explicit tag in Growth's home channel -> fail-closed, ZERO fallback to Growth!
      const unauthOnlyRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C09GROWTH1",
          ts: "1733700100.000200",
          text: "<!subteam^S09INFRA01|@hub-infra> secret status",
        },
      });
      expect(unauthOnlyRes).toEqual({ outcome: "ignored_unauthorized_hub" });
      expect(yield* inbox.listRecent(growthId, 5)).toHaveLength(1);
      expect(yield* inbox.listRecent(infraId, 5)).toHaveLength(0);

      // 3. Co-mentioning another Slack bot before @B3 Hub <hub> routes cleanly and preserves the other bot mention.
      const comentionRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts: "1733700100.000300",
          text: "<@U99OTHERBOT> <@U01BOT> infra check alerts",
        },
      });
      expect(comentionRes.outcome).toBe("enqueued");
      if (comentionRes.outcome === "enqueued") {
        expect(comentionRes.projectId).toBe(infraId);
      }
      const infraEvents = yield* inbox.listRecent(infraId, 5);
      expect(infraEvents).toHaveLength(1);
      expect((infraEvents[0]?.payload as { readonly text?: string } | undefined)?.text).toBe(
        "<@U99OTHERBOT> check alerts",
      );

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarness({ suffix: "multi-hub-auth-and-comention" }))),
);

it.effect(
  "never falls back from a denied channel tag to an unrelated authorized Hub matching the channel label (P1-1)",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");
      const opsId = ProjectId.make("project-ops");
      for (const [projectId, goal, threadId] of [
        [growthId, "Growth", "thread-growth"],
        [infraId, "Infra", "thread-infra"],
        [opsId, "Ops", "thread-ops"],
      ] as const) {
        yield* config.upsert({
          projectId,
          goal,
          coordinatorThreadId: ThreadId.make(threadId),
        });
      }
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "selected", userGroupIds: [] },
      });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
        homeChannelId: "C09INFRA01",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateHub({
        projectId: opsId,
        enabled: true,
        handle: "ops",
        accessPolicy: { mode: "selected", userGroupIds: [] },
      });
      // Bob is authorized for Growth and Ops, but DENIED for Infra (whose homeChannelId is C09INFRA01).
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: growthId,
        userId: "U02BOB01",
        displayName: "Bob",
        role: "chat",
      });
      yield* slack.updateUsers({
        action: "add_hub_collaborator",
        projectId: opsId,
        userId: "U02BOB01",
        displayName: "Bob",
        role: "chat",
      });

      // Bob tags Growth + denied Infra channel labeled `ops`: MUST deliver ONLY to Growth, NEVER Ops or Infra!
      const res = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C09GEN001",
          ts: "1733700200.000100",
          text: "<!subteam^S09GROWTH1|@hub-growth> <@U01BOT> <#C09INFRA01|ops> deploy",
        },
      });
      expect(res.outcome).toBe("enqueued");
      if (res.outcome === "enqueued") {
        expect(res.projectId).toBe(growthId);
      }
      expect(yield* inbox.listRecent(growthId, 5)).toHaveLength(1);
      expect(yield* inbox.listRecent(infraId, 5)).toHaveLength(0);
      expect(yield* inbox.listRecent(opsId, 5)).toHaveLength(0);

      // Duplicate denied alias + its own channel ID labeled `ops` (for an Ops-only user):
      // channel-ID match is terminal, so it must fail closed instead of falling back to Ops (R2 P1-1).
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09GROWTH1",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "owner_only" },
      });
      const dupDeniedRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C09GEN001",
          ts: "1733700200.000200",
          text: "<!subteam^S09GROWTH1|@hub-growth> <@U01BOT> <#C09GROWTH1|ops> deploy",
        },
      });
      expect(dupDeniedRes).toEqual({ outcome: "ignored_unauthorized_hub" });
      expect(yield* inbox.listRecent(opsId, 5)).toHaveLength(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarness({ suffix: "p1-1-no-denied-channel-fallback" }))),
);

it.effect(
  "delivers async relatedTaskId follow-ups for tasks created during fresh multi-target fan-out without hijacking hub_slack_threads (P1-4)",
  () => {
    const posts: Array<RecordedPost> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");
      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* config.upsert({
        projectId: infraId,
        goal: "Infra",
        coordinatorThreadId: ThreadId.make("thread-infra"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
        aliasSubteamId: "S09INFRA01",
        accessPolicy: { mode: "owner_only" },
      });

      const ts = "1733700300.000100";
      const fanout = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts,
          text: "<!subteam^S09GROWTH1> <!subteam^S09INFRA01> create follow-up tasks",
        },
      });
      expect(fanout.outcome).toBe("enqueued_many");
      if (fanout.outcome !== "enqueued_many") return;

      const runGrowth = RunId.make("run-fanout-growth-1");
      const runInfra = RunId.make("run-fanout-infra-1");
      yield* db.sql`
        UPDATE hub_inbox_events SET coordinator_run_id = ${runGrowth}, status = 'processing'
        WHERE id = ${fanout.deliveries[0]!.inboxEventId}
      `;
      yield* db.sql`
        UPDATE hub_inbox_events SET coordinator_run_id = ${runInfra}, status = 'processing'
        WHERE id = ${fanout.deliveries[1]!.inboxEventId}
      `;

      const growthTask = yield* board.createTask({ projectId: growthId, title: "Growth task" });
      const infraTask = yield* board.createTask({ projectId: infraId, title: "Infra task" });
      yield* mirror.recordTaskCreatedDuringRun({
        projectId: growthId,
        runId: runGrowth,
        taskId: growthTask.id,
      });
      yield* mirror.recordTaskCreatedDuringRun({
        projectId: infraId,
        runId: runInfra,
        taskId: infraTask.id,
      });

      // Thread remains unbound in hub_slack_threads, and neither task is marked ambiguous.
      const boundThreads = yield* db.sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_slack_threads WHERE thread_ts = ${ts}
      `;
      expect(boundThreads).toHaveLength(0);

      // Even after hub_slack_messages retention pruning, async relatedTaskId follow-ups deliver to the thread!
      yield* db.sql`DELETE FROM hub_slack_messages`;

      const growthFollowUp = yield* outbox.publish({
        projectId: growthId,
        level: "attention",
        title: "Growth task finished",
        body: "Growth task is complete.",
        relatedTaskId: growthTask.id,
        slackReplyEligible: true,
      });
      const infraFollowUp = yield* outbox.publish({
        projectId: infraId,
        level: "attention",
        title: "Infra task finished",
        body: "Infra task is complete.",
        relatedTaskId: infraTask.id,
        slackReplyEligible: true,
      });

      expect(yield* mirror.deliverOutboxMessage(growthFollowUp)).toMatchObject({
        delivered: true,
        channelId: "C09GEN001",
        threadTs: ts,
      });
      expect(yield* mirror.deliverOutboxMessage(infraFollowUp)).toMatchObject({
        delivered: true,
        channelId: "C09GEN001",
        threadTs: ts,
      });
      expect(posts.map((p) => p.threadTs)).toEqual([ts, ts]);

      // R2 P2: disconnect(clearTokens: true) clears hub_tasks.slack_origin_thread_json and marks
      // those tasks ambiguous so reconnecting the same team never posts to the old thread or leaks to home channel.
      yield* slack.disconnect({ clearTokens: true });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        homeChannelId: "C09PUBLIC",
        mirrorOutboxMode: "attention",
      });
      posts.length = 0;
      const postDisconnectFollowUp = yield* outbox.publish({
        projectId: growthId,
        level: "urgent",
        title: "Post-disconnect task update",
        body: "Should not route to old thread or public home channel.",
        relatedTaskId: growthTask.id,
        slackReplyEligible: true,
      });
      expect(yield* mirror.deliverOutboxMessage(postDisconnectFollowUp)).toEqual({
        delivered: false,
        reason: "multi_destination_refused",
      });
      expect(posts).toHaveLength(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarness({ suffix: "p1-4-fanout-task-followups", posts })));
  },
);

it.effect(
  "commits all sibling hub_slack_messages rows atomically before waking any Coordinator (P2-5)",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      const growthId = ProjectId.make("project-growth");
      const infraId = ProjectId.make("project-infra");
      yield* config.upsert({
        projectId: growthId,
        goal: "Growth",
        coordinatorThreadId: ThreadId.make("thread-growth"),
      });
      yield* config.upsert({
        projectId: infraId,
        goal: "Infra",
        coordinatorThreadId: ThreadId.make("thread-infra"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateUsers({ action: "add", userId: "U01OWNER1", displayName: "Ben" });
      yield* slack.updateHub({
        projectId: growthId,
        enabled: true,
        handle: "growth",
        aliasSubteamId: "S09GROWTH1",
        accessPolicy: { mode: "owner_only" },
      });
      yield* slack.updateHub({
        projectId: infraId,
        enabled: true,
        handle: "infra",
        aliasSubteamId: "S09INFRA01",
        accessPolicy: { mode: "owner_only" },
      });

      const ts = "1733700400.000100";
      // Capture sibling row count visible in SQLite on the VERY FIRST wake signal.
      const wakeObserver = yield* Effect.forkChild(
        inbox.enqueued.pipe(
          Stream.take(1),
          Stream.runHead,
          Effect.flatMap(
            () =>
              db.sql<{ readonly project_id: string; readonly delivery_state: string }>`
              SELECT project_id, delivery_state
              FROM hub_slack_messages
              WHERE team_id = 'T01TEAM' AND channel_id = 'C09GEN001' AND ts = ${ts}
              ORDER BY project_id ASC
            `,
          ),
        ),
      );
      yield* Effect.yieldNow;

      const fanout = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01OWNER1",
          channel: "C09GEN001",
          ts,
          text: "<!subteam^S09GROWTH1> <!subteam^S09INFRA01> atomic wake check",
        },
      });
      expect(fanout.outcome).toBe("enqueued_many");

      const rowsVisibleAtFirstWake = yield* Fiber.join(wakeObserver);
      expect(rowsVisibleAtFirstWake).toEqual([
        { project_id: growthId, delivery_state: "accepted" },
        { project_id: infraId, delivery_state: "accepted" },
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarness({ suffix: "p2-5-atomic-sibling-commit" }))),
);
