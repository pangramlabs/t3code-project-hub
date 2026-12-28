import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
} from "@t3tools/contracts/projectHub";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectArtifactService from "../ProjectArtifactService.ts";
import * as ProjectBoardService from "../ProjectBoardService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "../ProjectHubEventFeeders.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectMemoryService from "../ProjectMemoryService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import * as ProjectTimerService from "../ProjectTimerService.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import {
  appendLinkedTaskId,
  markdownToSlackMrkdwn,
  MAX_LINKED_TASK_IDS,
  renderSlackOutboxCard,
  SLACK_ARTIFACT_LINK_ACTION_ID,
  type SlackActionsBlock,
  type SlackBlock,
  type SlackInteractiveEnvelope,
  type SlackSectionBlock,
} from "./SlackBlocks.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";

interface RecordedCall {
  readonly kind: "postMessage" | "chatUpdate" | "addReaction" | "removeReaction";
  readonly channel: string;
  readonly threadTs?: string | undefined;
  readonly ts?: string | undefined;
  readonly text?: string | undefined;
  readonly blocks?: ReadonlyArray<SlackBlock> | undefined;
  readonly unfurlLinks?: boolean | undefined;
  readonly unfurlMedia?: boolean | undefined;
}

const makeTestLayer = (options: {
  readonly suffix: string;
  readonly calls: Array<RecordedCall>;
  readonly copiedFrom?: EnvironmentId | null;
  readonly onCall?: (call: RecordedCall) => void;
  readonly chatUpdateError?: (ts: string) => SlackClient.SlackClientError | null;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-slack-phase2-${options.suffix}`);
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
      const timerLayer = ProjectTimerService.layer.pipe(Layer.provideMerge(outboxLayer));
      const secretLayer = ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(rootDir, { prefix: "slack-p2-" })),
      );
      const ownershipLayer = StateOwnership.layerCopiedFrom(options.copiedFrom ?? null);
      const policyLayer = Layer.effect(
        ManagedPolicy.ManagedPolicy,
        ManagedPolicy.fromDocument("/etc/t3/policy.json", undefined).pipe(Effect.orDie),
      );

      let postCounter = 0;
      const record = (call: RecordedCall) => {
        options.calls.push(call);
        options.onCall?.(call);
      };
      const fakeSlackClient = Layer.succeed(
        SlackClient.SlackClient,
        SlackClient.SlackClient.of({
          authTest: () =>
            Effect.succeed({
              teamId: "T01TEAM",
              teamName: "Acme",
              botUserId: "U01BOT",
              botId: "B01BOT",
            }),
          botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A01APP" }),
          conversationsHistory: () => Effect.succeed({ messages: [] }),
          conversationsReplies: () => Effect.succeed({ messages: [] }),
          usersInfo: (input) => Effect.succeed({ id: input.user, displayName: input.user }),
          openSocketConnection: () =>
            Effect.succeed({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
          chatPostMessage: (input) =>
            Effect.sync(() => {
              postCounter += 1;
              const ts = `1733660000.000${postCounter}`;
              record({
                kind: "postMessage",
                channel: input.channel,
                threadTs: input.threadTs,
                ts,
                text: input.text,
                blocks: input.blocks,
                unfurlLinks: input.unfurlLinks,
                unfurlMedia: input.unfurlMedia,
              });
              return { channel: input.channel, ts };
            }),
          chatUpdate: (input) =>
            Effect.suspend(() => {
              record({
                kind: "chatUpdate",
                channel: input.channel,
                ts: input.ts,
                text: input.text,
                blocks: input.blocks,
              });
              const err = options.chatUpdateError?.(input.ts);
              return err
                ? Effect.fail(err)
                : Effect.succeed({ channel: input.channel, ts: input.ts });
            }),
          addReaction: (input) =>
            Effect.sync(() => {
              record({ kind: "addReaction", channel: input.channel, ts: input.timestamp });
            }),
          removeReaction: (input) =>
            Effect.sync(() => {
              record({ kind: "removeReaction", channel: input.channel, ts: input.timestamp });
            }),
          runSocketSession: () => Effect.never,
        }),
      );

      const baseEnv = Layer.mergeAll(
        timerLayer,
        secretLayer,
        ownershipLayer,
        policyLayer,
        fakeSlackClient,
      );
      const mirrorLayer = SlackOutboundMirror.layer.pipe(Layer.provideMerge(baseEnv));
      return ProjectHubSlackService.layer.pipe(Layer.provideMerge(mirrorLayer));
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const seedConnectedHub = Effect.gen(function* () {
  const config = yield* ProjectHubConfigService.ProjectHubConfigService;
  const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
  const projectA = ProjectId.make("project-alpha");
  yield* config.upsert({
    projectId: projectA,
    goal: "Alpha",
    coordinatorThreadId: ThreadId.make("thread-coord-a"),
  });
  yield* slack.connect({
    appToken: "xapp-1-A01APP-1234567890-abcdef1234",
    botToken: "xoxb-123456-789012-secrettoken9876",
    enabled: true,
  });
  yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });
  yield* slack.updateHub({
    projectId: projectA,
    enabled: true,
    handle: "alpha",
    homeChannelId: "C01ALPHA",
    mirrorOutboxMode: "correlated_only",
  });
  return { projectA };
});

const acceptInboundSlackMessage = (input: {
  readonly channel: string;
  readonly ts: string;
  readonly threadTs?: string;
  readonly text: string;
  readonly isDm?: boolean;
}) =>
  Effect.gen(function* () {
    const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
    const res = yield* slack.handleEventsApiEnvelope({
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event_id: `Ev-${input.ts}`,
      event: {
        type: input.isDm ? "message" : "app_mention",
        channel_type: input.isDm ? "im" : "channel",
        user: "U01ALICE",
        channel: input.channel,
        ts: input.ts,
        ...(input.threadTs !== undefined ? { thread_ts: input.threadTs } : {}),
        text: input.text,
      },
    });
    expect(res.outcome).toBe("enqueued");
    if (res.outcome !== "enqueued") {
      throw new Error(`Expected enqueued, got ${res.outcome}`);
    }
    return res;
  });

const makeBlockActionEnvelope = (input: {
  readonly teamId?: string;
  readonly appId?: string;
  readonly userId?: string;
  readonly userTeamId?: string;
  readonly channelId: string;
  readonly messageTs: string;
  readonly actionId: string;
  readonly value: string;
}): SlackInteractiveEnvelope => ({
  type: "block_actions",
  api_app_id: input.appId ?? "A01APP",
  team: { id: input.teamId ?? "T01TEAM" },
  user: {
    id: input.userId ?? "U01ALICE",
    ...(input.userTeamId !== undefined ? { team_id: input.userTeamId } : {}),
  },
  channel: { id: input.channelId },
  container: { channel_id: input.channelId, message_ts: input.messageTs },
  message: { ts: input.messageTs },
  actions: [{ type: "button", action_id: input.actionId, value: input.value }],
});

const deliverOutbox = (
  projectId: ProjectId,
  title: string,
  extra?: Partial<Parameters<ProjectOutboxService.ProjectOutboxService["Service"]["publish"]>[0]>,
) =>
  Effect.gen(function* () {
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
    const m = yield* outbox.publish({
      projectId,
      level: "attention",
      title,
      body: title,
      slackReplyEligible: true,
      ...extra,
    });
    return { m, res: yield* mirror.deliverOutboxMessage(m) };
  });

const acceptDm = (ts: string, text = "alpha: dm") =>
  acceptInboundSlackMessage({ channel: "D01ALICE", ts, text, isDm: true });
const acceptPub = (ts: string, text = "<@U01BOT> alpha: pub") =>
  acceptInboundSlackMessage({ channel: "C01ALPHA", ts, text });

describe("Slack Bridge Phase 2", () => {
  it.effect(
    "renders Block Kit option buttons with opaque handles, answers with slack actor, and locks card via chat.update",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        const inbound = yield* acceptInboundSlackMessage({
          channel: "C01ALPHA",
          ts: "1733660100.000100",
          text: "<@U01BOT> alpha: should we release?",
        });

        const question = yield* outbox.publish({
          projectId: projectA,
          level: "attention",
          title: "Ready to ship?",
          body: "All checks passed.",
          replyToInboxEventId: inbound.inboxEventId,
          slackReplyEligible: true,
          options: [
            { id: "ship_now", label: "Ship now", recommended: true },
            { id: "wait_tomorrow", label: "Wait until tomorrow" },
          ],
        });

        const delivered = yield* mirror.deliverOutboxMessage(question);
        expect(delivered.delivered).toBe(true);
        if (!delivered.delivered) return;

        const postCall = calls.find((c) => c.kind === "postMessage");
        const actionsBlock = postCall?.blocks?.find(
          (b): b is SlackActionsBlock => b.type === "actions",
        );
        expect(actionsBlock?.elements).toHaveLength(2);
        const shipButton = actionsBlock!.elements[0]!;
        const waitButton = actionsBlock!.elements[1]!;
        expect(shipButton.style).toBe("primary");
        expect(waitButton.style).toBeUndefined();
        // Opaque handles must never expose projectId, outboxId, or optionId.
        expect(shipButton.value).toBeTruthy();
        expect(shipButton.value).not.toContain(projectA);
        expect(shipButton.value).not.toContain(question.id);
        expect(shipButton.value).not.toContain("ship_now");

        const clickRes = yield* slack.handleInteractiveEnvelope(
          makeBlockActionEnvelope({
            channelId: delivered.channelId,
            messageTs: delivered.ts,
            actionId: shipButton.action_id,
            value: shipButton.value!,
          }),
        );
        expect(clickRes).toEqual({
          outcome: "answered",
          projectId: projectA,
          outboxId: question.id,
          optionId: "ship_now",
          revision: 1,
        });

        const page = yield* outbox.listPage(projectA, { messageId: question.id });
        expect(page.messages[0]?.answer?.optionId).toBe("ship_now");
        expect(page.messages[0]?.answer?.answeredBy).toMatchObject({
          subject: "slack:U01ALICE",
          method: "slack",
          role: "operator",
        });

        const updateCall = calls.find((c) => c.kind === "chatUpdate");
        expect(updateCall?.ts).toBe(delivered.ts);
        expect(updateCall?.text).toContain("✅ <@U01ALICE> chose: Ship now");
        expect(updateCall?.blocks?.some((b) => b.type === "actions")).toBe(false);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "options-click", calls })));
    },
  );

  it.effect(
    "enforces expectedRevision concurrency between B3 Web/Mobile and Slack and reverse-syncs answers and dismissals",
    () => {
      const calls: Array<RecordedCall> = [];
      const webSyncDone = Deferred.makeUnsafe<void>();
      const dismissSyncDone = Deferred.makeUnsafe<void>();
      let q1Ts: string | null = null;
      let q2Ts: string | null = null;

      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        const inbound = yield* acceptPub("1733660200.000100", "<@U01BOT> alpha: check deploy");

        // 1. Concurrent B3 answer wins -> reverse-state sync updates Slack; stale Slack click gets stale_conflict.
        const { m: q1, res: d1 } = yield* deliverOutbox(projectA, "Pick target", {
          body: "Staging or Prod?",
          replyToInboxEventId: inbound.inboxEventId,
          options: [
            { id: "staging", label: "Staging", recommended: true },
            { id: "prod", label: "Production" },
          ],
        });
        expect(d1.delivered).toBe(true);
        if (!d1.delivered) return;
        q1Ts = d1.ts;
        const q1Post = calls.find((c) => c.kind === "postMessage" && c.ts === d1.ts);
        const q1Buttons = q1Post?.blocks?.find((b): b is SlackActionsBlock => b.type === "actions");
        const prodBtn = q1Buttons!.elements[1]!;

        // 2. Publish q2 before starting background mirror so we can deterministically await reverse-sync updates.
        const { m: q2, res: d2 } = yield* deliverOutbox(projectA, "Run cleanup?", {
          body: "Optional task.",
          replyToInboxEventId: inbound.inboxEventId,
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        });
        expect(d2.delivered).toBe(true);
        if (!d2.delivered) return;
        q2Ts = d2.ts;

        yield* mirror.start();

        // Simulate B3 Web answering q1 first (rev 0 -> 1).
        yield* outbox.answer({
          projectId: projectA,
          messageId: q1.id,
          optionId: "staging",
          answerChannel: "in_app",
          actor: {
            sessionId: "sess-web-1",
            subject: "local-desktop",
            method: "local",
            role: "owner",
          },
        });
        yield* Deferred.await(webSyncDone);

        const reverseUpdate = calls.find((c) => c.kind === "chatUpdate" && c.ts === d1.ts);
        expect(reverseUpdate?.text).toContain("chose: Staging");
        expect(reverseUpdate?.blocks?.some((b) => b.type === "actions")).toBe(false);

        // Stale Slack click arriving with old handle must NOT overwrite B3's winning answer.
        const staleRes = yield* slack.handleInteractiveEnvelope(
          makeBlockActionEnvelope({
            channelId: d1.channelId,
            messageTs: d1.ts,
            actionId: prodBtn.action_id,
            value: prodBtn.value!,
          }),
        );
        expect(staleRes).toEqual({
          outcome: "stale_conflict",
          projectId: projectA,
          outboxId: q1.id,
        });
        const q1After = yield* outbox.listPage(projectA, { messageId: q1.id });
        expect(q1After.messages[0]?.answer?.optionId).toBe("staging");
        expect(q1After.messages[0]?.answerRevision).toBe(1);

        // Dismissing q2 in B3 Web/Mobile removes Slack buttons via chat.update.
        yield* outbox.dismiss(projectA, q2.id);
        yield* Deferred.await(dismissSyncDone);

        const dismissUpdate = calls.find((c) => c.kind === "chatUpdate" && c.ts === d2.ts);
        expect(dismissUpdate?.text).toContain("Dismissed in B3");
        expect(dismissUpdate?.blocks?.some((b) => b.type === "actions")).toBe(false);

        // P1-3: Disabling Slack, mirror_outbox_mode='off', or Hub blocks live & recovery chat.update.
        const beforeDisable = calls.filter((c) => c.kind === "chatUpdate").length;
        yield* slack.updateHub({ projectId: projectA, enabled: false });
        yield* outbox.answer({
          projectId: projectA,
          messageId: q1.id,
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          customText: "secret-answer",
        });
        const checkDisabled = () =>
          mirror.syncOutboxMessageState({ projectId: projectA, outboxId: q1.id }).pipe(
            Effect.tap((r) =>
              Effect.sync(() => expect(r).toEqual({ updated: false, reason: "hub_disabled" })),
            ),
            Effect.andThen(mirror.reconcileNow()),
          );
        yield* checkDisabled();
        yield* slack.updateHub({ projectId: projectA, enabled: true, mirrorOutboxMode: "off" });
        yield* checkDisabled();
        yield* slack.updateHub({ projectId: projectA, mirrorOutboxMode: "correlated_only" });
        yield* db.sql`UPDATE hub_projects SET enabled = 0 WHERE project_id = ${projectA}`;
        yield* checkDisabled();
        expect(calls.filter((c) => c.kind === "chatUpdate")).toHaveLength(beforeDisable);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(
        Effect.provide(
          makeTestLayer({
            suffix: "concurrency-reverse-sync",
            calls,
            onCall: (call) => {
              if (call.kind === "chatUpdate") {
                if (q1Ts !== null && call.ts === q1Ts) Deferred.doneUnsafe(webSyncDone, Exit.void);
                if (q2Ts !== null && call.ts === q2Ts)
                  Deferred.doneUnsafe(dismissSyncDone, Exit.void);
              }
            },
          }),
        ),
      );
    },
  );

  it.effect(
    "fences Maintainer-review, provider execution approval, and request_secret cards from Slack buttons and rejects forged clicks",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        const inbound = yield* acceptInboundSlackMessage({
          channel: "C01ALPHA",
          ts: "1733660300.000100",
          text: "<@U01BOT> alpha: check approvals",
        });

        const fencedCases = [
          {
            title: "Maintainer review",
            dedupeKey: "pr-42:maintainer-review:r1",
            options: [
              { id: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID, label: "Approve" },
              { id: PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID, label: "Reject" },
            ],
          },
          {
            title: "Execution approval",
            dedupeKey: "run-9:execution-approval:cmd",
            options: [
              { id: "approve_exec", label: "Approve" },
              { id: "deny_exec", label: "Deny" },
            ],
          },
          {
            title: "Secret prompt",
            dedupeKey: "run-9:request_secret:api_key",
            options: [
              { id: "provide_secret", label: "Provide" },
              { id: "cancel_secret", label: "Cancel" },
            ],
          },
        ] as const;

        for (const testCase of fencedCases) {
          const msg = yield* outbox.publish({
            projectId: projectA,
            level: "urgent",
            title: testCase.title,
            body: "Requires B3 owner review.",
            dedupeKey: testCase.dedupeKey,
            replyToInboxEventId: inbound.inboxEventId,
            slackReplyEligible: true,
            options: testCase.options,
          });
          const delivered = yield* mirror.deliverOutboxMessage(msg);
          expect(delivered.delivered).toBe(true);
          if (!delivered.delivered) continue;

          const postCall = calls.find((c) => c.kind === "postMessage" && c.ts === delivered.ts);
          expect(postCall?.text).toContain("Open in B3 to review");
          expect(postCall?.blocks?.some((b) => b.type === "actions")).toBe(false);

          // Even if an attacker injects a forged handle row and sends a click, server rejects it.
          yield* db.sql`
            UPDATE hub_slack_messages
            SET action_handles_json = ${JSON.stringify({ revision: 0, handles: { forged: testCase.options[0].id } })}
            WHERE team_id = 'T01TEAM' AND channel_id = ${delivered.channelId} AND ts = ${delivered.ts}
          `;
          const forgedClick = yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: "b3_outbox_opt:0",
              value: "forged",
            }),
          );
          expect(forgedClick).toEqual({ outcome: "rejected_fenced_review" });

          const after = yield* outbox.listPage(projectA, { messageId: msg.id });
          expect(after.messages[0]?.answer).toBeNull();
        }

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "maintainer-fence", calls })));
    },
  );

  it.effect(
    "rejects forged/mismatched handles, unallowlisted users, wrong team/app, disabled hubs, and ignores artifact link clicks",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        const inbound = yield* acceptInboundSlackMessage({
          channel: "C01ALPHA",
          ts: "1733660400.000100",
          text: "<@U01BOT> alpha: pick one",
        });

        const q = yield* outbox.publish({
          projectId: projectA,
          level: "attention",
          title: "Choose",
          body: "A or B",
          replyToInboxEventId: inbound.inboxEventId,
          slackReplyEligible: true,
          options: [
            { id: "opt_a", label: "A" },
            { id: "opt_b", label: "B" },
          ],
        });
        const delivered = yield* mirror.deliverOutboxMessage(q);
        expect(delivered.delivered).toBe(true);
        if (!delivered.delivered) return;

        const postCall = calls.find((c) => c.kind === "postMessage" && c.ts === delivered.ts);
        const validBtn = postCall?.blocks?.find((b): b is SlackActionsBlock => b.type === "actions")
          ?.elements[0];
        expect(validBtn).toBeDefined();
        if (validBtn === undefined) return;

        // 1. Forged payload passing raw JSON projectId/outboxId/optionId is rejected.
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: "b3_outbox_opt:0",
              value: JSON.stringify({ projectId: projectA, outboxId: q.id, optionId: "opt_a" }),
            }),
          ),
        ).toEqual({ outcome: "rejected_invalid_handle" });

        // 2. Unallowlisted user rejected.
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              userId: "U99STRANGER",
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: validBtn.action_id,
              value: validBtn.value!,
            }),
          ),
        ).toEqual({ outcome: "ignored_unauthorized" });

        // 3. Wrong team_id / api_app_id / external user_team rejected.
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              teamId: "T99OTHER",
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: validBtn.action_id,
              value: validBtn.value!,
            }),
          ),
        ).toEqual({ outcome: "ignored_invalid", reason: "team_mismatch" });
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              appId: "A99OTHER",
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: validBtn.action_id,
              value: validBtn.value!,
            }),
          ),
        ).toEqual({ outcome: "ignored_invalid", reason: "app_mismatch" });
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              userTeamId: "T99EXT",
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: validBtn.action_id,
              value: validBtn.value!,
            }),
          ),
        ).toEqual({ outcome: "ignored_invalid", reason: "external_user_team" });

        // 4. Artifact URL link button click is ignored cleanly.
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: SLACK_ARTIFACT_LINK_ACTION_ID,
              value: "",
            }),
          ),
        ).toEqual({ outcome: "ignored_link_button" });

        // 5. Disabled Hub (hub_projects.enabled = 0) rejects click.
        yield* config.updateExisting({ projectId: projectA, enabled: false });
        expect(
          yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              channelId: delivered.channelId,
              messageTs: delivered.ts,
              actionId: validBtn.action_id,
              value: validBtn.value!,
            }),
          ),
        ).toEqual({ outcome: "ignored_hub_disabled" });

        const after = yield* outbox.listPage(projectA, { messageId: q.id });
        expect(after.messages[0]?.answer).toBeNull();

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "handle-security", calls })));
    },
  );

  it.effect(
    "mirrors proactive Hub home alerts respecting Quiet Hours and binds the posted thread for tag-free replies",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        // With default mirrorOutboxMode: "correlated_only", uncorrelated alerts do NOT post to home channel.
        expect((yield* deliverOutbox(projectA, "Quiet when correlated_only")).res).toEqual({
          delivered: false,
          reason: "no_correlation",
        });

        // Enable proactive home alerts + activate DND / Quiet Hours suppression.
        yield* slack.updateHub({
          projectId: projectA,
          mirrorOutboxMode: "attention",
          homeChannelId: "C01ALPHA",
        });
        yield* config.updateExisting({
          projectId: projectA,
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 15,
            dedupeWindowMinutes: 10,
            dndEnabled: true,
            dndPausedUntil: null,
            quietHours: null,
          },
        });

        // Attention alert is suppressed during Quiet Hours / DND (stays pending for later delivery).
        expect((yield* deliverOutbox(projectA, "Nightly summary")).res).toEqual({
          delivered: false,
          reason: "quiet_hours_suppressed",
        });
        expect(calls.filter((c) => c.kind === "postMessage")).toHaveLength(0);

        // P2-3: 25+ Quiet-Hours-deferred attention rows must not starve an urgent alert in reconcileNow().
        for (let i = 0; i < 25; i += 1) {
          yield* outbox.publish({
            projectId: projectA,
            level: "attention",
            title: `Q${i}`,
            body: "D",
            slackReplyEligible: true,
          });
        }
        const urgentAlert = yield* outbox.publish({
          projectId: projectA,
          level: "urgent",
          title: "Build broken on main",
          body: "CI failed on commit abc123.",
          slackReplyEligible: true,
        });
        yield* mirror.reconcileNow();
        const urgentPost = calls.find(
          (c) => c.kind === "postMessage" && c.text?.includes(urgentAlert.title),
        );
        expect(urgentPost).toBeDefined();
        expect(calls.filter((c) => c.kind === "postMessage")).toHaveLength(1);
        expect(urgentPost?.channel).toBe("C01ALPHA");
        expect(urgentPost?.threadTs).toBeUndefined();
        const urgentDelivered = { ts: urgentPost!.ts! };

        // Replying in-thread WITHOUT @mention routes straight back to projectA!
        const replyInHomeThread = yield* slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event_id: "EvHomeReply1",
          event: {
            type: "message",
            channel_type: "channel",
            user: "U01ALICE",
            channel: "C01ALPHA",
            ts: "1733660501.000100",
            thread_ts: urgentDelivered.ts,
            text: "please bisect and revert",
          },
        });
        expect(replyInHomeThread.outcome).toBe("enqueued");
        if (replyInHomeThread.outcome === "enqueued") {
          expect(replyInHomeThread.projectId).toBe(projectA);
        }

        // Lift Quiet Hours / DND -> flush + reconcileNow delivers the deferred attention alert!
        yield* config.updateExisting({
          projectId: projectA,
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 15,
            dedupeWindowMinutes: 10,
            dndEnabled: false,
            dndPausedUntil: null,
            quietHours: null,
          },
        });
        yield* outbox.flushPendingDigests(undefined, projectA);
        yield* mirror.reconcileNow();
        expect(
          calls.filter((c) => c.kind === "postMessage" && c.text?.includes("Nightly summary")),
        ).toHaveLength(1);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "home-alerts-quiet-hours", calls })));
    },
  );

  it.effect(
    "tracks Board tasks created during single-destination Slack runs in linked_task_ids_json for async follow-ups while preventing cross-channel leaks",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        // Pure helper caps linked_task_ids_json at MAX_LINKED_TASK_IDS (50).
        let ids: Array<string> = [];
        for (let i = 1; i <= 60; i += 1) {
          ids = appendLinkedTaskId(ids, `task-${i}`);
        }
        expect(ids).toHaveLength(MAX_LINKED_TASK_IDS);
        expect(ids[0]).toBe("task-11");
        expect(ids.at(-1)).toBe("task-60");

        // 1. Single-destination Slack run creates a Board task -> linked to that thread.
        const chanMsg = yield* acceptInboundSlackMessage({
          channel: "C01ALPHA",
          ts: "1733660600.000100",
          text: "<@U01BOT> alpha: implement feature X",
        });
        const run1 = RunId.make("run-slack-1");
        yield* db.sql`
          UPDATE hub_inbox_events
          SET status = 'completed', coordinator_run_id = ${run1}
          WHERE id = ${chanMsg.inboxEventId}
        `;
        const task1 = yield* board.createTask({ projectId: projectA, title: "Feature X" });
        yield* mirror.recordTaskCreatedDuringRun({
          projectId: projectA,
          runId: run1,
          taskId: task1.id,
        });

        // Later async run (new sourceRunId with ZERO Slack inbound events) notifies with relatedTaskId.
        const { res: delivered } = yield* deliverOutbox(projectA, "Feature X complete", {
          sourceRunId: RunId.make("run-async-worker-done"),
          relatedTaskId: task1.id,
        });
        expect(delivered).toMatchObject({
          delivered: true,
          channelId: "C01ALPHA",
          threadTs: "1733660600.000100",
        });

        // 2. Coalesced multi-destination run (DM + channel) must NOT link tasks OR leak to home_channel_id.
        yield* slack.updateHub({
          projectId: projectA,
          mirrorOutboxMode: "attention",
          homeChannelId: "C01ALPHA",
        });
        const dmMsg = yield* acceptDm("1733660601.000100", "alpha: secret dm");
        const chanMsg2 = yield* acceptPub("1733660602.000100", "<@U01BOT> alpha: ping");
        const coalescedRun = RunId.make("run-coalesced-multi");
        yield* db.sql`UPDATE hub_inbox_events SET status = 'completed', coordinator_run_id = ${coalescedRun} WHERE id IN (${dmMsg.inboxEventId}, ${chanMsg2.inboxEventId})`;
        const leakedTask = yield* board.createTask({
          projectId: projectA,
          title: "DM Secret Task",
        });
        yield* mirror.recordTaskCreatedDuringRun({
          projectId: projectA,
          runId: coalescedRun,
          taskId: leakedTask.id,
        });
        const refused = { delivered: false, reason: "multi_destination_refused" };
        const leakOut = yield* deliverOutbox(projectA, "Leak", {
          sourceRunId: RunId.make("run-async-2"),
          relatedTaskId: leakedTask.id,
        });
        expect(leakOut.res).toEqual(refused);
        const expOut = yield* deliverOutbox(projectA, "Explicit", {
          replyToInboxEventId: dmMsg.inboxEventId,
          relatedTaskId: leakedTask.id,
        });
        expect(expOut.res).toMatchObject({ delivered: true, channelId: "D01ALICE" });
        // Conflicting sourceRunId (public) vs relatedTaskId (DM) refuses instead of picking one.
        const dmOnly = yield* acceptDm("1733660603.000100");
        const dmRun = RunId.make("run-dm-only");
        yield* db.sql`UPDATE hub_inbox_events SET status = 'completed', coordinator_run_id = ${dmRun} WHERE id = ${dmOnly.inboxEventId}`;
        const dmTask = yield* board.createTask({ projectId: projectA, title: "DM Private Task" });
        yield* mirror.recordTaskCreatedDuringRun({
          projectId: projectA,
          runId: dmRun,
          taskId: dmTask.id,
        });
        const confOut = yield* deliverOutbox(projectA, "Conflict", {
          sourceRunId: run1,
          relatedTaskId: dmTask.id,
        });
        expect(confOut.res).toEqual(refused);

        // 3. P1-1: DM button answer alone routes back to DM; coalesced with public mention refuses.
        const dmCard = yield* deliverOutbox(projectA, "Approve?", {
          replyToInboxEventId: dmOnly.inboxEventId,
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
        });
        const dmTs = dmCard.res.delivered ? dmCard.res.ts : "";
        const btn = calls
          .find((c) => c.ts === dmTs)
          ?.blocks?.find((b): b is SlackActionsBlock => b.type === "actions")?.elements[0];
        if (btn === undefined || btn.value === undefined) throw new Error("missing button");
        expect(
          (yield* slack.handleInteractiveEnvelope(
            makeBlockActionEnvelope({
              channelId: "D01ALICE",
              messageTs: dmTs,
              actionId: btn.action_id,
              value: btn.value,
            }),
          )).outcome,
        ).toBe("answered");
        const [ansEvt] = yield* db.sql<{
          readonly id: string;
        }>`SELECT id FROM hub_inbox_events WHERE project_id = ${projectA} AND source_id = ${dmCard.m.id} LIMIT 1`;
        const dmDest = { delivered: true, channelId: "D01ALICE", threadTs: "1733660603.000100" };
        const runBtn = RunId.make("run-dm-btn");
        yield* db.sql`UPDATE hub_inbox_events SET status = 'completed', coordinator_run_id = ${runBtn} WHERE id = ${ansEvt!.id}`;
        expect((yield* deliverOutbox(projectA, "Solo", { sourceRunId: runBtn })).res).toMatchObject(
          dmDest,
        );
        const runMix = RunId.make("run-dm-mix");
        yield* db.sql`UPDATE hub_inbox_events SET status = 'completed', coordinator_run_id = ${runMix} WHERE id IN (${ansEvt!.id}, ${chanMsg2.inboxEventId})`;
        expect((yield* deliverOutbox(projectA, "Mixed", { sourceRunId: runMix })).res).toEqual(
          refused,
        );
        expect(
          (yield* deliverOutbox(projectA, "Explicit", { replyToInboxEventId: ansEvt!.id })).res,
        ).toMatchObject(dmDest);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "linked-tasks", calls })));
    },
  );

  it.effect(
    "includes Block Kit link button only for active hub_artifact_shares rows and never auto-publishes private or revoked artifacts",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        const inbound = yield* acceptInboundSlackMessage({
          channel: "C01ALPHA",
          ts: "1733660700.000100",
          text: "<@U01BOT> alpha: share report",
        });

        const sharedArt = yield* artifacts.publish({
          projectId: projectA,
          slug: "shared-report",
          title: "Release Report",
          kind: "markdown",
          content: "# Release Report",
        });
        const privateArt = yield* artifacts.publish({
          projectId: projectA,
          slug: "private-notes",
          title: "Private Notes",
          kind: "markdown",
          content: "# Private",
        });

        const now = "2026-12-08T15:00:00.000Z";
        yield* db.sql`
          INSERT INTO hub_artifact_shares (
            artifact_id, project_id, share_id, share_url, access_mode, default_role,
            grants_json, published_version, snapshot_seq, created_at, updated_at
          ) VALUES (
            ${sharedArt.artifact.id}, ${projectA}, 'share-1', 'https://app.b3hub.dev/s/tok-abc123',
            'link', 'viewer', '[]', 1, 1, ${now}, ${now}
          )
        `;

        // 1. Active share -> link button with unfurlLinks/unfurlMedia disabled.
        const msgShared = yield* outbox.publish({
          projectId: projectA,
          level: "attention",
          title: "Report ready",
          body: "Token Bearer secretToken123456 should be scrubbed.",
          replyToInboxEventId: inbound.inboxEventId,
          relatedArtifactId: sharedArt.artifact.id,
          slackReplyEligible: true,
        });
        const dShared = yield* mirror.deliverOutboxMessage(msgShared);
        expect(dShared.delivered).toBe(true);
        if (!dShared.delivered) return;
        const sharedPost = calls.find((c) => c.ts === dShared.ts);
        expect(sharedPost?.unfurlLinks).toBe(false);
        expect(sharedPost?.unfurlMedia).toBe(false);
        expect(JSON.stringify(sharedPost?.blocks)).not.toContain("secretToken123456");
        const linkBtn = sharedPost?.blocks
          ?.filter((b): b is SlackActionsBlock => b.type === "actions")
          .flatMap((b) => b.elements)
          .find((el) => el.action_id === SLACK_ARTIFACT_LINK_ACTION_ID);
        expect(linkBtn?.url).toBe("https://app.b3hub.dev/s/tok-abc123");

        // 2. Private unshared artifact -> NO link button and zero rows auto-created in hub_artifact_shares.
        const msgPrivate = yield* outbox.publish({
          projectId: projectA,
          level: "attention",
          title: "Private notes ready",
          body: "Stored locally.",
          replyToInboxEventId: inbound.inboxEventId,
          relatedArtifactId: privateArt.artifact.id,
          slackReplyEligible: true,
        });
        const dPrivate = yield* mirror.deliverOutboxMessage(msgPrivate);
        expect(dPrivate.delivered).toBe(true);
        if (!dPrivate.delivered) return;
        const privatePost = calls.find((c) => c.ts === dPrivate.ts);
        expect(privatePost?.blocks?.some((b) => b.type === "actions")).toBe(false);
        expect(JSON.stringify(privatePost?.blocks)).toContain("open in B3");
        const shareCount = yield* db.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM hub_artifact_shares WHERE artifact_id = ${privateArt.artifact.id}
        `;
        expect(Number(shareCount[0]?.count ?? 0)).toBe(0);

        // 3. Revoked share (deleted from hub_artifact_shares) -> NO public link button.
        yield* db.sql`
          DELETE FROM hub_artifact_shares WHERE artifact_id = ${sharedArt.artifact.id}
        `;
        const msgAfterRevoke = yield* outbox.publish({
          projectId: projectA,
          level: "attention",
          title: "Report updated after revoke",
          body: "Share was revoked.",
          replyToInboxEventId: inbound.inboxEventId,
          relatedArtifactId: sharedArt.artifact.id,
          slackReplyEligible: true,
        });
        const dRevoked = yield* mirror.deliverOutboxMessage(msgAfterRevoke);
        expect(dRevoked.delivered).toBe(true);
        if (!dRevoked.delivered) return;
        const revokedPost = calls.find((c) => c.ts === dRevoked.ts);
        expect(revokedPost?.blocks?.some((b) => b.type === "actions")).toBe(false);
        expect(JSON.stringify(revokedPost?.blocks)).not.toContain("tok-abc123");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "artifact-shares", calls })));
    },
  );

  it.effect(
    "recovery skips synced answered-then-dismissed cards, retires deleted cards, and retries transient errors",
    () => {
      const calls: Array<RecordedCall> = [];
      let transientFails = 1;
      let deletedTs = "";
      let transientTs = "";
      const errFor = (ts: string) =>
        ts === deletedTs
          ? new SlackClient.SlackClientError({
              operation: "chat.update",
              slackError: "message_not_found",
            })
          : ts === transientTs && transientFails-- > 0
            ? new SlackClient.SlackClientError({ operation: "chat.update", status: 500 })
            : null;
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;
        const pubIn = yield* acceptPub("1733660801.000100");
        const opts = [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ] as const;
        const postCard = (title: string) =>
          deliverOutbox(projectA, title, {
            replyToInboxEventId: pubIn.inboxEventId,
            options: opts,
          }).pipe(Effect.map(({ m, res }) => ({ m, ts: res.delivered ? res.ts : "" })));

        for (let i = 0; i < 25; i += 1) {
          const { m } = yield* postCard(`D${i}`);
          yield* outbox.answer({ projectId: projectA, messageId: m.id, optionId: "a" });
          yield* outbox.dismiss(projectA, m.id);
          yield* mirror.syncOutboxMessageState({ projectId: projectA, outboxId: m.id });
        }
        const [c26, cDel, cTmp] = [
          yield* postCard("C26"),
          yield* postCard("Del"),
          yield* postCard("Tmp"),
        ];
        deletedTs = cDel.ts;
        transientTs = cTmp.ts;
        for (const id of [c26.m.id, cDel.m.id, cTmp.m.id]) {
          yield* outbox.answer({ projectId: projectA, messageId: id, optionId: "b" });
        }
        const updateTs = () =>
          calls
            .filter((c) => c.kind === "chatUpdate")
            .map((c) => c.ts)
            .sort();
        calls.length = 0;
        yield* mirror.reconcileNow();
        expect(updateTs()).toEqual([c26.ts, deletedTs, transientTs].sort());
        calls.length = 0;
        yield* mirror.reconcileNow();
        expect(updateTs()).toEqual([transientTs]);
        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(
        Effect.provide(makeTestLayer({ suffix: "r1-recovery", calls, chatUpdateError: errFor })),
      );
    },
  );

  it.effect(
    "refuses cross-workspace relatedTaskId leaks after reconnecting to a different Slack workspace",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const { projectA } = yield* seedConnectedHub;

        // Task linked to a private DM in old workspace T_OLD_WS (preserved across workspace switch).
        const oldTask = yield* board.createTask({
          projectId: projectA,
          title: "Private task from old workspace",
        });
        yield* db.sql`
          INSERT INTO hub_slack_threads (
            team_id, channel_id, thread_ts, project_id, initiator_user_id, linked_task_ids_json, updated_at
          ) VALUES (
            'T_OLD_WS', 'D_OLD_DM', '1733660900.000100', ${projectA}, 'U01OLD', ${JSON.stringify([oldTask.id])},
            '2026-12-08T15:00:00.000Z'
          )
        `;

        // Active workspace (T01TEST) public channel mention run referencing oldTask -> conflict refused.
        const pubIn = yield* acceptPub("1733660901.000100");
        const runB = RunId.make("run-cross-ws-pub");
        yield* db.sql`UPDATE hub_inbox_events SET status = 'completed', coordinator_run_id = ${runB} WHERE id = ${pubIn.inboxEventId}`;
        expect(
          (yield* deliverOutbox(projectA, "Cross-ws conflict", {
            sourceRunId: runB,
            relatedTaskId: oldTask.id,
          })).res,
        ).toEqual({ delivered: false, reason: "multi_destination_refused" });

        // Async update for oldTask alone with active workspace home_channel configured -> team_mismatch, never falls through to home channel.
        yield* db.sql`UPDATE hub_slack_hubs SET home_channel_id = 'C01HOME', mirror_outbox_mode = 'attention' WHERE project_id = ${projectA}`;
        expect(
          (yield* deliverOutbox(projectA, "Old ws task done", { relatedTaskId: oldTask.id })).res,
        ).toEqual({ delivered: false, reason: "team_mismatch" });
        expect(calls.filter((c) => c.kind === "postMessage")).toHaveLength(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "cross-ws-task", calls })));
    },
  );

  it("converts Markdown links, headings, bold, and strike to Slack mrkdwn while preserving code and Slack tokens", () => {
    const input = [
      "## Summary",
      "### **Phase 1**: Check [PR #42](https://example.com/pr/42) and [[RFC] Plan](https://example.com/a__b__c)",
      "Brackets [a] and [b](https://example.com/b) with **bold**, __also bold__, ~~old~~, and foo__bar__baz.",
      "Preserve `<@U01>` `**raw**` <@U01ALICE> <#C01ENG|eng> <https://slack.example.com|Slack> <mailto:a@b.com>.",
      "```ts",
      "const x = '**not bold** [link](https://example.com)';",
      "# not a heading",
      "```",
    ].join("\n");

    expect(markdownToSlackMrkdwn(input)).toBe(
      [
        "*Summary*",
        "*Phase 1: Check <https://example.com/pr/42|PR #42> and <https://example.com/a__b__c|[RFC] Plan>*",
        "Brackets [a] and <https://example.com/b|b> with *bold*, *also bold*, ~old~, and foo__bar__baz.",
        "Preserve `<@U01>` `**raw**` <@U01ALICE> <#C01ENG|eng> <https://slack.example.com|Slack> <mailto:a@b.com>.",
        "```ts",
        "const x = '**not bold** [link](https://example.com)';",
        "# not a heading",
        "```",
      ].join("\n"),
    );
  });

  it("renders Outbox cards with Markdown→mrkdwn while keeping secret scrubbing authoritative", () => {
    const rendered = renderSlackOutboxCard({
      title: "Release **v2**",
      body: "## Notes\nSee [PR #9](https://example.com/9) — **done** ~~wip~~ `xoxb-1234567890-secretval`",
      cardState: { kind: "plain" },
    });
    const section = rendered.blocks[0] as SlackSectionBlock;
    expect(section.text.text).toContain("*Release v2*");
    expect(section.text.text).toContain("*Notes*");
    expect(section.text.text).toContain("<https://example.com/9|PR #9>");
    expect(section.text.text).toContain("*done* ~wip~");
    expect(section.text.text).not.toContain("xoxb-1234567890-secretval");
    expect(section.text.text).toContain("[redacted]");
  });

  it("preserves inline code asterisks in Outbox card titles while flattening outer bold", () => {
    const rendered = renderSlackOutboxCard({
      title: "Match `src/**/*.ts` and **bold** [PR **#7**](https://example.com/7)",
      body: "Done.",
      cardState: { kind: "plain" },
    });
    const section = rendered.blocks[0] as SlackSectionBlock;
    expect(section.text.text.split("\n")[0]).toBe(
      "*Match `src/**/*.ts` and bold <https://example.com/7|PR #7>*",
    );
  });

  it.effect(
    "routes cross-hub private-thread task updates back to originating thread instead of public home channel and fails closed if thread row is missing",
    () => {
      const calls: Array<RecordedCall> = [];
      return Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
        const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
        const { projectA } = yield* seedConnectedHub;

        const projectB = ProjectId.make("project-beta");
        yield* config.upsert({
          projectId: projectB,
          goal: "Beta",
          coordinatorThreadId: ThreadId.make("thread-coord-b"),
        });
        yield* slack.updateHub({
          projectId: projectB,
          enabled: true,
          handle: "beta",
          homeChannelId: "C01BETAPUB",
          mirrorOutboxMode: "attention",
        });

        // Private thread is bound to Hub A.
        const privateThreadTs = "1733669900.000100";
        yield* acceptInboundSlackMessage({
          channel: "G01PRIVATE",
          ts: privateThreadTs,
          text: "<@U01BOT> alpha: start private incident thread",
        });

        // Cross-hub mention invokes Hub B inside Hub A's private thread.
        const crossHub = yield* acceptInboundSlackMessage({
          channel: "G01PRIVATE",
          ts: "1733669900.000200",
          threadTs: privateThreadTs,
          text: "<@U01BOT> beta create private task for API fix",
        });
        expect(crossHub.projectId).toBe(projectB);

        const runB = RunId.make("run-cross-hub-b");
        yield* db.sql`
          UPDATE hub_inbox_events
          SET status = 'completed', coordinator_run_id = ${runB}
          WHERE id = ${crossHub.inboxEventId}
        `;
        const taskB = yield* board.createTask({ projectId: projectB, title: "Private API fix" });
        yield* mirror.recordTaskCreatedDuringRun({
          projectId: projectB,
          runId: runB,
          taskId: taskB.id,
        });

        // Later async Hub B update for taskB MUST route back to G01PRIVATE thread, NEVER C01BETAPUB.
        const { res: delivered } = yield* deliverOutbox(projectB, "Private API fix ready", {
          sourceRunId: RunId.make("run-async-beta-done"),
          relatedTaskId: taskB.id,
        });
        expect(delivered).toMatchObject({
          delivered: true,
          channelId: "G01PRIVATE",
          threadTs: privateThreadTs,
        });
        expect(calls.some((c) => c.channel === "C01BETAPUB")).toBe(false);

        // Pending cross-hub linked-task update recovers via reconcileNow() even in correlated_only mode.
        yield* slack.updateHub({
          projectId: projectB,
          enabled: true,
          handle: "beta",
          homeChannelId: null,
          mirrorOutboxMode: "correlated_only",
        });
        const pendingMsg = yield* outbox.publish({
          projectId: projectB,
          title: "Recovered cross-hub update",
          body: "Recovered after rate limit",
          level: "attention",
          relatedTaskId: taskB.id,
          sourceRunId: RunId.make("run-async-beta-retry"),
          slackReplyEligible: true,
        });
        const beforeReconcile = calls.length;
        yield* mirror.reconcileNow();
        expect(calls.slice(beforeReconcile)).toContainEqual(
          expect.objectContaining({
            kind: "postMessage",
            channel: "G01PRIVATE",
            threadTs: privateThreadTs,
          }),
        );
        const statusRows = yield* db.sql<{ readonly slack_delivery_status: string }>`
          SELECT slack_delivery_status FROM hub_outbox_messages WHERE id = ${pendingMsg.id}
        `;
        expect(statusRows[0]?.slack_delivery_status).toBe("sent");
        yield* slack.updateHub({
          projectId: projectB,
          enabled: true,
          handle: "beta",
          homeChannelId: "C01BETAPUB",
          mirrorOutboxMode: "attention",
        });

        // Fail-closed: if thread row is missing when linking a task, mark ambiguous instead of falling through to home channel.
        yield* db.sql`
          DELETE FROM hub_slack_threads
          WHERE team_id = 'T01TEAM' AND channel_id = 'G01PRIVATE' AND thread_ts = ${privateThreadTs}
        `;
        const orphanTask = yield* board.createTask({ projectId: projectB, title: "Orphan task" });
        yield* mirror.recordTaskCreatedDuringRun({
          projectId: projectB,
          runId: runB,
          taskId: orphanTask.id,
        });
        const { res: orphanDelivered } = yield* deliverOutbox(projectB, "Orphan task update", {
          sourceRunId: RunId.make("run-async-beta-orphan"),
          relatedTaskId: orphanTask.id,
        });
        expect(orphanDelivered).toEqual({
          delivered: false,
          reason: "multi_destination_refused",
        });
        expect(calls.some((c) => c.channel === "C01BETAPUB")).toBe(false);

        // Survives 90-day hub_slack_messages retention pruning without falling through to C01BETAPUB.
        yield* db.sql`
          INSERT INTO hub_slack_threads (
            team_id, channel_id, thread_ts, project_id, initiator_user_id, linked_task_ids_json, updated_at
          ) VALUES (
            'T01TEAM', 'G01PRIVATE', ${privateThreadTs}, ${projectA}, 'U01ALICE', ${JSON.stringify([taskB.id])}, '2026-12-08T00:00:00.000Z'
          )
        `;
        yield* db.sql`DELETE FROM hub_slack_messages`;
        const { res: afterPrune } = yield* deliverOutbox(projectB, "Post-retention urgent update", {
          sourceRunId: RunId.make("run-async-beta-post-prune"),
          relatedTaskId: taskB.id,
          level: "urgent",
        });
        expect(afterPrune).toMatchObject({
          delivered: true,
          channelId: "G01PRIVATE",
          threadTs: privateThreadTs,
        });
        expect(calls.some((c) => c.channel === "C01BETAPUB")).toBe(false);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestLayer({ suffix: "cross-hub-private-task", calls })));
    },
  );
});
