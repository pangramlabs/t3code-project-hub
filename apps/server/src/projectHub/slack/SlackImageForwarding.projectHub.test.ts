import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NodeOS from "node:os";

import { resolveAttachmentPath, resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectHubLayer from "../ProjectHubLayer.ts";
import * as ProjectHubRuntime from "../ProjectHubRuntime.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";
import {
  resolveSlackRoute,
  SLACK_APP_MANIFEST_YAML,
  validateInboundSlackEvent,
} from "./SlackRouting.ts";

// Minimal spec-valid 1x1 raster fixtures (PNG, JPEG, WebP, GIF89a).
const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ),
);
const JPEG_BYTES = Uint8Array.from(
  Buffer.from(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  ),
);
const WEBP_BYTES = Uint8Array.from(
  Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64"),
);
const GIF_BYTES = Uint8Array.from(
  Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
);
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
);
const HTML_BYTES = new TextEncoder().encode("<!doctype html><html><body>Sign in</body></html>");

const makeMockHttpResponse = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  status: number,
  body: ConstructorParameters<typeof Response>[0],
  headers?: Record<string, string>,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, {
      status,
      ...(headers !== undefined ? { headers } : {}),
    }),
  );

const makeMockHttpClient = (
  handler: (
    request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) => Layer.succeed(HttpClient.HttpClient, HttpClient.make(handler));

interface CapturedDownloadCall {
  readonly fileId: string;
  readonly channelId: string;
  readonly threadTs?: string | undefined;
}

interface CapturedWakeCall {
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<ChatImageAttachment> | undefined;
}

const makeFullSlackAndRuntimeLayer = (options: {
  readonly suffix: string;
  readonly downloadCalls: Array<CapturedDownloadCall>;
  readonly wakeCalls: Array<CapturedWakeCall>;
  readonly downloadHandler?: SlackClient.SlackClient["Service"]["downloadSlackImage"];
  readonly conversationsReplies?: SlackClient.SlackClient["Service"]["conversationsReplies"];
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-slack-img-e2e-${options.suffix}`);
      const serverConfigLayer = ServerConfig.ServerConfig.layerTest(rootDir, {
        prefix: "slack-img-e2e-",
      });
      const secretLayer = ServerSecretStore.layer.pipe(Layer.provideMerge(serverConfigLayer));
      const ownershipLayer = StateOwnership.layerCopiedFrom(null);
      const policyLayer = Layer.effect(
        ManagedPolicy.ManagedPolicy,
        ManagedPolicy.fromDocument("/etc/t3/policy.json", undefined).pipe(Effect.orDie),
      );

      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: (input) =>
          Effect.sync(() => {
            options.wakeCalls.push({
              prompt: input.prompt,
              attachments: input.attachments,
            });
            return { runId: RunId.make(`run-e2e-${options.wakeCalls.length}`) };
          }),
      });

      const hubLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(serverConfigLayer),
      );

      let postCounter = 0;
      const fakeSlackClient = Layer.succeed(
        SlackClient.SlackClient,
        SlackClient.SlackClient.of({
          authTest: () =>
            Effect.succeed({
              teamId: "T01TEAM",
              teamName: "Acme Workspace",
              botUserId: "U01BOT",
              botId: "B01BOT",
            }),
          botsInfo: (input) =>
            Effect.succeed({
              botId: input.botId,
              appId: "A01APP",
            }),
          conversationsHistory: () => Effect.succeed({ messages: [] }),
          conversationsReplies:
            options.conversationsReplies ?? (() => Effect.succeed({ messages: [] })),
          usersInfo: (input) =>
            Effect.succeed({
              id: input.user,
              displayName: input.user === "U01ADMIN" ? "Alice" : "Bob",
              teamId: "T01TEAM",
            }),
          openSocketConnection: () =>
            Effect.succeed({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
          chatPostMessage: (input) =>
            Effect.sync(() => {
              postCounter += 1;
              return { channel: input.channel, ts: `1733690000.000${postCounter}` };
            }),
          chatUpdate: (input) => Effect.succeed({ channel: input.channel, ts: input.ts }),
          addReaction: () => Effect.void,
          removeReaction: () => Effect.void,
          runSocketSession: () => Effect.never,
          downloadSlackImage: (input) => {
            options.downloadCalls.push({
              fileId: input.fileId,
              channelId: input.channelId,
              threadTs: input.threadTs,
            });
            if (options.downloadHandler !== undefined) {
              return options.downloadHandler(input);
            }
            return Effect.succeed({
              ok: true as const,
              image: { bytes: PNG_BYTES, mimeType: "image/png" },
            });
          },
        }),
      );

      const baseEnv = Layer.mergeAll(
        hubLayer,
        secretLayer,
        ownershipLayer,
        policyLayer,
        fakeSlackClient,
      );
      const mirrorLayer = SlackOutboundMirror.layer.pipe(Layer.provideMerge(baseEnv));
      return ProjectHubSlackService.layer.pipe(Layer.provideMerge(mirrorLayer));
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it("includes files:read in BYO Socket Mode manifest and validates file_share + captionless routing", () => {
  expect(SLACK_APP_MANIFEST_YAML).toContain("- files:read");

  const workspace = { teamId: "T01TEAM", appId: "A01APP", botUserId: "U01BOT" };

  const validFileShare = validateInboundSlackEvent(
    {
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event: {
        type: "message",
        subtype: "file_share",
        user: "U01ADMIN",
        channel: "C01ALPHA",
        channel_type: "channel",
        ts: "1733691000.000100",
        thread_ts: "1733691000.000001",
        text: "",
        files: [
          {
            id: "F01SCREEN1",
            name: "crash.png",
            mimetype: "image/png",
            filetype: "png",
            size: 1234,
            url_private_download: "https://files.slack.com/files-pri/T01/download/crash.png",
          },
        ],
      },
    },
    workspace,
  );
  expect(validFileShare.ok).toBe(true);
  if (validFileShare.ok) {
    expect(validFileShare.event.subtype).toBe("file_share");
    expect(validFileShare.event.files).toHaveLength(1);
    expect(validFileShare.event.files[0]).toMatchObject({
      id: "F01SCREEN1",
      name: "crash.png",
      mimetype: "image/png",
      size: 1234,
    });
  }

  for (const rejectedSubtype of [
    "bot_message",
    "message_changed",
    "message_deleted",
    "thread_broadcast",
  ]) {
    const res = validateInboundSlackEvent(
      {
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          subtype: rejectedSubtype,
          user: "U01ADMIN",
          channel: "C01ALPHA",
          ts: "1733691000.000200",
          text: "nope",
        },
      },
      workspace,
    );
    expect(res).toEqual({ ok: false, reason: "unsupported_subtype" });
  }

  const projectAlpha = ProjectId.make("project-alpha");
  const hubs = [
    {
      projectId: projectAlpha,
      projectTitle: "Alpha",
      handle: "alpha",
      homeChannelId: "C01ALPHA",
      aliasSubteamId: "S01ALPHA1",
    },
  ];

  // Captionless bound thread message routes when hasFiles=true, rejects empty when hasFiles=false.
  const boundWithFile = resolveSlackRoute({
    rawText: "",
    botUserId: "U01BOT",
    channelId: "C01ALPHA",
    isDm: false,
    boundProjectId: projectAlpha,
    enabledHubs: hubs,
    hasFiles: true,
  });
  expect(boundWithFile).toEqual({
    kind: "route",
    projectId: projectAlpha,
    handle: "alpha",
    body: "",
    matchedBy: "bound_thread",
  });

  const boundEmptyNoFile = resolveSlackRoute({
    rawText: "",
    botUserId: "U01BOT",
    channelId: "C01ALPHA",
    isDm: false,
    boundProjectId: projectAlpha,
    enabledHubs: hubs,
    hasFiles: false,
  });
  expect(boundEmptyNoFile.kind).toBe("empty_message");

  // Captionless DM routes to single enabled Hub when hasFiles=true.
  const dmWithFile = resolveSlackRoute({
    rawText: "",
    botUserId: "U01BOT",
    channelId: "D01DM0001",
    isDm: true,
    boundProjectId: null,
    enabledHubs: hubs,
    hasFiles: true,
  });
  expect(dmWithFile).toEqual({
    kind: "route",
    projectId: projectAlpha,
    handle: "alpha",
    body: "",
    matchedBy: "single_dm_hub",
  });
});

it.effect("SlackClient.downloadSlackImage enforces Relay and Socket Mode security guards", () =>
  Effect.gen(function* () {
    const requests: Array<{
      readonly url: string;
      readonly authHeader: string | undefined;
      readonly bodyText?: string | undefined;
    }> = [];

    const httpLayer = makeMockHttpClient((req) =>
      Effect.sync(() => {
        const bodyText =
          req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : undefined;
        requests.push({
          url: req.url,
          authHeader: req.headers.authorization,
          bodyText,
        });

        // Relay mode endpoints
        if (req.url === "https://relay.b3hub.dev/v1/server/slack/files/download") {
          const parsed = JSON.parse(bodyText ?? "{}") as { fileId?: string; threadTs?: string };
          if (parsed.fileId === "F01RELAYOK") {
            return makeMockHttpResponse(req, 200, PNG_BYTES, { "content-type": "image/png" });
          }
          if (parsed.fileId === "F01RELAYSPOOF") {
            return makeMockHttpResponse(req, 200, SVG_BYTES, { "content-type": "image/png" });
          }
          if (parsed.fileId === "F01RELAYNOSCOPE") {
            return makeMockHttpResponse(
              req,
              403,
              JSON.stringify({ code: "slack_forbidden", reason: "missing_scope: files:read" }),
              { "content-type": "application/json" },
            );
          }
          if (parsed.fileId === "F01RELAYREAUTH") {
            return makeMockHttpResponse(
              req,
              401,
              JSON.stringify({ code: "slack_reauth_required", reason: "token_revoked" }),
              { "content-type": "application/json" },
            );
          }
          return makeMockHttpResponse(req, 404, JSON.stringify({ code: "slack_not_found" }), {
            "content-type": "application/json",
          });
        }

        // Socket Mode files.info
        if (req.url.startsWith("https://slack.com/api/files.info?")) {
          const fileId = new URL(req.url).searchParams.get("file");
          const validChannelShares = {
            public: {
              C01ALPHA: [
                { ts: "1733691000.000100", thread_ts: "1733691000.000001", team_id: "T01TEAM" },
              ],
            },
          };
          if (fileId === "F01SOCKOK") {
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify({
                ok: true,
                file: {
                  id: "F01SOCKOK",
                  mimetype: "image/jpeg",
                  size: JPEG_BYTES.byteLength,
                  user_team: "T01TEAM",
                  shares: validChannelShares,
                  url_private_download: "https://files.slack.com/files-pri/T01/download/photo.jpg",
                },
              }),
              { "content-type": "application/json" },
            );
          }
          if (fileId === "F01SOCKBADHOST") {
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify({
                ok: true,
                file: {
                  id: "F01SOCKBADHOST",
                  mimetype: "image/png",
                  size: 100,
                  shares: validChannelShares,
                  url_private_download: "https://evil.example.com/secret.png",
                },
              }),
              { "content-type": "application/json" },
            );
          }
          if (fileId === "F01SOCKBADREDIR") {
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify({
                ok: true,
                file: {
                  id: "F01SOCKBADREDIR",
                  mimetype: "image/png",
                  size: 100,
                  shares: validChannelShares,
                  url_private_download:
                    "https://files.slack.com/files-pri/T01/download/badredir.png",
                },
              }),
              { "content-type": "application/json" },
            );
          }
          if (fileId === "F01SOCKBIG") {
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify({
                ok: true,
                file: {
                  id: "F01SOCKBIG",
                  mimetype: "image/png",
                  size: RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES + 1,
                  shares: validChannelShares,
                  url_private_download: "https://files.slack.com/files-pri/T01/download/big.png",
                },
              }),
              { "content-type": "application/json" },
            );
          }
          if (fileId === "F01SOCKHTML") {
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify({
                ok: true,
                file: {
                  id: "F01SOCKHTML",
                  mimetype: "image/png",
                  size: HTML_BYTES.byteLength,
                  shares: validChannelShares,
                  url_private_download: "https://files.slack.com/files-pri/T01/download/login.png",
                },
              }),
              { "content-type": "application/json" },
            );
          }
          if (fileId === "F01SOCKNOSCOPE") {
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify({ ok: false, error: "missing_scope" }),
              { "content-type": "application/json" },
            );
          }
        }

        // Socket Mode download & redirect
        if (req.url === "https://files.slack.com/files-pri/T01/download/photo.jpg") {
          return makeMockHttpResponse(req, 302, null, {
            location: "https://files-origin.slack-edge.com/signed/photo.jpg?sig=1",
          });
        }
        if (req.url === "https://files-origin.slack-edge.com/signed/photo.jpg?sig=1") {
          return makeMockHttpResponse(req, 200, JPEG_BYTES, { "content-type": "image/jpeg" });
        }
        if (req.url === "https://files.slack.com/files-pri/T01/download/badredir.png") {
          return makeMockHttpResponse(req, 302, null, {
            location: "https://attacker.example.com/steal.png",
          });
        }
        if (req.url === "https://files.slack.com/files-pri/T01/download/login.png") {
          return makeMockHttpResponse(req, 200, HTML_BYTES, { "content-type": "text/html" });
        }

        return makeMockHttpResponse(req, 404, "not found");
      }),
    );

    const client = yield* SlackClient.makeSlackClient().pipe(Effect.provide(httpLayer));
    const download = client.downloadSlackImage!;

    // 1. Relay mode success + passes threadTs
    const relayAuth = {
      mode: "relay" as const,
      relayBaseUrl: "https://relay.b3hub.dev",
      environmentCredential: "env-cred-1",
    };
    const relayOk = yield* download({
      botToken: relayAuth,
      fileId: "F01RELAYOK",
      channelId: "C01ALPHA",
      threadTs: "1733691000.000001",
    });
    expect(relayOk).toEqual({
      ok: true,
      image: { bytes: PNG_BYTES, mimeType: "image/png" },
    });
    expect(JSON.parse(requests[0]!.bodyText!)).toEqual({
      fileId: "F01RELAYOK",
      channelId: "C01ALPHA",
      threadTs: "1733691000.000001",
    });

    // 2. Relay spoofed SVG bytes rejected by magic bytes
    const relaySpoof = yield* download({
      botToken: relayAuth,
      fileId: "F01RELAYSPOOF",
      channelId: "C01ALPHA",
      threadTs: "1733691000.000001",
    });
    expect(relaySpoof).toMatchObject({ ok: false, reason: "invalid_image" });

    // 3. Relay missing_scope & reauth_required
    const relayNoScope = yield* download({
      botToken: relayAuth,
      fileId: "F01RELAYNOSCOPE",
      channelId: "C01ALPHA",
      threadTs: "1733691000.000001",
    });
    expect(relayNoScope).toEqual({ ok: false, reason: "missing_scope" });

    const relayReauthExit = yield* Effect.exit(
      download({
        botToken: relayAuth,
        fileId: "F01RELAYREAUTH",
        channelId: "C01ALPHA",
        threadTs: "1733691000.000001",
      }),
    );
    expect(Exit.isFailure(relayReauthExit)).toBe(true);

    // 4. Socket Mode follows 1 Slack-owned redirect and STRIPS Authorization header on the redirect hop
    const socketAuth = { mode: "socket_mode" as const, botToken: "xoxb-secret-token" };
    const sockOk = yield* download({
      botToken: socketAuth,
      fileId: "F01SOCKOK",
      channelId: "C01ALPHA",
      threadTs: "1733691000.000001",
      teamId: "T01TEAM",
    });
    expect(sockOk).toEqual({
      ok: true,
      image: { bytes: JPEG_BYTES, mimeType: "image/jpeg" },
    });
    const initialDownloadReq = requests.find(
      (r) => r.url === "https://files.slack.com/files-pri/T01/download/photo.jpg",
    );
    const redirectDownloadReq = requests.find(
      (r) => r.url === "https://files-origin.slack-edge.com/signed/photo.jpg?sig=1",
    );
    expect(initialDownloadReq?.authHeader).toBe("Bearer xoxb-secret-token");
    expect(redirectDownloadReq?.authHeader).toBeUndefined();

    // 5. Socket Mode fail-closed guards
    expect(
      yield* download({
        botToken: socketAuth,
        fileId: "F01SOCKBADHOST",
        channelId: "C01ALPHA",
        threadTs: "1733691000.000001",
        teamId: "T01TEAM",
      }),
    ).toEqual({ ok: false, reason: "forbidden", detail: "disallowed_download_host" });
    expect(
      yield* download({
        botToken: socketAuth,
        fileId: "F01SOCKBADREDIR",
        channelId: "C01ALPHA",
        threadTs: "1733691000.000001",
        teamId: "T01TEAM",
      }),
    ).toEqual({ ok: false, reason: "forbidden", detail: "disallowed_redirect_host" });
    expect(
      yield* download({
        botToken: socketAuth,
        fileId: "F01SOCKBIG",
        channelId: "C01ALPHA",
        threadTs: "1733691000.000001",
        teamId: "T01TEAM",
      }),
    ).toMatchObject({ ok: false, reason: "too_large" });
    expect(
      yield* download({
        botToken: socketAuth,
        fileId: "F01SOCKHTML",
        channelId: "C01ALPHA",
        threadTs: "1733691000.000001",
        teamId: "T01TEAM",
      }),
    ).toMatchObject({ ok: false, reason: "invalid_image" });
    expect(
      yield* download({
        botToken: socketAuth,
        fileId: "F01SOCKNOSCOPE",
        channelId: "C01ALPHA",
        threadTs: "1733691000.000001",
        teamId: "T01TEAM",
      }),
    ).toEqual({ ok: false, reason: "missing_scope" });
  }),
);

it.effect(
  "SlackClient.downloadSlackImage enforces fail-closed Socket Mode channel, thread, team, and DM share membership",
  () =>
    Effect.gen(function* () {
      const byteDownloads: Array<string> = [];
      const filesById: Record<string, Record<string, unknown>> = {
        F01NOSHARES: {
          id: "F01NOSHARES",
          mimetype: "image/png",
          size: PNG_BYTES.byteLength,
          url_private_download: "https://files.slack.com/files-pri/T01/download/noshares.png",
        },
        F01WRONGCHAN: {
          id: "F01WRONGCHAN",
          mimetype: "image/png",
          size: PNG_BYTES.byteLength,
          shares: {
            public: {
              C99OTHER: [{ ts: "1733691000.000001", team_id: "T01TEAM" }],
            },
          },
          url_private_download: "https://files.slack.com/files-pri/T01/download/wrongchan.png",
        },
        F01WRONGTHREAD: {
          id: "F01WRONGTHREAD",
          mimetype: "image/png",
          size: PNG_BYTES.byteLength,
          shares: {
            public: {
              C01ALPHA: [
                {
                  ts: "1733691000.000999",
                  thread_ts: "1733691000.000888",
                  team_id: "T01TEAM",
                },
              ],
            },
          },
          url_private_download: "https://files.slack.com/files-pri/T01/download/wrongthread.png",
        },
        F01FOREIGNTEAM: {
          id: "F01FOREIGNTEAM",
          mimetype: "image/png",
          size: PNG_BYTES.byteLength,
          shares: {
            public: {
              C01ALPHA: [{ ts: "1733691000.000001", team_id: "T99FOREIGN" }],
            },
          },
          url_private_download: "https://files.slack.com/files-pri/T01/download/foreignteam.png",
        },
        F01DMIMS: {
          id: "F01DMIMS",
          mimetype: "image/webp",
          size: WEBP_BYTES.byteLength,
          ims: ["D01DM0001"],
          url_private_download: "https://files.slack.com/files-pri/T01/download/dm-ims.webp",
        },
        F01DMPRIVATE: {
          id: "F01DMPRIVATE",
          mimetype: "image/gif",
          size: GIF_BYTES.byteLength,
          shares: {
            private: {
              D01DM0001: [{ ts: "1733691000.000050", team_id: "T01TEAM" }],
            },
          },
          url_private_download: "https://files.slack.com/files-pri/T01/download/dm-private.gif",
        },
        F01DMFOREIGN: {
          id: "F01DMFOREIGN",
          mimetype: "image/png",
          size: PNG_BYTES.byteLength,
          ims: ["D01DM0001"],
          shares: {
            private: {
              D01DM0001: [{ ts: "1733691000.000050", team_id: "T99FOREIGN" }],
            },
          },
          url_private_download: "https://files.slack.com/files-pri/T01/download/dm-foreign.png",
        },
      };

      const httpLayer = makeMockHttpClient((req) =>
        Effect.sync(() => {
          if (req.url.startsWith("https://slack.com/api/files.info?")) {
            const fileId = new URL(req.url).searchParams.get("file") ?? "";
            const file = filesById[fileId];
            return makeMockHttpResponse(
              req,
              200,
              JSON.stringify(file ? { ok: true, file } : { ok: false, error: "file_not_found" }),
              { "content-type": "application/json" },
            );
          }
          byteDownloads.push(req.url);
          if (req.url.endsWith("/dm-ims.webp")) {
            return makeMockHttpResponse(req, 200, WEBP_BYTES, { "content-type": "image/webp" });
          }
          if (req.url.endsWith("/dm-private.gif")) {
            return makeMockHttpResponse(req, 200, GIF_BYTES, { "content-type": "image/gif" });
          }
          return makeMockHttpResponse(req, 200, PNG_BYTES, { "content-type": "image/png" });
        }),
      );

      const client = yield* SlackClient.makeSlackClient().pipe(Effect.provide(httpLayer));
      const download = client.downloadSlackImage!;
      const socketAuth = { mode: "socket_mode" as const, botToken: "xoxb-secret-token" };

      // Missing file.shares on non-DM channel -> forbidden before byte download
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01NOSHARES",
          channelId: "C01ALPHA",
          threadTs: "1733691000.000001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });

      // Non-DM channel without threadTs (channel-only fallback attempt) -> fail closed
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01WRONGTHREAD",
          channelId: "C01ALPHA",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });

      // Mismatched channel in file.shares -> forbidden
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01WRONGCHAN",
          channelId: "C01ALPHA",
          threadTs: "1733691000.000001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });

      // Mismatched thread_ts in file.shares -> forbidden
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01WRONGTHREAD",
          channelId: "C01ALPHA",
          threadTs: "1733691000.000001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });

      // Foreign-team share -> forbidden
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01FOREIGNTEAM",
          channelId: "C01ALPHA",
          threadTs: "1733691000.000001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });

      // DM without membership or with foreign-team-only share -> forbidden
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01NOSHARES",
          channelId: "D01DM0001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01DMFOREIGN",
          channelId: "D01DM0001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: false, reason: "forbidden", detail: "file_not_shared_in_target" });

      // None of the rejected cases above should have requested image bytes!
      expect(byteDownloads).toEqual([]);

      // DM verified via file.ims -> succeeds (WebP)
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01DMIMS",
          channelId: "D01DM0001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: true, image: { bytes: WEBP_BYTES, mimeType: "image/webp" } });

      // DM verified via file.shares.private -> succeeds (GIF)
      expect(
        yield* download({
          botToken: socketAuth,
          fileId: "F01DMPRIVATE",
          channelId: "D01DM0001",
          teamId: "T01TEAM",
        }),
      ).toEqual({ ok: true, image: { bytes: GIF_BYTES, mimeType: "image/gif" } });
    }),
);

it.effect(
  "forwards captioned and captionless file_share images through AttachmentStore into Coordinator turns and handles missing files gracefully",
  () => {
    const downloadCalls: Array<CapturedDownloadCall> = [];
    const wakeCalls: Array<CapturedWakeCall> = [];
    return Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const db = yield* ProjectHubDb.ProjectHubDb;

      const projectAlpha = ProjectId.make("project-alpha");
      yield* config.upsert({
        projectId: projectAlpha,
        goal: "Alpha",
        coordinatorThreadId: ThreadId.make("thread-coord-alpha"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: projectAlpha,
        enabled: true,
        handle: "alpha",
        homeChannelId: "C01ALPHA",
      });
      yield* slack.updateUsers({
        action: "add",
        userId: "U01ADMIN",
        displayName: "Alice",
      });

      // Unbound channel file_share without explicit mention must still be ignored.
      const unboundFileShare = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "C01ALPHA",
          channel_type: "channel",
          ts: "1733691000.000010",
          text: "",
          files: [{ id: "F01UNBOUND", name: "ignore.png", mimetype: "image/png", size: 16 }],
        },
      });
      expect(unboundFileShare).toEqual({ outcome: "ignored_unbound_channel_message" });
      expect(downloadCalls).toHaveLength(0);

      // Captioned file_share mention in channel binds thread and downloads image into AttachmentStore.
      const rootTs = "1733691000.000100";
      const captioned = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "C01ALPHA",
          channel_type: "channel",
          ts: rootTs,
          text: "<@U01BOT> look at this UI bug",
          files: [
            {
              id: "F01CAPT001",
              name: "bug-screen.png",
              mimetype: "image/png",
              size: PNG_BYTES.byteLength,
            },
          ],
        },
      });
      expect(captioned.outcome).toBe("enqueued");
      expect(downloadCalls).toEqual([
        { fileId: "F01CAPT001", channelId: "C01ALPHA", threadTs: rootTs },
      ]);

      // Drain inbox -> Coordinator receives ChatImageAttachment and filename in prompt.
      yield* runtime.drainProjectNow(projectAlpha);
      expect(wakeCalls).toHaveLength(1);
      expect(wakeCalls[0]!.attachments).toHaveLength(1);
      const firstAttachment = wakeCalls[0]!.attachments![0]!;
      expect(firstAttachment).toMatchObject({
        type: "image",
        name: "bug-screen.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES.byteLength,
      });
      expect(wakeCalls[0]!.prompt).toContain("Attached image (1): bug-screen.png");
      const persistedPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment: firstAttachment,
      });
      expect(persistedPath).not.toBeNull();
      expect(yield* fs.exists(persistedPath!)).toBe(true);

      // Captionless follow-up file_share in bound thread routes and forwards image!
      const boundFollowUp = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "C01ALPHA",
          channel_type: "channel",
          ts: "1733691000.000200",
          thread_ts: rootTs,
          text: "",
          files: [
            {
              id: "F01BOUND02",
              name: "second-angle.png",
              mimetype: "image/png",
              size: PNG_BYTES.byteLength,
            },
          ],
        },
      });
      expect(boundFollowUp.outcome).toBe("enqueued");

      // Captionless DM file_share omits threadTs on download and forwards cleanly.
      const dmFollowUp = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "D01DM0001",
          channel_type: "im",
          ts: "1733691000.000300",
          text: "",
          files: [
            {
              id: "F01DMIMG03",
              name: "dm-shot.png",
              mimetype: "image/png",
              size: PNG_BYTES.byteLength,
            },
          ],
        },
      });
      expect(dmFollowUp.outcome).toBe("enqueued");
      expect(downloadCalls.at(-1)).toEqual({
        fileId: "F01DMIMG03",
        channelId: "D01DM0001",
        threadTs: undefined,
      });

      // Delete one of the persisted files on disk before draining to prove Runtime skips missing files cleanly.
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const pending = yield* inbox.listRecent(projectAlpha);
      const dmEvent = pending.find((e) => e.sourceId === "slack:D01DM0001:1733691000.000300");
      const dmAtt = (dmEvent?.payload as { attachments?: ReadonlyArray<ChatImageAttachment> })
        ?.attachments?.[0];
      expect(dmAtt).toBeDefined();
      const dmAttPath = resolveAttachmentPathById({
        attachmentsDir: serverConfig.attachmentsDir,
        attachmentId: dmAtt!.id,
      });
      expect(dmAttPath).not.toBeNull();
      yield* fs.remove(dmAttPath!, { force: true });

      yield* runtime.drainProjectNow(projectAlpha);
      expect(wakeCalls).toHaveLength(2);
      expect(wakeCalls[1]!.attachments?.map((a) => a.name)).toEqual(["second-angle.png"]);
      expect(wakeCalls[1]!.prompt).toContain(
        "Skipped unavailable Slack image attachment(s) no longer on disk: dm-shot.png",
      );

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeFullSlackAndRuntimeLayer({
          suffix: "caption-and-missing-disk",
          downloadCalls,
          wakeCalls,
        }),
      ),
    );
  },
);

it.effect(
  "forwards earlier thread screenshots prioritized after triggering image, deduplicated by fileId, and capped at 8",
  () => {
    const downloadCalls: Array<CapturedDownloadCall> = [];
    const wakeCalls: Array<CapturedWakeCall> = [];
    const threadRootTs = "1733692000.000001";
    const triggerTs = "1733692000.000999";

    return Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const fs = yield* FileSystem.FileSystem;
      const db = yield* ProjectHubDb.ProjectHubDb;

      const projectAlpha = ProjectId.make("project-alpha");
      yield* config.upsert({
        projectId: projectAlpha,
        goal: "Alpha",
        coordinatorThreadId: ThreadId.make("thread-coord-alpha"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: projectAlpha,
        enabled: true,
        handle: "alpha",
        homeChannelId: "C01ALPHA",
      });
      yield* slack.updateUsers({
        action: "add",
        userId: "U01ADMIN",
        displayName: "Alice",
      });

      const res = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "C01ALPHA",
          channel_type: "channel",
          ts: triggerTs,
          thread_ts: threadRootTs,
          text: "<@U01BOT> please investigate all these screenshots",
          files: [
            {
              id: "F01TRIG001",
              name: "trigger.png",
              mimetype: "image/png",
              size: PNG_BYTES.byteLength,
            },
          ],
        },
      });
      expect(res.outcome).toBe("enqueued");

      // Should download trigger image FIRST, then newest 7 earlier thread images (deduplicating F01TRIG001),
      // skipping oldest 2 images beyond the 8-image cap. Every call passes threadTs = threadRootTs.
      expect(downloadCalls).toHaveLength(8);
      expect(downloadCalls.map((c) => c.fileId)).toEqual([
        "F01TRIG001",
        "F01OLD0009",
        "F01OLD0008",
        "F01OLD0007",
        "F01OLD0006",
        "F01OLD0005",
        "F01OLD0004",
        "F01OLD0003",
      ]);
      expect(downloadCalls.every((c) => c.threadTs === threadRootTs)).toBe(true);

      yield* runtime.drainProjectNow(projectAlpha);
      expect(wakeCalls).toHaveLength(1);
      expect(wakeCalls[0]!.attachments?.map((a) => a.name)).toEqual([
        "trigger.png",
        "old-9.png",
        "old-8.png",
        "old-7.png",
        "old-6.png",
        "old-5.png",
        "old-4.png",
        "old-3.png",
      ]);
      // Captionless earlier screenshot appears in recentContext with [Attached image: ...] and raw private URLs are stripped.
      expect(wakeCalls[0]!.prompt).toContain("[Attached image: old-9.png]");
      expect(wakeCalls[0]!.prompt).toContain(
        "[Attachment skipped: old-2.png (max 8 images per message)]",
      );
      expect(wakeCalls[0]!.prompt).not.toContain("files.slack.com");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeFullSlackAndRuntimeLayer({
          suffix: "thread-context-screenshots",
          downloadCalls,
          wakeCalls,
          conversationsReplies: () =>
            Effect.succeed({
              messages: [
                // Oldest 2 images should be skipped due to 8-image cap
                {
                  ts: threadRootTs,
                  user: "U02BOB",
                  botId: null,
                  username: null,
                  text: "Started seeing errors",
                  team: "T01TEAM",
                  userTeam: null,
                  sourceTeam: null,
                  subtype: "file_share",
                  attachments: [],
                  files: [
                    {
                      id: "F01OLD0001",
                      name: "old-1.png",
                      mimetype: "image/png",
                      filetype: "png",
                      size: 16,
                      mode: null,
                      urlPrivateDownload: "https://files.slack.com/files-pri/T01/old-1.png",
                      urlPrivate: null,
                    },
                    {
                      id: "F01OLD0002",
                      name: "old-2.png",
                      mimetype: "image/png",
                      filetype: "png",
                      size: 16,
                      mode: null,
                      urlPrivateDownload: "https://files.slack.com/files-pri/T01/old-2.png",
                      urlPrivate: null,
                    },
                  ],
                },
                // Middle messages + duplicate of F01TRIG001
                ...([3, 4, 5, 6, 7, 8] as const).map((n) => ({
                  ts: `1733692000.00000${n}`,
                  user: "U02BOB",
                  botId: null,
                  username: null,
                  text: `step ${n}`,
                  team: "T01TEAM",
                  userTeam: null,
                  sourceTeam: null,
                  subtype: "file_share",
                  attachments: [],
                  files: [
                    {
                      id: `F01OLD000${n}`,
                      name: `old-${n}.png`,
                      mimetype: "image/png",
                      filetype: "png",
                      size: 16,
                      mode: null,
                      urlPrivateDownload: `https://files.slack.com/files-pri/T01/old-${n}.png`,
                      urlPrivate: null,
                    },
                  ],
                })),
                // Newest earlier message: captionless screenshot + duplicate of trigger fileId
                {
                  ts: "1733692000.000009",
                  user: "U02BOB",
                  botId: null,
                  username: null,
                  text: "",
                  team: "T01TEAM",
                  userTeam: null,
                  sourceTeam: null,
                  subtype: "file_share",
                  attachments: [],
                  files: [
                    {
                      id: "F01TRIG001",
                      name: "duplicate-trigger.png",
                      mimetype: "image/png",
                      filetype: "png",
                      size: 16,
                      mode: null,
                      urlPrivateDownload: "https://files.slack.com/files-pri/T01/dup.png",
                      urlPrivate: null,
                    },
                    {
                      id: "F01OLD0009",
                      name: "old-9.png",
                      mimetype: "image/png",
                      filetype: "png",
                      size: 16,
                      mode: null,
                      urlPrivateDownload: "https://files.slack.com/files-pri/T01/old-9.png",
                      urlPrivate: null,
                    },
                  ],
                },
              ],
            }),
        }),
      ),
    );
  },
);

it.effect(
  "degrades gracefully on missing files:read, oversized images, non-image files, SVG/spoofed bytes, and download timeouts",
  () => {
    const downloadCalls: Array<CapturedDownloadCall> = [];
    const wakeCalls: Array<CapturedWakeCall> = [];
    const slowStarted = Deferred.makeUnsafe<void>();

    return Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const fs = yield* FileSystem.FileSystem;
      const db = yield* ProjectHubDb.ProjectHubDb;

      const projectAlpha = ProjectId.make("project-alpha");
      yield* config.upsert({
        projectId: projectAlpha,
        goal: "Alpha",
        coordinatorThreadId: ThreadId.make("thread-coord-alpha"),
      });
      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      yield* slack.updateHub({
        projectId: projectAlpha,
        enabled: true,
        handle: "alpha",
        homeChannelId: "C01ALPHA",
      });
      yield* slack.updateUsers({
        action: "add",
        userId: "U01ADMIN",
        displayName: "Alice",
      });

      // Case 1: Mixed bad files (PDF, SVG, >10 MiB, spoofed bytes, timeout) -> message still delivered with skip notes.
      const mixedFiber = yield* Effect.forkChild(
        slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event: {
            type: "app_mention",
            subtype: "file_share",
            user: "U01ADMIN",
            channel: "C01ALPHA",
            channel_type: "channel",
            ts: "1733693000.000100",
            text: "<@U01BOT> check these attachments",
            files: [
              { id: "F01PDF0001", name: "spec.pdf", mimetype: "application/pdf", size: 2048 },
              { id: "F01SVG0001", name: "icon.svg", mimetype: "image/svg+xml", size: 512 },
              {
                id: "F01BIG0001",
                name: "huge.png",
                mimetype: "image/png",
                size: RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES + 100,
              },
              { id: "F01SPOOF01", name: "spoofed.png", mimetype: "image/png", size: 128 },
              { id: "F01SLOW001", name: "slow.png", mimetype: "image/png", size: 128 },
            ],
          },
        }),
      );
      yield* Deferred.await(slowStarted);
      yield* TestClock.adjust(Duration.seconds(11));
      const mixedRes = yield* Fiber.join(mixedFiber);
      expect(mixedRes.outcome).toBe("enqueued");

      const pending1 = yield* inbox.listRecent(projectAlpha);
      const mixedText = String((pending1[0]?.payload as { text?: string })?.text ?? "");
      expect(mixedText).toContain("check these attachments");
      expect(mixedText).toContain(
        "[Attachment skipped: spec.pdf (unsupported file type: application/pdf)]",
      );
      expect(mixedText).toContain("[Attachment skipped: icon.svg (SVG images are not supported)]");
      expect(mixedText).toContain("[Attachment skipped: huge.png (exceeds 10 MiB limit)]");
      expect(mixedText).toContain("[Attachment skipped: spoofed.png (invalid image content)]");
      expect(mixedText).toContain("[Attachment skipped: slow.png (download timed out)]");

      // Case 2: Socket Mode missing_scope -> single concise files:read note, message still delivered.
      const missingScopeRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "C01ALPHA",
          channel_type: "channel",
          ts: "1733693000.000200",
          text: "<@U01BOT> two images without scope",
          files: [
            { id: "F01NOSCOPE1", name: "one.png", mimetype: "image/png", size: 16 },
            { id: "F01NOSCOPE2", name: "two.png", mimetype: "image/png", size: 16 },
          ],
        },
      });
      expect(missingScopeRes.outcome).toBe("enqueued");
      const pending2 = yield* inbox.listRecent(projectAlpha);
      const noScopeEvent = pending2.find((e) => e.sourceId === "slack:C01ALPHA:1733693000.000200");
      const noScopeText = String((noScopeEvent?.payload as { text?: string })?.text ?? "");
      expect(noScopeText).toContain(
        "[Attachment skipped: grant Slack files:read permission to forward images]",
      );
      expect(noScopeText.split("grant Slack files:read permission").length - 1).toBe(1);

      // Case 3: Relay mode workspace lacking files:read in granted_scopes_json -> zero download calls & needsScopeUpgrade=true.
      const callsBeforeRelay = downloadCalls.length;
      yield* db.sql`
        UPDATE hub_slack_workspace
        SET transport_mode = 'relay',
            granted_scopes_json = '["app_mentions:read","chat:write","im:history","reactions:write","channels:history","groups:history","users:read","usergroups:read","chat:write.customize","channels:read","groups:read"]'
        WHERE team_id = 'T01TEAM'
      `;
      const status = yield* slack.getStatus();
      expect(status.needsScopeUpgrade).toBe(true);

      const relayNoScopeRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          subtype: "file_share",
          user: "U01ADMIN",
          channel: "C01ALPHA",
          channel_type: "channel",
          ts: "1733693000.000300",
          text: "<@U01BOT> relay without files:read",
          files: [{ id: "F01RELAYNO1", name: "shot.png", mimetype: "image/png", size: 16 }],
        },
      });
      expect(relayNoScopeRes.outcome).toBe("enqueued");
      expect(downloadCalls.length).toBe(callsBeforeRelay);
      const pending3 = yield* inbox.listRecent(projectAlpha);
      const relayNoScopeEvent = pending3.find(
        (e) => e.sourceId === "slack:C01ALPHA:1733693000.000300",
      );
      expect(String((relayNoScopeEvent?.payload as { text?: string })?.text ?? "")).toContain(
        "[Attachment skipped: grant Slack files:read permission to forward images]",
      );

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeFullSlackAndRuntimeLayer({
          suffix: "graceful-degradation",
          downloadCalls,
          wakeCalls,
          downloadHandler: (input) => {
            if (input.fileId === "F01SPOOF01") {
              return Effect.succeed({ ok: false as const, reason: "invalid_image" as const });
            }
            if (input.fileId === "F01SLOW001") {
              return Deferred.succeed(slowStarted, undefined).pipe(
                Effect.andThen(Effect.sleep(Duration.seconds(30))),
                Effect.as({
                  ok: true as const,
                  image: { bytes: PNG_BYTES, mimeType: "image/png" },
                }),
              );
            }
            if (input.fileId.startsWith("F01NOSCOPE")) {
              return Effect.succeed({ ok: false as const, reason: "missing_scope" as const });
            }
            return Effect.succeed({
              ok: true as const,
              image: { bytes: PNG_BYTES, mimeType: "image/png" },
            });
          },
        }),
      ),
    );
  },
);

it.effect("cleans up orphaned attachment files when inbox writes are deduplicated or fail", () => {
  const downloadCalls: Array<CapturedDownloadCall> = [];
  const wakeCalls: Array<CapturedWakeCall> = [];

  return Effect.gen(function* () {
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const db = yield* ProjectHubDb.ProjectHubDb;

    const projectAlpha = ProjectId.make("project-alpha");
    yield* config.upsert({
      projectId: projectAlpha,
      goal: "Alpha",
      coordinatorThreadId: ThreadId.make("thread-coord-alpha"),
    });
    yield* slack.connect({
      appToken: "xapp-1-A01APP-1234567890-abcdef1234",
      botToken: "xoxb-123456-789012-secrettoken9876",
      enabled: true,
    });
    yield* slack.updateHub({
      projectId: projectAlpha,
      enabled: true,
      handle: "alpha",
      homeChannelId: "C01ALPHA",
    });
    yield* slack.updateUsers({
      action: "add",
      userId: "U01ADMIN",
      displayName: "Alice",
    });

    const originalEnvelope = {
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event: {
        type: "app_mention",
        subtype: "file_share",
        user: "U01ADMIN",
        channel: "C01ALPHA",
        channel_type: "channel",
        ts: "1733694000.000100",
        text: "<@U01BOT> initial screenshot",
        files: [
          {
            id: "F01COMMIT1",
            name: "committed.png",
            mimetype: "image/png",
            size: PNG_BYTES.byteLength,
          },
        ],
      },
    } as const;

    // 1. Initial commit persists exactly 1 file in attachmentsDir.
    const firstRes = yield* slack.handleEventsApiEnvelope(originalEnvelope);
    expect(firstRes.outcome).toBe("enqueued");
    const committedFiles = yield* fs.readDirectory(serverConfig.attachmentsDir);
    expect(committedFiles).toHaveLength(1);

    // 2. Advance past the 10-minute in-memory dedupe TTL so replay reaches SQLite dedupe after downloading.
    yield* TestClock.adjust(Duration.minutes(11));
    const dedupedRes = yield* slack.handleEventsApiEnvelope(originalEnvelope);
    expect(dedupedRes).toEqual({ outcome: "deduplicated" });
    expect(downloadCalls).toHaveLength(2);
    const filesAfterDedupe = yield* fs.readDirectory(serverConfig.attachmentsDir);
    expect(filesAfterDedupe).toEqual(committedFiles);

    // 3. Simulate a failed inbox transaction (two downloaded attachments) -> zero orphans left on disk.
    yield* db.sql`
        CREATE TRIGGER fail_slack_msg_insert_for_orphan_test
        BEFORE INSERT ON hub_slack_messages
        WHEN NEW.ts = '1733694000.000200'
        BEGIN
          SELECT RAISE(ABORT, 'simulated inbox storage failure');
        END
      `;
    const failedRes = yield* slack.handleEventsApiEnvelope({
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event: {
        type: "app_mention",
        subtype: "file_share",
        user: "U01ADMIN",
        channel: "C01ALPHA",
        channel_type: "channel",
        ts: "1733694000.000200",
        text: "<@U01BOT> should roll back attachments",
        files: [
          {
            id: "F01FAIL001",
            name: "fail-1.png",
            mimetype: "image/png",
            size: PNG_BYTES.byteLength,
          },
          {
            id: "F01FAIL002",
            name: "fail-2.png",
            mimetype: "image/png",
            size: PNG_BYTES.byteLength,
          },
        ],
      },
    });
    expect(failedRes).toEqual({ outcome: "deduplicated" });
    expect(downloadCalls).toHaveLength(4);
    const filesAfterFailure = yield* fs.readDirectory(serverConfig.attachmentsDir);
    expect(filesAfterFailure).toEqual(committedFiles);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(
    Effect.provide(
      makeFullSlackAndRuntimeLayer({
        suffix: "orphan-cleanup",
        downloadCalls,
        wakeCalls,
      }),
    ),
  );
});

it.effect(
  "layerDefaultCoordinatorDispatcher falls back to text-only wake with deterministic receipt-safe IDs",
  () =>
    Effect.gen(function* () {
      const sentCalls: Array<{
        readonly commandId: CommandId;
        readonly messageId: MessageId;
        readonly text: string;
        readonly attachments: ReadonlyArray<unknown>;
      }> = [];
      const receipts = new Map<
        string,
        | { readonly status: "rejected"; readonly error: string }
        | { readonly status: "accepted"; readonly runId: RunId }
      >();
      let createdRunCount = 0;
      let currentModel = "gpt-5.3-codex-spark";
      let rejectImageAttachments = false;

      const mockThreadManagement = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: () =>
          Effect.succeed({
            id: ThreadId.make("thread-coord-img"),
            projectId: ProjectId.make("project-alpha"),
            title: "Coordinator",
            deletedAt: null,
            archivedAt: null,
            runtimeMode: "full-access",
            interactionMode: "default",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: currentModel,
            },
          }),
        sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
          Effect.gen(function* () {
            sentCalls.push({
              commandId: input.commandId,
              messageId: input.messageId,
              text: input.text,
              attachments: input.attachments,
            });
            const existing = receipts.get(input.commandId);
            if (existing !== undefined) {
              if (existing.status === "rejected") {
                return yield* new OrchestratorCommandPreviouslyRejectedError({
                  commandId: input.commandId,
                  commandType: "message.dispatch",
                  detail: existing.error,
                });
              }
              return { run: { id: existing.runId } };
            }
            if (rejectImageAttachments && input.attachments.length > 0) {
              const errMsg = "Model does not support image attachments.";
              receipts.set(input.commandId, { status: "rejected", error: errMsg });
              return yield* new OrchestratorCommandRejectedError({
                commandId: input.commandId,
                commandType: "message.dispatch",
                cause: new Error(errMsg),
              });
            }
            createdRunCount += 1;
            const runId = RunId.make(`run-disp-${createdRunCount}`);
            receipts.set(input.commandId, { status: "accepted", runId });
            return { run: { id: runId } };
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const dispatcher = yield* ProjectHubRuntime.ProjectHubCoordinatorDispatcher.pipe(
        Effect.provide(
          ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
            Layer.provide(mockThreadManagement),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );

      const sampleAttachment: ChatImageAttachment = {
        type: "image",
        id: ChatAttachmentId.make("thread-coord-img-11111111-1111-4111-8111-111111111111"),
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES.byteLength,
      };

      // 1. Known text-only model (gpt-5.3-codex-spark) -> sends text-only with clear note on first call.
      const sparkRes = yield* dispatcher.wakeCoordinator({
        projectId: ProjectId.make("project-alpha"),
        coordinatorThreadId: ThreadId.make("thread-coord-img"),
        batchId: "batch-spark-1",
        prompt: "<project_inbox_batch>\nhello\n</project_inbox_batch>",
        attachments: [sampleAttachment],
      });
      expect(sparkRes.runId).toBe(RunId.make("run-disp-1"));
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]!.attachments).toEqual([]);
      expect(sentCalls[0]!.text).toContain("gpt-5.3-codex-spark");
      expect(sentCalls[0]!.text).toContain("screen.png");

      // 2. Model that rejects image attachments at sendToThread -> persists rejected receipt on original
      // commandId and retries text-only with deterministic `${commandId}:text-fallback` / `${messageId}:text-fallback`.
      currentModel = "custom-model";
      rejectImageAttachments = true;
      const fallbackRes = yield* dispatcher.wakeCoordinator({
        projectId: ProjectId.make("project-alpha"),
        coordinatorThreadId: ThreadId.make("thread-coord-img"),
        batchId: "batch-fallback-1",
        prompt: "<project_inbox_batch>\nhello again\n</project_inbox_batch>",
        attachments: [sampleAttachment],
      });
      expect(fallbackRes.runId).toBe(RunId.make("run-disp-2"));
      expect(sentCalls).toHaveLength(3);
      expect(sentCalls[1]!.commandId).toBe(
        CommandId.make("command:project-hub:inbox:batch-fallback-1"),
      );
      expect(sentCalls[1]!.messageId).toBe(
        MessageId.make("message:project-hub:inbox:batch-fallback-1"),
      );
      expect(sentCalls[1]!.attachments).toEqual([sampleAttachment]);
      expect(sentCalls[2]!.commandId).toBe(
        CommandId.make("command:project-hub:inbox:batch-fallback-1:text-fallback"),
      );
      expect(sentCalls[2]!.messageId).toBe(
        MessageId.make("message:project-hub:inbox:batch-fallback-1:text-fallback"),
      );
      expect(sentCalls[2]!.attachments).toEqual([]);
      expect(sentCalls[2]!.text).toContain("could not be sent to the current Coordinator model");

      // 3. Crash replay of the same batch hits persisted rejected receipt -> enters fallback -> hits
      // idempotent accepted receipt on `${commandId}:text-fallback` with zero duplicate runs.
      const replayedRes = yield* dispatcher.wakeCoordinator({
        projectId: ProjectId.make("project-alpha"),
        coordinatorThreadId: ThreadId.make("thread-coord-img"),
        batchId: "batch-fallback-1",
        prompt: "<project_inbox_batch>\nhello again\n</project_inbox_batch>",
        attachments: [sampleAttachment],
      });
      expect(replayedRes.runId).toBe(RunId.make("run-disp-2"));
      expect(createdRunCount).toBe(2);
      expect(sentCalls).toHaveLength(5);
      expect(sentCalls[4]!.commandId).toBe(
        CommandId.make("command:project-hub:inbox:batch-fallback-1:text-fallback"),
      );

      // 4. Multimodal model -> forwards image attachments directly!
      currentModel = "claude-opus-4-6";
      rejectImageAttachments = false;
      const multimodalRes = yield* dispatcher.wakeCoordinator({
        projectId: ProjectId.make("project-alpha"),
        coordinatorThreadId: ThreadId.make("thread-coord-img"),
        batchId: "batch-multi-1",
        prompt: "<project_inbox_batch>\nwith image\n</project_inbox_batch>",
        attachments: [sampleAttachment],
      });
      expect(multimodalRes.runId).toBe(RunId.make("run-disp-3"));
      expect(sentCalls[5]!.attachments).toEqual([sampleAttachment]);
    }),
);
