import { sql as drizzleSql } from "drizzle-orm";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Base64 from "effect/encoding/Base64";
import * as Headers from "effect/http/Headers";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import {
  CANVAS_BRIDGE_PROOF_HEADER,
  CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX,
  CANVAS_ROOM_WS_SUBPROTOCOL,
} from "@t3tools/contracts/projectHubCanvasLive";
import { encodeOAuthScope } from "@t3tools/shared/oauthScope";
import * as HttpObservability from "@t3tools/shared/httpObservability";

import {
  RelayApi,
  RelayAgentActivityPublishProofExpiredError,
  RelayAgentActivityPublishProofInvalidError,
  RelayAgentActivityPublishRateLimitedError,
  RelayClientAuth,
  RelayClientPrincipal,
  RelayAccessTokenType,
  RelayDpopClientAuth,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayMobileRegistrationScope,
  RelayAuthInvalidError,
  type RelayAuthInvalidReason,
  type RelayDpopFailureReason,
  RelayEnvironmentAuth,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointTimedOutError,
  RelayEnvironmentEndpointUnavailableError,
  RelayEnvironmentLinkFailedError,
  RelayEnvironmentLinkProofExpiredError,
  RelayEnvironmentLinkProofInvalidError,
  RelayEnvironmentLinkUnavailableError,
  RelayEnvironmentLinkLimitExceededError,
  RelayEnvironmentLinksLimitExceededError,
  RelayRateLimitedError,
  RelayEnvironmentPrincipal,
  type RelayEnvironmentConnectRequest,
  type RelayManagedEndpoint,
  type RelayManagedEndpointOrigin,
  RelayManagedEndpointRecoveryProofPayload,
  type RelayDpopAccessTokenScope,
  RelayInternalError,
  RelayAdmissionUnavailableError,
  RelayUserNotAllowedError,
  RelayPublicShareCommentCreateRequest,
  RelayPublicShareCommentModerateRequest,
  RelayPublicShareCommentResolveRequest,
  RelayServerCanvasRoomPullStateRequest,
  RelayServerCanvasRoomSeedRequest,
  RelayCanvasBridgeProofPayload,
  RelayServerShareCommentModerateRequest,
  RelayServerShareCommentReplyRequest,
  RelayServerShareCommentResolveRequest,
  RelayServerSharePublishRequest,
  RelayServerShareUpdateConfigRequest,
  RelayServerShareUpdateSnapshotRequest,
  RelayShareAccessDeniedError,
  RelayShareCommentNotFoundError,
  RelayShareForbiddenError,
  RelayShareIdentityUnavailableError,
  RelayShareNotFoundError,
  RelayShareQuotaExceededError,
  RelayShareReportRequest,
  RelayShareSignInRequiredError,
  RelayShareUnavailableError,
  RelayShareValidationError,
  RelayHostRequestConflictError,
  RelayHostRequestInvalidError,
  RelayHostRequestNotFoundError,
  RelayHostRequestRateLimitedError,
  RelayMobileDeviceNotRegisteredError,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_CANVAS_BRIDGE_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";

import * as DeliveryAttempts from "../agentActivity/DeliveryAttempts.ts";
import * as AgentActivityRows from "../agentActivity/AgentActivityRows.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as LiveActivities from "../agentActivity/LiveActivities.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayConfiguration from "../Config.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import { isAgentActivityPublish, makePublishShedder } from "../agentActivity/publishShedding.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as MobileRegistrations from "../agentActivity/MobileRegistrations.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import * as ArtifactShares from "../shares/ArtifactShares.ts";
import * as CanvasRoomClient from "../shares/CanvasRoomClient.ts";
import { withSpanAttributes } from "../observability.ts";
import { isRelayHookPath, redactRelayHookUrl } from "../hooks/HookForwarder.ts";
import { isSlackOAuthPath, redactRelaySlackOAuthUrl } from "../slack/SlackOAuth.ts";
import { isSlackWebhookPath } from "../slack/SlackWebhookIngest.ts";
import * as RelayDb from "../db.ts";
import {
  isAllowedManagedEndpointHostname,
  isManagedEndpointHostname,
  managedEndpointForHostname,
} from "../deploymentConfig.ts";
import * as RelayRateLimiter from "./RelayRateLimiter.ts";

// Delegated IDs exceed the router's default 100-character limit; match the environment server.
export const RELAY_HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

const appendRelayCredentialResponseHeaders = HttpEffect.appendPreResponseHandler(
  (_request, response) =>
    Effect.succeed(
      HttpServerResponse.setHeaders(response, {
        "cache-control": "no-store",
        pragma: "no-cache",
      }),
    ),
);

const appendRetryAfterSeconds = (seconds: number) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "retry-after", String(seconds))),
  );

const isRelayAdmissionUnavailableError = Schema.is(RelayAdmissionUnavailableError);
const isAgentActivityPublishAdmissionUnavailable = Schema.is(
  AgentActivityPublisher.AgentActivityPublishAdmissionUnavailable,
);

const appendAdmissionUnavailableRetryAfter = (error: unknown) =>
  isRelayAdmissionUnavailableError(error) || isAgentActivityPublishAdmissionUnavailable(error)
    ? appendRetryAfterSeconds(UserAdmission.UNAVAILABLE_CACHE_TTL_SECONDS)
    : Effect.void;

// T3 Code hosts never retry sooner than Retry-After, so during a Cloudflare
// rate limit they wait out the pause instead of retrying into it.
const appendCloudflareRetryAfter = (error: unknown) => {
  const retryAfterMillis = ManagedEndpointProvider.cloudflareRetryAfterMillis(error);
  if (retryAfterMillis === undefined) return Effect.void;
  return appendRetryAfterSeconds(Math.max(1, Math.ceil(retryAfterMillis / 1000)));
};

const appendRelayDpopChallengeHeader = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    response.status === 401
      ? HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")
      : response,
  ),
);

const appendRelayTraceContextResponseHeader = Effect.gen(function* () {
  const span = yield* Effect.currentParentSpan;
  if (span._tag !== "Span") {
    return;
  }
  const traceparent = HttpTraceContext.toHeaders(span).traceparent;
  if (traceparent === undefined) {
    return;
  }
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "traceparent", traceparent)),
  );
}).pipe(Effect.ignore);

const relayCorsMiddleware = HttpMiddleware.cors({
  allowedMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["authorization", "b3", "traceparent", "content-type", "dpop"],
  exposedHeaders: ["traceparent", "www-authenticate"],
  maxAge: 86_400,
});

export const layerCors = HttpRouter.middleware(
  Effect.fnUntraced(function* <E, R>(
    httpEffect: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      HttpServerRequest.HttpServerRequest | R
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (isRelayHookPath(request.url) || isSlackWebhookPath(request.url)) {
      return yield* httpEffect;
    }
    return yield* relayCorsMiddleware(httpEffect);
  }),
  { global: true },
);

export const layerNotFoundRoute = HttpRouter.add(
  "*",
  "/*",
  HttpServerResponse.empty({ status: 404 }),
);

export const layerDocsRedirectRoute = HttpRouter.add(
  "GET",
  "/",
  HttpServerResponse.redirect("/docs"),
);

// Finish before the mobile client's 10 s timeout so request cancellation cannot discard unexported spans.
const RELAY_REQUEST_DEADLINE_MS = 9_000;
/** Allow body reading, upstream wait, and inbox hold; an API-sized deadline would drop held webhooks. */
const RELAY_HOOK_REQUEST_DEADLINE_MS = 25_000;

const relayRequestDeadline = <E, R>(
  httpEffect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
  deadlineMs = RELAY_REQUEST_DEADLINE_MS,
) =>
  httpEffect.pipe(
    Effect.timeoutOption(Duration.millis(deadlineMs)),
    Effect.flatMap(
      Option.match({
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const safeUrl = isRelayHookPath(request.url)
            ? redactRelayHookUrl(request.url)
            : isRelaySharePath(request.url)
              ? redactRelayShareUrl(request.url)
              : isSlackOAuthPath(request.url)
                ? redactRelaySlackOAuthUrl(request.url)
                : request.url;
          yield* Effect.logError("relay request exceeded deadline", {
            "http.method": request.method,
            "http.url": safeUrl,
            "relay.request.deadline_ms": deadlineMs,
          });
          yield* Effect.annotateCurrentSpan({
            "relay.request.deadline_exceeded": true,
          });
          return HttpServerResponse.jsonUnsafe(
            { error: "relay_request_deadline_exceeded" },
            { status: 504 },
          );
        }),
        onSome: Effect.succeed,
      }),
    ),
  );

// Shared by every request in the isolate.
const shedSlowPublishes = makePublishShedder();

const publishShedResponse = Effect.gen(function* () {
  yield* Effect.annotateCurrentSpan({ "relay.agent_activity.shed": true });
  const retryAfterSeconds = AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds;
  return yield* HttpServerResponse.schemaJson(RelayAgentActivityPublishRateLimitedError)(
    new RelayAgentActivityPublishRateLimitedError({
      code: "agent_activity_publish_rate_limited",
      retryAfterSeconds,
      traceId: yield* currentTraceId,
    }),
    { status: 429, headers: { "retry-after": String(retryAfterSeconds) } },
  );
}).pipe(Effect.orDie);

const PRIVATE_REQUEST_HEADER =
  /^(user-agent|cf-connecting-ip|cf-connecting-ipv6|cf-pseudo-ipv4|x-forwarded-for|x-real-ip|true-client-ip|forwarded)$/i;
const SENDER_TRACE_HEADER = /^(traceparent|tracestate|b3|x-b3-.*)$/i;

// Where the request entered Cloudflare's network. The Worker runs near its
// database, not at this edge, so these are the only way to split relay
// latency by where users are.
const annotateRelayEdgeLocation = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const cf: unknown = request.source instanceof Request ? Reflect.get(request.source, "cf") : null;
  if (typeof cf !== "object" || cf === null) return;
  const attributes: Record<string, string> = {};
  for (const key of ["colo", "country", "continent"] as const) {
    const value: unknown = Reflect.get(cf, key);
    if (typeof value === "string" && value) attributes[`relay.edge.${key}`] = value;
  }
  yield* Effect.annotateCurrentSpan(attributes);
});

// Redacts the share token segment in `/v1/shares/<token>...` so capability URLs never land in Axiom spans.
// Collapses duplicate slashes first so `//v1//shares/SECRET` is redacted identically to HttpRouter normalization.
const RELAY_SHARE_PATH_PREFIX = "/v1/shares/";

function normalizeShareUrlForRedaction(url: string): {
  readonly origin: string;
  readonly pathname: string;
} {
  const queryIndex = url.search(/[?#]/);
  const withoutQuery = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const schemeIndex = withoutQuery.indexOf("://");
  if (schemeIndex !== -1) {
    const pathStart = withoutQuery.indexOf("/", schemeIndex + 3);
    if (pathStart === -1) return { origin: withoutQuery, pathname: "/" };
    return {
      origin: withoutQuery.slice(0, pathStart),
      pathname: withoutQuery.slice(pathStart).replace(/\/+/g, "/"),
    };
  }
  return {
    origin: "",
    pathname: withoutQuery.replace(/\/+/g, "/"),
  };
}

export function isRelaySharePath(url: string): boolean {
  const { pathname } = normalizeShareUrlForRedaction(url);
  return (
    pathname.startsWith(RELAY_SHARE_PATH_PREFIX) && pathname.length > RELAY_SHARE_PATH_PREFIX.length
  );
}

export function redactRelayShareUrl(url: string): string {
  const { origin, pathname } = normalizeShareUrlForRedaction(url);
  if (!pathname.startsWith(RELAY_SHARE_PATH_PREFIX)) return url;
  const rest = pathname.slice(RELAY_SHARE_PATH_PREFIX.length);
  const nextSlash = rest.indexOf("/");
  const suffix = nextSlash === -1 ? "" : rest.slice(nextSlash);
  return `${origin}${RELAY_SHARE_PATH_PREFIX}<redacted>${suffix}`;
}

// 16 KiB cap for abuse reports; 32 KiB cap for share comment payloads; 64 KiB for share config
// updates; 12 MiB raw wire cap for 5 MiB decoded snapshots (JSON escaping can expand 5 MiB text).
export const MAX_SHARE_REPORT_HTTP_BODY_BYTES = 16 * 1024;
export const MAX_SHARE_COMMENT_HTTP_BODY_BYTES = 32 * 1024;
export const MAX_SHARE_CONFIG_HTTP_BODY_BYTES = 64 * 1024;
export const MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES = 12 * 1024 * 1024;

class ShareBodyTooLargeError extends Schema.TaggedError<ShareBodyTooLargeError>()(
  "ShareBodyTooLargeError",
  {},
) {}

class ShareBodyInvalidError extends Schema.TaggedError<ShareBodyInvalidError>()(
  "ShareBodyInvalidError",
  { reason: Schema.String },
) {}

const isShareBodyTooLargeError = Schema.is(ShareBodyTooLargeError);
const decodeSharePublishBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerSharePublishRequest),
);
const decodeShareUpdateSnapshotBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerShareUpdateSnapshotRequest),
);
const decodeShareUpdateConfigBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerShareUpdateConfigRequest),
);
const decodeShareReportBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayShareReportRequest),
);
const decodePublicShareCommentCreateBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayPublicShareCommentCreateRequest),
);
const decodePublicShareCommentResolveBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayPublicShareCommentResolveRequest),
);
const decodePublicShareCommentModerateBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayPublicShareCommentModerateRequest),
);
const decodeServerShareCommentReplyBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerShareCommentReplyRequest),
);
const decodeServerShareCommentResolveBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerShareCommentResolveRequest),
);
const decodeServerShareCommentModerateBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerShareCommentModerateRequest),
);
const decodeServerCanvasRoomSeedBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerCanvasRoomSeedRequest),
);
const decodeServerCanvasRoomPullStateBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayServerCanvasRoomPullStateRequest),
);

const readCappedShareBodyBytes = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<Uint8Array, ShareBodyTooLargeError | ShareBodyInvalidError> =>
  Effect.suspend(() => {
    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return Effect.fail(new ShareBodyTooLargeError({}));
    }
    if (request.source instanceof Request && request.source.body === null) {
      return Effect.succeed(new Uint8Array(0));
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > maxBytes) return Effect.fail(new ShareBodyTooLargeError({}));
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((error) =>
        isShareBodyTooLargeError(error)
          ? error
          : new ShareBodyInvalidError({ reason: "Unable to read request body." }),
      ),
      Effect.map(() => {
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.length;
        }
        return body;
      }),
    );
  });

const decodeCappedShareJson = Effect.fn("relay.api.shares.decodeCappedJson")(function* <A, E>(
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
  decodeJsonString: (input: string) => Effect.Effect<A, E>,
) {
  const bytes = yield* readCappedShareBodyBytes(request, maxBytes);
  const text = new TextDecoder().decode(bytes);
  return yield* decodeJsonString(text).pipe(
    Effect.tapError((cause) => Effect.logDebug("Relay share body decode failed", { cause })),
    Effect.mapError(
      () => new ShareBodyInvalidError({ reason: "Request payload failed validation." }),
    ),
  );
});

const shareBodyErrorTags = (tooLargeReason: "snapshot_too_large" | "body_too_large") => ({
  ShareBodyTooLargeError: (_error: ShareBodyTooLargeError, traceId: string) =>
    new RelayShareQuotaExceededError({
      code: "share_quota_exceeded",
      reason: tooLargeReason,
      traceId,
    }),
  ShareBodyInvalidError: (error: ShareBodyInvalidError, traceId: string) =>
    new RelayShareValidationError({
      code: "share_invalid",
      reason: error.reason,
      traceId,
    }),
});

const mapShareValidationError = (
  error: ArtifactShares.ArtifactShareValidationError,
  traceId: string,
) =>
  new RelayShareValidationError({
    code: "share_invalid",
    reason: error.reason,
    ...(error.publishedVersion === undefined ? {} : { publishedVersion: error.publishedVersion }),
    traceId,
  });

const mapShareQuotaExceededError = (
  error: ArtifactShares.ArtifactShareQuotaExceededError,
  traceId: string,
) =>
  new RelayShareQuotaExceededError({
    code: "share_quota_exceeded",
    reason: error.reason,
    traceId,
  });

const mapShareNotFoundError = (_error: unknown, traceId: string) =>
  new RelayShareNotFoundError({ code: "share_not_found", traceId });

const mapShareCommentNotFoundError = (_error: unknown, traceId: string) =>
  new RelayShareCommentNotFoundError({ code: "comment_not_found", traceId });

const mapSharePersistenceError = (_error: unknown, traceId: string) =>
  new RelayInternalError({ code: "internal_error", reason: "persistence_failed", traceId });

const shareServerErrorTags = {
  ArtifactShareUnauthorizedError: () => new HttpApiError.Unauthorized({}),
  ArtifactShareNotFoundError: mapShareNotFoundError,
  ArtifactShareForbiddenError: (
    error: ArtifactShares.ArtifactShareForbiddenError,
    traceId: string,
  ) =>
    new RelayShareForbiddenError({
      code: "share_forbidden",
      reason: error.reason,
      traceId,
    }),
  ArtifactSharePersistenceError: mapSharePersistenceError,
};

const shareViewerErrorTags = {
  ArtifactShareNotFoundError: mapShareNotFoundError,
  ArtifactShareSignInRequiredError: (_error: unknown, traceId: string) =>
    new RelayShareSignInRequiredError({ error: "sign_in_required", traceId }),
  ArtifactShareAccessDeniedError: (_error: unknown, traceId: string) =>
    new RelayShareAccessDeniedError({ error: "access_denied", traceId }),
  ArtifactShareIdentityUnavailableError: (_error: unknown, traceId: string) =>
    new RelayShareIdentityUnavailableError({ error: "identity_unavailable", traceId }),
  ArtifactSharePersistenceError: mapSharePersistenceError,
};

// The method-named server span is created below; this wrapper must not add another span.
const traceRelayHttpRequest = Effect.fnUntraced(function* <E, R>(
  httpEffect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const isHook = isRelayHookPath(request.url);
  const isShare = isRelaySharePath(request.url);
  const isSlackWebhook = isSlackWebhookPath(request.url);
  const isSlackOAuth = isSlackOAuthPath(request.url);
  // Strip caller address, user-agent, secret URL segments/queries (hook/share/Slack OAuth), and
  // webhook sender trace headers from the span copy; the route still receives the original request.
  const spanRequest = request.modify({
    remoteAddress: Option.none(),
    headers: Headers.removeMany(
      request.headers,
      Object.keys(request.headers).filter(
        (name) =>
          PRIVATE_REQUEST_HEADER.test(name) ||
          ((isHook || isSlackWebhook) && SENDER_TRACE_HEADER.test(name)),
      ),
    ),
    ...(isHook
      ? { url: redactRelayHookUrl(request.url) }
      : isShare
        ? { url: redactRelayShareUrl(request.url) }
        : isSlackOAuth
          ? { url: redactRelaySlackOAuthUrl(request.url) }
          : {}),
  });
  const respond = relayRequestDeadline(
    httpEffect.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)),
    isHook ? RELAY_HOOK_REQUEST_DEADLINE_MS : RELAY_REQUEST_DEADLINE_MS,
  );
  return yield* HttpMiddleware.tracer(
    annotateRelayEdgeLocation.pipe(
      Effect.andThen(appendRelayTraceContextResponseHeader),
      Effect.andThen(
        isAgentActivityPublish(request) ? shedSlowPublishes(respond, publishShedResponse) : respond,
      ),
    ),
  ).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, spanRequest),
    Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => false),
    // HttpMiddleware finalizes its span on the dispatcher; do not close a request-scoped exporter first.
    Effect.ensuring(Effect.yieldNow),
  );
});

const layerWebhookHeaderRedaction = Layer.effect(
  Headers.CurrentRedactedNames,
  Effect.map(Headers.CurrentRedactedNames, (names) => [
    ...names,
    /signature/i,
    /token/i,
    /secret/i,
    /key/i,
    /auth/i,
    /^sec-websocket-protocol$/i,
    /^x-t3-canvas-bridge-proof$/i,
  ]),
);

export const traceRelayHttpRequestWith = <E, R, LayerError, LayerRequirements>(
  httpEffect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
  tracerLayer: Layer.Layer<never, LayerError, LayerRequirements>,
) =>
  traceRelayHttpRequest(httpEffect).pipe(
    Effect.provide(
      Layer.merge(
        tracerLayer,
        layerWebhookHeaderRedaction.pipe(Layer.provide(HttpObservability.layer)),
      ),
    ),
  );

export const withoutCapturedParentSpan = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.withFiber((fiber) => {
    const context = fiber.context;
    // HttpApiBuilder captures its build context for route handlers; an event parent would outlive export.
    fiber.setContext(Context.omit(Tracer.ParentSpan)(context));
    return effect.pipe(Effect.ensuring(Effect.sync(() => fiber.setContext(context))));
  });

// A user dropped from the allowlist can still remove their own links and tunnels.
const ownResourceCleanupEndpoints: ReadonlySet<string> = new Set([
  "unlinkEnvironment",
  "releaseEnvironmentTunnel",
]);

export const layerClientAuth = Layer.effect(
  RelayClientAuth,
  Effect.gen(function* () {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const userAdmission = yield* UserAdmission.UserAdmission;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    const identityProvider = yield* IdentityProvider.IdentityProvider;
    return {
      clientBearer: Effect.fn("relay.auth.client.bearer")(function* (
        httpEffect,
        { credential, endpoint },
      ) {
        const clientIp = yield* clientIpKey;
        yield* enforceRateLimit(rateLimiter, "auth", `client-auth:${clientIp}`);
        const token = readHttpAuthorizationCredential(credential);
        const verified = yield* verifyRelayClientBearerToken(config, identityProvider, token).pipe(
          Effect.tapError((error) =>
            Effect.annotateCurrentSpan(
              "relay.auth.clerk_verification_failure",
              clerkVerificationFailureReason(error.cause),
            ),
          ),
          Effect.catch(() => relayAuthInvalidError("invalid_bearer")),
        );
        if (!verified.sub) {
          yield* Effect.annotateCurrentSpan({
            "relay.auth.clerk_verification_failure": "missing_subject",
          });
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": verified.mode,
          "relay.auth.subject": verified.sub,
        });
        if (!ownResourceCleanupEndpoints.has(endpoint.identifier)) {
          yield* requireAllowedRelayUser(userAdmission, verified.sub).pipe(
            Effect.tapError(appendAdmissionUnavailableRetryAfter),
          );
        }

        return yield* httpEffect.pipe(
          withSpanAttributes({ "user.id": verified.sub }),
          Effect.provideService(RelayClientPrincipal, {
            userId: verified.sub,
            token,
          }),
        );
      }),
    };
  }),
);

export const layerEnvironmentAuth = Layer.effect(
  RelayEnvironmentAuth,
  Effect.gen(function* () {
    const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    return {
      environmentBearer: Effect.fn("relay.auth.environment.bearer")(function* (
        httpEffect,
        { credential },
      ) {
        const clientIp = yield* clientIpKey;
        yield* enforceRateLimit(rateLimiter, "auth", `env-auth:${clientIp}`);
        const token = readHttpAuthorizationCredential(credential);
        const principal = yield* credentials.authenticate(token).pipe(
          Effect.catchTags({
            EnvironmentCredentialAuthenticatePersistenceError: () =>
              relayInternalErrorResponse("persistence_failed"),
          }),
        );
        if (principal._tag === "None") {
          return yield* relayAuthInvalidError("not_authorized");
        }
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": "environment_credential",
        });
        return yield* httpEffect.pipe(
          withSpanAttributes({
            "relay.environment_id": principal.value.environmentId,
          }),
          Effect.provideService(RelayEnvironmentPrincipal, principal.value),
        );
      }),
    };
  }),
);

export const layerDpopClientAuth = Layer.effect(
  RelayDpopClientAuth,
  Effect.gen(function* () {
    const userAdmission = yield* UserAdmission.UserAdmission;
    const relayTokens = yield* RelayTokens.RelayTokens;
    return {
      relayDpop: Effect.fn("relay.auth.dpop_client")(function* (httpEffect, { credential }) {
        yield* appendRelayDpopChallengeHeader;
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!isDpopAuthorizationHeader(request.headers.authorization)) {
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        const token = readHttpAuthorizationCredential(credential);
        const verified = yield* relayTokens.verifyDpopAccessToken({ token });
        if (!verified) {
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": "dpop",
          "relay.auth.subject": verified.sub,
        });
        // Tokens issued before admission changed stay valid for their TTL otherwise.
        yield* requireAllowedRelayUser(userAdmission, verified.sub).pipe(
          Effect.tapError(appendAdmissionUnavailableRetryAfter),
        );
        return yield* httpEffect.pipe(
          withSpanAttributes({ "user.id": verified.sub }),
          Effect.provideService(RelayClientPrincipal, {
            userId: verified.sub,
            token,
            proofKeyThumbprint: verified.cnf.jkt,
            dpopScopes: verified.scope,
          }),
        );
      }),
    };
  }),
);

function isDpopAuthorizationHeader(value: string | undefined): boolean {
  return /^DPoP +/iu.test(value ?? "");
}

function readHttpAuthorizationCredential(credential: Redacted.Redacted<string>): string {
  // Effect beta.73 leaves the scheme separator in decoded HTTP credentials.
  return Redacted.value(credential).trimStart();
}

export const layerMetadataApi = HttpApiBuilder.group(
  RelayApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const settings = yield* RelayConfiguration.RelayConfiguration;
    const issuer = normalizeRelayIssuer(settings.relayIssuer);
    const scopes = [
      RelayEnvironmentConnectScope,
      RelayEnvironmentStatusScope,
      RelayMobileRegistrationScope,
    ] as const;
    const cloudMint = yield* CloudMintSigner.CloudMintSigner;
    return handlers
      .handle(
        "cloudMintKeys",
        Effect.fn("relay.api.cloudMintKeys")(function* () {
          // A cached list could hide a successor or a retirement past a signing cutover.
          yield* appendRelayCredentialResponseHeaders;
          return { manifests: yield* cloudMint.manifests };
        }),
      )
      .handle("authorizationServer", () =>
        Effect.succeed({
          issuer,
          token_endpoint: `${issuer}/v1/client/dpop-token`,
          grant_types_supported: ["urn:ietf:params:oauth:grant-type:token-exchange"],
          token_endpoint_auth_methods_supported: ["none"],
          dpop_signing_alg_values_supported: ["ES256"],
          scopes_supported: scopes,
        }),
      )
      .handle("protectedResource", () =>
        Effect.succeed({
          resource: issuer,
          authorization_servers: [issuer],
          scopes_supported: scopes,
          dpop_bound_access_tokens_required: true,
          dpop_signing_alg_values_supported: ["ES256"],
        }),
      );
  }),
);

export const layerHealthApi = HttpApiBuilder.group(
  RelayApi,
  "health",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* RelayDb.RelayDb;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    return handlers.handle(
      "health",
      Effect.fn("relay.api.health")(function* () {
        const clientIp = yield* clientIpKey;
        yield* enforceRateLimit(rateLimiter, "auth", `health:${clientIp}`);
        yield* db
          .execute(drizzleSql`SELECT 1`)
          .pipe(Effect.catch(() => relayInternalErrorResponse("database_unavailable")));
        return { ok: true, service: "relay" as const };
      }),
    );
  }),
);

const revokeEnvironmentLinkRecord = Effect.fn("relay.api.client.revokeEnvironmentLinkRecord")(
  function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
  }) {
    const transactions = yield* RelayDb.RelayTransactions;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
    return yield* transactions.withTransaction(
      Effect.gen(function* () {
        const revoked = yield* links.revokeForUser({
          userId: input.userId,
          environmentId: input.environmentId,
        });
        if (revoked) {
          yield* credentials.revokeForEnvironmentPublicKey({
            environmentId: input.environmentId,
            environmentPublicKey: input.environmentPublicKey,
          });
        }
        return revoked;
      }),
    );
  },
);

export const unlinkEnvironmentRecord = Effect.fn("relay.api.client.unlinkEnvironmentRecord")(
  function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly managedEndpointNamespace?: string | undefined;
    readonly forceDisconnect?: boolean;
  }) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const deprovisionTarget = yield* managedEndpointProvider.prepareDeprovision({
      userId: input.userId,
      environmentId: input.environmentId,
    });
    const link = yield* links.getForUser({
      userId: input.userId,
      environmentId: input.environmentId,
    });
    const unlinked =
      link === null
        ? false
        : yield* revokeEnvironmentLinkRecord({
            userId: input.userId,
            environmentId: link.environmentId,
            environmentPublicKey: link.environmentPublicKey,
          });
    // Cleared before teardown, which can fail: a later link under another key shares this inbox.
    const endpointKey =
      deprovisionTarget && input.managedEndpointNamespace
        ? HeldHooks.endpointKeyForTunnelName(
            input.managedEndpointNamespace,
            deprovisionTarget.tunnelName,
          )
        : null;
    if (endpointKey !== null) {
      const inbox = yield* HookInbox.HookInbox;
      yield* inbox.clear({ endpointKey }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not clear held webhook requests", {
            environmentId: input.environmentId,
            errorTag: error._tag,
          }),
        ),
      );
    }
    // Deprovision after revocation commits; retry even if already revoked to finish failed Cloudflare cleanup.
    const forceDisconnect = input.forceDisconnect === true;
    let deprovisioned = yield* managedEndpointProvider.deprovision({
      userId: input.userId,
      environmentId: input.environmentId,
      target: deprovisionTarget,
      forceDisconnect,
    });
    if (!deprovisioned) {
      const key = { userId: input.userId, environmentId: input.environmentId };
      const retryTarget = yield* managedEndpointProvider.prepareDeprovision(key);
      if (retryTarget !== null && (yield* links.getForUser(key)) === null) {
        deprovisioned = yield* managedEndpointProvider.deprovision({
          ...key,
          target: retryTarget,
          forceDisconnect,
        });
      }
    }
    if (deprovisioned) {
      yield* links
        .pruneRevokedForUser({
          userId: input.userId,
          environmentId: input.environmentId,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not prune revoked environment link after deprovision", {
              environmentId: input.environmentId,
              errorTag: error._tag,
            }),
          ),
        );
    }
    return unlinked;
  },
);

type EnvironmentTunnelRecoveryProofInput = {
  readonly proof: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
} & (
  | {
      readonly action: "register";
      readonly tunnelId: string;
      readonly origin: RelayManagedEndpointOrigin;
    }
  | { readonly action: "recover"; readonly origin: RelayManagedEndpointOrigin }
);

export const verifyEnvironmentTunnelRecoveryProof = Effect.fn(
  "relay.api.server.verifyEnvironmentTunnelRecoveryProof",
)(function* (input: EnvironmentTunnelRecoveryProofInput) {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const verified = yield* verifyRelayJwt(RelayManagedEndpointRecoveryProofPayload, {
    publicKey: input.environmentPublicKey,
    token: input.proof,
    typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
    issuer: `t3-env:${input.environmentId}`,
    audience: normalizeRelayIssuer(config.relayIssuer),
  }).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- auth failure; the response must not say why the proof was rejected
    Effect.mapError(() => new HttpApiError.Unauthorized({})),
  );

  if (
    verified.environmentId !== input.environmentId ||
    verified.sub !== input.environmentId ||
    verified.cloudUserId !== input.userId ||
    verified.action !== input.action
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  if (input.action === "register") {
    if (
      verified.action !== "register" ||
      verified.tunnelId !== input.tunnelId ||
      verified.origin.localHttpHost !== input.origin.localHttpHost ||
      verified.origin.localHttpPort !== input.origin.localHttpPort
    ) {
      return yield* new HttpApiError.Unauthorized({});
    }
    return { dnsMissing: false };
  }
  if (
    verified.action !== "recover" ||
    verified.origin.localHttpHost !== input.origin.localHttpHost ||
    verified.origin.localHttpPort !== input.origin.localHttpPort
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  return { dnsMissing: verified.dnsMissing === true };
});

export const registerEnvironmentTunnelRecovery = Effect.fn(
  "relay.api.server.registerEnvironmentTunnelRecovery",
)(function* (input: {
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly tunnelId: string;
  readonly origin: RelayManagedEndpointOrigin;
}) {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const userAdmission = yield* UserAdmission.UserAdmission;
  const link = yield* links.getForUser({
    userId: input.userId,
    environmentId: input.environmentId,
  });
  if (
    link === null ||
    link.environmentPublicKey !== input.environmentPublicKey ||
    link.endpoint.providerKind !== "cloudflare_tunnel"
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  // Check admission only after verifying link ownership so arbitrary cloudUserIds cannot trigger Clerk lookups.
  yield* requireAllowedRelayUser(userAdmission, input.userId);
  const status = yield* managedEndpointProvider.reconcileOrigin({
    userId: input.userId,
    environmentId: input.environmentId,
    tunnelId: input.tunnelId,
    origin: input.origin,
    endpoint: link.endpoint,
  });
  if (status === "recovery_required") {
    return { status };
  }
  if (!(yield* allocations.enableRecovery(input))) {
    return yield* new HttpApiError.Unauthorized({});
  }
  return { status };
});

function managedEndpointHostnameFromEndpoint(endpoint: RelayManagedEndpoint): string | null {
  if (endpoint.providerKind !== "cloudflare_tunnel") {
    return null;
  }
  try {
    const hostname = new URL(endpoint.httpBaseUrl).hostname;
    const canonical = managedEndpointForHostname(hostname);
    return canonical.httpBaseUrl === endpoint.httpBaseUrl &&
      canonical.wsBaseUrl === endpoint.wsBaseUrl
      ? hostname
      : null;
  } catch {
    return null;
  }
}

function isLegacyZoneEndpointMigration(input: {
  readonly currentEndpoint: RelayManagedEndpoint;
  readonly recoveredEndpoint: RelayManagedEndpoint;
  readonly baseDomain: string | undefined;
  readonly legacyBaseDomains: ReadonlyArray<string> | undefined;
}): boolean {
  if (!input.baseDomain || !input.legacyBaseDomains || input.legacyBaseDomains.length === 0) {
    return false;
  }
  const currentHostname = managedEndpointHostnameFromEndpoint(input.currentEndpoint);
  const recoveredHostname = managedEndpointHostnameFromEndpoint(input.recoveredEndpoint);
  if (currentHostname === null || recoveredHostname === null) {
    return false;
  }
  if (
    isManagedEndpointHostname(currentHostname, input.baseDomain) ||
    !isAllowedManagedEndpointHostname(currentHostname, input.baseDomain, input.legacyBaseDomains) ||
    !isManagedEndpointHostname(recoveredHostname, input.baseDomain)
  ) {
    return false;
  }
  const currentLabel = currentHostname.slice(0, currentHostname.indexOf("."));
  const recoveredLabel = recoveredHostname.slice(0, recoveredHostname.indexOf("."));
  return currentLabel.length > 0 && currentLabel === recoveredLabel;
}

export const recoverEnvironmentTunnelRecord = Effect.fn(
  "relay.api.server.recoverEnvironmentTunnelRecord",
)(function* (input: {
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly origin: RelayManagedEndpointOrigin;
  readonly dnsMissing: boolean;
}) {
  const config = yield* RelayConfiguration.RelayConfiguration;
  yield* Effect.annotateCurrentSpan({ "relay.managed_endpoint.dns_missing": input.dnsMissing });
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const userAdmission = yield* UserAdmission.UserAdmission;
  const link = yield* links.getForUser({
    userId: input.userId,
    environmentId: input.environmentId,
  });
  if (
    link === null ||
    link.environmentPublicKey !== input.environmentPublicKey ||
    link.endpoint.providerKind !== "cloudflare_tunnel"
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  // Check admission only after verifying link ownership so arbitrary cloudUserIds cannot trigger Clerk lookups.
  yield* requireAllowedRelayUser(userAdmission, input.userId);

  const recovered = yield* managedEndpointProvider.provision({
    userId: input.userId,
    environmentId: input.environmentId,
    origin: input.origin,
    // Reuse trusts the stored DNS record; a full provision restores it on the same tunnel.
    reuseReadyTunnel: !input.dnsMissing,
  });
  const recoveredTunnelId = recovered.runtime.tunnelId;
  const endpointMatches =
    recovered.endpoint.httpBaseUrl === link.endpoint.httpBaseUrl &&
    recovered.endpoint.wsBaseUrl === link.endpoint.wsBaseUrl;
  const endpointMigrated =
    !endpointMatches &&
    isLegacyZoneEndpointMigration({
      currentEndpoint: link.endpoint,
      recoveredEndpoint: recovered.endpoint,
      baseDomain: config.managedEndpointBaseDomain,
      legacyBaseDomains: config.legacyManagedEndpointBaseDomains,
    });
  if (recoveredTunnelId === undefined || (!endpointMatches && !endpointMigrated)) {
    if (recoveredTunnelId !== undefined) {
      yield* managedEndpointProvider
        .release({
          userId: input.userId,
          environmentId: input.environmentId,
          expectedTunnelId: recoveredTunnelId,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to clean up a tunnel with a mismatched endpoint", {
              userId: input.userId,
              environmentId: input.environmentId,
              tunnelId: recoveredTunnelId,
              cause,
            }),
          ),
        );
    }
    return yield* new HttpApiError.Unauthorized({});
  }
  if (endpointMigrated) {
    const updated = yield* links.updateManagedEndpoint({
      userId: input.userId,
      environmentId: input.environmentId,
      environmentPublicKey: input.environmentPublicKey,
      endpoint: recovered.endpoint,
    });
    if (!updated) {
      yield* managedEndpointProvider
        .release({
          userId: input.userId,
          environmentId: input.environmentId,
          expectedTunnelId: recoveredTunnelId,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Failed to clean up a migrated tunnel after its link became inactive",
              {
                userId: input.userId,
                environmentId: input.environmentId,
                tunnelId: recoveredTunnelId,
                cause,
              },
            ),
          ),
        );
      return yield* new HttpApiError.Unauthorized({});
    }
  }

  const enabled = yield* allocations.enableRecovery({
    userId: input.userId,
    environmentId: input.environmentId,
    tunnelId: recoveredTunnelId,
    environmentPublicKey: input.environmentPublicKey,
    origin: input.origin,
  });
  if (!enabled) {
    const owner = { userId: input.userId, environmentId: input.environmentId };
    const target = yield* managedEndpointProvider.prepareDeprovision(owner);
    const currentLink = target === null ? null : yield* links.getForUser(input);
    if (
      target !== null &&
      (currentLink === null || currentLink.endpoint.providerKind !== "cloudflare_tunnel")
    ) {
      yield* managedEndpointProvider.deprovision({ ...owner, target }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to clean up a tunnel after its managed link was removed", {
            userId: input.userId,
            environmentId: input.environmentId,
            cause,
          }),
        ),
      );
    }
    return yield* new HttpApiError.Unauthorized({});
  }
  return {
    endpoint: recovered.endpoint,
    endpointRuntime: recovered.runtime,
  };
});

export const layerMobileApi = HttpApiBuilder.group(
  RelayApi,
  "mobile",
  Effect.fnUntraced(function* (handlers) {
    const registrations = yield* MobileRegistrations.MobileRegistrations;
    const dpopProofs = yield* DpopProofs.DpopProofReplay;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    return handlers
      .handle(
        "registerDevice",
        Effect.fn("relay.api.mobile.registerDevice")(function* (args) {
          const { payload } = args;
          const { userId, token } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
          yield* requireDpopThumbprint(proofKeyThumbprint, {
            expectedAccessToken: token,
          }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
          return yield* registrations.registerDevice({ userId, payload });
        }, mapRelayCommonApiErrors("invalid_dpop")),
      )
      .handle(
        "registerLiveActivity",
        Effect.fn("relay.api.mobile.registerLiveActivity")(
          function* (args) {
            const { payload } = args;
            const { userId, token } = yield* RelayClientPrincipal;
            yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
            const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
            yield* requireDpopThumbprint(proofKeyThumbprint, {
              expectedAccessToken: token,
            }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
            return yield* registrations.registerLiveActivity({ userId, payload });
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags({
            LiveActivityDeviceNotRegisteredError: (_error, traceId) =>
              new RelayMobileDeviceNotRegisteredError({
                code: "mobile_device_not_registered",
                traceId,
              }),
          }),
        ),
      )
      .handle(
        "getAgentActivitySnapshot",
        Effect.fn("relay.api.mobile.getAgentActivitySnapshot")(function* () {
          const { userId, token } = yield* RelayClientPrincipal;
          const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
          yield* requireDpopThumbprint(proofKeyThumbprint, {
            expectedAccessToken: token,
          }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
          return yield* registrations.getAgentActivitySnapshot({ userId });
        }, mapRelayCommonApiErrors("invalid_dpop")),
      )
      .handle(
        "unregisterDevice",
        Effect.fn("relay.api.mobile.unregisterDevice")(function* (args) {
          const { params } = args;
          const { userId, token } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
          yield* requireDpopThumbprint(proofKeyThumbprint, {
            expectedAccessToken: token,
          }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
          return yield* registrations.unregisterDevice({ userId, deviceId: params.deviceId });
        }, mapRelayCommonApiErrors("invalid_dpop")),
      );
  }),
);

const environmentLinkErrorCases = {
  EnvironmentLinkProofExpired: (
    _error: EnvironmentLinker.EnvironmentLinkProofExpired,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkProofExpiredError({
      code: "environment_link_proof_expired",
      traceId,
    }),
  EnvironmentLinkProofInvalid: (
    linkError: EnvironmentLinker.EnvironmentLinkProofInvalid,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkProofInvalidError({
      code: "environment_link_proof_invalid",
      reason: linkError.reason,
      traceId,
    }),
  ManagedEndpointProvisioningNotConfigured: (
    _error: ManagedEndpointProvider.ManagedEndpointProvisioningNotConfigured,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkUnavailableError({
      code: "environment_link_unavailable",
      reason: "managed_endpoint_not_configured",
      traceId,
    }),
  ManagedEndpointProvisioningFailed: (
    error: ManagedEndpointProvider.ManagedEndpointProvisioningFailed,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkUnavailableError({
      code: "environment_link_unavailable",
      reason: "managed_endpoint_provisioning_failed",
      provisioningStage: error.stage,
      traceId,
    }),
  ManagedEndpointOriginNotAllowed: (
    _error: ManagedEndpointProvider.ManagedEndpointOriginNotAllowed,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkProofInvalidError({
      code: "environment_link_proof_invalid",
      reason: "origin_not_allowed",
      traceId,
    }),
  ManagedEndpointDeprovisioningFailed: (
    _error: ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkUnavailableError({
      code: "environment_link_unavailable",
      reason: "managed_endpoint_provisioning_failed",
      traceId,
    }),
  ManagedTunnelLimitExceeded: (
    limitError: ManagedTunnelLimits.ManagedTunnelLimitExceeded,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkLimitExceededError({
      code: "environment_link_limit_exceeded",
      maxTunnels: limitError.maxTunnels,
      traceId,
    }),
  EnvironmentLinkLimitExceeded: (
    limitError: EnvironmentLinks.EnvironmentLinkLimitExceeded,
    traceId: string,
  ) =>
    new RelayEnvironmentLinksLimitExceededError({
      code: "environment_links_limit_exceeded",
      maxEnvironments: limitError.maxEnvironments,
      traceId,
    }),
  EnvironmentLinkUpsertPersistenceError: (
    _error: EnvironmentLinks.EnvironmentLinkUpsertPersistenceError,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "link_persistence_failed",
      traceId,
    }),
  EnvironmentCredentialCreatePersistenceError: (
    _error: EnvironmentCredentials.EnvironmentCredentialCreatePersistenceError,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "credential_persistence_failed",
      traceId,
    }),
  DpopProofReplayPersistenceError: (
    _error: DpopProofs.DpopProofReplayPersistenceError,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "replay_persistence_failed",
      traceId,
    }),
} as const;

const hostRequestErrorCases = {
  HostRequestInvalid: (error: HostRequests.HostRequestInvalid, traceId: string) =>
    new RelayHostRequestInvalidError({
      code: "host_request_invalid",
      reason: error.reason,
      traceId,
    }),
  HostRequestNotFound: (_error: HostRequests.HostRequestNotFound, traceId: string) =>
    new RelayHostRequestNotFoundError({ code: "host_request_not_found", traceId }),
  HostRequestConflict: (error: HostRequests.HostRequestConflict, traceId: string) =>
    new RelayHostRequestConflictError({
      code: "host_request_conflict",
      status: error.status,
      traceId,
    }),
  HostRequestRateLimited: (_error: HostRequests.HostRequestRateLimited, traceId: string) =>
    new RelayHostRequestRateLimitedError({ code: "host_request_rate_limited", traceId }),
  HostRequestPersistenceError: (
    _error: HostRequests.HostRequestPersistenceError,
    traceId: string,
  ) =>
    new RelayInternalError({
      code: "internal_error",
      reason: "persistence_failed",
      traceId,
    }),
} as const;

const clientHostRequestErrorCases = {
  ...hostRequestErrorCases,
  HostRequestDirectoryError: (_error: HostRequests.HostRequestDirectoryError, traceId: string) =>
    new RelayInternalError({
      code: "internal_error",
      reason: "upstream_unavailable",
      traceId,
    }),
} as const;

/** What the relay saw of the caller's network. Never the address itself. */
const observedHostNetwork = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const cf: unknown = request.source instanceof Request ? Reflect.get(request.source, "cf") : null;
  if (typeof cf !== "object" || cf === null) return null;
  const read = (key: string) => {
    const value: unknown = Reflect.get(cf, key);
    return typeof value === "string" && value.length > 0 ? value.slice(0, 128) : null;
  };
  return { country: read("country"), city: read("city"), asOrganization: read("asOrganization") };
});

export const layerHostEnrollmentApi = HttpApiBuilder.group(
  RelayApi,
  "hostEnrollment",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const hostRequests = yield* HostRequests.HostRequests;
    const rateLimiter = yield* HostRequests.HostRequestRateLimiter;
    return handlers
      .handle(
        "createHostRequest",
        Effect.fn("relay.api.host.createHostRequest")(
          function* ({ payload }) {
            yield* appendRelayCredentialResponseHeaders;
            const request = yield* HttpServerRequest.HttpServerRequest;
            const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
            if (!(yield* rateLimiter.allowCreate(clientIp))) {
              yield* HttpEffect.appendPreResponseHandler((_request, response) =>
                Effect.succeed(
                  HttpServerResponse.setHeader(
                    response,
                    "retry-after",
                    String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
                  ),
                ),
              );
              return yield* new HostRequests.HostRequestRateLimited({});
            }
            return yield* hostRequests.create({
              clientIp,
              proof: payload.proof,
              observed: yield* observedHostNetwork,
            });
          },
          mapErrorTags(hostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "pollHostRequest",
        Effect.fn("relay.api.host.pollHostRequest")(
          function* ({ params, payload }) {
            yield* appendRelayCredentialResponseHeaders;
            return yield* hostRequests.poll({
              requestId: params.requestId,
              proof: payload.proof,
              observed: yield* observedHostNetwork,
            });
          },
          mapErrorTags(hostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "cancelHostRequest",
        Effect.fn("relay.api.host.cancelHostRequest")(
          function* ({ params, payload }) {
            return yield* hostRequests.cancel({
              requestId: params.requestId,
              proof: payload.proof,
            });
          },
          mapErrorTags(hostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "linkHostRequest",
        Effect.fn("relay.api.host.linkHostRequest")(
          function* ({ params, payload }) {
            yield* appendRelayCredentialResponseHeaders;
            const result = yield* hostRequests.link({
              requestId: params.requestId,
              proof: payload.proof,
            });
            return {
              ok: true,
              ...result,
              relayIssuer: config.relayIssuer,
              cloudMintPublicKey: config.cloudMintPublicKey,
            };
          },
          Effect.tapError(appendCloudflareRetryAfter),
          mapErrorTags({ ...environmentLinkErrorCases, ...hostRequestErrorCases }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      );
  }),
);

export const layerClientApi = HttpApiBuilder.group(
  RelayApi,
  "client",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const userAdmission = yield* UserAdmission.UserAdmission;
    const random = yield* SecureRandom.SecureRandom;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const linker = yield* EnvironmentLinker.EnvironmentLinker;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const devices = yield* Devices.Devices;
    const t3Chat = yield* T3ChatAccounts.T3ChatAccounts;
    const tunnelLimits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    const hostRequests = yield* HostRequests.HostRequests;
    return handlers
      .handle(
        "listHostRequests",
        Effect.fn("relay.api.client.listHostRequests")(
          function* () {
            const { userId } = yield* RelayClientPrincipal;
            return { requests: yield* hostRequests.list(userId) };
          },
          mapErrorTags(clientHostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "approveHostRequest",
        Effect.fn("relay.api.client.approveHostRequest")(
          function* ({ params, payload }) {
            const { userId } = yield* RelayClientPrincipal;
            return yield* hostRequests.approve({
              userId,
              requestId: params.requestId,
              hostKeyThumbprint: payload.hostKeyThumbprint,
            });
          },
          mapErrorTags(clientHostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "rejectHostRequest",
        Effect.fn("relay.api.client.rejectHostRequest")(
          function* ({ params }) {
            const { userId } = yield* RelayClientPrincipal;
            return yield* hostRequests.reject({ userId, requestId: params.requestId });
          },
          mapErrorTags(clientHostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "listEnvironments",
        Effect.fn("relay.api.client.listEnvironments")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          const environments = yield* links.listForUser({ userId });
          return { environments };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listDevices",
        Effect.fn("relay.api.client.listDevices")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          const registered = yield* devices.listForUser({ userId });
          return {
            devices: registered.flatMap((device) =>
              device.platform === "ios" && device.iosMajorVersion !== null
                ? [{ ...device, platform: "ios" as const, iosMajorVersion: device.iosMajorVersion }]
                : [],
            ),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listDevicesV2",
        Effect.fn("relay.api.client.listDevicesV2")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          return { devices: yield* devices.listForUser({ userId }) };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "linkEnvironment",
        Effect.fn("relay.api.client.linkEnvironment")(
          function* (args) {
            const { payload } = args;
            yield* appendRelayCredentialResponseHeaders;
            const { userId } = yield* RelayClientPrincipal;
            yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
            const result = yield* linker.link({ userId, request: payload });
            return {
              ok: true,
              cloudUserId: userId,
              environmentId: result.environmentId,
              endpoint: result.endpoint,
              endpointRuntime: result.endpointRuntime,
              relayIssuer: config.relayIssuer,
              environmentCredential: result.environmentCredential,
              cloudMintPublicKey: config.cloudMintPublicKey,
            };
          },
          Effect.tapError(appendCloudflareRetryAfter),
          mapErrorTags(environmentLinkErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "createEnvironmentLinkChallenge",
        Effect.fn("relay.api.client.createEnvironmentLinkChallenge")(function* (args) {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          const now = yield* DateTime.now;
          const expiresAt = DateTime.add(now, { minutes: 5 });
          const jti = yield* random.uuidV4();
          const challenge = yield* relayTokens
            .issueLinkChallenge({
              userId,
              request: args.payload,
              jti,
              issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
              expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          return { challenge, expiresAt: DateTime.formatIso(expiresAt) };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "unlinkEnvironment",
        Effect.fn("relay.api.client.unlinkEnvironment")(function* (args) {
          const { params } = args;
          const { userId } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          const unlinked = yield* unlinkEnvironmentRecord({
            userId,
            environmentId: params.environmentId,
            managedEndpointNamespace: config.managedEndpointNamespace,
          }).pipe(
            Effect.catchTags({
              SqlError: () => relayInternalErrorResponse("internal_error"),
              ManagedEndpointDeprovisioningFailed: () =>
                relayInternalErrorResponse("upstream_unavailable"),
            }),
          );
          return { ok: unlinked };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "releaseEnvironmentTunnel",
        Effect.fn("relay.api.client.releaseEnvironmentTunnel")(function* (args) {
          const { params } = args;
          const { userId } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          const admission = yield* userAdmission.check(userId);
          // False means concurrent provisioning retained the tunnel; the caller must keep its runtime config.
          const released = yield* managedEndpointProvider
            .release({
              userId,
              environmentId: params.environmentId,
              // A removed user can't provision again, so record the release and make repeats free.
              // Keep release unmarked if Clerk is temporarily unavailable so cleanup stays safe.
              ...(admission === "denied" ? { markReleased: true } : {}),
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("upstream_unavailable")));
          return { ok: released };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "getT3ChatLink",
        Effect.fn("relay.api.client.getT3ChatLink")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          const link = t3Chat.available
            ? yield* t3Chat
                .getLink({ userId })
                .pipe(Effect.catch(() => relayInternalErrorResponse("upstream_unavailable")))
            : null;
          const maxTunnelsOverride = yield* tunnelLimits
            .getOverride({ userId })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          return {
            available: t3Chat.available,
            link,
            ...(maxTunnelsOverride === null ? {} : { maxTunnelsOverride }),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "createT3ChatLinkRequest",
        Effect.fn("relay.api.client.createT3ChatLinkRequest")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          const url = yield* t3Chat.createLinkUrl({ userId }).pipe(
            Effect.catchTags({
              T3ChatNotConfigured: () => relayInternalErrorResponse("internal_error"),
              ClerkUserLookupFailed: () => relayInternalErrorResponse("upstream_unavailable"),
            }),
          );
          return { url };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "unlinkT3Chat",
        Effect.fn("relay.api.client.unlinkT3Chat")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          yield* enforceRateLimit(rateLimiter, "link", `user:${userId}`);
          yield* t3Chat
            .unlink({ userId })
            .pipe(Effect.catch(() => relayInternalErrorResponse("upstream_unavailable")));
          return { ok: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      );
  }),
);

export const layerTokenApi = HttpApiBuilder.group(
  RelayApi,
  "token",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const userAdmission = yield* UserAdmission.UserAdmission;
    const identityProvider = yield* IdentityProvider.IdentityProvider;
    const random = yield* SecureRandom.SecureRandom;
    const dpopProofs = yield* DpopProofs.DpopProofReplay;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    return handlers.handle(
      "exchangeDpopAccessToken",
      Effect.fn("relay.api.token.exchangeDpopAccessToken")(function* (args) {
        yield* appendRelayCredentialResponseHeaders;
        const clientIp = yield* clientIpKey;
        yield* enforceRateLimit(rateLimiter, "auth", `dpop-token:${clientIp}`);
        const issuer = normalizeRelayIssuer(config.relayIssuer);
        const requestedScopes = relayTokens.resolveDpopAccessTokenScopes({
          clientId: args.payload.client_id,
          scope: args.payload.scope,
        });
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": "clerk_bearer_token_exchange",
          "relay.oauth.client_id": args.payload.client_id,
          "relay.oauth.scopes": args.payload.scope,
        });
        if (args.payload.resource !== issuer || requestedScopes === null) {
          return yield* new HttpApiError.Unauthorized({});
        }

        const verified = yield* verifyClerkBearerToken(
          identityProvider,
          args.payload.subject_token,
        ).pipe(Effect.catch(() => relayAuthInvalidError("invalid_bearer")));
        if (!verified.sub || !hasExpectedClerkAudience(verified.aud, config.clerkJwtAudience)) {
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        yield* requireAllowedRelayUser(userAdmission, verified.sub).pipe(
          Effect.tapError(appendAdmissionUnavailableRetryAfter),
        );
        const proofKeyThumbprint = yield* requireDpopProof().pipe(
          Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs),
        );
        const now = yield* DateTime.now;
        const expiresAt = DateTime.addDuration(now, RelayTokens.RELAY_DPOP_ACCESS_TOKEN_TTL);
        const jti = yield* random.uuidV4();
        return {
          access_token: yield* relayTokens
            .issueDpopAccessToken({
              userId: verified.sub,
              proofKeyThumbprint,
              jti,
              issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
              expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
              clientId: args.payload.client_id,
              scopes: requestedScopes,
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error"))),
          issued_token_type: RelayAccessTokenType,
          token_type: "DPoP" as const,
          expires_in: Duration.toSeconds(RelayTokens.RELAY_DPOP_ACCESS_TOKEN_TTL),
          scope: encodeOAuthScope(requestedScopes),
        };
      }, mapRelayCommonApiErrors("invalid_dpop")),
    );
  }),
);

export const layerDpopClientApi = HttpApiBuilder.group(
  RelayApi,
  "dpopClient",
  Effect.fnUntraced(function* (handlers) {
    const connector = yield* EnvironmentConnector.EnvironmentConnector;
    const proofLimiter = yield* EnvironmentConnector.ConnectProofRateLimiter;
    const dpopProofs = yield* DpopProofs.DpopProofReplay;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    return handlers
      .handle(
        "connectEnvironment",
        Effect.fn("relay.api.dpopClient.connectEnvironment")(
          function* (args) {
            const { params, payload } = args;
            yield* appendRelayCredentialResponseHeaders;
            const { userId, token } = yield* RelayClientPrincipal;
            yield* enforceRateLimit(rateLimiter, "connect", `user:${userId}`);
            const proofKeyThumbprint = yield* requireDpopPrincipalScope("environment:connect");
            const requestedThumbprint = resolveConnectClientKeyThumbprint(payload);
            if (!requestedThumbprint || requestedThumbprint !== proofKeyThumbprint) {
              return yield* new HttpApiError.Unauthorized({});
            }
            // The connector spends the proof once the machine answers.
            const clientProof = yield* verifyDpopRequest({
              expectedThumbprint: proofKeyThumbprint,
              expectedAccessToken: token,
            }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
            if (!(yield* proofLimiter.allow(`${clientProof.thumbprint}:${clientProof.jti}`))) {
              return yield* new DpopProofs.DpopProofRejected({ code: "replayed" });
            }
            return yield* connector.connect({
              userId,
              environmentId: params.environmentId,
              clientProof,
              ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
            });
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags({
            EnvironmentConnectNotAuthorized: (error, traceId) =>
              new RelayEnvironmentConnectNotAuthorizedError({
                code: "environment_connect_not_authorized",
                reason: error.reason,
                traceId,
              }),
            EnvironmentMintRequestFailed: (error, traceId) =>
              new RelayEnvironmentEndpointUnavailableError({
                code: "environment_endpoint_unavailable",
                reason: "endpoint_request_failed",
                ...(error.endpointFailure ? { endpointFailure: error.endpointFailure } : {}),
                ...(error.endpointStatus ? { endpointStatus: error.endpointStatus } : {}),
                traceId,
              }),
            EnvironmentMintRequestTimedOut: (_error, traceId) =>
              new RelayEnvironmentEndpointTimedOutError({
                code: "environment_endpoint_timed_out",
                traceId,
              }),
            EnvironmentMintResponseInvalid: (_error, traceId) =>
              new RelayEnvironmentEndpointUnavailableError({
                code: "environment_endpoint_unavailable",
                reason: "endpoint_response_invalid",
                traceId,
              }),
          }),
        ),
      )
      .handle(
        "getEnvironmentStatus",
        Effect.fn("relay.api.dpopClient.getEnvironmentStatus")(
          function* (args) {
            const { params } = args;
            const { userId, token } = yield* RelayClientPrincipal;
            yield* enforceRateLimit(rateLimiter, "connect", `user:${userId}`);
            const proofKeyThumbprint = yield* requireDpopPrincipalScope("environment:status");
            yield* requireDpopThumbprint(proofKeyThumbprint, {
              expectedAccessToken: token,
            }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
            return yield* connector.status({
              userId,
              environmentId: params.environmentId,
            });
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags({
            EnvironmentConnectNotAuthorized: (error, traceId) =>
              new RelayEnvironmentConnectNotAuthorizedError({
                code: "environment_connect_not_authorized",
                reason: error.reason,
                traceId,
              }),
            EnvironmentMintRequestFailed: (error, traceId) =>
              new RelayEnvironmentEndpointUnavailableError({
                code: "environment_endpoint_unavailable",
                reason: "endpoint_request_failed",
                ...(error.endpointFailure ? { endpointFailure: error.endpointFailure } : {}),
                ...(error.endpointStatus ? { endpointStatus: error.endpointStatus } : {}),
                traceId,
              }),
            EnvironmentMintRequestTimedOut: (_error, traceId) =>
              new RelayEnvironmentEndpointTimedOutError({
                code: "environment_endpoint_timed_out",
                traceId,
              }),
            EnvironmentMintResponseInvalid: (_error, traceId) =>
              new RelayEnvironmentEndpointUnavailableError({
                code: "environment_endpoint_unavailable",
                reason: "endpoint_response_invalid",
                traceId,
              }),
          }),
        ),
      );
  }),
);

export const layerServerApi = HttpApiBuilder.group(
  RelayApi,
  "server",
  Effect.fnUntraced(function* (handlers) {
    const userAdmission = yield* UserAdmission.UserAdmission;
    const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
    const publishRateLimiter = yield* AgentActivityPublisher.AgentActivityPublishRateLimiter;
    const publishSignatures = yield* EnvironmentPublishSignatures.EnvironmentPublishSignatures;
    const heldHooks = yield* HeldHooks.HeldHooks;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    const requireOwnEnvironment =
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (environmentId: string) {
        const principal = yield* RelayEnvironmentPrincipal;
        if (principal.environmentId !== environmentId) {
          return yield* new HttpApiError.Unauthorized({});
        }
      });
    const activityHandlers = handlers.handle(
      "publishAgentActivity",
      Effect.fn("relay.api.server.publishAgentActivity")(
        function* (args) {
          const { params, payload } = args;
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* new HttpApiError.Unauthorized({});
          }
          if (!(yield* publishRateLimiter.allow(params.environmentId))) {
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(
                HttpServerResponse.setHeader(
                  response,
                  "retry-after",
                  String(AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds),
                ),
              ),
            );
            return yield* new AgentActivityPublisher.AgentActivityPublishRateLimited({});
          }
          const proof = yield* publishSignatures.verify({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            threadId: params.threadId,
            request: payload,
          });
          return yield* publisher.publish({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            threadId: params.threadId,
            state: payload.state,
            proofJti: proof.jti,
          });
        },
        Effect.tapError(appendAdmissionUnavailableRetryAfter),
        mapErrorTags({
          AgentActivityPublishUserNotAllowed: (_error, traceId) =>
            new RelayUserNotAllowedError({ code: "user_not_allowed", traceId }),
          AgentActivityPublishAdmissionUnavailable: (_error, traceId) =>
            new RelayAdmissionUnavailableError({ code: "admission_unavailable", traceId }),
          AgentActivityPublishReplayed: (_error, traceId) =>
            new RelayAgentActivityPublishProofInvalidError({
              code: "agent_activity_publish_proof_invalid",
              reason: "replayed_nonce",
              traceId,
            }),
          AgentActivityPublishRateLimited: (_error, traceId) =>
            new RelayAgentActivityPublishRateLimitedError({
              code: "agent_activity_publish_rate_limited",
              retryAfterSeconds:
                AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds,
              traceId,
            }),
          EnvironmentPublishSignatureExpired: (_error, traceId) =>
            new RelayAgentActivityPublishProofExpiredError({
              code: "agent_activity_publish_proof_expired",
              traceId,
            }),
          EnvironmentPublishSignatureInvalid: (_error, traceId) =>
            new RelayAgentActivityPublishProofInvalidError({
              code: "agent_activity_publish_proof_invalid",
              reason: "invalid_signature_or_payload",
              traceId,
            }),
          ApnsDeliveryJobQueuePayloadInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobLiveActivityAggregateMissing: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobLiveActivityNotificationUnexpected: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobPushNotificationMissing: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobPushNotificationAggregateUnexpected: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobCreatedAtInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobExpiresAtInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobTimeWindowInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobTimeWindowTooLong: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobSignatureInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobExpired: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobClaimInFlight: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryQueueSendError: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "upstream_unavailable",
              traceId,
            }),
          FcmDeliveryError: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "upstream_unavailable",
              traceId,
            }),
        }),
        mapRelayCommonApiErrors("not_authorized"),
      ),
    );

    return activityHandlers
      .handle(
        "registerManagedEndpointRecovery",
        Effect.fn("relay.api.server.registerManagedEndpointRecovery")(
          function* ({ params, payload }) {
            const principal = yield* RelayEnvironmentPrincipal;
            if (principal.environmentId !== params.environmentId) {
              return yield* new HttpApiError.Unauthorized({});
            }
            yield* enforceRateLimit(rateLimiter, "link", `env:${principal.environmentId}`);
            yield* verifyEnvironmentTunnelRecoveryProof({
              action: "register",
              proof: payload.proof,
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              tunnelId: payload.tunnelId,
              origin: payload.origin,
            });
            yield* appendRelayCredentialResponseHeaders;
            return yield* registerEnvironmentTunnelRecovery({
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              tunnelId: payload.tunnelId,
              origin: payload.origin,
            }).pipe(Effect.provideService(UserAdmission.UserAdmission, userAdmission));
          },
          Effect.tapError(appendCloudflareRetryAfter),
          Effect.tapError(appendAdmissionUnavailableRetryAfter),
          Effect.catchTags({
            ManagedEndpointOriginNotAllowed: () => Effect.fail(new HttpApiError.Unauthorized({})),
            ManagedEndpointProvisioningNotConfigured: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointProvisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedTunnelLimitExceeded: () => relayInternalErrorResponse("upstream_unavailable"),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "recoverManagedEndpoint",
        Effect.fn("relay.api.server.recoverManagedEndpoint")(
          function* ({ params, payload }) {
            const principal = yield* RelayEnvironmentPrincipal;
            if (principal.environmentId !== params.environmentId) {
              return yield* new HttpApiError.Unauthorized({});
            }
            yield* enforceRateLimit(rateLimiter, "link", `env:${principal.environmentId}`);
            const { dnsMissing } = yield* verifyEnvironmentTunnelRecoveryProof({
              action: "recover",
              proof: payload.proof,
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              origin: payload.origin,
            });
            yield* appendRelayCredentialResponseHeaders;
            return yield* recoverEnvironmentTunnelRecord({
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              origin: payload.origin,
              dnsMissing,
            }).pipe(Effect.provideService(UserAdmission.UserAdmission, userAdmission));
          },
          Effect.tapError(appendCloudflareRetryAfter),
          Effect.tapError(appendAdmissionUnavailableRetryAfter),
          Effect.catchTags({
            ManagedEndpointOriginNotAllowed: () => Effect.fail(new HttpApiError.Unauthorized({})),
            ManagedEndpointProvisioningNotConfigured: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointProvisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointDeprovisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedTunnelLimitExceeded: () => relayInternalErrorResponse("upstream_unavailable"),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "updateLinkPreferences",
        Effect.fn("relay.api.server.updateLinkPreferences")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          yield* heldHooks.setHoldWhileOffline({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            holdWebhooksWhileOffline: payload.holdWebhooksWhileOffline,
          });
          return payload;
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "updateLiveActivityPreference",
        Effect.fn("relay.api.server.updateLiveActivityPreference")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          const links = yield* EnvironmentLinks.EnvironmentLinks;
          const ok = yield* links.updateLiveActivityPreference({
            userId: payload.cloudUserId,
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            liveActivitiesEnabled: payload.liveActivitiesEnabled,
          });
          return { ok };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "mintKeyReadiness",
        Effect.fn("relay.api.server.mintKeyReadiness")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          yield* Effect.annotateCurrentSpan({
            "relay.environment_id": params.environmentId,
            "relay.mint_key.generation": payload.generation,
            "relay.mint_key.verifiable": payload.keys.length,
          });
          yield* appendRelayCredentialResponseHeaders;
          // The relay holds one mint key, so there is nothing to retire yet.
          return { manifests: [] };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "wakeHeldHooks",
        Effect.fn("relay.api.server.wakeHeldHooks")(function* ({ params }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          const pending = yield* heldHooks.wake({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
          });
          return { pending };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handleRaw(
        "publishArtifactShare",
        Effect.fn("relay.api.server.publishArtifactShare")(
          function* ({ params, request }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* requireAllowedRelayUser(userAdmission, ownerUserId).pipe(
              Effect.tapError(appendAdmissionUnavailableRetryAfter),
            );
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES,
              decodeSharePublishBody,
            );
            yield* appendRelayCredentialResponseHeaders;
            return yield* sharesOpt.value.publish({
              caller: principal,
              ownerUserId,
              payload,
            });
          },
          mapErrorTags({
            ArtifactShareUnauthorizedError: () => new HttpApiError.Unauthorized({}),
            ...shareBodyErrorTags("snapshot_too_large"),
            ArtifactShareValidationError: mapShareValidationError,
            ArtifactShareQuotaExceededError: mapShareQuotaExceededError,
            ArtifactSharePersistenceError: mapSharePersistenceError,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "updateArtifactShareSnapshot",
        Effect.fn("relay.api.server.updateArtifactShareSnapshot")(
          function* ({ params, request }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* requireAllowedRelayUser(userAdmission, ownerUserId).pipe(
              Effect.tapError(appendAdmissionUnavailableRetryAfter),
            );
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES,
              decodeShareUpdateSnapshotBody,
            );
            return yield* sharesOpt.value.updateSnapshot({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              payload,
            });
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("snapshot_too_large"),
            ArtifactShareValidationError: mapShareValidationError,
            ArtifactShareQuotaExceededError: mapShareQuotaExceededError,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "updateArtifactShareConfig",
        Effect.fn("relay.api.server.updateArtifactShareConfig")(
          function* ({ params, request }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* requireAllowedRelayUser(userAdmission, ownerUserId).pipe(
              Effect.tapError(appendAdmissionUnavailableRetryAfter),
            );
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_CONFIG_HTTP_BODY_BYTES,
              decodeShareUpdateConfigBody,
            );
            return yield* sharesOpt.value.updateConfig({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              payload,
            });
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareValidationError: mapShareValidationError,
            ArtifactShareQuotaExceededError: mapShareQuotaExceededError,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "rotateArtifactShareToken",
        Effect.fn("relay.api.server.rotateArtifactShareToken")(
          function* ({ params }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* requireAllowedRelayUser(userAdmission, ownerUserId).pipe(
              Effect.tapError(appendAdmissionUnavailableRetryAfter),
            );
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            yield* appendRelayCredentialResponseHeaders;
            return yield* sharesOpt.value.rotateToken({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
            });
          },
          mapErrorTags(shareServerErrorTags),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "revokeArtifactShare",
        Effect.fn("relay.api.server.revokeArtifactShare")(
          function* ({ params }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            yield* sharesOpt.value.revoke({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
            });
            return { ok: true };
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ArtifactSharePurgeUnavailableError: (_error, traceId) =>
              new RelayShareUnavailableError({
                code: "share_unavailable",
                reason: "r2_purge_failed",
                traceId,
              }),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "pullArtifactShareComments",
        Effect.fn("relay.api.server.pullArtifactShareComments")(
          function* ({ query }) {
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            const afterSeq =
              query.afterSeq !== undefined && query.afterSeq.trim().length > 0
                ? Number.parseInt(query.afterSeq, 10)
                : 0;
            const limit =
              query.limit !== undefined && query.limit.trim().length > 0
                ? Number.parseInt(query.limit, 10)
                : undefined;
            if (!Number.isFinite(afterSeq) || afterSeq < 0) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareValidationError({
                code: "share_invalid",
                reason: "afterSeq must be a non-negative integer.",
                traceId,
              });
            }
            if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareValidationError({
                code: "share_invalid",
                reason: "limit must be a positive integer.",
                traceId,
              });
            }
            yield* appendRelayCredentialResponseHeaders;
            return yield* sharesOpt.value.pullCommentsForServer({
              caller: principal,
              ownerUserId,
              afterSeq,
              ...(limit !== undefined ? { limit } : {}),
              ...(query.shareId !== undefined ? { shareId: query.shareId } : {}),
            });
          },
          mapErrorTags(shareServerErrorTags),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "pushArtifactShareOwnerReply",
        Effect.fn("relay.api.server.pushArtifactShareOwnerReply")(
          function* ({ params, request }) {
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
              decodeServerShareCommentReplyBody,
            );
            return yield* sharesOpt.value.pushOwnerReplyForServer({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              payload,
            });
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
            ArtifactShareValidationError: mapShareValidationError,
            ArtifactShareQuotaExceededError: mapShareQuotaExceededError,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "pushArtifactShareOwnerResolve",
        Effect.fn("relay.api.server.pushArtifactShareOwnerResolve")(
          function* ({ params, request }) {
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
              decodeServerShareCommentResolveBody,
            );
            return yield* sharesOpt.value.pushOwnerResolveForServer({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              commentId: params.commentId,
              resolved: payload.resolved,
              resolvedBy: payload.resolvedBy,
            });
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
            ArtifactShareValidationError: mapShareValidationError,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "pushArtifactShareOwnerModerate",
        Effect.fn("relay.api.server.pushArtifactShareOwnerModerate")(
          function* ({ params, request }) {
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            if (sharesOpt._tag === "None") {
              return yield* relayInternalErrorResponse("internal_error");
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
              decodeServerShareCommentModerateBody,
            );
            return yield* sharesOpt.value.pushOwnerModerateForServer({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              action: payload.action,
              commentId: params.commentId,
            });
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "seedArtifactShareCanvasRoom",
        Effect.fn("relay.api.server.seedArtifactShareCanvasRoom")(
          function* ({ params, request }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            const canvasRoomsOpt = yield* Effect.serviceOption(CanvasRoomClient.CanvasRoomClient);
            if (sharesOpt._tag === "None" || canvasRoomsOpt._tag === "None") {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareUnavailableError({
                code: "share_unavailable",
                reason: "canvas_room_unavailable",
                traceId,
              });
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* requireAllowedRelayUser(userAdmission, ownerUserId).pipe(
              Effect.tapError(appendAdmissionUnavailableRetryAfter),
            );
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES,
              decodeServerCanvasRoomSeedBody,
            );
            const decodedYjs = Base64.decode(payload.yjsStateBase64);
            if (Result.isFailure(decodedYjs)) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareValidationError({
                code: "share_invalid",
                reason: "Invalid base64 Yjs canvas state.",
                traceId,
              });
            }
            const digestBuffer = yield* Effect.promise(() =>
              crypto.subtle.digest("SHA-256", Uint8Array.from(decodedYjs.success)),
            );
            const expectedPayloadSha256 = Array.from(new Uint8Array(digestBuffer), (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join("");
            const verifiedProof = yield* verifyCanvasBridgeProof({
              proof: payload.proof,
              environmentId: principal.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              shareId: params.shareId,
              action: "seed",
              expectedPayloadSha256,
              expectedBaseVersion: payload.baseVersion,
            });
            const authorized = yield* sharesOpt.value.authorizeCanvasBridgeForServer({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              // Allow seeding before editor access is activated so Hub can promote atomically.
              requireEditorEnabled: false,
            });
            const seeded = yield* canvasRoomsOpt.value.seedOrSync({
              shareId: authorized.shareId,
              ownerUserId: authorized.ownerUserId,
              environmentId: authorized.environmentId,
              yjsState: decodedYjs.success,
              baseVersion: payload.baseVersion,
              proof: {
                jti: verifiedProof.jti,
                expMs: verifiedProof.exp * 1_000,
              },
            });
            yield* appendRelayCredentialResponseHeaders;
            return {
              shareId: seeded.shareId,
              revision: seeded.revision,
              grantEpoch: seeded.grantEpoch,
              yjsStateBase64: Base64.encode(seeded.yjsState),
            };
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("snapshot_too_large"),
            ArtifactShareValidationError: mapShareValidationError,
            CanvasRoomProofReplayClientError: () => new HttpApiError.Unauthorized({}),
            CanvasRoomValidationClientError: (error, traceId) =>
              new RelayShareValidationError({
                code: "share_invalid",
                reason: error.reason,
                traceId,
              }),
            CanvasRoomClientError: (_error, traceId) =>
              new RelayShareUnavailableError({
                code: "share_unavailable",
                reason: "canvas_room_unavailable",
                traceId,
              }),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handleRaw(
        "pullArtifactShareCanvasRoomState",
        Effect.fn("relay.api.server.pullArtifactShareCanvasRoomState")(
          function* ({ params, request }) {
            yield* requireOwnEnvironment(params.environmentId);
            const sharesOpt = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);
            const canvasRoomsOpt = yield* Effect.serviceOption(CanvasRoomClient.CanvasRoomClient);
            if (sharesOpt._tag === "None" || canvasRoomsOpt._tag === "None") {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareUnavailableError({
                code: "share_unavailable",
                reason: "canvas_room_unavailable",
                traceId,
              });
            }
            const principal = yield* RelayEnvironmentPrincipal;
            const ownerUserId = yield* sharesOpt.value.resolveOwnerUserId(principal);
            yield* enforceRateLimit(rateLimiter, "share_publish", `share-pub:${ownerUserId}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_CONFIG_HTTP_BODY_BYTES,
              decodeServerCanvasRoomPullStateBody,
            );
            const shouldFreeze = payload.freeze === true;
            const verifiedProof = yield* verifyCanvasBridgeProof({
              proof: payload.proof,
              environmentId: principal.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              shareId: params.shareId,
              action: "pull_state",
              expectedFreeze: shouldFreeze,
            });
            const authorized = yield* sharesOpt.value.authorizeCanvasBridgeForServer({
              caller: principal,
              ownerUserId,
              shareId: params.shareId,
              requireEditorEnabled: false,
            });
            const state = yield* canvasRoomsOpt.value.getState(authorized.shareId, {
              freeze: shouldFreeze,
              proof: {
                jti: verifiedProof.jti,
                expMs: verifiedProof.exp * 1_000,
              },
            });
            yield* appendRelayCredentialResponseHeaders;
            return {
              shareId: authorized.shareId,
              initialized: state.initialized,
              revision: state.revision,
              grantEpoch: state.grantEpoch,
              yjsStateBase64: state.yjsState ? Base64.encode(state.yjsState) : null,
              canonicalDocumentJson: state.canonicalDocumentJson,
              hasExternalEdits: state.hasExternalEdits,
            };
          },
          mapErrorTags({
            ...shareServerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareValidationError: mapShareValidationError,
            CanvasRoomProofReplayClientError: () => new HttpApiError.Unauthorized({}),
            CanvasRoomClientError: (_error, traceId) =>
              new RelayShareUnavailableError({
                code: "share_unavailable",
                reason: "canvas_room_unavailable",
                traceId,
              }),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      );
  }),
);

const extractOptionalShareViewerUserId = (
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  config: RelayConfiguration.RelayConfiguration["Service"],
  authorizationHeader: string | undefined,
): Effect.Effect<string | null> => {
  if (!authorizationHeader) return Effect.succeed(null);
  const match = /^Bearer +(.+)$/iu.exec(authorizationHeader.trim());
  if (!match?.[1]) return Effect.succeed(null);
  return verifyRelayClientBearerToken(config, identityProvider, match[1].trim()).pipe(
    Effect.map((verified) => (verified.sub ? verified.sub : null)),
    Effect.orElseSucceed(() => null),
  );
};

export const layerArtifactSharesApi = HttpApiBuilder.group(
  RelayApi,
  "artifactShares",
  Effect.fnUntraced(function* (handlers) {
    const identityProvider = yield* IdentityProvider.IdentityProvider;
    const config = yield* RelayConfiguration.RelayConfiguration;
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    const shares = yield* ArtifactShares.ArtifactShares;
    const relayTokensOpt = yield* Effect.serviceOption(RelayTokens.RelayTokens);
    const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom);

    return handlers
      .handle(
        "getSharedArtifact",
        Effect.fn("relay.api.shares.get")(function* ({ params }) {
          const clientIp = yield* clientIpKey;
          yield* enforceRateLimit(rateLimiter, "share_view", `share-view:${clientIp}`, true);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const viewerUserId = yield* extractOptionalShareViewerUserId(
            identityProvider,
            config,
            request.headers.authorization,
          );
          yield* appendRelayCredentialResponseHeaders;
          return yield* shares.getForViewer({
            token: Redacted.value(params.token),
            viewerUserId,
          });
        }, mapErrorTags(shareViewerErrorTags)),
      )
      .handleRaw(
        "getSharedArtifactBlob",
        Effect.fn("relay.api.shares.getBlob")(function* ({ params, request }) {
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          const allowedResult = yield* rateLimiter
            .allowShareView(`share-view:${clientIp}`)
            .pipe(Effect.result);
          if (allowedResult._tag === "Failure") {
            return HttpServerResponse.jsonUnsafe(
              { code: "share_unavailable", reason: "rate_limiter_unavailable" },
              {
                status: 503,
                headers: {
                  "retry-after": "5",
                  "cache-control": "no-store",
                },
              },
            );
          }
          if (!allowedResult.success) {
            return HttpServerResponse.jsonUnsafe(
              { code: "rate_limited" },
              {
                status: 429,
                headers: {
                  "retry-after": String(RelayRateLimiter.RELAY_SHARE_VIEW_RATE_LIMIT.periodSeconds),
                  "cache-control": "no-store",
                },
              },
            );
          }
          const viewerUserId = yield* extractOptionalShareViewerUserId(
            identityProvider,
            config,
            request.headers.authorization,
          );
          return yield* shares
            .getBlobForViewer({ token: Redacted.value(params.token), viewerUserId })
            .pipe(
              Effect.map((blob) =>
                HttpServerResponse.uint8Array(blob.bytes, {
                  status: 200,
                  headers: {
                    "content-type": blob.mimeType,
                    "x-content-type-options": "nosniff",
                    "cache-control": "private, no-store",
                    "referrer-policy": "no-referrer",
                  },
                }),
              ),
              Effect.catchTags({
                ArtifactShareNotFoundError: () =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe(
                      { code: "share_not_found" },
                      { status: 404, headers: { "cache-control": "no-store" } },
                    ),
                  ),
                ArtifactShareSignInRequiredError: () =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe(
                      { error: "sign_in_required" },
                      { status: 401, headers: { "cache-control": "no-store" } },
                    ),
                  ),
                ArtifactShareAccessDeniedError: () =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe(
                      { error: "access_denied" },
                      { status: 403, headers: { "cache-control": "no-store" } },
                    ),
                  ),
                ArtifactShareIdentityUnavailableError: () =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe(
                      { error: "identity_unavailable" },
                      { status: 503, headers: { "cache-control": "no-store" } },
                    ),
                  ),
                ArtifactSharePersistenceError: () =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe(
                      { code: "internal_error" },
                      { status: 500, headers: { "cache-control": "no-store" } },
                    ),
                  ),
              }),
            );
        }),
      )
      .handleRaw(
        "reportSharedArtifact",
        Effect.fn("relay.api.shares.report")(
          function* ({ params, request }) {
            const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
            // Run rate limiting BEFORE reading or parsing any bytes of the request body.
            yield* enforceRateLimit(rateLimiter, "share_report", `share-report:${clientIp}`, true);
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_REPORT_HTTP_BODY_BYTES,
              decodeShareReportBody,
            );
            const reporterUserId = yield* extractOptionalShareViewerUserId(
              identityProvider,
              config,
              request.headers.authorization,
            );
            const { reportId } = yield* shares.reportAbuse({
              token: Redacted.value(params.token),
              reporterUserId,
              reporterIp: clientIp,
              reason: payload.reason,
              details: payload.details ?? "",
            });
            return { ok: true, reportId };
          },
          mapErrorTags({
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareNotFoundError: mapShareNotFoundError,
            ArtifactSharePersistenceError: mapSharePersistenceError,
          }),
        ),
      )
      .handle(
        "listSharedArtifactComments",
        Effect.fn("relay.api.shares.listComments")(function* ({ params }) {
          const clientIp = yield* clientIpKey;
          yield* enforceRateLimit(rateLimiter, "share_view", `share-view:${clientIp}`, true);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const viewerUserId = yield* extractOptionalShareViewerUserId(
            identityProvider,
            config,
            request.headers.authorization,
          );
          yield* appendRelayCredentialResponseHeaders;
          return yield* shares.listCommentsForViewer({
            token: Redacted.value(params.token),
            viewerUserId,
          });
        }, mapErrorTags(shareViewerErrorTags)),
      )
      .handleRaw(
        "createSharedArtifactComment",
        Effect.fn("relay.api.shares.createComment")(
          function* ({ params, request }) {
            const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
            const viewerUserId = yield* extractOptionalShareViewerUserId(
              identityProvider,
              config,
              request.headers.authorization,
            );
            // Rate limit BEFORE reading or parsing any bytes of the request body.
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment",
              viewerUserId ? `share-comment:${viewerUserId}` : `share-comment-ip:${clientIp}`,
              true,
            );
            if (viewerUserId === null) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareSignInRequiredError({
                error: "sign_in_required",
                traceId,
              });
            }
            const token = Redacted.value(params.token);
            const shareId = yield* shares.resolveActiveShareIdByToken(token);
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment_share",
              `share-comment-share:${shareId}`,
              true,
            );
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
              decodePublicShareCommentCreateBody,
            );
            yield* appendRelayCredentialResponseHeaders;
            return yield* shares.createCommentForViewer({
              token,
              viewerUserId,
              payload,
            });
          },
          mapErrorTags({
            ...shareViewerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
            ArtifactShareValidationError: mapShareValidationError,
            ArtifactShareQuotaExceededError: mapShareQuotaExceededError,
          }),
        ),
      )
      .handleRaw(
        "resolveSharedArtifactComment",
        Effect.fn("relay.api.shares.resolveComment")(
          function* ({ params, request }) {
            const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
            const viewerUserId = yield* extractOptionalShareViewerUserId(
              identityProvider,
              config,
              request.headers.authorization,
            );
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment",
              viewerUserId ? `share-comment:${viewerUserId}` : `share-comment-ip:${clientIp}`,
              true,
            );
            if (viewerUserId === null) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareSignInRequiredError({
                error: "sign_in_required",
                traceId,
              });
            }
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
              decodePublicShareCommentResolveBody,
            );
            const token = Redacted.value(params.token);
            const shareId = yield* shares.resolveActiveShareIdByToken(token);
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment_share",
              `share-comment-share:${shareId}`,
              true,
            );
            yield* appendRelayCredentialResponseHeaders;
            return yield* shares.resolveCommentForViewer({
              token,
              viewerUserId,
              commentId: params.commentId,
              resolved: payload.resolved,
            });
          },
          mapErrorTags({
            ...shareViewerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
            ArtifactShareValidationError: mapShareValidationError,
          }),
        ),
      )
      .handleRaw(
        "moderateSharedArtifactComment",
        Effect.fn("relay.api.shares.moderateComment")(
          function* ({ params, request }) {
            const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
            const viewerUserId = yield* extractOptionalShareViewerUserId(
              identityProvider,
              config,
              request.headers.authorization,
            );
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment",
              viewerUserId ? `share-comment:${viewerUserId}` : `share-comment-ip:${clientIp}`,
              true,
            );
            if (viewerUserId === null) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareSignInRequiredError({
                error: "sign_in_required",
                traceId,
              });
            }
            const payload = yield* decodeCappedShareJson(
              request,
              MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
              decodePublicShareCommentModerateBody,
            );
            const token = Redacted.value(params.token);
            const shareId = yield* shares.resolveActiveShareIdByToken(token);
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment_share",
              `share-comment-share:${shareId}`,
              true,
            );
            yield* appendRelayCredentialResponseHeaders;
            return yield* shares.moderateCommentForViewer({
              token,
              viewerUserId,
              commentId: params.commentId,
              action: payload.action,
            });
          },
          mapErrorTags({
            ...shareViewerErrorTags,
            ...shareBodyErrorTags("body_too_large"),
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
          }),
        ),
      )
      .handle(
        "deleteSharedArtifactComment",
        Effect.fn("relay.api.shares.deleteComment")(
          function* ({ params }) {
            const clientIp = yield* clientIpKey;
            const request = yield* HttpServerRequest.HttpServerRequest;
            const viewerUserId = yield* extractOptionalShareViewerUserId(
              identityProvider,
              config,
              request.headers.authorization,
            );
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment",
              viewerUserId ? `share-comment:${viewerUserId}` : `share-comment-ip:${clientIp}`,
              true,
            );
            if (viewerUserId === null) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareSignInRequiredError({
                error: "sign_in_required",
                traceId,
              });
            }
            const token = Redacted.value(params.token);
            const shareId = yield* shares.resolveActiveShareIdByToken(token);
            yield* enforceRateLimit(
              rateLimiter,
              "share_comment_share",
              `share-comment-share:${shareId}`,
              true,
            );
            yield* appendRelayCredentialResponseHeaders;
            yield* shares.deleteCommentForViewer({
              token,
              viewerUserId,
              commentId: params.commentId,
            });
            return { ok: true };
          },
          mapErrorTags({
            ...shareViewerErrorTags,
            ArtifactShareCommentNotFoundError: mapShareCommentNotFoundError,
          }),
        ),
      )
      .handle(
        "issueSharedCanvasRoomTicket",
        Effect.fn("relay.api.shares.issueCanvasRoomTicket")(
          function* ({ params }) {
            const clientIp = yield* clientIpKey;
            yield* enforceRateLimit(rateLimiter, "share_view", `share-view:${clientIp}`, true);
            const request = yield* HttpServerRequest.HttpServerRequest;
            const viewerUserId = yield* extractOptionalShareViewerUserId(
              identityProvider,
              config,
              request.headers.authorization,
            );
            if (viewerUserId === null) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareSignInRequiredError({
                error: "sign_in_required",
                traceId,
              });
            }
            if (Option.isNone(relayTokensOpt) || Option.isNone(randomOpt)) {
              const traceId = yield* currentTraceId;
              return yield* new RelayShareUnavailableError({
                code: "share_unavailable",
                reason: "canvas_room_unavailable",
                traceId,
              });
            }
            const token = Redacted.value(params.token);
            const authorized = yield* shares.authorizeCanvasRoomForViewer({
              token,
              viewerUserId,
            });
            const now = yield* DateTime.now;
            const issuedAtEpochSeconds = Math.floor(now.epochMilliseconds / 1_000);
            const expiresAtEpochSeconds =
              issuedAtEpochSeconds + RelayTokens.RELAY_CANVAS_ROOM_TICKET_TTL_SECONDS;
            const jti = yield* randomOpt.value.uuidV4();
            const ticket = yield* relayTokensOpt.value
              .issueCanvasRoomTicket({
                shareId: authorized.shareId,
                role: authorized.effectiveRole,
                actorId: authorized.actorId,
                actorLabel: authorized.actorLabel,
                email: authorized.email,
                verifiedEmails: authorized.verifiedEmails,
                verifiedDomains: authorized.verifiedDomains,
                grantEpoch: authorized.grantEpoch,
                jti,
                issuedAtEpochSeconds,
                expiresAtEpochSeconds,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ArtifactShares.ArtifactSharePersistenceError({
                      operation: "canvasRoom.signTicket",
                      cause,
                    }),
                ),
              );
            const wsOrigin = normalizeRelayIssuer(config.relayIssuer).replace(/^http/i, "ws");
            yield* appendRelayCredentialResponseHeaders;
            return {
              shareId: authorized.shareId,
              ticket,
              wsUrl: `${wsOrigin}/v1/shares/${encodeURIComponent(token)}/canvas-room/ws`,
              role: authorized.effectiveRole,
              grantEpoch: authorized.grantEpoch,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtEpochSeconds * 1_000)),
            };
          },
          mapErrorTags({
            ...shareViewerErrorTags,
            ArtifactShareValidationError: mapShareValidationError,
          }),
        ),
      );
  }),
);

const verifyCanvasBridgeProof = Effect.fn("relay.api.verifyCanvasBridgeProof")(function* (input: {
  readonly proof: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly shareId: string;
  readonly action: "ws_connect" | "seed" | "pull_state";
  readonly expectedPayloadSha256?: string | undefined;
  readonly expectedBaseVersion?: number | undefined;
  readonly expectedFreeze?: boolean | undefined;
}) {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signature = yield* Signature.Signature;
  const verified = yield* verifyRelayJwt(RelayCanvasBridgeProofPayload, {
    publicKey: input.environmentPublicKey,
    token: input.proof,
    typ: RELAY_CANVAS_BRIDGE_PROOF_TYP,
    issuer: `t3-env:${input.environmentId}`,
    audience: normalizeRelayIssuer(config.relayIssuer),
    maxTokenAge: "5 minutes",
  }).pipe(
    Effect.provideService(Signature.Signature, signature),
    Effect.tapError((cause) =>
      Effect.logDebug("Canvas bridge proof verification failed", { cause }),
    ),
    Effect.mapError(() => new HttpApiError.Unauthorized({})),
  );
  if (
    verified.environmentId !== input.environmentId ||
    verified.sub !== input.environmentId ||
    verified.shareId !== input.shareId ||
    verified.action !== input.action
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  if (input.action === "seed") {
    if (
      verified.payloadSha256 === undefined ||
      verified.payloadSha256 !== input.expectedPayloadSha256 ||
      verified.baseVersion === undefined ||
      verified.baseVersion !== input.expectedBaseVersion
    ) {
      return yield* new HttpApiError.Unauthorized({});
    }
  }
  if (input.action === "pull_state") {
    if ((verified.freeze === true) !== (input.expectedFreeze === true)) {
      return yield* new HttpApiError.Unauthorized({});
    }
  }
  return verified;
});

function extractCanvasWsTicketAndProtocol(request: HttpServerRequest.HttpServerRequest): {
  readonly ticket: string | null;
  readonly selectedSubprotocol: string | undefined;
} {
  const rawProto = request.headers["sec-websocket-protocol"] ?? "";
  const protocols = rawProto
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const selectedSubprotocol = protocols.includes(CANVAS_ROOM_WS_SUBPROTOCOL)
    ? CANVAS_ROOM_WS_SUBPROTOCOL
    : undefined;

  const authHeader = request.headers.authorization;
  if (authHeader) {
    const match = /^Bearer +(.+)$/iu.exec(authHeader.trim());
    if (match?.[1]) {
      return { ticket: match[1].trim(), selectedSubprotocol };
    }
  }
  for (const proto of protocols) {
    if (proto.startsWith(CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX)) {
      const candidate = proto.slice(CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX.length).trim();
      if (candidate.length > 0) {
        return { ticket: candidate, selectedSubprotocol };
      }
    }
  }
  return { ticket: null, selectedSubprotocol };
}

export class CanvasRoomWsHandlers extends Context.Service<
  CanvasRoomWsHandlers,
  {
    readonly handleExternalWs: (
      request: HttpServerRequest.HttpServerRequest,
      routeParams: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly handleBridgeWs: (
      request: HttpServerRequest.HttpServerRequest,
      routeParams: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("t3code-relay/http/Api/CanvasRoomWsHandlers") {}

export const layerCanvasRoomWsHandlers = Layer.effect(
  CanvasRoomWsHandlers,
  Effect.gen(function* () {
    const rateLimiter = yield* RelayRateLimiter.RelayRateLimiter;
    const config = yield* RelayConfiguration.RelayConfiguration;
    const signature = yield* Signature.Signature;
    const shares = yield* ArtifactShares.ArtifactShares;
    const canvasRoomsOpt = yield* Effect.serviceOption(CanvasRoomClient.CanvasRoomClient);
    const relayTokens = yield* RelayTokens.RelayTokens;
    const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
    const userAdmission = yield* UserAdmission.UserAdmission;

    const handleExternalWs = Effect.fn("relay.api.shares.canvasRoomWs")(function* (
      request: HttpServerRequest.HttpServerRequest,
      routeParams: Readonly<Record<string, string | undefined>>,
    ) {
      if (request.headers.upgrade?.toLowerCase() !== "websocket") {
        return HttpServerResponse.empty({ status: 426 });
      }
      const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
      const allowedResult = yield* rateLimiter
        .allowShareView(`share-view:${clientIp}`)
        .pipe(Effect.result);
      if (allowedResult._tag === "Failure") {
        return HttpServerResponse.jsonUnsafe(
          { code: "share_unavailable" },
          { status: 503, headers: { "cache-control": "no-store" } },
        );
      }
      if (!allowedResult.success) {
        return HttpServerResponse.jsonUnsafe(
          { code: "rate_limited" },
          { status: 429, headers: { "cache-control": "no-store" } },
        );
      }

      if (canvasRoomsOpt._tag === "None") {
        return HttpServerResponse.empty({ status: 503 });
      }

      const { ticket, selectedSubprotocol } = extractCanvasWsTicketAndProtocol(request);
      if (ticket === null) {
        return HttpServerResponse.empty({ status: 401 });
      }

      const claims = yield* relayTokens.verifyCanvasRoomTicket({ token: ticket });
      if (claims === null) {
        return HttpServerResponse.empty({ status: 401 });
      }
      const nowSec = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      if (nowSec - claims.iat > RelayTokens.RELAY_CANVAS_ROOM_TICKET_UPGRADE_WINDOW_SECONDS) {
        return HttpServerResponse.empty({ status: 401 });
      }

      const rawToken = routeParams.token;
      if (!rawToken) {
        return HttpServerResponse.empty({ status: 400 });
      }
      const shareIdResult = yield* shares
        .resolveActiveShareIdByToken(rawToken, claims.actorId)
        .pipe(Effect.result);
      if (shareIdResult._tag === "Failure") {
        if (shareIdResult.failure._tag === "ArtifactShareAccessDeniedError") {
          return HttpServerResponse.empty({ status: 403 });
        }
        if (shareIdResult.failure._tag === "ArtifactSharePersistenceError") {
          return HttpServerResponse.empty({ status: 503 });
        }
        return HttpServerResponse.empty({ status: 404 });
      }
      if (shareIdResult.success !== claims.shareId) {
        return HttpServerResponse.empty({ status: 403 });
      }

      const tokenHashBuffer = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken)),
      );
      const shareTokenHash = Array.from(new Uint8Array(tokenHashBuffer), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");

      return yield* canvasRoomsOpt.value
        .upgradeWebSocket({
          shareId: claims.shareId,
          request,
          connect: {
            shareId: claims.shareId,
            peerId: `peer:${claims.jti}`,
            role: claims.role,
            actorId: claims.actorId,
            actorLabel: claims.actorLabel,
            email: claims.email,
            verifiedEmails: claims.verifiedEmails,
            verifiedDomains: claims.verifiedDomains,
            grantEpoch: claims.grantEpoch,
            jti: claims.jti,
            expMs: claims.exp * 1_000,
            shareTokenHash,
          },
          selectedSubprotocol,
        })
        .pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 503 })));
    });

    const handleBridgeWs = Effect.fn("relay.api.server.canvasRoomBridgeWs")(function* (
      request: HttpServerRequest.HttpServerRequest,
      routeParams: Readonly<Record<string, string | undefined>>,
    ) {
      if (request.headers.upgrade?.toLowerCase() !== "websocket") {
        return HttpServerResponse.empty({ status: 426 });
      }
      const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
      const allowed = yield* rateLimiter.allowAuth(`env-auth:${clientIp}`);
      if (!allowed) {
        return HttpServerResponse.empty({ status: 429 });
      }

      if (canvasRoomsOpt._tag === "None") {
        return HttpServerResponse.empty({ status: 503 });
      }

      const authHeader = request.headers.authorization;
      const bearerMatch = authHeader ? /^Bearer +(.+)$/iu.exec(authHeader.trim()) : null;
      if (!bearerMatch?.[1]) {
        return HttpServerResponse.empty({ status: 401 });
      }
      const principalOpt = yield* credentials
        .authenticate(bearerMatch[1].trim())
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(principalOpt)) {
        return HttpServerResponse.empty({ status: 401 });
      }
      const principal = principalOpt.value;
      const environmentId = routeParams.environmentId ?? "";
      const shareId = routeParams.shareId ?? "";
      if (principal.environmentId !== environmentId || shareId.length === 0) {
        return HttpServerResponse.empty({ status: 401 });
      }

      const proofHeader = request.headers[CANVAS_BRIDGE_PROOF_HEADER];
      if (!proofHeader) {
        return HttpServerResponse.empty({ status: 401 });
      }
      const proofResult = yield* verifyCanvasBridgeProof({
        proof: proofHeader,
        environmentId: principal.environmentId,
        environmentPublicKey: principal.environmentPublicKey,
        shareId,
        action: "ws_connect",
      }).pipe(
        Effect.provideService(RelayConfiguration.RelayConfiguration, config),
        Effect.provideService(Signature.Signature, signature),
        Effect.result,
      );
      if (proofResult._tag === "Failure") {
        return HttpServerResponse.empty({ status: 401 });
      }
      const proof = proofResult.success;

      const ownerResult = yield* shares.resolveOwnerUserId(principal).pipe(Effect.result);
      if (ownerResult._tag === "Failure") {
        return HttpServerResponse.empty({ status: 401 });
      }
      const ownerUserId = ownerResult.success;
      const admission = yield* userAdmission.check(ownerUserId);
      if (admission !== "allowed") {
        return HttpServerResponse.empty({ status: admission === "unavailable" ? 503 : 403 });
      }

      const authBridgeResult = yield* shares
        .authorizeCanvasBridgeForServer({
          caller: principal,
          ownerUserId,
          shareId,
          requireEditorEnabled: true,
        })
        .pipe(Effect.result);
      if (authBridgeResult._tag === "Failure") {
        const tag = authBridgeResult.failure._tag;
        return HttpServerResponse.empty({
          status:
            tag === "ArtifactShareNotFoundError"
              ? 404
              : tag === "ArtifactShareForbiddenError"
                ? 403
                : 400,
        });
      }

      const rawProto = request.headers["sec-websocket-protocol"] ?? "";
      const offeredProtocols = rawProto
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const selectedSubprotocol = offeredProtocols.includes(CANVAS_ROOM_WS_SUBPROTOCOL)
        ? CANVAS_ROOM_WS_SUBPROTOCOL
        : undefined;

      return yield* canvasRoomsOpt.value
        .upgradeWebSocket({
          shareId,
          request,
          connect: {
            shareId,
            peerId: `hub:${principal.environmentId}`,
            role: "hub_bridge",
            actorId: `env:${principal.environmentId}`,
            actorLabel: "Hub Bridge",
            email: null,
            verifiedEmails: [],
            verifiedDomains: [],
            grantEpoch: 0,
            jti: proof.jti,
            expMs: proof.exp * 1_000,
          },
          selectedSubprotocol,
        })
        .pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 503 })));
    });

    return CanvasRoomWsHandlers.of({
      handleExternalWs,
      handleBridgeWs,
    });
  }),
);

export const layerCanvasRoomWsRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const handlers = yield* CanvasRoomWsHandlers;
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/v1/shares/:token/canvas-room/ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const routeParams = yield* HttpRouter.params;
          return yield* handlers.handleExternalWs(request, routeParams);
        }),
      ),
      HttpRouter.add(
        "GET",
        "/v1/environments/:environmentId/shares/:shareId/canvas-room/ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const routeParams = yield* HttpRouter.params;
          return yield* handlers.handleBridgeWs(request, routeParams);
        }),
      ),
    );
  }),
);

class ClerkTokenVerificationFailed extends Schema.TaggedError<ClerkTokenVerificationFailed>()(
  "ClerkTokenVerificationFailed",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Clerk token verification failed";
  }
}

const isHttpUnauthorized = Schema.is(HttpApiError.Unauthorized);
const isDpopProofRejected = Schema.is(DpopProofs.DpopProofRejected);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const RelayCommonPersistenceError = Schema.Union([
  Devices.DeviceRegistrationPersistenceError,
  Devices.DeviceUnregistrationPersistenceError,
  Devices.DeviceListPersistenceError,
  LiveActivities.LiveActivityRegistrationPersistenceError,
  EnvironmentLinks.EnvironmentLinkListPersistenceError,
  EnvironmentLinks.EnvironmentLinkUserListPersistenceError,
  EnvironmentLinks.EnvironmentLinkLookupPersistenceError,
  EnvironmentLinks.EnvironmentLinkRevokePersistenceError,
  ManagedEndpointAllocations.ManagedEndpointAllocationPersistenceError,
  EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError,
  EnvironmentCredentials.EnvironmentCredentialRevokePersistenceError,
  DpopProofs.DpopProofReplayPersistenceError,
  LiveActivities.LiveActivityTargetListPersistenceError,
  LiveActivities.LiveActivityEnvironmentTargetListPersistenceError,
  AgentActivityRows.AgentActivityRowUpsertPersistenceError,
  AgentActivityRows.AgentActivityRowListPersistenceError,
  LiveActivities.LiveActivityDeliveryMarkPersistenceError,
  DeliveryAttempts.DeliveryAttemptRecordPersistenceError,
  EnvironmentLinks.EnvironmentLinkEnvironmentLookupPersistenceError,
  HookInbox.HookInboxError,
]);
type RelayCommonPersistenceError = typeof RelayCommonPersistenceError.Type;
const isRelayCommonPersistenceError = Schema.is(RelayCommonPersistenceError);

type MapRelayCommonApiError<E> =
  | Exclude<
      E,
      HttpApiError.Unauthorized | DpopProofs.DpopProofRejected | RelayCommonPersistenceError
    >
  | (Extract<E, HttpApiError.Unauthorized> extends never ? never : RelayAuthInvalidError)
  | (Extract<E, DpopProofs.DpopProofRejected> extends never ? never : RelayAuthInvalidError)
  | (Extract<E, RelayCommonPersistenceError> extends never ? never : RelayInternalError);

export function relayDpopFailureReason(
  code: DpopProofs.DpopProofFailureCode,
): RelayDpopFailureReason {
  switch (code) {
    case "time_window":
      return "time_window";
    case "key_mismatch":
      return "key_mismatch";
    case "method_mismatch":
    case "url_mismatch":
      return "request_mismatch";
    case "access_token_hash_mismatch":
      return "token_mismatch";
    case "replayed":
      return "replay";
    case "missing_proof":
    case "malformed_proof":
    case "invalid_signature":
    case "invalid_proof":
      return "invalid_proof";
  }
}

function relayInternalErrorResponse(reason: RelayInternalError["reason"]) {
  return currentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new RelayInternalError({ code: "internal_error", reason, traceId })),
    ),
  );
}

function mapRelayCommonApiErrors(authReason: RelayAuthInvalidReason) {
  const mapError = Effect.fnUntraced(function* <E>(error: E) {
    const traceId = yield* currentTraceId;
    if (isDpopProofRejected(error)) {
      yield* Effect.annotateCurrentSpan({
        "relay.dpop.failure_code": error.code,
      });
      return yield* Effect.fail(
        new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: authReason,
          ...(authReason === "invalid_dpop"
            ? { dpopFailureReason: relayDpopFailureReason(error.code) }
            : {}),
          traceId,
        }) as MapRelayCommonApiError<E>,
      );
    }
    if (isHttpUnauthorized(error)) {
      if (authReason === "invalid_dpop") {
        yield* Effect.annotateCurrentSpan({
          "relay.dpop.failure_code": "invalid_proof",
        });
      }
      return yield* Effect.fail(
        new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: authReason,
          ...(authReason === "invalid_dpop" ? { dpopFailureReason: "invalid_proof" } : {}),
          traceId,
        }) as MapRelayCommonApiError<E>,
      );
    }
    if (isRelayCommonPersistenceError(error)) {
      return yield* Effect.fail(
        new RelayInternalError({
          code: "internal_error",
          reason: "persistence_failed",
          traceId,
        }) as MapRelayCommonApiError<E>,
      );
    }

    return yield* Effect.fail(error as MapRelayCommonApiError<E>);
  });

  return <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, MapRelayCommonApiError<E>, R> => effect.pipe(Effect.catch(mapError));
}

type TaggedErrorTag<E> = Extract<E, { readonly _tag: string }>["_tag"];

type MapErrorTagCases<E> = {
  readonly [K in TaggedErrorTag<E>]+?: (
    error: Extract<E, { readonly _tag: K }>,
    traceId: string,
  ) => unknown;
};

type MappedTagError<Cases> = Cases[keyof Cases] extends (
  ...args: ReadonlyArray<never>
) => infer Error
  ? Error
  : never;

type CatchTagCases<E, Cases> = {
  readonly [K in TaggedErrorTag<E>]+?: (
    error: Extract<E, { readonly _tag: K }>,
  ) => Effect.Effect<never, MappedTagError<Cases>>;
} & (unknown extends E ? {} : { readonly [K in Exclude<keyof Cases, TaggedErrorTag<E>>]: never });

function mapErrorTags<
  E,
  Cases extends MapErrorTagCases<E> &
    (unknown extends E ? {} : { readonly [K in Exclude<keyof Cases, TaggedErrorTag<E>>]: never }),
>(cases: Cases) {
  const catchCases = Record.map(
    cases as Record.ReadonlyRecord<
      string,
      (error: never, traceId: string) => MappedTagError<Cases>
    >,
    (makeError) => (error: never) =>
      currentTraceId.pipe(Effect.flatMap((traceId) => Effect.fail(makeError(error, traceId)))),
  ) as CatchTagCases<E, Cases>;

  return <A, R>(
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, { readonly _tag: keyof Cases }> | MappedTagError<Cases>, R> =>
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- catchTags cannot infer the mapped error union from a Record.map'd case table
    Effect.catchTags(self, catchCases) as Effect.Effect<
      A,
      Exclude<E, { readonly _tag: keyof Cases }> | MappedTagError<Cases>,
      R
    >;
}

function resolveConnectClientKeyThumbprint(payload: RelayEnvironmentConnectRequest): string | null {
  const requestedThumbprint = payload.clientKeyThumbprint ?? payload.clientProofKeyThumbprint;
  if (!requestedThumbprint) {
    return null;
  }
  if (
    payload.clientKeyThumbprint &&
    payload.clientProofKeyThumbprint &&
    payload.clientKeyThumbprint !== payload.clientProofKeyThumbprint
  ) {
    return null;
  }
  return requestedThumbprint;
}

function safeAuthFailureReason(value: string): string {
  return /^[a-z0-9._-]+$/i.test(value) ? value : "unknown";
}

function clerkVerificationFailureReason(cause: unknown): string {
  if (
    cause instanceof Error &&
    (cause.message.startsWith("Invalid JWT audience claim ") ||
      cause.message.startsWith("Invalid JWT audience claim array "))
  ) {
    return "audience_mismatch";
  }
  if (typeof cause === "object" && cause !== null && "reason" in cause) {
    const reason = (cause as { readonly reason?: unknown }).reason;
    if (typeof reason === "string" && reason.length > 0) {
      return safeAuthFailureReason(reason);
    }
  }
  if (cause instanceof Error && cause.name) {
    return safeAuthFailureReason(cause.name);
  }
  return "unknown";
}

function hasExpectedClerkAudience(audience: unknown, expectedAudience: string): boolean {
  return typeof audience === "string"
    ? audience === expectedAudience
    : Array.isArray(audience) &&
        audience.some((entry) => typeof entry === "string" && entry === expectedAudience);
}

function verifyClerkBearerToken(
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  token: string,
) {
  return identityProvider.verifySessionToken(token).pipe(
    Effect.mapError((error) => new ClerkTokenVerificationFailed({ cause: error.cause })),
    Effect.withSpan("verify_clerk_bearer_token", {
      attributes: { "relay.auth.token_length": token.length },
    }),
  );
}

function verifyClerkOAuthBearerToken(
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  token: string,
) {
  return identityProvider
    .verifyOAuthToken(token)
    .pipe(Effect.mapError((error) => new ClerkTokenVerificationFailed({ cause: error.cause })));
}

export function verifyRelayClientBearerToken(
  config: RelayConfiguration.RelayConfiguration["Service"],
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  token: string,
) {
  return verifyClerkBearerToken(identityProvider, token).pipe(
    Effect.flatMap((verified) =>
      verified.sub && hasExpectedClerkAudience(verified.aud, config.clerkJwtAudience)
        ? Effect.succeed({ sub: verified.sub, mode: "clerk_session_bearer" as const })
        : Effect.fail(new ClerkTokenVerificationFailed({ cause: "missing_relay_audience" })),
    ),
    Effect.catch(() =>
      verifyClerkOAuthBearerToken(identityProvider, token).pipe(
        Effect.map((verified) => ({ ...verified, mode: "clerk_oauth_bearer" as const })),
      ),
    ),
  );
}

const requireDpopPrincipalScope = Effect.fn("relay.api.require_dpop_principal_scope")(function* (
  scope: RelayDpopAccessTokenScope,
) {
  yield* Effect.annotateCurrentSpan({ "relay.dpop.required_scope": scope });
  const principal = yield* RelayClientPrincipal;
  if (!principal.proofKeyThumbprint || !principal.dpopScopes?.includes(scope)) {
    return yield* new HttpApiError.Unauthorized({});
  }
  return principal.proofKeyThumbprint;
});

const verifyDpopRequest = Effect.fn("relay.api.verify_dpop_request")(function* (expected: {
  readonly expectedThumbprint: string;
  readonly expectedAccessToken: string;
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const now = yield* DateTime.now;
  const url = HttpServerRequest.toURL(request);
  if (url._tag === "None") {
    return yield* new HttpApiError.Unauthorized({});
  }
  const dpopProofs = yield* DpopProofs.DpopProofReplay;
  return yield* dpopProofs.verify({
    proof: request.headers.dpop,
    method: request.method,
    url: url.value.href,
    now,
    ...expected,
  });
});

const requireDpopThumbprint = Effect.fn("relay.api.require_dpop_thumbprint")(function* (
  expectedThumbprint: string,
  options?: {
    readonly expectedAccessToken?: string;
  },
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const now = yield* DateTime.now;
  const url = HttpServerRequest.toURL(request);
  if (url._tag === "None") {
    return yield* new HttpApiError.Unauthorized({});
  }
  const dpopProofs = yield* DpopProofs.DpopProofReplay;
  return yield* dpopProofs.verifyAndConsume({
    proof: request.headers.dpop,
    method: request.method,
    url: url.value.href,
    now,
    expectedThumbprint,
    ...(options?.expectedAccessToken ? { expectedAccessToken: options.expectedAccessToken } : {}),
  });
});

const requireDpopProof = Effect.fn("relay.api.require_dpop_proof")(function* (options?: {
  readonly expectedAccessToken?: string;
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const now = yield* DateTime.now;
  const url = HttpServerRequest.toURL(request);
  if (url._tag === "None") {
    return yield* new HttpApiError.Unauthorized({});
  }
  const dpopProofs = yield* DpopProofs.DpopProofReplay;
  return yield* dpopProofs.verifyAndConsume({
    proof: request.headers.dpop,
    method: request.method,
    url: url.value.href,
    now,
    ...(options?.expectedAccessToken ? { expectedAccessToken: options.expectedAccessToken } : {}),
  });
});

/** Runs before any tunnel, push, or database work (after link ownership checks), keyed on the Clerk user who owns it. */
const requireAllowedRelayUser = Effect.fnUntraced(function* (
  userAdmission: UserAdmission.UserAdmission["Service"],
  userId: string,
) {
  const decision = yield* userAdmission.check(userId);
  if (decision === "allowed") return;
  const traceId = yield* currentTraceId;
  if (decision === "unavailable") {
    yield* Effect.annotateCurrentSpan({
      "relay.trace_id": traceId,
      "relay.error.outbound_tag": "RelayAdmissionUnavailableError",
    });
    return yield* new RelayAdmissionUnavailableError({
      code: "admission_unavailable",
      traceId,
    });
  }
  yield* Effect.annotateCurrentSpan({
    "relay.trace_id": traceId,
    "relay.error.outbound_tag": "RelayUserNotAllowedError",
  });
  return yield* new RelayUserNotAllowedError({ code: "user_not_allowed", traceId });
});

const clientIpKey = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => request.headers["cf-connecting-ip"] ?? "unknown",
);

type StandardRateLimitBucket = "auth" | "link" | "connect";
type ShareRateLimitBucket = RelayRateLimiter.RelayRateLimiterUnavailableError["bucket"];

const enforceRateLimitImpl = Effect.fnUntraced(function* (
  rateLimiter: RelayRateLimiter.RelayRateLimiter["Service"],
  bucket: StandardRateLimitBucket | ShareRateLimitBucket,
  key: string,
  failClosed = false,
) {
  const [check, periodSeconds] =
    bucket === "auth"
      ? [rateLimiter.allowAuth(key), RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.periodSeconds]
      : bucket === "link"
        ? [rateLimiter.allowLink(key), RelayRateLimiter.RELAY_LINK_RATE_LIMIT.periodSeconds]
        : bucket === "connect"
          ? [rateLimiter.allowConnect(key), RelayRateLimiter.RELAY_CONNECT_RATE_LIMIT.periodSeconds]
          : bucket === "share_view"
            ? [
                rateLimiter.allowShareView(key),
                RelayRateLimiter.RELAY_SHARE_VIEW_RATE_LIMIT.periodSeconds,
              ]
            : bucket === "share_publish"
              ? [
                  rateLimiter.allowSharePublish(key),
                  RelayRateLimiter.RELAY_SHARE_PUBLISH_RATE_LIMIT.periodSeconds,
                ]
              : bucket === "share_comment"
                ? [
                    rateLimiter.allowShareComment(key),
                    RelayRateLimiter.RELAY_SHARE_COMMENT_RATE_LIMIT.periodSeconds,
                  ]
                : bucket === "share_comment_share"
                  ? [
                      rateLimiter.allowShareCommentShare(key),
                      RelayRateLimiter.RELAY_SHARE_COMMENT_SHARE_RATE_LIMIT.periodSeconds,
                    ]
                  : [
                      rateLimiter.allowShareReport(key),
                      RelayRateLimiter.RELAY_SHARE_REPORT_RATE_LIMIT.periodSeconds,
                    ];
  const allowed = yield* check.pipe(
    Effect.catchTags({
      RelayRateLimiterUnavailableError: Effect.fn("relay.api.share_rate_limiter_unavailable")(
        function* () {
          if (!failClosed) return true;
          yield* appendRetryAfterSeconds(5);
          const traceId = yield* currentTraceId;
          yield* Effect.annotateCurrentSpan({
            "relay.rate_limiter_unavailable": bucket,
            "relay.trace_id": traceId,
            "relay.error.outbound_tag": "RelayShareUnavailableError",
          });
          return yield* new RelayShareUnavailableError({
            code: "share_unavailable",
            reason: "rate_limiter_unavailable",
            traceId,
          });
        },
      ),
    }),
  );
  if (allowed) return;
  yield* appendRetryAfterSeconds(periodSeconds);
  const traceId = yield* currentTraceId;
  yield* Effect.annotateCurrentSpan({
    "relay.rate_limited": bucket,
    "relay.trace_id": traceId,
    "relay.error.outbound_tag": "RelayRateLimitedError",
  });
  return yield* new RelayRateLimitedError({ code: "rate_limited", traceId });
});

function enforceRateLimit(
  rateLimiter: RelayRateLimiter.RelayRateLimiter["Service"],
  bucket: StandardRateLimitBucket,
  key: string,
  failClosed?: false,
): Effect.Effect<void, RelayRateLimitedError, HttpServerRequest.HttpServerRequest>;
function enforceRateLimit(
  rateLimiter: RelayRateLimiter.RelayRateLimiter["Service"],
  bucket: ShareRateLimitBucket,
  key: string,
  failClosed: true,
): Effect.Effect<
  void,
  RelayRateLimitedError | RelayShareUnavailableError,
  HttpServerRequest.HttpServerRequest
>;
function enforceRateLimit(
  rateLimiter: RelayRateLimiter.RelayRateLimiter["Service"],
  bucket: StandardRateLimitBucket | ShareRateLimitBucket,
  key: string,
  failClosed = false,
): Effect.Effect<
  void,
  RelayRateLimitedError | RelayShareUnavailableError,
  HttpServerRequest.HttpServerRequest
> {
  return enforceRateLimitImpl(rateLimiter, bucket, key, failClosed);
}

const relayAuthInvalidError = Effect.fnUntraced(function* (reason: RelayAuthInvalidReason) {
  const traceId = yield* currentTraceId;
  yield* Effect.annotateCurrentSpan({
    "relay.trace_id": traceId,
    "relay.error.outbound_tag": "RelayAuthInvalidError",
    "relay.error.outbound_reason": reason,
  });
  return yield* new RelayAuthInvalidError({ code: "auth_invalid", reason, traceId });
});
