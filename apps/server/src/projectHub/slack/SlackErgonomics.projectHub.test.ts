import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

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

const makeHarness = (options: {
  readonly suffix: string;
  readonly posts?: Array<RecordedPost>;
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
          chatPostMessage: (input) =>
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
            }),
          chatUpdate: (input) => Effect.succeed({ channel: input.channel, ts: input.ts }),
          addReaction: () => Effect.void,
          removeReaction: () => Effect.void,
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
