import type * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RelaySlackDeliveryEnvelope,
  type RelaySlackEventProofPayload,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_SLACK_EVENT_HEADER,
  RELAY_SLACK_EVENT_TYP,
} from "@t3tools/shared/relayJwt";
import { and, desc, eq, gt, isNull, lt, or } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayDb from "../db.ts";
import { isAllowedManagedEndpointHostname } from "../deploymentConfig.ts";
import { withoutRedirects } from "../environments/EnvironmentConnector.ts";
import { TUNNEL_OFFLINE_STATUS } from "../hooks/upstream.ts";
import {
  relayEnvironmentLinks,
  relaySlackAliasRoutes,
  relaySlackChannelRoutes,
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { decryptBotToken, sha256Hex } from "./SlackCrypto.ts";
import {
  decodeSlackDeliveryJob,
  SlackDeliveryQueueSender,
  type SlackDeliveryJob,
  type SlackDeliveryOfflineReplyContext,
} from "./SlackDeliveryQueue.ts";

const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const SLACK_RELAY_EVENT_TIMEOUT = Duration.seconds(8);
const SLACK_OFFLINE_NOTICE_TIMEOUT = Duration.seconds(4);
const SLACK_EVENT_JWT_TTL_SECONDS = 120;
const OFFLINE_NOTICE_COOLDOWN_MS = 5 * 60 * 1_000;
export const SLACK_DELIVERY_MAX_RETRIES = 1;
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
const encodeRelaySlackDeliveryEnvelopeJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(RelaySlackDeliveryEnvelope),
);

export class SlackDeliveryPersistenceError extends Schema.TaggedError<SlackDeliveryPersistenceError>()(
  "SlackDeliveryPersistenceError",
  { cause: Schema.Defect() },
) {}

class SlackOfflineNoticeError extends Schema.TaggedError<SlackOfflineNoticeError>()(
  "SlackOfflineNoticeError",
  { reason: Schema.String },
) {}

export type SlackTunnelDeliveryOutcome =
  | { readonly outcome: "delivered" }
  | { readonly outcome: "tunnel_offline"; readonly environmentLabel: string }
  | {
      readonly outcome: "transient_failure";
      readonly environmentLabel: string;
      readonly reason: string;
      readonly allowOfflineNotice: boolean;
    }
  | { readonly outcome: "permanent_drop"; readonly reason: string };

function isContentEnvelope(envelope: RelaySlackDeliveryEnvelope): boolean {
  return envelope.kind === "events_api" || envelope.kind === "interactive";
}

/** Strict SSRF guard for Slack interactivity `response_url` callbacks. */
export function isAllowedSlackResponseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname.toLowerCase() !== "hooks.slack.com") return false;
    if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
    return parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

function resolveManagedSlackRelayEventUrl(
  rawBaseUrl: string,
  config: RelayConfiguration.RelayConfiguration["Service"],
): string | null {
  try {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== "https:") return null;
    if (
      !config.managedEndpointBaseDomain ||
      !isAllowedManagedEndpointHostname(
        parsed.hostname,
        config.managedEndpointBaseDomain,
        config.legacyManagedEndpointBaseDomains,
      )
    ) {
      return null;
    }
    const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
    return `${base}/api/project-hub/slack/relay-event`;
  } catch {
    return null;
  }
}

const drainResponseBody = (response: HttpClientResponse.HttpClientResponse) => {
  const webResponse = HttpClientResponse.toWeb(response);
  if (Option.isSome(webResponse)) {
    return Effect.promise(
      () => webResponse.value.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
    );
  }
  return response.stream.pipe(Stream.take(0), Stream.runDrain, Effect.ignore);
};

export class SlackDeliveryService extends Context.Service<
  SlackDeliveryService,
  {
    readonly deliverToTunnel: (job: SlackDeliveryJob) => Effect.Effect<SlackTunnelDeliveryOutcome>;
    readonly processJob: (
      rawBody: unknown,
      options: { readonly isFinalAttempt: boolean },
    ) => Effect.Effect<"ack" | "retry">;
    readonly revokeWorkspace: (input: {
      readonly teamId: string;
      readonly reason: "app_uninstalled" | "tokens_revoked";
      readonly enqueueNotifications: boolean;
    }) => Effect.Effect<{ readonly affectedInstallations: number }, SlackDeliveryPersistenceError>;
  }
>()("t3code-relay/slack/SlackDeliveryQueueConsumer/SlackDeliveryService") {}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signer = yield* CloudMintSigner.CloudMintSigner;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const webCrypto = yield* WebCrypto.WebCrypto;
  const httpClient = yield* HttpClient.HttpClient;
  const queueSender = yield* SlackDeliveryQueueSender;

  const isInstallationAndOwnerLinkActive = (input: {
    readonly installationId: string;
    readonly teamId: string;
    readonly ownerUserId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
  }) =>
    db
      .select({ installationId: relaySlackInstallations.installationId })
      .from(relaySlackInstallations)
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .innerJoin(
        relayEnvironmentLinks,
        and(
          eq(relayEnvironmentLinks.userId, relaySlackInstallations.ownerUserId),
          eq(relayEnvironmentLinks.environmentId, relaySlackInstallations.environmentId),
          eq(
            relayEnvironmentLinks.environmentPublicKey,
            relaySlackInstallations.environmentPublicKey,
          ),
          isNull(relayEnvironmentLinks.revokedAt),
        ),
      )
      .where(
        and(
          eq(relaySlackInstallations.installationId, input.installationId),
          eq(relaySlackInstallations.teamId, input.teamId),
          eq(relaySlackInstallations.ownerUserId, input.ownerUserId),
          eq(relaySlackInstallations.environmentId, input.environmentId),
          eq(relaySlackInstallations.environmentPublicKey, input.environmentPublicKey),
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows) => rows.length > 0));

  const claimOfflineNoticeSlot = Effect.fn("relay.slack.delivery.claimOfflineNoticeSlot")(
    function* (reply: SlackDeliveryOfflineReplyContext) {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const cutoffIso = DateTime.formatIso(
        DateTime.subtractDuration(now, Duration.millis(OFFLINE_NOTICE_COOLDOWN_MS)),
      );

      if (reply.isDm) {
        const claimed = yield* db
          .update(relaySlackInstallations)
          .set({ lastOfflineNoticeAt: nowIso })
          .where(
            and(
              eq(relaySlackInstallations.installationId, reply.installationId),
              eq(relaySlackInstallations.teamId, reply.teamId),
              eq(relaySlackInstallations.status, "active"),
              or(
                isNull(relaySlackInstallations.lastOfflineNoticeAt),
                lt(relaySlackInstallations.lastOfflineNoticeAt, cutoffIso),
              ),
            ),
          )
          .returning({ installationId: relaySlackInstallations.installationId });
        return claimed.length === 1;
      }

      const claimed = yield* db
        .update(relaySlackThreadRoutes)
        .set({ lastOfflineNoticeAt: nowIso })
        .where(
          and(
            eq(relaySlackThreadRoutes.teamId, reply.teamId),
            eq(relaySlackThreadRoutes.channelId, reply.channelId),
            eq(relaySlackThreadRoutes.threadTs, reply.threadTs),
            eq(relaySlackThreadRoutes.installationId, reply.installationId),
            or(
              isNull(relaySlackThreadRoutes.lastOfflineNoticeAt),
              lt(relaySlackThreadRoutes.lastOfflineNoticeAt, cutoffIso),
            ),
          ),
        )
        .returning({ threadTs: relaySlackThreadRoutes.threadTs });
      if (claimed.length === 1) {
        return true;
      }

      // If this installation owns the primary route and missed the update above, it is within its
      // per-thread cooldown window.
      const ownsPrimaryRoute = yield* db
        .select({ threadTs: relaySlackThreadRoutes.threadTs })
        .from(relaySlackThreadRoutes)
        .where(
          and(
            eq(relaySlackThreadRoutes.teamId, reply.teamId),
            eq(relaySlackThreadRoutes.channelId, reply.channelId),
            eq(relaySlackThreadRoutes.threadTs, reply.threadTs),
            eq(relaySlackThreadRoutes.installationId, reply.installationId),
          ),
        )
        .limit(1);
      if (ownsPrimaryRoute.length > 0) {
        return false;
      }

      // Grant-only fanned-out installations do not own the primary thread route row; verify an
      // active thread grant and gate cooldown atomically on the installation row.
      const activeGrant = yield* db
        .select({ threadTs: relaySlackThreadGrants.threadTs })
        .from(relaySlackThreadGrants)
        .where(
          and(
            eq(relaySlackThreadGrants.teamId, reply.teamId),
            eq(relaySlackThreadGrants.channelId, reply.channelId),
            eq(relaySlackThreadGrants.threadTs, reply.threadTs),
            eq(relaySlackThreadGrants.installationId, reply.installationId),
            gt(relaySlackThreadGrants.expiresAt, nowIso),
          ),
        )
        .limit(1);
      if (activeGrant.length === 0) {
        return false;
      }
      const claimedGrantCooldown = yield* db
        .update(relaySlackInstallations)
        .set({ lastOfflineNoticeAt: nowIso })
        .where(
          and(
            eq(relaySlackInstallations.installationId, reply.installationId),
            eq(relaySlackInstallations.teamId, reply.teamId),
            eq(relaySlackInstallations.status, "active"),
            or(
              isNull(relaySlackInstallations.lastOfflineNoticeAt),
              lt(relaySlackInstallations.lastOfflineNoticeAt, cutoffIso),
            ),
          ),
        )
        .returning({ installationId: relaySlackInstallations.installationId });
      return claimedGrantCooldown.length === 1;
    },
  );

  const sendOfflineNotice = Effect.fn("relay.slack.delivery.sendOfflineNotice")(function* (
    job: SlackDeliveryJob,
    reply: SlackDeliveryOfflineReplyContext,
    environmentLabel: string,
  ) {
    // Re-verify active installation and owner link before posting any offline notice.
    const stillActive = yield* isInstallationAndOwnerLinkActive({
      installationId: reply.installationId,
      teamId: reply.teamId,
      ownerUserId: job.ownerUserId,
      environmentId: job.environmentId,
      environmentPublicKey: job.environmentPublicKey,
    });
    if (!stillActive) {
      return;
    }

    const allowed = yield* claimOfflineNoticeSlot(reply);
    if (!allowed) {
      return;
    }

    const safeLabel = environmentLabel.trim().length > 0 ? environmentLabel.trim() : "B3";
    if (reply.kind === "interactive_ephemeral") {
      if (!reply.responseUrl || !isAllowedSlackResponseUrl(reply.responseUrl)) {
        return;
      }
      const request = yield* HttpClientRequest.post(reply.responseUrl).pipe(
        HttpClientRequest.bodyJson({
          response_type: "ephemeral",
          replace_original: false,
          text: `Your B3 environment (\`${safeLabel}\`) is currently offline. Start B3 and try again when ready.`,
        }),
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- strip body serialization error to keep Slack offline notice opaque
          () => new SlackOfflineNoticeError({ reason: "interactive_notice_serialization_failed" }),
        ),
      );
      const response = yield* withoutRedirects(httpClient.execute(request)).pipe(
        // Disable HTTP tracing and strip URL-bearing errors so Slack's bearer response_url never leaks.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(SLACK_OFFLINE_NOTICE_TIMEOUT),
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- strips raw HTTP error so Slack bearer response_url never leaks
          () => new SlackOfflineNoticeError({ reason: "interactive_notice_request_failed" }),
        ),
      );
      yield* drainResponseBody(response);
      return;
    }

    const slackConfig = config.slack;
    if (slackConfig === undefined) return;
    const workspaces = yield* db
      .select({
        appId: relaySlackWorkspaces.appId,
        botTokenCiphertext: relaySlackWorkspaces.botTokenCiphertext,
        botTokenIv: relaySlackWorkspaces.botTokenIv,
        status: relaySlackWorkspaces.status,
      })
      .from(relaySlackWorkspaces)
      .where(eq(relaySlackWorkspaces.teamId, reply.teamId))
      .limit(1);
    const workspace = workspaces[0];
    if (
      !workspace ||
      workspace.status !== "active" ||
      !workspace.botTokenCiphertext ||
      !workspace.botTokenIv
    ) {
      return;
    }

    const botToken = yield* decryptBotToken({
      key: slackConfig.tokenEncryptionKey,
      ciphertextBase64: workspace.botTokenCiphertext,
      ivBase64: workspace.botTokenIv,
      teamId: reply.teamId,
      appId: workspace.appId,
    }).pipe(Effect.provideService(WebCrypto.WebCrypto, webCrypto));

    const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/u, "");
    const request = yield* HttpClientRequest.post(`${apiBaseUrl}/chat.postMessage`).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${botToken}`),
      HttpClientRequest.bodyJson({
        channel: reply.channelId,
        ...(reply.isDm ? {} : { thread_ts: reply.threadTs }),
        text: `Your B3 environment (\`${safeLabel}\`) is currently offline. Start B3 and resend when ready.`,
      }),
    );
    const response = yield* withoutRedirects(httpClient.execute(request)).pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(SLACK_OFFLINE_NOTICE_TIMEOUT),
    );
    yield* drainResponseBody(response);
  });

  const deliverToTunnel = Effect.fn("relay.slack.delivery.deliverToTunnel")(function* (
    job: SlackDeliveryJob,
  ): Effect.fn.Return<SlackTunnelDeliveryOutcome> {
    const linksResult = yield* db
      .select({
        endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
        endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
        environmentLabel: relayEnvironmentLinks.environmentLabel,
      })
      .from(relayEnvironmentLinks)
      .where(
        and(
          eq(relayEnvironmentLinks.userId, job.ownerUserId),
          eq(relayEnvironmentLinks.environmentId, job.environmentId),
          eq(relayEnvironmentLinks.environmentPublicKey, job.environmentPublicKey),
          isNull(relayEnvironmentLinks.revokedAt),
        ),
      )
      .orderBy(desc(relayEnvironmentLinks.updatedAt))
      .limit(1)
      .pipe(Effect.result);

    if (Result.isFailure(linksResult)) {
      return {
        outcome: "transient_failure",
        environmentLabel: "",
        reason: "link_lookup_failed",
        allowOfflineNotice: false,
      };
    }

    const link = linksResult.success[0];
    if (!link || link.endpointProviderKind === "manual") {
      return { outcome: "permanent_drop", reason: "no_managed_link" };
    }

    if (isContentEnvelope(job.envelope)) {
      const activeResult = yield* isInstallationAndOwnerLinkActive({
        installationId: job.envelope.installationId,
        teamId: job.envelope.teamId,
        ownerUserId: job.ownerUserId,
        environmentId: job.environmentId,
        environmentPublicKey: job.environmentPublicKey,
      }).pipe(Effect.result);
      if (Result.isFailure(activeResult)) {
        return {
          outcome: "transient_failure",
          environmentLabel: link.environmentLabel,
          reason: "installation_lookup_failed",
          allowOfflineNotice: false,
        };
      }
      if (!activeResult.success) {
        return { outcome: "permanent_drop", reason: "installation_inactive_or_superseded" };
      }
    }

    const url = resolveManagedSlackRelayEventUrl(link.endpointHttpBaseUrl, config);
    if (url === null) {
      return { outcome: "permanent_drop", reason: "invalid_managed_url" };
    }

    const bodyText = yield* encodeRelaySlackDeliveryEnvelopeJson(job.envelope).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (bodyText === null) {
      return { outcome: "permanent_drop", reason: "encode_failed" };
    }
    const bodySha256 = yield* sha256Hex(bodyText).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.orElseSucceed(() => null),
    );
    if (bodySha256 === null) {
      return {
        outcome: "transient_failure",
        environmentLabel: link.environmentLabel,
        reason: "hash_failed",
        allowOfflineNotice: false,
      };
    }

    const now = yield* DateTime.now;
    const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
    const jti = yield* random.uuidV4();
    const claims: RelaySlackEventProofPayload = {
      iss: normalizeRelayIssuer(config.relayIssuer),
      aud: `t3-env:${job.environmentId}`,
      sub: job.ownerUserId,
      jti,
      iat: nowSeconds,
      exp: nowSeconds + SLACK_EVENT_JWT_TTL_SECONDS,
      environmentId: EnvironmentId.make(job.environmentId),
      deliveryId: job.deliveryId,
      kind: job.envelope.kind,
      bodySha256,
    };
    const proof = yield* signer
      .sign({
        typ: RELAY_SLACK_EVENT_TYP,
        payload: claims,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (proof === null) {
      return {
        outcome: "transient_failure",
        environmentLabel: link.environmentLabel,
        reason: "sign_failed",
        allowOfflineNotice: false,
      };
    }

    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeader(RELAY_SLACK_EVENT_HEADER, proof),
      HttpClientRequest.bodyText(bodyText, "application/json"),
    );

    const responseOption = yield* withoutRedirects(httpClient.execute(request)).pipe(
      Effect.timeoutOption(SLACK_RELAY_EVENT_TIMEOUT),
      Effect.catchCause(() => Effect.succeed(Option.none<HttpClientResponse.HttpClientResponse>())),
    );
    if (Option.isNone(responseOption)) {
      return {
        outcome: "transient_failure",
        environmentLabel: link.environmentLabel,
        reason: "request_failed_or_timed_out",
        allowOfflineNotice: true,
      };
    }
    const response = responseOption.value;
    yield* drainResponseBody(response);

    if (response.status >= 200 && response.status < 300) {
      return { outcome: "delivered" };
    }
    if (response.status === TUNNEL_OFFLINE_STATUS) {
      return {
        outcome: "tunnel_offline",
        environmentLabel: link.environmentLabel,
      };
    }
    if (TRANSIENT_HTTP_STATUSES.has(response.status)) {
      return {
        outcome: "transient_failure",
        environmentLabel: link.environmentLabel,
        reason: `http_${response.status}`,
        allowOfflineNotice: true,
      };
    }
    return {
      outcome: "permanent_drop",
      reason: `http_${response.status}`,
    };
  });

  const revokeWorkspace = Effect.fn("relay.slack.delivery.revokeWorkspace")(function* (input: {
    readonly teamId: string;
    readonly reason: "app_uninstalled" | "tokens_revoked";
    readonly enqueueNotifications: boolean;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const affected = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* db
            .update(relaySlackWorkspaces)
            .set({
              status: "revoked",
              botTokenCiphertext: null,
              botTokenIv: null,
              revokedAt: nowIso,
              updatedAt: nowIso,
            })
            .where(eq(relaySlackWorkspaces.teamId, input.teamId));

          yield* db
            .delete(relaySlackChannelRoutes)
            .where(eq(relaySlackChannelRoutes.teamId, input.teamId));

          yield* db
            .delete(relaySlackAliasRoutes)
            .where(eq(relaySlackAliasRoutes.teamId, input.teamId));

          return yield* db
            .update(relaySlackInstallations)
            .set({
              status: "reauth_required",
              updatedAt: nowIso,
            })
            .where(eq(relaySlackInstallations.teamId, input.teamId))
            .returning({
              installationId: relaySlackInstallations.installationId,
              ownerUserId: relaySlackInstallations.ownerUserId,
              environmentId: relaySlackInstallations.environmentId,
              environmentPublicKey: relaySlackInstallations.environmentPublicKey,
            });
        }),
      )
      .pipe(Effect.mapError((cause) => new SlackDeliveryPersistenceError({ cause })));

    if (input.enqueueNotifications) {
      for (const installation of affected) {
        const deliveryId = yield* random.uuidV4();
        yield* queueSender
          .send({
            deliveryId,
            ownerUserId: installation.ownerUserId,
            environmentId: installation.environmentId,
            environmentPublicKey: installation.environmentPublicKey,
            envelope: {
              kind: "revoked",
              deliveryId,
              teamId: input.teamId,
              installationId: installation.installationId,
              reason: input.reason,
            },
          })
          .pipe(Effect.mapError((cause) => new SlackDeliveryPersistenceError({ cause })));
      }
    }

    return { affectedInstallations: affected.length };
  });

  const processJob = Effect.fn("relay.slack.delivery.processJob")(function* (
    rawBody: unknown,
    options: { readonly isFinalAttempt: boolean },
  ): Effect.fn.Return<"ack" | "retry"> {
    const parsed = yield* decodeSlackDeliveryJob(rawBody).pipe(Effect.option);
    if (Option.isNone(parsed)) {
      yield* Effect.logWarning("Dropping malformed Slack delivery queue job");
      return "ack";
    }
    const job = parsed.value;
    const result = yield* deliverToTunnel(job);
    if (result.outcome === "delivered" || result.outcome === "permanent_drop") {
      return "ack";
    }
    if (result.outcome === "tunnel_offline") {
      if (job.offlineReply !== undefined) {
        yield* sendOfflineNotice(job, job.offlineReply, result.environmentLabel).pipe(
          Effect.catchCause(() =>
            Effect.logWarning("Failed to send Slack offline notice", {
              deliveryId: job.deliveryId,
              offlineReplyKind: job.offlineReply?.kind,
            }),
          ),
        );
      }
      return "ack";
    }
    // Retry unresolved DB/signing failures even on the final attempt so Cloudflare Queues sends them to the DLQ.
    if (options.isFinalAttempt && result.allowOfflineNotice && job.offlineReply !== undefined) {
      yield* sendOfflineNotice(job, job.offlineReply, result.environmentLabel).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Failed to send Slack offline notice", {
            deliveryId: job.deliveryId,
            offlineReplyKind: job.offlineReply?.kind,
          }),
        ),
      );
      return "ack";
    }
    return "retry";
  });

  return SlackDeliveryService.of({
    deliverToTunnel,
    processJob,
    revokeWorkspace,
  });
});

export const layer = Layer.effect(SlackDeliveryService, make);

export const processMessage = Effect.fn("relay.slack_delivery_queue.process_message")(function* (
  message: Cloudflare.Queues.Message<unknown>,
) {
  const deliveries = yield* SlackDeliveryService;
  const decision = yield* deliveries.processJob(message.body, {
    isFinalAttempt: message.attempts > SLACK_DELIVERY_MAX_RETRIES,
  });
  if (decision === "retry") {
    message.retry();
  } else {
    message.ack();
  }
});
