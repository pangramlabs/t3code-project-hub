import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Unify from "effect/Unify";
import * as Etag from "effect/http/Etag";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiScalar from "effect/http-api/HttpApiScalar";

import { RelayApi } from "@t3tools/contracts/relay";

import {
  RELAY_HTTP_ROUTER_CONFIG,
  traceRelayHttpRequestWith,
  withoutCapturedParentSpan,
} from "./http/Api.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as RelayHttpApi from "./http/Api.ts";
import * as RelayRateLimiter from "./http/RelayRateLimiter.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./zone.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "./deploymentConfig.ts";
import { RelayObservability } from "./observability.ts";
import * as Observability from "./observability.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as RelayShareIdentityAuth from "./auth/ShareIdentityAuth.ts";
import * as UserAdmission from "./auth/UserAdmission.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as RelayDb from "./db.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelaySlackDeliveryQueue,
  RelaySlackDeliveryDeadLetterQueue,
} from "./queues.ts";
import * as WebCrypto from "./WebCrypto.ts";
import * as FcmAssertionSigner from "./agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "./agentActivity/FcmClient.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as RelayConfiguration from "./Config.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "./t3chat/T3ChatAccounts.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as DatabaseHealth from "./databaseHealth.ts";
import * as AccountDeletion from "./accounts/AccountDeletion.ts";
import * as AccountEmails from "./accounts/AccountEmails.ts";
import * as HeldHooks from "./hooks/HeldHooks.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";
import * as ArtifactShares from "./shares/ArtifactShares.ts";
import * as ArtifactShareSyncNotifier from "./shares/ArtifactShareSyncNotifier.ts";
import * as SharedArtifactObjects from "./shares/SharedArtifactObjects.ts";
import * as SlackApiProxy from "./slack/SlackApiProxy.ts";
import * as SlackDeliveryQueue from "./slack/SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./slack/SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./slack/SlackOAuth.ts";
import * as SlackRateLimiter from "./slack/SlackRateLimiter.ts";
import * as SlackWebhookIngest from "./slack/SlackWebhookIngest.ts";

const layerWebcrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Relay API does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Relay API does not serve file responses");
  }),
});

const layerRelayApi = Layer.mergeAll(
  RelayHttpApi.layerHealthApi,
  RelayHttpApi.layerMetadataApi,
  RelayHttpApi.layerMobileApi,
  RelayHttpApi.layerClientApi,
  RelayHttpApi.layerTokenApi,
  RelayHttpApi.layerDpopClientApi,
  RelayHttpApi.layerServerApi,
  RelayHttpApi.layerArtifactSharesApi,
  RelayHttpApi.layerHostEnrollmentApi,
);

const CloudMintKeyPair = Alchemy.KeyPair("CloudMintKeyPair");
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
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
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const relayApiZone = yield* RelayApiZone;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const observability = yield* RelayObservability;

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
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const slackDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(slackDeliveryQueue);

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

    // `fetch` rebuilds its layers per request; share only completed decisions + expiry timestamps
    // across requests so a cancelled Worker request cannot strand another request's Clerk lookup.
    const userAdmissionCache = UserAdmission.makeDecisionCache();
    const shareIdentityCache = RelayShareIdentityAuth.makeShareIdentityCache();
    const layerSharedArtifactObjects = SharedArtifactObjects.layerCloudflareR2(
      sharedArtifactsBucket,
      alchemyRuntimeContext,
    );

    const layerRuntime = Layer.mergeAll(
      ArtifactShares.layer,
      MobileRegistrations.layer,
      SlackOAuth.layer,
      SlackApiProxy.layer,
    )
      .pipe(
        Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
        Layer.provideMerge(
          SlackDeliveryQueue.layerCloudflareQueues(slackDeliveryQueueSender, alchemyRuntimeContext),
        ),
        Layer.provideMerge(ArtifactShareSyncNotifier.layer),
        Layer.provideMerge(AgentActivityPublisher.layer),
        Layer.provideMerge(EnvironmentConnector.layer),
        Layer.provideMerge(
          HostRequests.layer.pipe(
            Layer.provideMerge(EnvironmentLinker.layer),
            Layer.provideMerge(
              Layer.mergeAll(HostRequests.layerStore, HostRequests.layerClerkAccountAddresses),
            ),
          ),
        ),
      )
      .pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            EnvironmentPublishSignatures.layer,
            ManagedEndpointReaper.layer,
            HeldHooks.layer,
            AccountDeletion.layer.pipe(
              Layer.provide(
                accountEmail !== null
                  ? AccountEmails.layer({
                      from: accountEmailSender.address,
                      send: (message) =>
                        accountEmail
                          .send(message)
                          .pipe(
                            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                          ),
                    })
                  : Layer.succeed(AccountEmails.AccountEmails, {
                      sendDeletionNotice: Effect.fn(
                        "relay.account_emails.send_deletion_notice_noop",
                      )(function* () {}),
                    }),
              ),
            ),
          ),
        ),
        Layer.provideMerge(
          ManagedEndpointProvider.layerCloudflareBindings(
            managedEndpointTunnelBinding,
            managedEndpointDnsBinding,
            alchemyRuntimeContext,
          ),
        ),
        Layer.provideMerge(DpopProofs.layer),
        Layer.provideMerge(ApnsDeliveries.layer),
        Layer.provideMerge(
          FcmDeliveries.layer.pipe(
            Layer.provide(
              Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
                send: Effect.fn("FcmDeliveryQueueSender.send")(
                  function* (body) {
                    return yield* fcmDeliveryQueueSender.send(body);
                  },
                  Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                ),
              }),
            ),
            Layer.provideMerge(
              FcmClient.layer.pipe(
                Layer.provide(FcmAssertionSigner.layer),
                Layer.provide(
                  Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle }),
                ),
              ),
            ),
          ),
        ),
        Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
        Layer.provideMerge(
          ApnsDeliveryQueue.layerCloudflareQueues(apnsDeliveryQueueSender, alchemyRuntimeContext),
        ),
        Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer, layerHookInbox)),
        Layer.provideMerge(EnvironmentCredentials.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            CloudflareApiPause.layer,
            EnvironmentLinks.layer,
            ManagedEndpointAllocations.layer,
            ManagedTunnelLimits.layer,
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
        Layer.provideMerge(DeliveryAttempts.layer),
        Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
        Layer.provideMerge(
          RelayDb.RelayTransactions.layer.pipe(
            Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db)),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            UserAdmission.layerWithCache(userAdmissionCache),
            RelayShareIdentityAuth.layerWithCache(shareIdentityCache),
            layerSharedArtifactObjects,
          ).pipe(
            Layer.provideMerge(Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings)),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            layerWebcrypto,
            Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle }),
          ),
        ),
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

    const layerApp = Layer.mergeAll(
      layerRelayApi.pipe(
        Layer.provide(layerHostRequestRateLimiter),
        Layer.provide(layerAgentActivityPublishRateLimiter),
      ),
      HookForwarder.layerApi.pipe(
        Layer.provide(HookForwarder.layer),
        Layer.provide(layerHookRateLimiter),
      ),
      MobileTelemetry.layerApi.pipe(Layer.provide(layerMobileTelemetry)),
      AccountDeletion.layerApi,
      SlackOAuth.layerPublicApi,
      SlackApiProxy.layerServerApi,
      SlackWebhookIngest.layerApi.pipe(Layer.provide(SlackWebhookIngest.layer)),
    ).pipe(
      Layer.provideMerge(RelayHttpApi.layerClientAuth),
      Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
      Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
      Layer.provide(layerRelayRateLimiter),
      Layer.provide(layerSlackRateLimiter),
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
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.fcm_delivery_queue.process_batch"),
          Stream.runForEach(FcmDeliveryQueueConsumer.processMessage),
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
          Effect.partition(
            [
              DpopProofs.DpopProofReplay.use((proofs) => proofs.pruneExpired),
              AgentActivityRows.AgentActivityRows.use((rows) => rows.prune),
              DeliveryAttempts.DeliveryAttempts.use((attempts) => attempts.pruneExpired),
              HostRequests.HostRequests.use((requests) => requests.pruneExpired),
              LiveActivities.LiveActivities.use((activities) => activities.clearExpiredAggregates),
              Devices.Devices.use((devices) => devices.pruneTokenless),
              EnvironmentLinks.EnvironmentLinks.use((links) => links.pruneRevoked),
              EnvironmentCredentials.EnvironmentCredentials.use(
                (credentials) => credentials.pruneRevoked,
              ),
            ],
            (cleanup) => Unify.unify(cleanup),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.flatMap(([, failures]) =>
              failures.length > 0
                ? Effect.logWarning("Failed to prune expired relay state", {
                    failures: failures.map((failure) => failure._tag),
                  })
                : Effect.void,
            ),
            Effect.andThen(
              SlackOAuth.SlackOAuth.pipe(Effect.flatMap((slack) => slack.pruneExpired)),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to prune expired relay state", { cause }),
            ),
          ),
          AccountDeletion.AccountDeletion.pipe(
            Effect.flatMap((accounts) => accounts.processPending.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.failed > 0
                ? Effect.logError("Account deletions failed; retrying next sweep", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logError("Failed to process account deletions", { cause }),
            ),
          ),
          ManagedEndpointReaper.ManagedEndpointReaper.pipe(
            Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.scanned > 0
                ? Effect.logInfo("Finished managed tunnel cleanup", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
            ),
          ),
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
          AgentActivityPublisher.AgentActivityPublisher.pipe(
            Effect.flatMap((publisher) => publisher.endIdleLiveActivities),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to end idle Live Activities", { cause }),
            ),
          ),
        ],
        { concurrency: 5, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    const fetch = Layer.merge(
      Layer.mergeAll(
        HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
          Layer.provide(layerApp),
        ),
        HttpApiScalar.layer(RelayApi, { path: "/docs" }),
        RelayHttpApi.layerDocsRedirectRoute,
      ).pipe(
        Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, RelayHttpApi.layerCors]),
      ),
      RelayHttpApi.layerNotFoundRoute,
    ).pipe(
      HttpRouter.toHttpEffect,
      Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
      withoutCapturedParentSpan,
      Effect.map((httpEffect) =>
        traceRelayHttpRequestWith(httpEffect, Layer.empty).pipe(
          Observability.withSchemaErrorSpanAttributes,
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
        Layer.provideMerge(Cloudflare.R2.ReadBucketBinding),
        Layer.provideMerge(Cloudflare.R2.ReadWriteBucketBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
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
