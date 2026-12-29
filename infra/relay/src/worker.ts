import * as Stream from "effect/Stream";
import * as RelayRateLimiter from "./http/RelayRateLimiter.ts";
import * as RelayShareIdentityAuth from "./auth/ShareIdentityAuth.ts";
import * as UserAdmission from "./auth/UserAdmission.ts";
import * as SharedArtifactObjects from "./shares/SharedArtifactObjects.ts";
import * as CanvasRoomClient from "./shares/CanvasRoomClient.ts";
import * as CanvasRoomObject from "./shares/CanvasRoomObject.ts";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as SlackDeliveryQueue from "./slack/SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./slack/SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./slack/SlackOAuth.ts";
import * as SlackRateLimiter from "./slack/SlackRateLimiter.ts";
import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpMiddleware from "effect/http/HttpMiddleware";

import * as AccountEmails from "./accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import { CloudMintKeyPair } from "./auth/CloudMintKeyPair.ts";
import * as ClerkHttpClient from "./auth/ClerkHttpClient.ts";
import * as IdentityProvider from "./auth/IdentityProvider.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as RelayConfiguration from "./Config.ts";
import * as DatabaseHealth from "./databaseHealth.ts";
import * as RelayDb from "./db.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "./deploymentConfig.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReleaseQueue from "./environments/ManagedEndpointReleaseQueue.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";
import * as Observability from "./observability.ts";
import { RelayObservability } from "./observability.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelayFcmDeliveryQueue,
  RelayTunnelReleaseDeadLetterQueue,
  RelayTunnelReleaseQueue,
  RelaySlackDeliveryQueue,
  RelaySlackDeliveryDeadLetterQueue,
} from "./queues.ts";
import * as RelayRuntime from "./runtime.ts";
import * as SharedCache from "./SharedCache.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./zone.ts";

const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});
// Replacing it only turns every cached connector token into a cache miss.
const ManagedEndpointConnectorTokenKey = Alchemy.makeRandom("ManagedEndpointConnectorTokenKey", {
  bytes: 32,
});

export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

export const layer = Api.make(
  RelayDeploymentConfig.pipe(
    Effect.map(({ relayPublicDomain }) => ({
      main: import.meta.filename,
      compatibility: {
        date: "2026-05-22",
        flags: ["nodejs_compat"],
      },
      // Requests run several Postgres queries in sequence. At the user's edge
      // each one paid the round trip to the database (~300 ms from JNB); next
      // to PlanetScale `us-west` the request pays that distance once.
      placement: { region: "aws:us-west-2" },
      domain: relayPublicDomain,
      observability: RELAY_WORKER_OBSERVABILITY,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    const { relayPublicOrigin, stage, relayApiZoneName } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* RelayApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* RelayFcmDeliveryDeadLetterQueue;
    const slackDeliveryQueue = yield* RelaySlackDeliveryQueue;
    const slackDeliveryDeadLetterQueue = yield* RelaySlackDeliveryDeadLetterQueue;
    const tunnelReleaseQueue = yield* RelayTunnelReleaseQueue;
    const tunnelReleaseDeadLetterQueue = yield* RelayTunnelReleaseDeadLetterQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const relayApiZone = yield* RelayApiZone;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const randomConnectorTokenKey = yield* ManagedEndpointConnectorTokenKey;
    const observability = yield* RelayObservability;
    const versionMetadata = yield* Cloudflare.Workers.VersionMetadata();

    const apnsEnabled = yield* Config.Boolean("APNS_ENABLED").pipe(Config.withDefault(true));
    const apnsCredentials = apnsEnabled
      ? {
          environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
          teamId: yield* Config.String("APNS_TEAM_ID"),
          keyId: yield* Config.String("APNS_KEY_ID"),
          bundleId: yield* Config.String("APNS_BUNDLE_ID"),
          privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
        }
      : null;
    const fcmServiceAccount = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const connectorTokenKey = yield* randomConnectorTokenKey;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const slackDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(slackDeliveryQueue);
    const tunnelReleaseQueueSender = yield* Cloudflare.Queues.WriteQueue(tunnelReleaseQueue);

    const clerkSecretKey = yield* Config.Redacted("CLERK_SECRET_KEY");
    const clerkPublishableKey = yield* Config.String("CLERK_PUBLISHABLE_KEY");
    const clerkJwtAudience = yield* Config.String("CLERK_JWT_AUDIENCE");
    const allowedUserIds = yield* RelayConfiguration.allowedUserIdsConfig;
    const clerkApprovalEnabled = yield* RelayConfiguration.clerkApprovalEnabledConfig;
    const allowedEmailDomains = yield* RelayConfiguration.allowedEmailDomainsConfig;
    const legacyManagedEndpointBaseDomains =
      yield* RelayConfiguration.legacyManagedEndpointBaseDomainsConfig;
    const clerkWebhookSigningSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("CLERK_WEBHOOK_SIGNING_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatLinkSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("T3CHAT_LINK_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatBaseUrl = Option.getOrUndefined(
      Option.map(
        Option.filter(
          yield* Config.option(Config.String("T3CHAT_URL")),
          (value) => value.trim().length > 0,
        ),
        (value) => value.trim(),
      ),
    );
    const slackAppId = Option.getOrUndefined(
      Option.map(
        Option.filter(
          yield* Config.option(Config.String("SLACK_APP_ID")),
          (value) => value.trim().length > 0,
        ),
        (value) => value.trim(),
      ),
    );
    const slackClientId = Option.getOrUndefined(
      Option.map(
        Option.filter(
          yield* Config.option(Config.String("SLACK_CLIENT_ID")),
          (value) => value.trim().length > 0,
        ),
        (value) => value.trim(),
      ),
    );
    const slackClientSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("SLACK_CLIENT_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const slackSigningSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("SLACK_SIGNING_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const slackTokenEncryptionKey = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("SLACK_TOKEN_ENCRYPTION_KEY")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );

    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;
    const relayHyperdrive = yield* RelayDb.RelayHyperdrive;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(relayHyperdrive);
    // Named statements collide behind Hyperdrive transaction pooling (Effect-TS/effect#8320); use unnamed statements.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });

    const managedEndpointTunnelBinding = yield* ManagedTunnelBinding.ManagedTunnel();
    const analyticsAccountId = yield* observability.analyticsToken.accountId;
    const analyticsTokenValue = yield* observability.analyticsToken.value;
    const hyperdriveId = yield* relayHyperdrive.hyperdriveId;
    const { database: planetscaleDatabase, branch: planetscaleBranch } =
      yield* RelayDb.PlanetscaleDatabase;
    const planetscaleOrganization = yield* planetscaleDatabase.organization;
    const planetscaleDatabaseName = yield* planetscaleDatabase.name;
    const planetscaleBranchName = planetscaleBranch
      ? yield* planetscaleBranch.name
      : yield* planetscaleDatabase.defaultBranch;
    // A read-only service token; stages without one skip the CPU reading.
    const planetscaleMetricsTokenId = yield* Config.option(
      Config.String("PLANETSCALE_METRICS_TOKEN_ID"),
    );
    const planetscaleMetricsToken = yield* Config.option(
      Config.Redacted("PLANETSCALE_METRICS_TOKEN"),
    );
    // Keep Worker custom-domain reconciliation ordered after API zone provisioning.
    yield* yield* relayApiZone.zoneId;
    const managedEndpointDnsBinding = yield* Cloudflare.DNS.ReadWriteDns(managedEndpointZone);
    const managedEndpointZoneName = yield* managedEndpointZone.name;
    const managedEndpointCleanupMode = yield* RelayConfiguration.managedEndpointCleanupModeConfig;
    const legacyManagedEndpointCleanupMode =
      yield* RelayConfiguration.legacyManagedEndpointCleanupModeConfig;
    const legacyTunnelGraceMinutes = Option.getOrUndefined(
      yield* RelayConfiguration.legacyTunnelGraceMinutesConfig,
    );
    // Endpoint keys and their hashes differ by stage, including in shared accounts.
    const hookRateLimit = yield* Cloudflare.RateLimit("HOOK_RATE_LIMIT", {
      namespaceId: 1001,
      simple: {
        limit: HookForwarder.RELAY_HOOK_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_RATE_LIMIT.periodSeconds,
      },
    });
    const hookEndpointRateLimit = yield* Cloudflare.RateLimit("HOOK_ENDPOINT_RATE_LIMIT", {
      namespaceId: 1002,
      simple: {
        limit: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.periodSeconds,
      },
    });
    const hookInboxes = yield* HookInboxObject.HookInboxObject;
    const canvasRooms = yield* CanvasRoomObject.CanvasRoomObject;
    const mobileTelemetryRateLimit = yield* Cloudflare.RateLimit("MOBILE_TELEMETRY_RATE_LIMIT", {
      namespaceId: 1003,
      simple: {
        limit: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.limit,
        period: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.periodSeconds,
      },
    });
    const relayAuthRateLimit = yield* Cloudflare.RateLimit("RELAY_AUTH_RATE_LIMIT", {
      namespaceId: 1004,
      simple: {
        limit: RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.periodSeconds,
      },
    });
    const relayLinkRateLimit = yield* Cloudflare.RateLimit("RELAY_LINK_RATE_LIMIT", {
      namespaceId: 1005,
      simple: {
        limit: RelayRateLimiter.RELAY_LINK_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_LINK_RATE_LIMIT.periodSeconds,
      },
    });
    const relayConnectRateLimit = yield* Cloudflare.RateLimit("RELAY_CONNECT_RATE_LIMIT", {
      namespaceId: 1006,
      simple: {
        limit: RelayRateLimiter.RELAY_CONNECT_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_CONNECT_RATE_LIMIT.periodSeconds,
      },
    });
    const shareViewRateLimit = yield* Cloudflare.RateLimit("SHARE_VIEW_RATE_LIMIT", {
      namespaceId: 1007,
      simple: {
        limit: RelayRateLimiter.RELAY_SHARE_VIEW_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_SHARE_VIEW_RATE_LIMIT.periodSeconds,
      },
    });
    const sharePublishRateLimit = yield* Cloudflare.RateLimit("SHARE_PUBLISH_RATE_LIMIT", {
      namespaceId: 1008,
      simple: {
        limit: RelayRateLimiter.RELAY_SHARE_PUBLISH_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_SHARE_PUBLISH_RATE_LIMIT.periodSeconds,
      },
    });
    const shareCommentRateLimit = yield* Cloudflare.RateLimit("SHARE_COMMENT_RATE_LIMIT", {
      namespaceId: 1009,
      simple: {
        limit: RelayRateLimiter.RELAY_SHARE_COMMENT_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_SHARE_COMMENT_RATE_LIMIT.periodSeconds,
      },
    });
    const shareReportRateLimit = yield* Cloudflare.RateLimit("SHARE_REPORT_RATE_LIMIT", {
      namespaceId: 1010,
      simple: {
        limit: RelayRateLimiter.RELAY_SHARE_REPORT_RATE_LIMIT.limit,
        period: RelayRateLimiter.RELAY_SHARE_REPORT_RATE_LIMIT.periodSeconds,
      },
    });
    const shareCommentShareRateLimit = yield* Cloudflare.RateLimit(
      "SHARE_COMMENT_SHARE_RATE_LIMIT",
      {
        namespaceId: 1011,
        simple: {
          limit: RelayRateLimiter.RELAY_SHARE_COMMENT_SHARE_RATE_LIMIT.limit,
          period: RelayRateLimiter.RELAY_SHARE_COMMENT_SHARE_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const slackOAuthRateLimit = yield* Cloudflare.RateLimit("SLACK_OAUTH_RATE_LIMIT", {
      namespaceId: 1012,
      simple: {
        limit: SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.limit,
        period: SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds,
      },
    });
    const slackWebhookRateLimit = yield* Cloudflare.RateLimit("SLACK_WEBHOOK_RATE_LIMIT", {
      namespaceId: 1013,
      simple: {
        limit: SlackRateLimiter.SLACK_WEBHOOK_RATE_LIMIT.limit,
        period: SlackRateLimiter.SLACK_WEBHOOK_RATE_LIMIT.periodSeconds,
      },
    });
    const slackApiProxyRateLimit = yield* Cloudflare.RateLimit("SLACK_API_PROXY_RATE_LIMIT", {
      namespaceId: 1014,
      simple: {
        limit: SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.limit,
        period: SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.periodSeconds,
      },
    });
    const hostRequestCreateRateLimit = yield* Cloudflare.RateLimit(
      "HOST_REQUEST_CREATE_RATE_LIMIT",
      {
        namespaceId: 1015,
        simple: {
          limit: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.limit,
          period: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const agentActivityPublishRateLimit = yield* Cloudflare.RateLimit(
      "AGENT_ACTIVITY_PUBLISH_RATE_LIMIT",
      {
        namespaceId: 1016,
        simple: {
          limit: AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.limit,
          period: AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const sharedArtifactsBucketResource = yield* SharedArtifactObjects.SharedArtifactsBucket;
    const sharedArtifactsBucket = yield* Cloudflare.R2.ReadWriteBucket(
      sharedArtifactsBucketResource,
    );
    const connectProofRateLimit = yield* Cloudflare.RateLimit("CONNECT_PROOF_RATE_LIMIT", {
      namespaceId: 1006,
      simple: {
        limit: EnvironmentConnector.CONNECT_PROOF_RATE_LIMIT.limit,
        period: EnvironmentConnector.CONNECT_PROOF_RATE_LIMIT.periodSeconds,
      },
    });
    const mobileSourceMaps = yield* Cloudflare.R2.ReadBucket(observability.mobileSourceMaps);
    const mobileTelemetryToken = yield* observability.mobileTelemetryIngestToken.token;
    const mobileTracesUrl = yield* observability.traces.otelTracesEndpoint;
    const mobileTracesDataset = yield* observability.traces.name;
    const mobileLogsUrl = yield* observability.mobileLogs.otelLogsEndpoint;
    const mobileLogsDataset = yield* observability.mobileLogs.name;
    const mobileMetricsUrl = yield* observability.mobileMetrics.otelMetricsEndpoint;
    const mobileMetricsDataset = yield* observability.mobileMetrics.name;

    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;

    const accountEmailEnabled = yield* Config.Boolean("RELAY_ACCOUNT_EMAIL_ENABLED").pipe(
      Config.withDefault(true),
    );
    // Every stage sends from the production subdomain; only production owns it.
    const accountEmailSender = AccountEmails.accountEmailSender(relayApiZoneName);
    let accountEmail = null;
    if (accountEmailEnabled) {
      if (stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE) {
        yield* Cloudflare.Email.SendingSubdomain("AccountEmailDomain", {
          zoneId: relayApiZone.zoneId,
          name: accountEmailSender.domain,
          previewEnabled: false,
        });
      }
      accountEmail = yield* Cloudflare.Email.Send(
        yield* Cloudflare.Email.SendEmail("ACCOUNT_EMAIL", {
          allowedSenderAddresses: [accountEmailSender.address],
        }),
      );
    }

    const loadSettings = Effect.gen(function* () {
      return RelayConfiguration.RelayConfiguration.of({
        relayIssuer: relayPublicOrigin,
        ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
        apns: apnsCredentials,
        apnsDeliveryJobSigningSecret: yield* apnsDeliveryJobSigningSecret,
        clerkSecretKey,
        clerkPublishableKey,
        clerkJwtAudience,
        ...(allowedUserIds ? { allowedUserIds } : {}),
        clerkApprovalEnabled,
        ...(allowedEmailDomains ? { allowedEmailDomains } : {}),
        ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
        cloudMintPrivateKey: yield* cloudMintPrivateKey,
        cloudMintPublicKey: yield* cloudMintPublicKey,
        managedEndpointBaseDomain: yield* managedEndpointZoneName,
        ...(legacyManagedEndpointBaseDomains ? { legacyManagedEndpointBaseDomains } : {}),
        managedEndpointNamespace: stage,
        managedEndpointCleanupMode,
        legacyManagedEndpointCleanupMode,
        ...(legacyTunnelGraceMinutes === undefined ? {} : { legacyTunnelGraceMinutes }),
        managedEndpointConnectorTokenKey: yield* connectorTokenKey,
        ...(t3ChatLinkSecret && t3ChatBaseUrl
          ? { t3Chat: { baseUrl: t3ChatBaseUrl, linkSecret: t3ChatLinkSecret } }
          : {}),
        ...(slackAppId &&
        slackClientId &&
        slackClientSecret &&
        slackSigningSecret &&
        slackTokenEncryptionKey
          ? {
              slack: {
                appId: slackAppId,
                clientId: slackClientId,
                clientSecret: slackClientSecret,
                signingSecret: slackSigningSecret,
                tokenEncryptionKey: slackTokenEncryptionKey,
              },
            }
          : {}),
      });
    });

    const inboxCall =
      <A>(operation: HookInbox.HookInboxError["operation"], endpointKey: string) =>
      (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        effect.pipe(
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catchCause((cause) =>
            Effect.fail(
              new HookInbox.HookInboxError({
                operation,
                endpointKey,
                cause: Cause.squash(cause),
              }),
            ),
          ),
        );
    const layerHookInbox = Layer.succeed(HookInbox.HookInbox, {
      hold: Effect.fn("HookInbox.hold")(function ({ endpointKey, baseUrl, hook }) {
        return hookInboxes
          .getByName(endpointKey)
          .hold(hook, baseUrl)
          .pipe(inboxCall("hold", endpointKey));
      }),
      wake: Effect.fn("HookInbox.wake")(function ({ endpointKey, baseUrl }) {
        return hookInboxes
          .getByName(endpointKey)
          .wake(baseUrl)
          .pipe(inboxCall("wake", endpointKey));
      }),
      clear: Effect.fn("HookInbox.clear")(function ({ endpointKey }) {
        return hookInboxes.getByName(endpointKey).clear().pipe(inboxCall("clear", endpointKey));
      }),
    });

    const canvasRoomCall =
      <A>(operation: CanvasRoomClient.CanvasRoomClientError["operation"], shareId: string) =>
      (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        effect.pipe(
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catchCause((cause) =>
            Effect.fail(
              new CanvasRoomClient.CanvasRoomClientError({
                operation,
                shareId,
                cause: Cause.squash(cause),
              }),
            ),
          ),
        );

    const layerCanvasRoomClient = Layer.succeed(CanvasRoomClient.CanvasRoomClient, {
      getGrantEpoch: Effect.fn("CanvasRoomClient.getGrantEpoch")(function (shareId) {
        return canvasRooms
          .getByName(shareId)
          .getGrantEpoch()
          .pipe(canvasRoomCall("getGrantEpoch", shareId));
      }),
      getState: Effect.fn("CanvasRoomClient.getState")(function* (shareId, options) {
        const rpc = yield* canvasRooms
          .getByName(shareId)
          .getState(options)
          .pipe(canvasRoomCall("getState", shareId));
        if (!rpc.ok) {
          return yield* new CanvasRoomClient.CanvasRoomProofReplayClientError({
            shareId,
            reason: rpc.errorMessage ?? "Canvas bridge proof replay or expiry detected.",
          });
        }
        let yjsState: Uint8Array | null = null;
        if (rpc.yjsStateBase64 !== null) {
          const decoded = Base64.decode(rpc.yjsStateBase64);
          if (Result.isFailure(decoded)) {
            return yield* new CanvasRoomClient.CanvasRoomClientError({
              operation: "getState",
              shareId,
              reason: "Durable Object returned malformed base64 state.",
              cause: decoded.failure,
            });
          }
          yjsState = decoded.success;
        }
        return {
          shareId: rpc.shareId,
          initialized: rpc.initialized,
          revision: rpc.revision,
          grantEpoch: rpc.grantEpoch,
          yjsState,
          canonicalDocumentJson: rpc.canonicalDocumentJson,
          hasExternalEdits: rpc.hasExternalEdits,
          terminatedReason: rpc.terminatedReason,
        };
      }),
      seedOrSync: Effect.fn("CanvasRoomClient.seedOrSync")(function* (input) {
        const rpc = yield* canvasRooms
          .getByName(input.shareId)
          .seedOrSync({
            shareId: input.shareId,
            ownerUserId: input.ownerUserId,
            environmentId: input.environmentId,
            yjsStateBase64: Base64.encode(input.yjsState),
            baseVersion: input.baseVersion,
            proof: input.proof,
          })
          .pipe(canvasRoomCall("seedOrSync", input.shareId));
        if (!rpc.ok) {
          if (rpc.errorCode === "proof_replay") {
            return yield* new CanvasRoomClient.CanvasRoomProofReplayClientError({
              shareId: input.shareId,
              reason: rpc.errorMessage ?? "Canvas bridge proof replay or expiry detected.",
            });
          }
          return yield* new CanvasRoomClient.CanvasRoomValidationClientError({
            shareId: input.shareId,
            reason: rpc.errorMessage ?? "Invalid canvas room seed payload.",
          });
        }
        const decoded = Base64.decode(rpc.yjsStateBase64);
        if (Result.isFailure(decoded)) {
          return yield* new CanvasRoomClient.CanvasRoomClientError({
            operation: "seedOrSync",
            shareId: input.shareId,
            reason: "Durable Object returned malformed base64 state.",
            cause: decoded.failure,
          });
        }
        return {
          shareId: rpc.shareId,
          revision: rpc.revision,
          grantEpoch: rpc.grantEpoch,
          yjsState: decoded.success,
        };
      }),
      enforceAccessUpdate: Effect.fn("CanvasRoomClient.enforceAccessUpdate")(
        function (shareId, policy) {
          return canvasRooms
            .getByName(shareId)
            .enforceAccessUpdate(policy)
            .pipe(canvasRoomCall("enforceAccessUpdate", shareId));
        },
      ),
      evictActor: Effect.fn("CanvasRoomClient.evictActor")(function (shareId, actorId, reason) {
        return canvasRooms
          .getByName(shareId)
          .evictActor(actorId, reason)
          .pipe(canvasRoomCall("evictActor", shareId));
      }),
      terminate: Effect.fn("CanvasRoomClient.terminate")(function (shareId, reason) {
        return canvasRooms
          .getByName(shareId)
          .terminate(reason)
          .pipe(canvasRoomCall("terminate", shareId));
      }),
      upgradeWebSocket: Effect.fn("CanvasRoomClient.upgradeWebSocket")(function* (input) {
        const headerPayload = CanvasRoomObject.encodeCanvasRoomDoConnectHeader(input.connect);
        const rawUrl =
          input.request.source instanceof Request
            ? input.request.source.url
            : `${relayPublicOrigin}${input.request.url}`;
        const doHeaders = new Headers();
        doHeaders.set("upgrade", "websocket");
        doHeaders.set("connection", "Upgrade");
        doHeaders.set(CanvasRoomObject.CANVAS_ROOM_DO_PEER_HEADER, headerPayload);
        if (input.selectedSubprotocol) {
          doHeaders.set(
            CanvasRoomObject.CANVAS_ROOM_DO_SUBPROTOCOL_HEADER,
            input.selectedSubprotocol,
          );
        }
        const doRequest = HttpServerRequest.fromWeb(
          new Request(rawUrl, {
            method: "GET",
            headers: doHeaders,
          }),
        );
        return yield* canvasRooms
          .getByName(input.shareId)
          .fetch(doRequest)
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
            Effect.catchCause((cause) =>
              Effect.fail(
                new CanvasRoomClient.CanvasRoomClientError({
                  operation: "upgradeWebSocket",
                  shareId: input.shareId,
                  cause: Cause.squash(cause),
                }),
              ),
            ),
          );
      }),
    });

    const userAdmissionCache = UserAdmission.makeDecisionCache();
    const shareIdentityCache = RelayShareIdentityAuth.makeShareIdentityCache();
    const layerSharedArtifactObjects = SharedArtifactObjects.layerCloudflareR2(
      sharedArtifactsBucket,
      alchemyRuntimeContext,
    );

    const layerConfig = Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings);
    const layerDb = Layer.succeed(RelayDb.RelayDb, db);
    const layerCloudflareClients = ManagedEndpointProvider.layerCloudflareClients(
      managedEndpointTunnelBinding,
      managedEndpointDnsBinding,
      alchemyRuntimeContext,
    );
    const layerApnsQueueSender = Layer.succeed(
      ApnsDeliveryQueue.ApnsDeliveryQueueSender,
      ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
        send: Effect.fn("ApnsDeliveryQueueSender.send")(
          function* (body) {
            return yield* apnsDeliveryQueueSender.send(body);
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerFcmQueueSender = Layer.succeed(
      FcmDeliveryQueueSender.FcmDeliveryQueueSender,
      FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
        send: Effect.fn("FcmDeliveryQueueSender.send")(
          function* (body) {
            return yield* fcmDeliveryQueueSender.send(body);
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerTunnelReleaseQueueSender = Layer.succeed(
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender,
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender.of({
        sendBatch: Effect.fn("ManagedEndpointReleaseQueueSender.sendBatch")(
          function* (jobs) {
            // Cloudflare accepts at most 100 messages per sendBatch call.
            yield* Effect.forEach(
              Arr.chunksOf(jobs, 100),
              (chunk) => tunnelReleaseQueueSender.sendBatch(chunk.map((body) => ({ body }))),
              { discard: true },
            );
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerAccountEmails =
      accountEmail === null
        ? Layer.succeed(AccountEmails.AccountEmails, {
            sendDeletionNotice: Effect.fn("AccountEmails.sendDeletionNotice")(() => Effect.void),
          })
        : AccountEmails.layer({
            from: accountEmailSender.address,
            send: (message) =>
              accountEmail
                .send(message)
                .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
          });

    const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
      Layer.provideMerge(
        layerCloudflareClients.pipe(
          Layer.provide(CloudflareApiPause.layer),
          Layer.provide(RelayRuntime.layerWebcrypto),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          layerHookInbox,
          layerCanvasRoomClient,
          SlackDeliveryQueue.layerCloudflareQueues(slackDeliveryQueueSender, alchemyRuntimeContext),
          UserAdmission.layerWithCache(userAdmissionCache),
          RelayShareIdentityAuth.layerWithCache(shareIdentityCache),
          layerSharedArtifactObjects,
          layerAccountEmails,
          layerApnsQueueSender,
          layerFcmQueueSender,
          layerTunnelReleaseQueueSender,
          SharedCache.layerCloudflare(relayPublicOrigin),
        ),
      ),
      Layer.provideMerge(
        IdentityProvider.layerClerk.pipe(
          Layer.provide(ClerkHttpClient.layer),
          Layer.provide(RelayRuntime.layerWebcrypto),
        ),
      ),
      Layer.provideMerge(layerDb),
      Layer.provideMerge(layerConfig),
    );

    // Fails open: a limiter outage must not drop webhooks or app telemetry.
    const allowWith =
      (
        limiter: typeof hookRateLimit,
        failedOpenAttribute = "relay.hook.rate_limiter_failed_open",
      ) =>
      (key: string): Effect.Effect<boolean> =>
        limiter.limit({ key }).pipe(
          Effect.map((result) => result.success),
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catch((error) =>
            Effect.logWarning("Rate limiter unavailable", { error: error.message }).pipe(
              Effect.andThen(Effect.annotateCurrentSpan({ [failedOpenAttribute]: true })),
              Effect.as(true),
            ),
          ),
        );
    const layerHookRateLimiter = Layer.succeed(HookForwarder.HookRateLimiter, {
      allowHook: allowWith(hookRateLimit),
      allowEndpoint: allowWith(hookEndpointRateLimit),
    });
    const layerSlackRateLimiter = Layer.succeed(SlackRateLimiter.SlackRateLimiter, {
      allowOAuth: allowWith(slackOAuthRateLimit, "relay.slack_oauth.rate_limiter_failed_open"),
      allowWebhookIp: allowWith(
        relayAuthRateLimit,
        "relay.slack_webhook_ip.rate_limiter_failed_open",
      ),
      allowWebhookTeam: allowWith(
        slackWebhookRateLimit,
        "relay.slack_webhook.rate_limiter_failed_open",
      ),
      allowApiProxy: allowWith(
        slackApiProxyRateLimit,
        "relay.slack_api_proxy.rate_limiter_failed_open",
      ),
    });
    const allowShareFailClosed = (
      bucket: RelayRateLimiter.RelayRateLimiterUnavailableError["bucket"],
      limiter: typeof shareViewRateLimit,
      failedClosedAttribute: string,
    ) =>
      RelayRateLimiter.makeFailClosedRateLimitCheck(
        bucket,
        (key) =>
          limiter
            .limit({ key })
            .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
        failedClosedAttribute,
      );
    const layerRelayRateLimiter = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
      allowAuth: allowWith(relayAuthRateLimit, "relay.auth.rate_limiter_failed_open"),
      allowLink: allowWith(relayLinkRateLimit, "relay.link.rate_limiter_failed_open"),
      allowConnect: allowWith(relayConnectRateLimit, "relay.connect.rate_limiter_failed_open"),
      allowShareView: allowShareFailClosed(
        "share_view",
        shareViewRateLimit,
        "relay.share_view.rate_limiter_failed_closed",
      ),
      allowSharePublish: allowShareFailClosed(
        "share_publish",
        sharePublishRateLimit,
        "relay.share_publish.rate_limiter_failed_closed",
      ),
      allowShareComment: allowShareFailClosed(
        "share_comment",
        shareCommentRateLimit,
        "relay.share_comment.rate_limiter_failed_closed",
      ),
      allowShareCommentShare: allowShareFailClosed(
        "share_comment_share",
        shareCommentShareRateLimit,
        "relay.share_comment_share.rate_limiter_failed_closed",
      ),
      allowShareReport: allowShareFailClosed(
        "share_report",
        shareReportRateLimit,
        "relay.share_report.rate_limiter_failed_closed",
      ),
    });
    const layerHostRequestRateLimiter = Layer.succeed(HostRequests.HostRequestRateLimiter, {
      allowCreate: allowWith(
        hostRequestCreateRateLimit,
        "relay.host_requests.rate_limiter_failed_open",
      ),
    });
    const layerConnectProofRateLimiter = Layer.succeed(
      EnvironmentConnector.ConnectProofRateLimiter,
      { allow: allowWith(connectProofRateLimit, "relay.connect.rate_limiter_failed_open") },
    );
    const layerAgentActivityPublishRateLimiter = Layer.succeed(
      AgentActivityPublisher.AgentActivityPublishRateLimiter,
      {
        allow: allowWith(
          agentActivityPublishRateLimit,
          "relay.agent_activity.rate_limiter_failed_open",
        ),
      },
    );

    // `fetch` rebuilds its layers per request; the source map cache must outlive one.
    const mobileSourceMapLookups = yield* MobileTelemetry.SourceMaps.pipe(
      Effect.provide(MobileTelemetry.layerSourceMaps),
      Effect.provideService(MobileTelemetry.SourceMapObjects, {
        get: (key) =>
          mobileSourceMaps.get(key).pipe(
            Effect.map((object) =>
              object === null
                ? undefined
                : {
                    size: object.size,
                    text: object.text().pipe(
                      Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                      Effect.mapError(
                        (cause) => new MobileTelemetry.SourceMapObjectError({ key, cause }),
                      ),
                    ),
                  },
            ),
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
            Effect.mapError((cause) => new MobileTelemetry.SourceMapObjectError({ key, cause })),
          ),
      }),
    );
    const layerMobileTelemetry = MobileTelemetry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.effect(
            MobileTelemetry.MobileTelemetrySettings,
            Effect.gen(function* () {
              return MobileTelemetry.MobileTelemetrySettings.of({
                axiomToken: yield* mobileTelemetryToken,
                destinations: {
                  traces: { url: yield* mobileTracesUrl, dataset: yield* mobileTracesDataset },
                  logs: { url: yield* mobileLogsUrl, dataset: yield* mobileLogsDataset },
                  metrics: { url: yield* mobileMetricsUrl, dataset: yield* mobileMetricsDataset },
                },
              });
            }),
          ),
          Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
            allow: allowWith(
              mobileTelemetryRateLimit,
              "relay.mobile_telemetry.rate_limiter_failed_open",
            ),
          }),
          Layer.succeed(MobileTelemetry.SourceMaps, mobileSourceMapLookups),
        ),
      ),
    );

    const layerApp = RelayRuntime.layerRelayHttpApp.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerHostRequestRateLimiter,
          layerAgentActivityPublishRateLimiter,
          layerConnectProofRateLimiter,
          layerHookRateLimiter,
          layerRelayRateLimiter,
          layerSlackRateLimiter,
          layerMobileTelemetry,
        ),
      ),
      Layer.provide(layerRuntime),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          deliveries.processBatch(stream),
        ).pipe(Effect.provide(layerRuntime)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        // Larger batches put a device's bursts of jobs together so stale ones can be skipped.
        batchSize: 100,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) => FcmDeliveryQueueConsumer.processBatch(stream).pipe(Effect.provide(layerRuntime)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      tunnelReleaseQueue,
      {
        batchSize: 20,
        // Each consumer deletes ~3 tunnels a second; three keep Cloudflare calls well under the
        // account limit while one sweep's 500 jobs drain in about a minute.
        maxConcurrency: 3,
        maxRetries: ManagedEndpointReleaseQueue.RELEASE_MAX_RETRIES,
        maxWaitTime: "5 seconds",
        retryDelay: "60 seconds",
        deadLetterQueue: tunnelReleaseDeadLetterQueue,
      },
      (stream) =>
        ManagedEndpointReleaseQueue.processBatch(stream).pipe(Effect.provide(layerRuntime)),
    );

    // Tunnel cleanup lists a little every minute: deletions follow the 5 minute grace closely and
    // each sweep stays short.
    yield* Cloudflare.Workers.cron("* * * * *", () =>
      RelayRuntime.runRelayCronTunnelReaper.pipe(
        Effect.withSpan("relay.cron.tunnel_reaper"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      slackDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: SlackDeliveryQueueConsumer.SLACK_DELIVERY_MAX_RETRIES,
        maxWaitTime: "1 second",
        retryDelay: "5 seconds",
        deadLetterQueue: slackDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.slack_delivery_queue.process_batch"),
          Stream.runForEach(SlackDeliveryQueueConsumer.processMessage),
          Effect.provide(layerRuntime),
        ),
    );

    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      Effect.all(
        [
          RelayRuntime.runRelayCronPrune,
          SlackOAuth.SlackOAuth.use((slack) => slack.pruneExpired).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to prune expired Slack state", { cause }),
            ),
          ),
          RelayRuntime.runRelayCronAccountDeletions,
          Effect.gen(function* () {
            const planetscale =
              Option.isSome(planetscaleMetricsTokenId) && Option.isSome(planetscaleMetricsToken)
                ? {
                    organization: yield* planetscaleOrganization,
                    database: yield* planetscaleDatabaseName,
                    branch: yield* planetscaleBranchName,
                    tokenId: planetscaleMetricsTokenId.value,
                    token: planetscaleMetricsToken.value,
                  }
                : undefined;
            yield* DatabaseHealth.sample({
              planetscale,
              hyperdrive: Effect.all({
                accountId: analyticsAccountId,
                apiToken: analyticsTokenValue,
                configId: hyperdriveId,
              }),
            });
          }).pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
          RelayRuntime.runRelayCronIdleLiveActivities,
        ],
        { concurrency: 5, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    // Tags every request span with the deployed version, so errors split cleanly across deploys.
    const fetch = RelayRuntime.makeRelayHttpEffect(layerApp).pipe(
      Effect.map((handle) =>
        Effect.flatMap(versionMetadata, ({ id, tag }) =>
          handle.pipe(
            Effect.annotateSpans({
              "cloudflare.script_version.id": id,
              "cloudflare.script_version.tag": tag,
            }),
          ),
        ),
      ),
    );

    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(Cloudflare.Hyperdrive.ConnectBinding),
        Layer.provideMerge(Cloudflare.Workers.CronEventSourceLive),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(ManagedTunnelBinding.ManagedTunnelBinding),
        Layer.provideMerge(Cloudflare.DNS.ReadWriteDnsHttp),
        Layer.provideMerge(Cloudflare.Workers.RateLimitBinding),
        Layer.provideMerge(Cloudflare.Workers.VersionMetadataBinding),
        Layer.provideMerge(Cloudflare.R2.ReadBucketBinding),
        Layer.provideMerge(Cloudflare.R2.ReadWriteBucketBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
        Layer.provideMerge(
          CanvasRoomObject.layer.pipe(Layer.provide(Cloudflare.R2.ReadWriteBucketBinding)),
        ),
        // Disable the duplicate runtime span; ours applies route/header/token redaction and rejects sender traceparent.
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
        Layer.provideMerge(
          Layer.unwrap(
            Effect.map(RelayObservability, (observability) =>
              Axiom.Telemetry({
                serviceName: "t3code-relay",
                token: observability.workerIngestToken,
                traces: observability.traces,
              }),
            ),
          ),
        ),
      ),
    ),
  ),
);

export default layer;
