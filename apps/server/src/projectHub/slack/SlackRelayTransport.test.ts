// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- loopback HTTP test double for Slack relay endpoints
import * as NodeHttp from "node:http";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentConnectReachability } from "@t3tools/contracts/environmentHttp";
import type {
  RelaySlackDeliveryEnvelope,
  RelaySlackEventProofPayload,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_SLACK_EVENT_HEADER,
  RELAY_SLACK_EVENT_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../../cloud/config.ts";
import * as ConnectReachability from "../../cloud/ConnectReachability.ts";
import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ServerHttp from "../../http.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";

const ENV_ID = EnvironmentId.make("env-relay-test-1");
const CLOUD_USER_ID = "user_cloud_ben";
const ENV_CREDENTIAL = "t3env_test_credential_secret";
const TEST_PROJECT_ID = ProjectId.make("project-relay-alpha");

const makeInMemorySecretStoreLayer = (initial?: ReadonlyArray<readonly [string, string]>) =>
  Layer.sync(ServerSecretStore.ServerSecretStore, () => {
    const store = new Map<string, Uint8Array>();
    for (const [key, value] of initial ?? []) {
      store.set(key, new TextEncoder().encode(value));
    }
    return ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          store.set(name, new Uint8Array(value));
        }),
      create: (name, value) =>
        Effect.sync(() => {
          if (store.has(name)) return false;
          store.set(name, new Uint8Array(value));
          return true;
        }),
      getOrCreateRandom: (name, byteLength) =>
        Effect.sync(() => {
          const existing = store.get(name);
          if (existing !== undefined) return existing;
          const bytes = new Uint8Array(byteLength);
          store.set(name, bytes);
          return bytes;
        }),
      remove: (name) =>
        Effect.sync(() => {
          store.delete(name);
        }),
    });
  });

const makeEndpointRuntimeLayer = (readyConnectionsRef: Ref.Ref<number | null>) =>
  Layer.succeed(
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig: () => Effect.succeed({ status: "disabled" }),
      inspectConnector: Ref.get(readyConnectionsRef).pipe(
        Effect.map((readyConnections) =>
          readyConnections === null
            ? null
            : {
                pid: 4242,
                readyConnections,
                hostname: "env-test.relay.b3hub.dev",
                origin: "http://127.0.0.1:3773",
                protocol: "quic",
                connectedOrConfiguredAt: Effect.succeed(0),
              },
        ),
      ),
      readinessChanged: Stream.empty,
      tunnelWanted: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );

const makeConnectReachabilityLayer = (
  reachabilityRef: Ref.Ref<Option.Option<EnvironmentConnectReachability>>,
  onCheck?: Effect.Effect<EnvironmentConnectReachability>,
) =>
  Layer.succeed(
    ConnectReachability.ConnectReachability,
    ConnectReachability.ConnectReachability.of({
      tunnelChanges: Stream.empty,
      latest: () => Ref.get(reachabilityRef),
      check:
        onCheck ??
        Ref.get(reachabilityRef).pipe(
          Effect.map(
            Option.getOrElse((): EnvironmentConnectReachability => ({
              status: "unreachable",
              checkedAt: "2026-12-08T22:00:00.000Z",
              cause: "connector_not_ready",
              reason: "cloudflared has not connected yet.",
              hint: null,
              fix: "Wait a minute.",
            })),
          ),
        ),
    }),
  );

const makeServerEnvironmentLayer = (environmentId: EnvironmentId = ENV_ID) =>
  Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
      getCapabilities: Effect.die("unused"),
      setLabel: () => Effect.void,
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
  );

interface LoopbackRelayFixture {
  readonly baseUrl: string;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly auth: string | undefined;
    readonly body: unknown;
  }>;
  readonly state: {
    nextStartAttemptId: string | null;
    statusResponse: {
      readonly connected: boolean;
      readonly installation: {
        readonly installationId: string;
        readonly teamId: string;
        readonly teamName: string;
        readonly appId: string;
        readonly botUserId: string;
        readonly slackUserId: string;
        readonly status: "active" | "reauth_required";
        readonly dmChannelId: string | null;
        readonly homeChannelIds: ReadonlyArray<string>;
        readonly completedAttemptId: string | null;
        readonly updatedAt: string;
      } | null;
    };
    syncChannelsError: "none" | "forbidden" | "reauth_required" | "server_error";
    proxyMode: "ok" | "reauth_required";
    onGetStatus?: (() => Promise<void> | void) | undefined;
  };
}

const startLoopbackRelayFixture = () =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: LoopbackRelayFixture["requests"] = [];
      const state: LoopbackRelayFixture["state"] = {
        nextStartAttemptId: null,
        statusResponse: { connected: false, installation: null },
        syncChannelsError: "none",
        proxyMode: "ok",
      };

      const server = NodeHttp.createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          let parsedBody: unknown = null;
          if (rawBody.length > 0) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              parsedBody = rawBody;
            }
          }
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          requests.push({
            method: req.method ?? "GET",
            path: url.pathname,
            auth: req.headers.authorization,
            body: parsedBody,
          });

          if (req.method === "POST" && url.pathname === "/v1/server/slack/oauth/start") {
            const payload = parsedBody as { readonly clientAttemptId?: string };
            state.nextStartAttemptId = payload.clientAttemptId ?? null;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                authorizeUrl: `${baseUrl}/v1/slack/oauth/authorize?t=launch_ticket_123`,
                expiresAt: "2099-12-08T22:00:00.000Z",
              }),
            );
            return;
          }

          if (req.method === "GET" && url.pathname === "/v1/server/slack/status") {
            void Promise.resolve(state.onGetStatus?.()).then(() => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify(state.statusResponse));
            });
            return;
          }

          if (req.method === "DELETE" && url.pathname === "/v1/server/slack/installation") {
            state.statusResponse = { connected: false, installation: null };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (
            req.method === "PUT" &&
            (url.pathname === "/v1/server/slack/channels" ||
              url.pathname === "/v1/server/slack/routing")
          ) {
            if (state.syncChannelsError === "forbidden") {
              res.writeHead(403, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  _tag: "RelaySlackForbiddenError",
                  code: "slack_forbidden",
                  reason: "Home channels must first receive a routed Slack event.",
                  traceId: "trace-1",
                }),
              );
              return;
            }
            if (state.syncChannelsError === "reauth_required") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  _tag: "RelaySlackReauthRequiredError",
                  code: "slack_reauth_required",
                  reason: "tokens_revoked",
                  traceId: "trace-1",
                }),
              );
              return;
            }
            if (state.syncChannelsError === "server_error") {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ code: "internal_error" }));
              return;
            }
            const payload = parsedBody as {
              readonly channelIds?: ReadonlyArray<string>;
              readonly hasEnabledHubs?: boolean;
              readonly homeChannelIds?: ReadonlyArray<string>;
              readonly sharedChannelIds?: ReadonlyArray<string>;
              readonly subteamAliases?: ReadonlyArray<{ readonly subteamId: string }>;
            };
            res.writeHead(200, { "content-type": "application/json" });
            if (url.pathname === "/v1/server/slack/routing") {
              res.end(
                JSON.stringify({
                  ok: true,
                  hasEnabledHubs: payload.hasEnabledHubs === true,
                  homeChannelIds: payload.homeChannelIds ?? [],
                  sharedChannelIds: payload.sharedChannelIds ?? [],
                  subteamAliases: payload.subteamAliases ?? [],
                  conflicts: [],
                }),
              );
            } else {
              res.end(JSON.stringify({ ok: true, channelIds: payload.channelIds ?? [] }));
            }
            return;
          }

          if (req.method === "POST" && url.pathname.startsWith("/v1/server/slack/api/")) {
            if (state.proxyMode === "reauth_required") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  code: "slack_reauth_required",
                  reason: "token_revoked",
                }),
              );
              return;
            }
            const method = decodeURIComponent(url.pathname.slice("/v1/server/slack/api/".length));
            if (method === "users.info") {
              const payload = parsedBody as { readonly user?: string };
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: true,
                  user: {
                    id: payload.user ?? "U01BEN",
                    profile: { display_name: "Ben" },
                  },
                }),
              );
              return;
            }
            if (method === "chat.postMessage") {
              const payload = parsedBody as { readonly channel?: string };
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: true,
                  channel: payload.channel ?? "D01DM",
                  ts: "1733660100.000100",
                }),
              );
              return;
            }
            if (method === "reactions.add" || method === "reactions.remove") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
              return;
            }
            if (method === "conversations.history" || method === "conversations.replies") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true, messages: [] }));
              return;
            }
          }

          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false }));
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      return { server, fixture: { baseUrl, requests, state } satisfies LoopbackRelayFixture };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ fixture }) => fixture));

const generateEd25519PemPair = Effect.sync(() =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  }),
);

const signRelaySlackEvent = (input: {
  readonly privateKey: string;
  readonly issuer: string;
  readonly environmentId: EnvironmentId;
  readonly cloudUserId?: string;
  readonly envelope: RelaySlackDeliveryEnvelope;
  readonly bodyTextOverride?: string;
  readonly expOffsetSeconds?: number;
  readonly jti?: string;
}) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const now = yield* DateTime.now;
    const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
    const bodyText = input.bodyTextOverride ?? JSON.stringify(input.envelope);
    const bodyBytes = new TextEncoder().encode(bodyText);
    const bodySha256 = yield* digest.digestHex(Digest.sha256, bodyBytes);
    const jti = input.jti ?? (yield* random.uuidV4());
    const claims: RelaySlackEventProofPayload = {
      iss: normalizeRelayIssuer(input.issuer),
      aud: `t3-env:${input.environmentId}`,
      sub: input.cloudUserId ?? CLOUD_USER_ID,
      jti,
      iat: nowSeconds,
      exp: nowSeconds + (input.expOffsetSeconds ?? 120),
      environmentId: input.environmentId,
      deliveryId: input.envelope.deliveryId,
      kind: input.envelope.kind,
      bodySha256,
    };
    const token = yield* signRelayJwt({
      privateKey: input.privateKey,
      typ: RELAY_SLACK_EVENT_TYP,
      payload: claims,
    });
    return { token, bodyText, bodyBytes };
  });

const buildRelayTestRuntime = (options: {
  readonly relayBaseUrl: string;
  readonly publicKey: string;
  readonly readyConnections?: number | null;
  readonly reachability?: Option.Option<EnvironmentConnectReachability>;
  readonly copiedFrom?: EnvironmentId | null;
  readonly policyDenyWebhooks?: boolean;
  readonly linked?: boolean;
  readonly slackClientLayer?: Layer.Layer<SlackClient.SlackClient>;
}) =>
  Effect.gen(function* () {
    const readyRef = yield* Ref.make<number | null>(
      options.readyConnections === undefined ? 2 : options.readyConnections,
    );
    const reachabilityRef = yield* Ref.make<Option.Option<EnvironmentConnectReachability>>(
      options.reachability ??
        Option.some({
          status: "reachable",
          checkedAt: "2026-12-08T22:00:00.000Z",
          readyConnections: 2,
          protocol: "quic",
        }),
    );
    const secrets: Array<readonly [string, string]> =
      options.linked === false
        ? []
        : [
            [RELAY_URL_SECRET, options.relayBaseUrl],
            [RELAY_ISSUER_SECRET, options.relayBaseUrl],
            [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, ENV_CREDENTIAL],
            [CLOUD_LINKED_USER_ID, CLOUD_USER_ID],
            [CLOUD_MINT_PUBLIC_KEY, options.publicKey],
            [
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              JSON.stringify({
                providerKind: "cloudflare_tunnel",
                connectorToken: "cf-connector-token",
              }),
            ],
          ];

    const dbLayer = ProjectHubDb.layerMemory("/tmp/t3-slack-relay-test");
    const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
    const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
    const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(inboxLayer));
    const secretLayer = makeInMemorySecretStoreLayer(secrets);
    const ownershipLayer = StateOwnership.layerCopiedFrom(options.copiedFrom ?? null);
    const policyLayer = Layer.effect(
      ManagedPolicy.ManagedPolicy,
      ManagedPolicy.fromDocument(
        "/etc/t3/policy.json",
        options.policyDenyWebhooks
          ? {
              schemaVersion: 1,
              organization: "Acme Corp",
              limits: { webhookTasks: false },
            }
          : undefined,
      ).pipe(Effect.orDie),
    );
    const clientLayer =
      options.slackClientLayer ?? SlackClient.layer.pipe(Layer.provide(FetchHttpClient.layer));
    const mirrorLayer = SlackOutboundMirror.layer.pipe(
      Layer.provideMerge(outboxLayer),
      Layer.provideMerge(clientLayer),
      Layer.provideMerge(secretLayer),
      Layer.provideMerge(ownershipLayer),
      Layer.provideMerge(policyLayer),
      Layer.provide(PlatformNodeCrypto.layer),
    );
    const slackLayer = ProjectHubSlackService.layer.pipe(
      Layer.provideMerge(mirrorLayer),
      Layer.provideMerge(makeServerEnvironmentLayer(ENV_ID)),
      Layer.provideMerge(makeEndpointRuntimeLayer(readyRef)),
      Layer.provideMerge(makeConnectReachabilityLayer(reachabilityRef)),
      Layer.provide(PlatformNodeCrypto.layer),
    );

    return { slackLayer, readyRef, reachabilityRef };
  });

it.live(
  "SlackClient relay proxy sends POST JSON with bearer credential and maps 401 slack_reauth_required",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const client = yield* SlackClient.makeSlackClient().pipe(
          Effect.provide(FetchHttpClient.layer),
        );
        const relayAuth: SlackClient.SlackApiAuth = {
          mode: "relay",
          relayBaseUrl: relay.baseUrl,
          environmentCredential: ENV_CREDENTIAL,
        };

        const user = yield* client.usersInfo({ botToken: relayAuth, user: "U01BEN" });
        expect(user).toMatchObject({ id: "U01BEN", displayName: "Ben" });
        expect(relay.requests[0]).toEqual({
          method: "POST",
          path: "/v1/server/slack/api/users.info",
          auth: `Bearer ${ENV_CREDENTIAL}`,
          body: { user: "U01BEN" },
        });

        relay.state.proxyMode = "reauth_required";
        const exit = yield* Effect.exit(
          client.chatPostMessage({
            botToken: relayAuth,
            channel: "D01DM",
            text: "Hello from relay",
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
          expect(failure?._tag === "Fail" && failure.error._tag).toBe("SlackReauthRequiredError");
        }
      }),
    ),
);

it.live(
  "POST /api/project-hub/slack/relay-event verifies Ed25519 JWT + SHA-256 and rejects tampered, expired, wrong-aud, replayed, and oversized payloads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const { slackLayer } = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });

        const { handler } = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              ServerHttp.layerProjectHubSlackRelayEventRoute.pipe(
                Layer.provideMerge(slackLayer),
                Layer.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
              ),
              { disableLogger: true },
            ),
          ),
          ({ dispose }) => Effect.promise(dispose),
        );

        const post = (request: Request) => Effect.promise(() => handler(request));

        // Unsigned request fails closed with 401.
        const missingProofRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            body: "{}",
          }),
        );
        expect(missingProofRes.status).toBe(401);

        // Oversized (>256 KiB) request fails closed with 413.
        const oversizedRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: { [RELAY_SLACK_EVENT_HEADER]: "dummy.jwt.value" },
            body: "a".repeat(256 * 1024 + 16),
          }),
        );
        expect(oversizedRes.status).toBe(413);

        const revokedEnvelope: RelaySlackDeliveryEnvelope = {
          kind: "revoked",
          deliveryId: "del-1",
          teamId: "T01TEAM",
          installationId: "inst-1",
          reason: "tokens_revoked",
        };

        // Valid signed request succeeds with 202.
        const valid = yield* signRelaySlackEvent({
          privateKey: keys.privateKey,
          issuer: relay.baseUrl,
          environmentId: ENV_ID,
          envelope: revokedEnvelope,
          jti: "jti-fixed-1",
        });
        const okRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: valid.token,
            },
            body: valid.bodyText,
          }),
        );
        expect(okRes.status).toBe(202);

        // Exact replay of the same jti fails closed with 401.
        const replayRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: valid.token,
            },
            body: valid.bodyText,
          }),
        );
        expect(replayRes.status).toBe(401);

        // Tampered body (bodySha256 mismatch) fails closed with 401.
        const tamperedRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: valid.token,
            },
            body: JSON.stringify({ ...revokedEnvelope, reason: "app_uninstalled" }),
          }),
        );
        expect(tamperedRes.status).toBe(401);

        // Expired JWT fails closed with 401.
        const expired = yield* signRelaySlackEvent({
          privateKey: keys.privateKey,
          issuer: relay.baseUrl,
          environmentId: ENV_ID,
          envelope: revokedEnvelope,
          expOffsetSeconds: -180,
        });
        const expiredRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: expired.token,
            },
            body: expired.bodyText,
          }),
        );
        expect(expiredRes.status).toBe(401);

        // Wrong audience / environmentId fails closed with 401.
        const wrongAud = yield* signRelaySlackEvent({
          privateKey: keys.privateKey,
          issuer: relay.baseUrl,
          environmentId: EnvironmentId.make("env-other"),
          envelope: revokedEnvelope,
        });
        const wrongAudRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: wrongAud.token,
            },
            body: wrongAud.bodyText,
          }),
        );
        expect(wrongAudRes.status).toBe(401);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService runs 4-state Relay OAuth lifecycle, auto-enrolls installer, rejects unsolicited oauth_completed, and tracks tunnelReachable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const { slackLayer, readyRef } = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          readyConnections: 2,
        });

        yield* Effect.gen(function* () {
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          const initial = yield* slack.getStatus();
          expect(initial.connectionState).toBe("disconnected");
          expect(initial.relayAvailable).toBe(true);
          expect(initial.tunnelReachable).toBe(true);

          // Unsolicited oauth_completed without a live attempt is rejected fail-closed.
          const unsolicited = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-unsolicited",
              clientAttemptId: "attempt-unknown",
              installationId: "inst-1",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T21:55:00.000Z",
            },
          });
          const rejected = yield* slack.handleRelayEvent({
            proofToken: unsolicited.token,
            rawBodyBytes: unsolicited.bodyBytes,
            rawBodyText: unsolicited.bodyText,
          });
          expect(rejected).toEqual({
            accepted: false,
            status: 403,
            reason: "unexpected_oauth_completion",
          });

          // Start OAuth transitions to connecting.
          const started = yield* slack.startOAuth({ returnSurface: "desktop" });
          expect(started.authorizeUrl).toContain("/v1/slack/oauth/authorize?t=");
          expect(started.status.connectionState).toBe("connecting");
          expect(started.status.transportMode).toBe("relay");
          expect(relay.state.nextStartAttemptId).not.toBeNull();

          // Signed oauth_completed with matching attemptId completes connection + auto-enrolls user.
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-1",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T21:56:00.000Z",
            },
          };
          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-complete",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-1",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T21:56:00.000Z",
            },
          });
          const accepted = yield* slack.handleRelayEvent({
            proofToken: completed.token,
            rawBodyBytes: completed.bodyBytes,
            rawBodyText: completed.bodyText,
          });
          expect(accepted).toEqual({ accepted: true, kind: "oauth_completed" });

          const connected = yield* slack.getStatus();
          expect(connected.connectionState).toBe("connected");
          expect(connected.transportMode).toBe("relay");
          expect(connected.teamId).toBe("T05PANGRAM");
          expect(connected.installedByUserId).toBe("U05BEN");
          expect(connected.tunnelReachable).toBe(true);
          expect(connected.users).toEqual([
            expect.objectContaining({
              userId: "U05BEN",
              displayName: "Ben",
              addedBy: "slack_oauth",
            }),
          ]);

          // Tunnel drop flips tunnelReachable to false WITHOUT requiring reauth.
          yield* Ref.set(readyRef, 0);
          const offlineTunnel = yield* slack.getStatus();
          expect(offlineTunnel.connectionState).toBe("connected");
          expect(offlineTunnel.tunnelReachable).toBe(false);
          expect(offlineTunnel.reauthReason).toBeNull();

          // Revoked event transitions to reauth_required once authoritative relay status matches.
          relay.state.statusResponse = {
            connected: false,
            installation: {
              ...relay.state.statusResponse.installation!,
              status: "reauth_required",
            },
          };
          const revoked = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "revoked",
              deliveryId: "del-revoked",
              teamId: "T05PANGRAM",
              installationId: "inst-1",
              reason: "app_uninstalled",
            },
          });
          yield* slack.handleRelayEvent({
            proofToken: revoked.token,
            rawBodyBytes: revoked.bodyBytes,
            rawBodyText: revoked.bodyText,
          });
          const reauth = yield* slack.getStatus();
          expect(reauth.connectionState).toBe("reauth_required");
          expect(reauth.reauthReason).toBe("app_uninstalled");

          // Superseded event transitions cleanly to disconnected once authoritative relay status matches.
          relay.state.statusResponse = { connected: false, installation: null };
          const superseded = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "superseded",
              deliveryId: "del-superseded",
              teamId: "T05PANGRAM",
              installationId: "inst-1",
              supersededByEnvironmentId: EnvironmentId.make("env-mac"),
            },
          });
          yield* slack.handleRelayEvent({
            proofToken: superseded.token,
            rawBodyBytes: superseded.bodyBytes,
            rawBodyText: superseded.bodyText,
          });
          const afterSuperseded = yield* slack.getStatus();
          expect(afterSuperseded.connectionState).toBe("disconnected");
          expect(afterSuperseded.teamId).toBeNull();
        }).pipe(Effect.provide(slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService reconciles pending OAuth via GET /v1/server/slack/status, syncs home channels with 403 error, and preserves hubs on disconnect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const { slackLayer } = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });

        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* configService.upsert({
            projectId: TEST_PROJECT_ID,
            goal: "Test Hub",
          });

          // Start OAuth, then simulate callback pushed while tunnel was briefly down:
          // relay /v1/server/slack/status holds completedAttemptId.
          yield* slack.startOAuth({ returnSurface: "web" });
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-2",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T21:57:00.000Z",
            },
          };

          const reconciled = yield* slack.getStatus();
          expect(reconciled.connectionState).toBe("connected");
          expect(reconciled.teamId).toBe("T05PANGRAM");
          expect(reconciled.users[0]?.displayName).toBe("Ben");

          // Home channel sync surfaces 403 slack_forbidden clearly.
          relay.state.syncChannelsError = "forbidden";
          const forbiddenExit = yield* Effect.exit(
            slack.updateHub({
              projectId: TEST_PROJECT_ID,
              enabled: true,
              handle: "alpha",
              homeChannelId: "C01UNSEEN",
            }),
          );
          expect(Exit.isFailure(forbiddenExit)).toBe(true);

          // Once channel has been seen by relay, sync succeeds and persists handle + homeChannelId.
          relay.state.syncChannelsError = "none";
          const updated = yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01HOME01",
          });
          expect(updated.hubs[0]?.handle).toBe("alpha");
          expect(updated.hubs[0]?.homeChannelId).toBe("C01HOME01");

          // Disconnect clears local workspace + workspace-scoped channel/policy bindings, while preserving Hub handle.
          const afterDisconnect = yield* slack.disconnect({ clearTokens: true });
          expect(afterDisconnect.connectionState).toBe("disconnected");
          expect(afterDisconnect.teamId).toBeNull();
          expect(afterDisconnect.hubs[0]?.handle).toBe("alpha");
          expect(afterDisconnect.hubs[0]?.homeChannelId).toBeNull();
          expect(afterDisconnect.hubs[0]?.accessPolicy).toEqual({ mode: "owner_only" });
          expect(
            relay.requests.some(
              (req) => req.method === "DELETE" && req.path === "/v1/server/slack/installation",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService transitions relay workspace to reauth_required on outbound proxy 401 and blocks copied state",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;

        // 1. Copied state blocks startOAuth and handleRelayEvent.
        const copiedRuntime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          copiedFrom: EnvironmentId.make("env-original"),
        });
        yield* Effect.gen(function* () {
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          const startExit = yield* Effect.exit(slack.startOAuth());
          expect(Exit.isFailure(startExit)).toBe(true);

          const signed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "revoked",
              deliveryId: "del-copied",
              teamId: "T05PANGRAM",
              installationId: "inst-1",
              reason: "tokens_revoked",
            },
          });
          const result = yield* slack.handleRelayEvent({
            proofToken: signed.token,
            rawBodyBytes: signed.bodyBytes,
            rawBodyText: signed.bodyText,
          });
          expect(result).toEqual({ accepted: false, status: 403, reason: "copied_state" });
        }).pipe(Effect.provide(copiedRuntime.slackLayer));

        // 2. Outbound mirror proxy 401 transitions active relay workspace to reauth_required.
        const liveRuntime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });
        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
          const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Relay Mirror" });
          yield* slack.startOAuth({ returnSurface: "web" });
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-3",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T21:58:00.000Z",
            },
          };
          expect((yield* slack.getStatus()).connectionState).toBe("connected");

          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01HOME01",
            mirrorOutboxMode: "attention",
          });

          // Simulate relay returning 401 slack_reauth_required during proactive home-channel outbox send.
          relay.state.proxyMode = "reauth_required";
          const published = yield* outboxService.publish({
            projectId: TEST_PROJECT_ID,
            level: "urgent",
            title: "Build failed",
            body: "Check CI logs.",
            slackReplyEligible: true,
          });
          const delivery = yield* mirror.deliverOutboxMessage(published);
          expect(delivery).toEqual({ delivered: false, reason: "send_failed" });

          const after401 = yield* slack.getStatus();
          expect(after401.connectionState).toBe("reauth_required");
          expect(after401.reauthReason).toBe("tokens_revoked");
        }).pipe(Effect.provide(liveRuntime.slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService routes relay events_api DMs through existing allowlist and supports reversible Relay <-> BYO Socket Mode switching",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const readyRef = yield* Ref.make<number | null>(2);
        const socketOpenedRef = yield* Ref.make(0);

        const secrets: Array<readonly [string, string]> = [
          [RELAY_URL_SECRET, relay.baseUrl],
          [RELAY_ISSUER_SECRET, relay.baseUrl],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, ENV_CREDENTIAL],
          [CLOUD_LINKED_USER_ID, CLOUD_USER_ID],
          [CLOUD_MINT_PUBLIC_KEY, keys.publicKey],
          [
            CLOUD_ENDPOINT_RUNTIME_CONFIG,
            JSON.stringify({
              providerKind: "cloudflare_tunnel",
              connectorToken: "cf-connector-token",
            }),
          ],
        ];

        const dbLayer = ProjectHubDb.layerMemory("/tmp/t3-slack-relay-switch-test");
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(inboxLayer));
        const secretLayer = makeInMemorySecretStoreLayer(secrets);
        const ownershipLayer = StateOwnership.layerOwned;
        const clientLayer = Layer.effect(
          SlackClient.SlackClient,
          Effect.gen(function* () {
            const real = yield* SlackClient.makeSlackClient().pipe(
              Effect.provide(FetchHttpClient.layer),
            );
            return SlackClient.SlackClient.of({
              ...real,
              authTest: () =>
                Effect.succeed({
                  teamId: "T05PANGRAM",
                  teamName: "Pangram Labs",
                  botUserId: "U05BYOBOT",
                  botId: "B05BYOBOT",
                }),
              botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A05BYOAPP" }),
              openSocketConnection: () =>
                Ref.update(socketOpenedRef, (n) => n + 1).pipe(
                  Effect.as({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
                ),
              runSocketSession: () => Effect.never,
            });
          }),
        );
        const mirrorLayer = SlackOutboundMirror.layer.pipe(
          Layer.provideMerge(outboxLayer),
          Layer.provideMerge(clientLayer),
          Layer.provideMerge(secretLayer),
          Layer.provideMerge(ownershipLayer),
          Layer.provide(PlatformNodeCrypto.layer),
        );
        const slackLayer = ProjectHubSlackService.layer.pipe(
          Layer.provideMerge(mirrorLayer),
          Layer.provideMerge(makeServerEnvironmentLayer(ENV_ID)),
          Layer.provideMerge(makeEndpointRuntimeLayer(readyRef)),
          Layer.provideMerge(
            makeConnectReachabilityLayer(
              yield* Ref.make<Option.Option<EnvironmentConnectReachability>>(
                Option.some({
                  status: "reachable",
                  checkedAt: "2026-12-08T22:00:00.000Z",
                  readyConnections: 2,
                  protocol: "quic",
                }),
              ),
            ),
          ),
          Layer.provide(PlatformNodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inboxService = yield* ProjectInboxService.ProjectInboxService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Relay DM Routing" });
          yield* slack.startOAuth({ returnSurface: "web" });

          // Complete OAuth in Relay mode; Socket Mode loop must NOT start.
          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-oauth-1",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-switch",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T21:59:00.000Z",
            },
          });
          expect(
            (yield* slack.handleRelayEvent({
              proofToken: completed.token,
              rawBodyBytes: completed.bodyBytes,
              rawBodyText: completed.bodyText,
            })).accepted,
          ).toBe(true);
          yield* slack.start();
          expect(yield* Ref.get(socketOpenedRef)).toBe(0);

          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
          });

          // Subscribe to inbox change signal before delivering so we await deterministically without polling.
          const inboxChangeFiber = yield* Effect.forkScoped(
            configService.changes.pipe(
              Stream.filter(
                (signal) => signal.projectId === TEST_PROJECT_ID && signal.area === "inbox",
              ),
              Stream.take(1),
              Stream.runDrain,
            ),
            { startImmediately: true },
          );

          // Deliver a signed events_api DM from the auto-enrolled user U05BEN.
          const dmEnvelope: RelaySlackDeliveryEnvelope = {
            kind: "events_api",
            deliveryId: "del-dm-1",
            teamId: "T05PANGRAM",
            installationId: "inst-switch",
            envelope: {
              type: "event_callback",
              team_id: "T05PANGRAM",
              api_app_id: "A05B3HUB",
              event_id: "EvRelayDm1",
              event: {
                type: "message",
                channel: "D05BEN",
                channel_type: "im",
                user: "U05BEN",
                text: "Ship PR 1B",
                ts: "1733660200.000100",
              },
            },
          };
          const dmSigned = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: dmEnvelope,
          });
          expect(
            yield* slack.handleRelayEvent({
              proofToken: dmSigned.token,
              rawBodyBytes: dmSigned.bodyBytes,
              rawBodyText: dmSigned.bodyText,
            }),
          ).toEqual({ accepted: true, kind: "events_api" });

          yield* Fiber.join(inboxChangeFiber);
          const inboxEvents = yield* inboxService.listRecent(TEST_PROJECT_ID, 10);
          expect(inboxEvents).toHaveLength(1);
          const firstEvent = inboxEvents[0];
          expect((firstEvent?.payload as { readonly text?: string } | undefined)?.text).toBe(
            "Ship PR 1B",
          );

          // Switch Relay -> BYO Socket Mode cleanly calls DELETE on relay and sets transport_mode = socket_mode.
          const switched = yield* slack.connect({
            appToken: "xapp-1-A05BYOAPP-1234",
            botToken: "xoxb-byo-9876",
            enabled: true,
          });
          expect(switched.transportMode).toBe("socket_mode");
          expect(switched.appId).toBe("A05BYOAPP");
          expect(switched.installedByUserId).toBeNull();
          expect(
            relay.requests.some(
              (req) => req.method === "DELETE" && req.path === "/v1/server/slack/installation",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live("P1-1: copied state and managedPolicy never call remote relay DELETE or PUT channels", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const relay = yield* startLoopbackRelayFixture();
      const keys = yield* generateEd25519PemPair;

      for (const mode of ["copied", "policy"] as const) {
        const runtime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          copiedFrom: mode === "copied" ? EnvironmentId.make("env-live") : null,
          policyDenyWebhooks: mode === "policy",
        });

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Guarded Hub" });
          yield* db.sql`
              INSERT INTO hub_slack_workspace (
                team_id, team_name, app_id, bot_user_id, enabled, transport_mode, installed_by_user_id, reauth_reason, updated_at
              ) VALUES (
                'T05PANGRAM', 'Pangram Labs', 'A05B3HUB', 'U05BOT', 1, 'relay', 'U05BEN', NULL, '2026-12-08T22:00:00.000Z'
              )
            `;

          const beforeCount = relay.requests.length;
          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01HOME99",
          });
          yield* slack.disconnect({ clearTokens: true });
          expect(relay.requests.slice(beforeCount)).toEqual([]);
        }).pipe(Effect.provide(runtime.slackLayer));
      }
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "P1-2: full inbound queue returns retryable HTTP 503 for both events_api and interactive",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const workerBlocked = yield* Deferred.make<void>();
        const releaseWorker = yield* Deferred.make<void>();
        let blockedOnce = false;

        const blockingClientLayer = Layer.effect(
          SlackClient.SlackClient,
          Effect.gen(function* () {
            const real = yield* SlackClient.makeSlackClient().pipe(
              Effect.provide(FetchHttpClient.layer),
            );
            return SlackClient.SlackClient.of({
              ...real,
              conversationsHistory: (input) =>
                Effect.gen(function* () {
                  if (!blockedOnce) {
                    blockedOnce = true;
                    yield* Deferred.succeed(workerBlocked, undefined);
                    yield* Deferred.await(releaseWorker);
                  }
                  return yield* real.conversationsHistory(input);
                }),
            });
          }),
        );

        const runtime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          slackClientLayer: blockingClientLayer,
        });

        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Queue Cap" });
          yield* slack.startOAuth({ returnSurface: "web" });

          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-q-oauth",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-q",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T22:00:00.000Z",
            },
          });
          expect(
            (yield* slack.handleRelayEvent({
              proofToken: completed.token,
              rawBodyBytes: completed.bodyBytes,
              rawBodyText: completed.bodyText,
            })).accepted,
          ).toBe(true);
          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01HOMEQ",
          });

          // First event blocks inboundWorkerFiber inside conversationsHistory.
          const blocker = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "events_api",
              deliveryId: "del-blocker",
              teamId: "T05PANGRAM",
              installationId: "inst-q",
              envelope: {
                type: "event_callback",
                team_id: "T05PANGRAM",
                api_app_id: "A05B3HUB",
                event_id: "EvBlock0",
                event: {
                  type: "app_mention",
                  channel: "C01HOMEQ",
                  channel_type: "channel",
                  user: "U05BEN",
                  text: "<@U05BOT> alpha hello",
                  ts: "1733660300.000001",
                },
              },
            },
          });
          expect(
            yield* slack.handleRelayEvent({
              proofToken: blocker.token,
              rawBodyBytes: blocker.bodyBytes,
              rawBodyText: blocker.bodyText,
            }),
          ).toEqual({ accepted: true, kind: "events_api" });
          yield* Deferred.await(workerBlocked);

          // Fill all 256 slots in inboundQueue while the single worker fiber is blocked.
          for (let i = 0; i < 256; i += 1) {
            const filler = yield* signRelaySlackEvent({
              privateKey: keys.privateKey,
              issuer: relay.baseUrl,
              environmentId: ENV_ID,
              envelope: {
                kind: "events_api",
                deliveryId: `del-fill-${i}`,
                teamId: "T05PANGRAM",
                installationId: "inst-q",
                envelope: {
                  type: "event_callback",
                  team_id: "T05PANGRAM",
                  api_app_id: "A05B3HUB",
                  event_id: `EvFill${i}`,
                  event: {
                    type: "message",
                    channel: "D05BEN",
                    channel_type: "im",
                    user: "U05BEN",
                    text: `msg ${i}`,
                    ts: `1733660301.${String(i).padStart(6, "0")}`,
                  },
                },
              },
            });
            expect(
              yield* slack.handleRelayEvent({
                proofToken: filler.token,
                rawBodyBytes: filler.bodyBytes,
                rawBodyText: filler.bodyText,
              }),
            ).toEqual({ accepted: true, kind: "events_api" });
          }

          // Now verify both events_api and interactive return HTTP 503 through the HTTP boundary.
          const webHandler = HttpRouter.toWebHandler(
            ServerHttp.layerProjectHubSlackRelayEventRoute.pipe(
              Layer.provide(Layer.succeed(ProjectHubSlackService.ProjectHubSlackService, slack)),
            ),
          );
          try {
            const overflowEvent = yield* signRelaySlackEvent({
              privateKey: keys.privateKey,
              issuer: relay.baseUrl,
              environmentId: ENV_ID,
              envelope: {
                kind: "events_api",
                deliveryId: "del-overflow-event",
                teamId: "T05PANGRAM",
                installationId: "inst-q",
                envelope: {
                  type: "event_callback",
                  team_id: "T05PANGRAM",
                  api_app_id: "A05B3HUB",
                  event_id: "EvOverflow",
                  event: {
                    type: "message",
                    channel: "D05BEN",
                    channel_type: "im",
                    user: "U05BEN",
                    text: "overflow",
                    ts: "1733660399.000001",
                  },
                },
              },
            });
            const eventRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    [RELAY_SLACK_EVENT_HEADER]: overflowEvent.token,
                  },
                  body: overflowEvent.bodyText,
                }),
              ),
            );
            expect(eventRes.status).toBe(503);

            const overflowInteractive = yield* signRelaySlackEvent({
              privateKey: keys.privateKey,
              issuer: relay.baseUrl,
              environmentId: ENV_ID,
              envelope: {
                kind: "interactive",
                deliveryId: "del-overflow-interactive",
                teamId: "T05PANGRAM",
                installationId: "inst-q",
                payload: {
                  type: "block_actions",
                  team: { id: "T05PANGRAM" },
                  user: { id: "U05BEN" },
                  actions: [{ action_id: "hub_outbox_answer:0", value: "tok" }],
                },
              },
            });
            const interactiveRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    [RELAY_SLACK_EVENT_HEADER]: overflowInteractive.token,
                  },
                  body: overflowInteractive.bodyText,
                }),
              ),
            );
            expect(interactiveRes.status).toBe(503);
          } finally {
            yield* Deferred.succeed(releaseWorker, undefined);
            yield* Effect.promise(() => webHandler.dispose());
          }
        }).pipe(Effect.provide(runtime.slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "P1-3: slow status reconciliation that finishes after OAuth attempt expiry is rejected inside mutex",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const baseClock = yield* Clock.Clock;
        let clockOffsetMs = 0;
        const shiftingClock: Clock.Clock = Object.assign(Object.create(baseClock), {
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + clockOffsetMs,
          currentTimeMillis: Effect.sync(() => baseClock.currentTimeMillisUnsafe() + clockOffsetMs),
          currentTimeNanosUnsafe: () =>
            baseClock.currentTimeNanosUnsafe() + BigInt(clockOffsetMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(
            () => baseClock.currentTimeNanosUnsafe() + BigInt(clockOffsetMs) * 1_000_000n,
          ),
        });

        const runtime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });

        yield* Effect.gen(function* () {
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* slack.startOAuth({ returnSurface: "web" });

          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-exp",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T22:00:00.000Z",
            },
          };
          // Advance the clock past the 10-minute OAuth attempt TTL while GET /status is in flight.
          relay.state.onGetStatus = () => {
            clockOffsetMs = 10 * 60 * 1000 + 5_000;
            relay.state.onGetStatus = undefined;
          };

          const status = yield* slack.getStatus();
          expect(status.connectionState).toBe("disconnected");
          expect(status.teamId).toBeNull();
          expect(status.users).toEqual([]);
        }).pipe(
          Effect.provide(runtime.slackLayer),
          Effect.provideService(Clock.Clock, shiftingClock),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "P1-4 & P2-1: failed SQLite commit during BYO->Relay switch preserves BYO tokens, and canceling pending OAuth cancels remote state",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const byoClientLayer = Layer.effect(
          SlackClient.SlackClient,
          Effect.gen(function* () {
            const real = yield* SlackClient.makeSlackClient().pipe(
              Effect.provide(FetchHttpClient.layer),
            );
            return SlackClient.SlackClient.of({
              ...real,
              authTest: () =>
                Effect.succeed({
                  teamId: "T05PANGRAM",
                  teamName: "Pangram Labs",
                  botUserId: "U05BYOBOT",
                  botId: "B05BYOBOT",
                }),
              botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A05BYOAPP" }),
              openSocketConnection: () =>
                Effect.succeed({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
              runSocketSession: () => Effect.never,
            });
          }),
        );
        const runtime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          slackClientLayer: byoClientLayer,
        });

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const secretStore = yield* ServerSecretStore.ServerSecretStore;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          yield* slack.connect({
            appToken: "xapp-1-A05BYOAPP-1234",
            botToken: "xoxb-byo-9876",
            enabled: true,
          });
          expect((yield* slack.getStatus()).transportMode).toBe("socket_mode");

          // P2-1: Starting Relay OAuth from BYO Socket Mode and canceling calls remote DELETE while keeping BYO workspace.
          yield* slack.startOAuth({ returnSurface: "web" });
          const afterCancel = yield* slack.disconnect({ clearTokens: false });
          expect(afterCancel.transportMode).toBe("socket_mode");
          expect(afterCancel.appId).toBe("A05BYOAPP");
          expect(
            relay.requests.some(
              (req) => req.method === "DELETE" && req.path === "/v1/server/slack/installation",
            ),
          ).toBe(true);

          // P1-4: Simulate SQLite write failure during BYO -> Relay OAuth completion; BYO tokens MUST remain intact.
          yield* slack.startOAuth({ returnSurface: "web" });
          yield* db.sql`
            CREATE TRIGGER fail_workspace_relay_switch
            BEFORE UPDATE ON hub_slack_workspace
            BEGIN
              SELECT RAISE(ABORT, 'simulated_sqlite_failure');
            END
          `;
          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-p1-4-fail",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-fail",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T22:00:00.000Z",
            },
          });
          const failedRes = yield* slack.handleRelayEvent({
            proofToken: completed.token,
            rawBodyBytes: completed.bodyBytes,
            rawBodyText: completed.bodyText,
          });
          expect(failedRes).toEqual({
            accepted: false,
            status: 503,
            reason: "persistence_failed",
          });
          yield* db.sql`DROP TRIGGER fail_workspace_relay_switch`;

          const appSecret = yield* secretStore.get("project-hub-slack-app-token");
          const botSecret = yield* secretStore.get("project-hub-slack-bot-token");
          expect(Option.isSome(appSecret)).toBe(true);
          expect(Option.isSome(botSecret)).toBe(true);
          expect(new TextDecoder().decode(Option.getOrThrow(appSecret))).toBe(
            "xapp-1-A05BYOAPP-1234",
          );
          expect(new TextDecoder().decode(Option.getOrThrow(botSecret))).toBe("xoxb-byo-9876");
        }).pipe(Effect.provide(runtime.slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "P2-2: delayed superseded/revoked webhooks and stale status polls do not clobber a newer active connection",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const runtime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });

        yield* Effect.gen(function* () {
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* slack.startOAuth({ returnSurface: "web" });

          // Complete installation inst-new-2 and reflect it in authoritative relay status.
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-new-2",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T22:01:00.000Z",
            },
          };
          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-inst-new-2",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-new-2",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T22:01:00.000Z",
            },
          });
          expect(
            (yield* slack.handleRelayEvent({
              proofToken: completed.token,
              rawBodyBytes: completed.bodyBytes,
              rawBodyText: completed.bodyText,
            })).accepted,
          ).toBe(true);

          // Delayed revoked & superseded webhooks from prior installation inst-old-1 must NOT clobber inst-new-2.
          const delayedRevoked = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "revoked",
              deliveryId: "del-old-revoked",
              teamId: "T05PANGRAM",
              installationId: "inst-old-1",
              reason: "tokens_revoked",
            },
          });
          expect(
            yield* slack.handleRelayEvent({
              proofToken: delayedRevoked.token,
              rawBodyBytes: delayedRevoked.bodyBytes,
              rawBodyText: delayedRevoked.bodyText,
            }),
          ).toEqual({ accepted: true, kind: "revoked" });

          const delayedSuperseded = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "superseded",
              deliveryId: "del-old-superseded",
              teamId: "T05PANGRAM",
              installationId: "inst-old-1",
              supersededByEnvironmentId: EnvironmentId.make("env-other"),
            },
          });
          expect(
            yield* slack.handleRelayEvent({
              proofToken: delayedSuperseded.token,
              rawBodyBytes: delayedSuperseded.bodyBytes,
              rawBodyText: delayedSuperseded.bodyText,
            }),
          ).toEqual({ accepted: true, kind: "superseded" });

          const stillConnected = yield* slack.getStatus();
          expect(stillConnected.connectionState).toBe("connected");
          expect(stillConnected.teamId).toBe("T05PANGRAM");

          // Stale status poll returning installation:null while a newer OAuth completes concurrently must not overwrite it.
          let resolvePollStart!: () => void;
          const pollStarted = new Promise<void>((resolve) => {
            resolvePollStart = resolve;
          });
          let releaseStalePoll!: () => void;
          const stalePollGate = new Promise<void>((resolve) => {
            releaseStalePoll = resolve;
          });
          relay.state.statusResponse = { connected: false, installation: null };
          relay.state.onGetStatus = async () => {
            relay.state.onGetStatus = undefined;
            resolvePollStart();
            await stalePollGate;
          };

          const stalePollFiber = yield* Effect.forkScoped(slack.getStatus());
          yield* Effect.promise(() => pollStarted);

          // Complete a brand-new OAuth connection while the stale status poll is paused in flight.
          yield* slack.startOAuth({ returnSurface: "web" });
          const newerCompleted = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-inst-new-3",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-new-3",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T22:02:00.000Z",
            },
          });
          expect(
            (yield* slack.handleRelayEvent({
              proofToken: newerCompleted.token,
              rawBodyBytes: newerCompleted.bodyBytes,
              rawBodyText: newerCompleted.bodyText,
            })).accepted,
          ).toBe(true);

          // Release the stale poll; its installation:null snapshot must NOT wipe inst-new-3.
          releaseStalePoll();
          const pollResult = yield* Fiber.join(stalePollFiber);
          expect(pollResult.connectionState).toBe("connected");
          expect(pollResult.teamId).toBe("T05PANGRAM");
        }).pipe(Effect.provide(runtime.slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "P2-3 & P2-4: unchanged home channel retries PUT, failed PUT does not split local state, and tunnelReachable uses end-to-end reachability",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const runtime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          readyConnections: 4,
        });

        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Sync & Tunnel" });

          // P2-4: readyConnections=4 with origin 502 or broken DNS MUST report tunnelReachable=false.
          yield* Ref.set(
            runtime.reachabilityRef,
            Option.some({
              status: "unreachable",
              checkedAt: "2026-12-08T22:00:00.000Z",
              cause: "origin_unreachable",
              reason: "Tunnel returned 502.",
              hint: null,
              fix: "Restart T3 Code.",
            }),
          );
          expect((yield* slack.getStatus()).tunnelReachable).toBe(false);

          yield* Ref.set(
            runtime.reachabilityRef,
            Option.some({
              status: "unreachable",
              checkedAt: "2026-12-08T22:00:01.000Z",
              cause: "dns_failed",
              reason: "DNS failed.",
              hint: null,
              fix: "Relink.",
            }),
          );
          expect((yield* slack.getStatus()).tunnelReachable).toBe(false);

          yield* Ref.set(
            runtime.reachabilityRef,
            Option.some({
              status: "reachable",
              checkedAt: "2026-12-08T22:00:02.000Z",
              readyConnections: 4,
              protocol: "quic",
            }),
          );
          expect((yield* slack.getStatus()).tunnelReachable).toBe(true);

          // Connect Relay workspace while a pre-existing home channel already exists locally.
          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01PREEXIST",
          });
          relay.state.syncChannelsError = "forbidden";
          yield* slack.startOAuth({ returnSurface: "web" });
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-sync",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T22:03:00.000Z",
            },
          };
          expect((yield* slack.getStatus()).connectionState).toBe("connected");

          // P2-3: Clicking Save with the unchanged local homeChannelId MUST still issue PUT /v1/server/slack/routing.
          relay.state.syncChannelsError = "none";
          const putCountBefore = relay.requests.filter(
            (r) => r.method === "PUT" && r.path === "/v1/server/slack/routing",
          ).length;
          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01PREEXIST",
          });
          const putCountAfter = relay.requests.filter(
            (r) => r.method === "PUT" && r.path === "/v1/server/slack/routing",
          ).length;
          expect(putCountAfter).toBeGreaterThanOrEqual(putCountBefore + 1);

          // P2-3: Failed PUT (e.g., 500 when clearing homeChannelId) MUST fail the save without splitting local state.
          relay.state.syncChannelsError = "server_error";
          const clearFailExit = yield* Effect.exit(
            slack.updateHub({
              projectId: TEST_PROJECT_ID,
              enabled: true,
              handle: "alpha",
              homeChannelId: null,
            }),
          );
          expect(Exit.isFailure(clearFailExit)).toBe(true);
          const statusAfterFail = yield* slack.getStatus();
          expect(statusAfterFail.hubs[0]?.homeChannelId).toBe("C01PREEXIST");
        }).pipe(Effect.provide(runtime.slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);
