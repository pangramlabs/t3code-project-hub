import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";
import * as OpenApi from "effect/http-api/OpenApi";

import {
  DpopFailureReason,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ActiveShareAccessMode,
  ArtifactShareGrant,
  MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH,
  MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH,
  MAX_ARTIFACT_SHARE_COMMENT_QUOTE_LENGTH,
  MAX_ARTIFACT_SHARE_GRANTS,
  MAX_ARTIFACT_SHARE_REPORT_DETAILS_LENGTH,
  ShareCommentAnchorKind,
  ShareCommentModerationAction,
  ShareCommentOrigin,
  ShareRole,
  ShareableArtifactKind,
  ShareEffectiveRole,
  ShareReportReason,
} from "./artifactShares.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  RelayApproveHostRequestPayload,
  RelayHostRequest,
  RelayHostRequestConflictError,
  RelayHostRequestHostView,
  RelayHostRequestInvalidError,
  RelayHostRequestNotFoundError,
  RelayHostRequestParams,
  RelayHostRequestProofRequest,
  RelayHostRequestRateLimitedError,
  RelayListHostRequestsResponse,
} from "./relayHostRequests.ts";

export * from "./relayHostRequests.ts";

export const RelayAgentAwarenessPlatform = Schema.Literals(["ios", "android"]);
export type RelayAgentAwarenessPlatform = typeof RelayAgentAwarenessPlatform.Type;

export const RelayAgentAwarenessPhase = Schema.Literals([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
  "stale",
]);
export type RelayAgentAwarenessPhase = typeof RelayAgentAwarenessPhase.Type;

export const RelayAgentAwarenessPreferences = Schema.Struct({
  liveActivitiesEnabled: Schema.Boolean,
  notificationsEnabled: Schema.Boolean,
  notifyOnApproval: Schema.Boolean,
  notifyOnInput: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnFailure: Schema.Boolean,
});
export type RelayAgentAwarenessPreferences = typeof RelayAgentAwarenessPreferences.Type;

export const RelayApnsEnvironment = Schema.Literals(["sandbox", "production"]);
export type RelayApnsEnvironment = typeof RelayApnsEnvironment.Type;

export const RelayDeviceRegistrationRequest = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  platform: RelayAgentAwarenessPlatform,
  iosMajorVersion: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(18))),
  androidApiLevel: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(24))),
  appVersion: Schema.optional(TrimmedNonEmptyString),
  // APNs topic must match the variant's bundle id; development-signed builds use sandbox tokens.
  bundleId: Schema.optional(TrimmedNonEmptyString),
  apsEnvironment: Schema.optional(RelayApnsEnvironment),
  pushToken: Schema.optional(TrimmedNonEmptyString),
  pushToStartToken: Schema.optional(TrimmedNonEmptyString),
  preferences: RelayAgentAwarenessPreferences,
}).check(
  Schema.makeFilter((device) =>
    device.platform === "ios"
      ? device.iosMajorVersion !== undefined
      : device.androidApiLevel !== undefined &&
        device.iosMajorVersion === undefined &&
        device.apsEnvironment === undefined &&
        device.pushToStartToken === undefined,
  ),
);
export type RelayDeviceRegistrationRequest = typeof RelayDeviceRegistrationRequest.Type;

export const RelayClientDeviceRecord = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  platform: RelayAgentAwarenessPlatform,
  iosMajorVersion: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(18))),
  androidApiLevel: Schema.optional(Schema.NullOr(Schema.Int)),
  appVersion: Schema.NullOr(TrimmedNonEmptyString),
  notifications: Schema.Struct({
    enabled: Schema.Boolean,
    notifyOnApproval: Schema.Boolean,
    notifyOnInput: Schema.Boolean,
    notifyOnCompletion: Schema.Boolean,
    notifyOnFailure: Schema.Boolean,
  }),
  liveActivities: Schema.Struct({
    enabled: Schema.Boolean,
  }),
  updatedAt: TrimmedNonEmptyString,
});
export type RelayClientDeviceRecord = typeof RelayClientDeviceRecord.Type;

export const RelayListDevicesResponse = Schema.Struct({
  devices: Schema.Array(RelayClientDeviceRecord),
});
export type RelayListDevicesResponse = typeof RelayListDevicesResponse.Type;

// Installed clients decode v1 as iOS-only. Keep that response contract frozen.
export const RelayListDevicesResponseV1 = Schema.Struct({
  devices: Schema.Array(
    Schema.Struct({
      ...RelayClientDeviceRecord.fields,
      platform: Schema.Literal("ios"),
      iosMajorVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(18)),
    }),
  ),
});

export const RelayLiveActivityRegistrationRequest = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  activityPushToken: TrimmedNonEmptyString,
});
export type RelayLiveActivityRegistrationRequest = typeof RelayLiveActivityRegistrationRequest.Type;

export const RelayDeviceUnregistrationParams = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
});
export type RelayDeviceUnregistrationParams = typeof RelayDeviceUnregistrationParams.Type;

const MIN_RELAY_AGENT_ACTIVITY_ACTIONS = 2;
const MAX_RELAY_AGENT_ACTIVITY_ACTIONS = 4;

export const MAX_RELAY_CHILD_TITLES = 3;
export const MAX_RELAY_CHILD_TITLE_LENGTH = 48;
export const MAX_RELAY_CHILD_WAITING_IDS = 10;
const MAX_RELAY_CHILD_WAITING_ID_LENGTH = 64;

export const RelayAgentActivityChildrenSummary = Schema.Struct({
  activeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  titles: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_RELAY_CHILD_TITLE_LENGTH)),
  ).check(Schema.isMaxLength(MAX_RELAY_CHILD_TITLES)),
  waitingCount: NonNegativeInt,
  /** Sorted ids of currently waiting child requests so a new child wait can alert. */
  waitingRequestIds: Schema.optional(
    Schema.Array(
      TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_RELAY_CHILD_WAITING_ID_LENGTH)),
    ).check(Schema.isMaxLength(MAX_RELAY_CHILD_WAITING_IDS)),
  ),
}).check(
  Schema.makeFilter(
    (summary) =>
      summary.waitingCount <= summary.activeCount &&
      summary.titles.length <= summary.activeCount &&
      (summary.waitingRequestIds === undefined ||
        summary.waitingRequestIds.length <= summary.waitingCount),
  ),
);
export type RelayAgentActivityChildrenSummary = typeof RelayAgentActivityChildrenSummary.Type;

export const RelayAgentActivityAction = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type RelayAgentActivityAction = typeof RelayAgentActivityAction.Type;

/** The Project Hub Outbox question a row's actions answer, echoed to the device as is. */
export const RelayAgentActivityActionTarget = Schema.Struct({
  projectId: ProjectId,
  outboxId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** The question's answer revision when it was published; a newer one makes the tap stale. */
  revision: NonNegativeInt,
});
export type RelayAgentActivityActionTarget = typeof RelayAgentActivityActionTarget.Type;

export const RelayAgentActivityState = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: TrimmedNonEmptyString,
  threadTitle: TrimmedNonEmptyString,
  phase: RelayAgentAwarenessPhase,
  headline: TrimmedNonEmptyString,
  detail: Schema.optional(TrimmedNonEmptyString),
  modelTitle: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
  deepLink: TrimmedNonEmptyString,
  /**
   * One-tap choices for a waiting row, shown as lettered push buttons in order. Relays and
   * clients that predate them drop the field and send a plain alert.
   */
  actions: Schema.optional(
    Schema.Array(RelayAgentActivityAction).check(
      Schema.isMinLength(MIN_RELAY_AGENT_ACTIVITY_ACTIONS),
      Schema.isMaxLength(MAX_RELAY_AGENT_ACTIVITY_ACTIONS),
    ),
  ),
  actionTarget: Schema.optional(RelayAgentActivityActionTarget),
  /** Compact summary of live subagent/delegated children folded into this top-level thread. */
  children: Schema.optional(RelayAgentActivityChildrenSummary),
});
export type RelayAgentActivityState = typeof RelayAgentActivityState.Type;

export const MAX_RELAY_SUMMARY_TEXT_LENGTH = 120;
const MAX_RELAY_CHOICE_LABEL_LENGTH = 60;
const RELAY_CHOICE_LETTERS = ["A", "B", "C", "D"] as const;

export function truncateRelayText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return (
    trimmed
      .slice(0, maxLength - 3)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() + "..."
  );
}

/** The headline a Coordinator row shows for its leading Outbox item. */
export function clipRelayHeadline(text: string, fallback: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.length <= MAX_RELAY_SUMMARY_TEXT_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_RELAY_SUMMARY_TEXT_LENGTH - 1).trimEnd()}…`;
}

export const coordinatorRelayThreadTitle = (projectTitle: string): string =>
  `Coordinator · ${projectTitle}`;

/**
 * The alert body of a lettered choice push. The phone rebuilds it from the host's own question
 * and answers in one tap only when it matches what was shown. Null when the options would not
 * read as distinct choices once shortened.
 */
export function relayChoiceNotificationBody(
  headline: string,
  labels: ReadonlyArray<string>,
): string | null {
  if (
    labels.length < MIN_RELAY_AGENT_ACTIVITY_ACTIONS ||
    labels.length > RELAY_CHOICE_LETTERS.length
  )
    return null;
  // One line per option: a line break inside text could pass for another letter.
  const oneLine = (text: string) => text.replace(/\s+/g, " ");
  const shown = labels.map((label) =>
    truncateRelayText(oneLine(label), MAX_RELAY_CHOICE_LABEL_LENGTH),
  );
  if (new Set(shown).size !== shown.length) return null;
  return [
    truncateRelayText(oneLine(headline), MAX_RELAY_SUMMARY_TEXT_LENGTH),
    ...shown.map((label, index) => `${RELAY_CHOICE_LETTERS[index]}. ${label}`),
  ].join("\n");
}

export function sanitizeRelayChildrenSummary(
  children: RelayAgentActivityChildrenSummary | undefined,
  maxTitleLength: number = MAX_RELAY_CHILD_TITLE_LENGTH,
): RelayAgentActivityChildrenSummary | undefined {
  if (children === undefined || children.activeCount < 1) {
    return undefined;
  }
  const activeCount = Math.trunc(children.activeCount);
  const waitingCount = Math.max(0, Math.min(Math.trunc(children.waitingCount), activeCount));
  const titleCap = Math.max(4, Math.min(maxTitleLength, MAX_RELAY_CHILD_TITLE_LENGTH));
  const titles = children.titles
    .map((title) => truncateRelayText(title.replace(/\s+/g, " "), titleCap))
    .filter((title) => title.length > 0)
    .slice(0, Math.min(MAX_RELAY_CHILD_TITLES, activeCount));
  const waitingRequestIds =
    waitingCount === 0 || children.waitingRequestIds === undefined
      ? undefined
      : [
          ...new Set(
            children.waitingRequestIds
              .map((id) => id.trim())
              .filter((id) => id.length > 0 && id.length <= MAX_RELAY_CHILD_WAITING_ID_LENGTH),
          ),
        ]
          .sort()
          .slice(0, Math.min(MAX_RELAY_CHILD_WAITING_IDS, waitingCount));
  return {
    activeCount,
    titles,
    waitingCount,
    ...(waitingRequestIds && waitingRequestIds.length > 0 ? { waitingRequestIds } : {}),
  };
}

export function formatRelayChildrenSummary(children: RelayAgentActivityChildrenSummary): string {
  const agentWord = children.activeCount === 1 ? "agent" : "agents";
  const prefix =
    children.waitingCount === 0
      ? `${children.activeCount} ${agentWord} working`
      : children.waitingCount >= children.activeCount
        ? `${children.activeCount} ${agentWord} waiting`
        : `${children.activeCount} ${agentWord} · ${children.waitingCount} waiting`;
  if (children.titles.length === 0) {
    return prefix;
  }
  const suffix = children.activeCount > children.titles.length ? "…" : "";
  return `${prefix} · ${children.titles.join(", ")}${suffix}`;
}

export const RelayAgentActivityAggregateRow = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: TrimmedNonEmptyString,
  threadTitle: TrimmedNonEmptyString,
  modelTitle: TrimmedNonEmptyString,
  phase: RelayAgentAwarenessPhase,
  status: TrimmedNonEmptyString,
  summary: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_RELAY_SUMMARY_TEXT_LENGTH)),
  ),
  updatedAt: TrimmedNonEmptyString,
  deepLink: TrimmedNonEmptyString,
  children: Schema.optional(RelayAgentActivityChildrenSummary),
});
export type RelayAgentActivityAggregateRow = typeof RelayAgentActivityAggregateRow.Type;

export const RelayAgentActivityAggregateState = Schema.Struct({
  title: TrimmedNonEmptyString,
  subtitle: TrimmedNonEmptyString,
  activeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: TrimmedNonEmptyString,
  activities: Schema.Array(RelayAgentActivityAggregateRow),
});
export type RelayAgentActivityAggregateState = typeof RelayAgentActivityAggregateState.Type;

export const RelayManagedEndpointProviderKind = Schema.Literals([
  "manual",
  "cloudflare_tunnel",
  "t3_relay",
]);
export type RelayManagedEndpointProviderKind = typeof RelayManagedEndpointProviderKind.Type;

export const RelayManagedEndpoint = Schema.Struct({
  httpBaseUrl: TrimmedNonEmptyString,
  wsBaseUrl: TrimmedNonEmptyString,
  providerKind: RelayManagedEndpointProviderKind,
});
export type RelayManagedEndpoint = typeof RelayManagedEndpoint.Type;

export const RelayManagedEndpointOrigin = Schema.Struct({
  localHttpHost: TrimmedNonEmptyString,
  localHttpPort: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65_535),
  ),
});
export type RelayManagedEndpointOrigin = typeof RelayManagedEndpointOrigin.Type;

export const RelayManagedEndpointRuntimeConfig = Schema.Struct({
  providerKind: RelayManagedEndpointProviderKind,
  connectorToken: TrimmedNonEmptyString,
  tunnelId: Schema.optional(TrimmedNonEmptyString),
  tunnelName: Schema.optional(TrimmedNonEmptyString),
});
export type RelayManagedEndpointRuntimeConfig = typeof RelayManagedEndpointRuntimeConfig.Type;

export const RelayManagedEndpointRecoveryRequest = Schema.Struct({
  cloudUserId: TrimmedNonEmptyString,
  origin: RelayManagedEndpointOrigin,
  proof: TrimmedNonEmptyString,
});
export type RelayManagedEndpointRecoveryRequest = typeof RelayManagedEndpointRecoveryRequest.Type;

export const RelayManagedEndpointRecoveryRegistrationRequest = Schema.Struct({
  cloudUserId: TrimmedNonEmptyString,
  tunnelId: TrimmedNonEmptyString,
  origin: RelayManagedEndpointOrigin,
  proof: TrimmedNonEmptyString,
});
export type RelayManagedEndpointRecoveryRegistrationRequest =
  typeof RelayManagedEndpointRecoveryRegistrationRequest.Type;

export const RelayManagedEndpointRecoveryRegistrationResponse = Schema.Struct({
  status: Schema.Literals(["ready", "recovery_required"]),
});
export type RelayManagedEndpointRecoveryRegistrationResponse =
  typeof RelayManagedEndpointRecoveryRegistrationResponse.Type;

export const RelayManagedEndpointRecoveryResponse = Schema.Struct({
  endpoint: RelayManagedEndpoint,
  endpointRuntime: RelayManagedEndpointRuntimeConfig,
});
export type RelayManagedEndpointRecoveryResponse = typeof RelayManagedEndpointRecoveryResponse.Type;

export const RelayLinkProofRequest = Schema.Struct({
  challenge: Schema.String,
  relayIssuer: Schema.String,
  endpoint: RelayManagedEndpoint,
  origin: RelayManagedEndpointOrigin,
});
export type RelayLinkProofRequest = typeof RelayLinkProofRequest.Type;

export const RelayEnvironmentConfigRequest = Schema.Struct({
  relayUrl: Schema.String,
  relayIssuer: Schema.optional(Schema.String),
  cloudUserId: Schema.String,
  environmentCredential: Schema.String,
  cloudMintPublicKey: Schema.String,
  endpointRuntime: Schema.NullOr(RelayManagedEndpointRuntimeConfig),
});
export type RelayEnvironmentConfigRequest = typeof RelayEnvironmentConfigRequest.Type;

const RelaySignedJwtRegisteredClaims = {
  iss: TrimmedNonEmptyString,
  aud: TrimmedNonEmptyString,
  sub: TrimmedNonEmptyString,
  jti: TrimmedNonEmptyString,
  iat: Schema.Int,
  exp: Schema.Int,
} as const;

export const RelayManagedEndpointRecoveryProofPayload = Schema.Union([
  Schema.Struct({
    ...RelaySignedJwtRegisteredClaims,
    action: Schema.Literal("register"),
    environmentId: EnvironmentId,
    cloudUserId: TrimmedNonEmptyString,
    tunnelId: TrimmedNonEmptyString,
    origin: RelayManagedEndpointOrigin,
  }),
  Schema.Struct({
    ...RelaySignedJwtRegisteredClaims,
    action: Schema.Literal("recover"),
    environmentId: EnvironmentId,
    cloudUserId: TrimmedNonEmptyString,
    origin: RelayManagedEndpointOrigin,
    dnsMissing: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Public DNS no longer has the hostname, so its stored record cannot be trusted.",
    }),
  }),
]);
export type RelayManagedEndpointRecoveryProofPayload =
  typeof RelayManagedEndpointRecoveryProofPayload.Type;

export const RelayAgentActivityPublishProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  state: Schema.NullOr(RelayAgentActivityState),
});
export type RelayAgentActivityPublishProofPayload =
  typeof RelayAgentActivityPublishProofPayload.Type;

export const RelayAgentActivityPublishRequest = Schema.Struct({
  state: Schema.NullOr(RelayAgentActivityState).annotate({
    description: "Current agent-awareness state, or null to remove the published state.",
  }),
  proof: TrimmedNonEmptyString.annotate({
    description: "Environment-signed JWT covering this published activity state.",
  }),
}).annotate({ description: "Publishes a signed agent-awareness update from an environment." });
export type RelayAgentActivityPublishRequest = typeof RelayAgentActivityPublishRequest.Type;

export const RelayEnvironmentLinkScope = Schema.Literals([
  "agent_activity_notifications",
  "managed_tunnels",
]);
export type RelayEnvironmentLinkScope = typeof RelayEnvironmentLinkScope.Type;

export const RelayEnvironmentLinkProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  challenge: TrimmedNonEmptyString,
  descriptor: ExecutionEnvironmentDescriptor,
  environmentId: EnvironmentId,
  environmentPublicKey: TrimmedNonEmptyString,
  endpoint: RelayManagedEndpoint,
  origin: RelayManagedEndpointOrigin,
  scopes: Schema.Array(RelayEnvironmentLinkScope),
  /**
   * JOSE algorithms of the mint keys this environment can pin, so the relay knows which one to
   * return as `cloudMintPublicKey`. Older environments omit it and can pin only `EdDSA`.
   */
  mintKeyAlgorithms: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type RelayEnvironmentLinkProofPayload = typeof RelayEnvironmentLinkProofPayload.Type;

export const RelayEnvironmentLinkProof = TrimmedNonEmptyString;
export type RelayEnvironmentLinkProof = typeof RelayEnvironmentLinkProof.Type;

export const RelayEnvironmentLinkChallengeRequest = Schema.Struct({
  notificationsEnabled: Schema.Boolean.annotate({
    description: "Whether this link may deliver push notifications.",
  }),
  liveActivitiesEnabled: Schema.Boolean.annotate({
    description: "Whether this link may update Live Activities.",
  }),
  managedTunnelsEnabled: Schema.Boolean.annotate({
    description: "Whether the relay should provision a managed tunnel for this environment.",
  }),
}).annotate({ description: "Requested capabilities for a new environment-link challenge." });
export type RelayEnvironmentLinkChallengeRequest = typeof RelayEnvironmentLinkChallengeRequest.Type;

export const RelayEnvironmentLinkChallengeResponse = Schema.Struct({
  challenge: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
});
export type RelayEnvironmentLinkChallengeResponse =
  typeof RelayEnvironmentLinkChallengeResponse.Type;

export const RelayEnvironmentLinkRequest = Schema.Struct({
  deviceId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Optional client device identifier associated with this link.",
    }),
  ),
  proof: RelayEnvironmentLinkProof.annotate({
    description: "Environment-signed proof bound to a previously issued link challenge.",
  }),
  notificationsEnabled: Schema.Boolean,
  liveActivitiesEnabled: Schema.Boolean,
  managedTunnelsEnabled: Schema.Boolean,
}).annotate({ description: "Links an authenticated cloud user to a T3 environment." });
export type RelayEnvironmentLinkRequest = typeof RelayEnvironmentLinkRequest.Type;

export const RelayEnvironmentLinkResponse = Schema.Struct({
  ok: Schema.Boolean,
  cloudUserId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  endpoint: RelayManagedEndpoint,
  endpointRuntime: Schema.NullOr(RelayManagedEndpointRuntimeConfig),
  relayIssuer: TrimmedNonEmptyString,
  environmentCredential: TrimmedNonEmptyString,
  cloudMintPublicKey: TrimmedNonEmptyString,
});
export type RelayEnvironmentLinkResponse = typeof RelayEnvironmentLinkResponse.Type;

export const RelayEnvironmentLinkProofInvalidReason = Schema.Literals([
  "invalid_signature_or_scope",
  "descriptor_mismatch",
  "replayed_nonce",
  "challenge_invalid",
  "origin_not_allowed",
  "endpoint_not_secure",
  "environment_key_mismatch",
]);
export type RelayEnvironmentLinkProofInvalidReason =
  typeof RelayEnvironmentLinkProofInvalidReason.Type;

export const RelayEnvironmentLinkFailedReason = Schema.Literals([
  "link_persistence_failed",
  "credential_persistence_failed",
  "replay_persistence_failed",
  "internal_error",
]);
export type RelayEnvironmentLinkFailedReason = typeof RelayEnvironmentLinkFailedReason.Type;

export const RelayEnvironmentLinkUnavailableReason = Schema.Literals([
  "managed_endpoint_not_configured",
  "managed_endpoint_provisioning_failed",
]);
export type RelayEnvironmentLinkUnavailableReason =
  typeof RelayEnvironmentLinkUnavailableReason.Type;

export const RelayEnvironmentEndpointUnavailableReason = Schema.Literals([
  "endpoint_request_failed",
  "endpoint_response_invalid",
]);
export type RelayEnvironmentEndpointUnavailableReason =
  typeof RelayEnvironmentEndpointUnavailableReason.Type;

/**
 * Which part of the path from the relay to the environment failed. `tunnel_down`
 * means Cloudflare has no live connector for the tunnel; `origin_unreachable`
 * means the tunnel answered but T3 Code behind it did not. Optional on the wire
 * so old relays and old clients keep working.
 */
export const RelayEnvironmentEndpointFailure = Schema.Literals([
  "tunnel_down",
  "origin_unreachable",
  "dns",
  "tls",
  "refused",
  "timeout",
  "invalid_response",
  "unknown",
]);
export type RelayEnvironmentEndpointFailure = typeof RelayEnvironmentEndpointFailure.Type;

export const RelayAgentActivityPublishProofInvalidReason = Schema.Literals([
  "invalid_signature_or_payload",
  "replayed_nonce",
]);
export type RelayAgentActivityPublishProofInvalidReason =
  typeof RelayAgentActivityPublishProofInvalidReason.Type;

export const RelayAuthInvalidReason = Schema.Literals([
  "missing_bearer",
  "invalid_bearer",
  "invalid_dpop",
  "not_authorized",
]);
export type RelayAuthInvalidReason = typeof RelayAuthInvalidReason.Type;

export const RelayDpopFailureReason = DpopFailureReason;
export type RelayDpopFailureReason = typeof RelayDpopFailureReason.Type;

export const RelayInternalErrorReason = Schema.Literals([
  "database_unavailable",
  "persistence_failed",
  "upstream_unavailable",
  "internal_error",
]);
export type RelayInternalErrorReason = typeof RelayInternalErrorReason.Type;

export class RelayAuthInvalidError extends Schema.TaggedError<RelayAuthInvalidError>()(
  "RelayAuthInvalidError",
  {
    code: Schema.Literal("auth_invalid"),
    reason: RelayAuthInvalidReason,
    dpopFailureReason: Schema.optionalKey(RelayDpopFailureReason),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return `Relay authentication failed: ${this.reason}`;
  }
}

export class RelayUserNotAllowedError extends Schema.TaggedError<RelayUserNotAllowedError>()(
  "RelayUserNotAllowedError",
  {
    code: Schema.Literal("user_not_allowed"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return "Relay does not allow this account";
  }
}

export class RelayAdmissionUnavailableError extends Schema.TaggedError<RelayAdmissionUnavailableError>()(
  "RelayAdmissionUnavailableError",
  {
    code: Schema.Literal("admission_unavailable"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return "Relay could not verify account access right now";
  }
}

export class RelayEnvironmentLinkProofExpiredError extends Schema.TaggedError<RelayEnvironmentLinkProofExpiredError>()(
  "RelayEnvironmentLinkProofExpiredError",
  {
    code: Schema.Literal("environment_link_proof_expired"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return "Relay environment link proof expired";
  }
}

export class RelayEnvironmentLinkProofInvalidError extends Schema.TaggedError<RelayEnvironmentLinkProofInvalidError>()(
  "RelayEnvironmentLinkProofInvalidError",
  {
    code: Schema.Literal("environment_link_proof_invalid"),
    reason: RelayEnvironmentLinkProofInvalidReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `Relay environment link proof is invalid: ${this.reason}`;
  }
}

export const RelayEnvironmentConnectNotAuthorizedReason = Schema.Literals([
  "client_proof_key_thumbprint_missing",
  "environment_link_not_found",
  "endpoint_provider_not_managed",
  "managed_endpoint_allocation_not_found",
  "managed_endpoint_base_domain_not_configured",
  "managed_endpoint_allocation_not_ready",
  "managed_endpoint_hostname_invalid",
  "managed_endpoint_mismatch",
]);
export type RelayEnvironmentConnectNotAuthorizedReason =
  typeof RelayEnvironmentConnectNotAuthorizedReason.Type;

export class RelayEnvironmentConnectNotAuthorizedError extends Schema.TaggedError<RelayEnvironmentConnectNotAuthorizedError>()(
  "RelayEnvironmentConnectNotAuthorizedError",
  {
    code: Schema.Literal("environment_connect_not_authorized"),
    reason: Schema.optional(RelayEnvironmentConnectNotAuthorizedReason),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return this.reason
      ? `Relay environment connection is not authorized: ${this.reason}`
      : "Relay environment connection is not authorized";
  }
}

export class RelayEnvironmentEndpointUnavailableError extends Schema.TaggedError<RelayEnvironmentEndpointUnavailableError>()(
  "RelayEnvironmentEndpointUnavailableError",
  {
    code: Schema.Literal("environment_endpoint_unavailable"),
    reason: RelayEnvironmentEndpointUnavailableReason,
    endpointFailure: Schema.optionalKey(RelayEnvironmentEndpointFailure),
    endpointStatus: Schema.optionalKey(Schema.Number),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 502 },
) {
  override get message(): string {
    return `Relay environment endpoint is unavailable: ${this.reason}`;
  }
}

export class RelayEnvironmentEndpointTimedOutError extends Schema.TaggedError<RelayEnvironmentEndpointTimedOutError>()(
  "RelayEnvironmentEndpointTimedOutError",
  {
    code: Schema.Literal("environment_endpoint_timed_out"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 504 },
) {
  override get message(): string {
    return "Relay environment endpoint request timed out";
  }
}

export class RelayEnvironmentLinkFailedError extends Schema.TaggedError<RelayEnvironmentLinkFailedError>()(
  "RelayEnvironmentLinkFailedError",
  {
    code: Schema.Literal("environment_link_failed"),
    reason: RelayEnvironmentLinkFailedReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 500 },
) {
  override get message(): string {
    return `Relay environment link failed: ${this.reason}`;
  }
}

export class RelayEnvironmentLinkUnavailableError extends Schema.TaggedError<RelayEnvironmentLinkUnavailableError>()(
  "RelayEnvironmentLinkUnavailableError",
  {
    code: Schema.Literal("environment_link_unavailable"),
    reason: RelayEnvironmentLinkUnavailableReason,
    provisioningStage: Schema.optionalKey(TrimmedNonEmptyString),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return `Relay environment link is unavailable: ${this.reason}`;
  }
}

export class RelayEnvironmentLinkLimitExceededError extends Schema.TaggedError<RelayEnvironmentLinkLimitExceededError>()(
  "RelayEnvironmentLinkLimitExceededError",
  {
    code: Schema.Literal("environment_link_limit_exceeded"),
    maxTunnels: Schema.Number,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `Relay managed tunnel limit reached: this account allows at most ${this.maxTunnels} tunnels`;
  }
}

export class RelayEnvironmentLinksLimitExceededError extends Schema.TaggedError<RelayEnvironmentLinksLimitExceededError>()(
  "RelayEnvironmentLinksLimitExceededError",
  {
    code: Schema.Literal("environment_links_limit_exceeded"),
    maxEnvironments: Schema.Number,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return `Relay environment link limit reached: this account allows at most ${this.maxEnvironments} linked environments`;
  }
}

export class RelayRateLimitedError extends Schema.TaggedError<RelayRateLimitedError>()(
  "RelayRateLimitedError",
  {
    code: Schema.Literal("rate_limited"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return "Relay rate limit exceeded. Try again in a moment.";
  }
}

export class RelayAgentActivityPublishProofExpiredError extends Schema.TaggedError<RelayAgentActivityPublishProofExpiredError>()(
  "RelayAgentActivityPublishProofExpiredError",
  {
    code: Schema.Literal("agent_activity_publish_proof_expired"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return "Relay agent activity publish proof expired";
  }
}

export class RelayAgentActivityPublishProofInvalidError extends Schema.TaggedError<RelayAgentActivityPublishProofInvalidError>()(
  "RelayAgentActivityPublishProofInvalidError",
  {
    code: Schema.Literal("agent_activity_publish_proof_invalid"),
    reason: RelayAgentActivityPublishProofInvalidReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return `Relay agent activity publish proof is invalid: ${this.reason}`;
  }
}

export class RelayAgentActivityPublishRateLimitedError extends Schema.TaggedError<RelayAgentActivityPublishRateLimitedError>()(
  "RelayAgentActivityPublishRateLimitedError",
  {
    code: Schema.Literal("agent_activity_publish_rate_limited"),
    retryAfterSeconds: PositiveInt,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return "Too many agent activity publishes for this environment";
  }
}

export class RelayMobileDeviceNotRegisteredError extends Schema.TaggedError<RelayMobileDeviceNotRegisteredError>()(
  "RelayMobileDeviceNotRegisteredError",
  {
    code: Schema.Literal("mobile_device_not_registered"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "Relay has no registration for this mobile device";
  }
}

export class RelayInternalError extends Schema.TaggedError<RelayInternalError>()(
  "RelayInternalError",
  {
    code: Schema.Literal("internal_error"),
    reason: RelayInternalErrorReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 500 },
) {
  override get message(): string {
    return `Relay internal error: ${this.reason}`;
  }
}

export const RelayProtectedError = Schema.Union([
  RelayAuthInvalidError,
  RelayUserNotAllowedError,
  RelayAdmissionUnavailableError,
  RelayEnvironmentLinkProofExpiredError,
  RelayEnvironmentLinkProofInvalidError,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointUnavailableError,
  RelayEnvironmentEndpointTimedOutError,
  RelayEnvironmentLinkFailedError,
  RelayEnvironmentLinkUnavailableError,
  RelayEnvironmentLinkLimitExceededError,
  RelayEnvironmentLinksLimitExceededError,
  RelayRateLimitedError,
  RelayAgentActivityPublishProofExpiredError,
  RelayAgentActivityPublishProofInvalidError,
  RelayAgentActivityPublishRateLimitedError,
  RelayHostRequestInvalidError,
  RelayHostRequestNotFoundError,
  RelayHostRequestConflictError,
  RelayHostRequestRateLimitedError,
  RelayInternalError,
]);
export type RelayProtectedError = typeof RelayProtectedError.Type;

const RelayAuthAndInternalErrors = [
  RelayAuthInvalidError,
  RelayRateLimitedError,
  RelayInternalError,
] as const;

const RelayEnvironmentLinkErrors = [
  RelayAuthInvalidError,
  RelayEnvironmentLinkProofExpiredError,
  RelayEnvironmentLinkProofInvalidError,
  RelayEnvironmentLinkUnavailableError,
  RelayEnvironmentLinkLimitExceededError,
  RelayEnvironmentLinksLimitExceededError,
  RelayRateLimitedError,
  RelayEnvironmentLinkFailedError,
  RelayInternalError,
] as const;

const RelayHostRequestErrors = [
  RelayAuthInvalidError,
  RelayHostRequestInvalidError,
  RelayHostRequestNotFoundError,
  RelayHostRequestConflictError,
  RelayHostRequestRateLimitedError,
  RelayInternalError,
] as const;

const RelayEnvironmentConnectErrors = [
  RelayAuthInvalidError,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointUnavailableError,
  RelayEnvironmentEndpointTimedOutError,
  RelayRateLimitedError,
  RelayInternalError,
] as const;

const RelayAgentActivityPublishErrors = [
  RelayAuthInvalidError,
  RelayUserNotAllowedError,
  RelayAdmissionUnavailableError,
  RelayAgentActivityPublishProofExpiredError,
  RelayAgentActivityPublishProofInvalidError,
  RelayRateLimitedError,
  RelayAgentActivityPublishRateLimitedError,
  RelayInternalError,
] as const;

export class RelayClientPrincipal extends Context.Service<
  RelayClientPrincipal,
  {
    readonly userId: string;
    readonly token: string;
    readonly proofKeyThumbprint?: string;
    readonly dpopScopes?: ReadonlyArray<RelayDpopAccessTokenScope>;
  }
>()("@t3tools/contracts/relay/RelayClientPrincipal") {}

export class RelayEnvironmentPrincipal extends Context.Service<
  RelayEnvironmentPrincipal,
  {
    readonly environmentId: string;
    readonly environmentPublicKey: string;
  }
>()("@t3tools/contracts/relay/RelayEnvironmentPrincipal") {}

const RelayClientBearerAuthorization = HttpApiSecurity.http({ scheme: "bearer" }).pipe(
  HttpApiSecurity.annotate(
    OpenApi.Description,
    "Clerk session or OAuth bearer token for the signed-in T3 Connect user.",
  ),
);

export class RelayClientAuth extends HttpApiMiddleware.Service<
  RelayClientAuth,
  { provides: RelayClientPrincipal }
>()("RelayClientAuth", {
  error: [
    RelayAuthInvalidError,
    RelayUserNotAllowedError,
    RelayAdmissionUnavailableError,
    RelayRateLimitedError,
  ],
  security: { clientBearer: RelayClientBearerAuthorization },
}) {}

const RelayEnvironmentBearerAuthorization = HttpApiSecurity.http({ scheme: "bearer" }).pipe(
  HttpApiSecurity.annotate(
    OpenApi.Description,
    "Relay-issued environment credential installed when the environment is linked.",
  ),
);

export class RelayEnvironmentAuth extends HttpApiMiddleware.Service<
  RelayEnvironmentAuth,
  { provides: RelayEnvironmentPrincipal }
>()("RelayEnvironmentAuth", {
  error: [RelayAuthInvalidError, RelayRateLimitedError, RelayInternalError],
  security: { environmentBearer: RelayEnvironmentBearerAuthorization },
}) {}

const RelayDpopAuthorization = HttpApiSecurity.http({ scheme: "DPoP" }).pipe(
  HttpApiSecurity.annotate(
    OpenApi.Description,
    "DPoP-bound access token. Requests must also include the DPoP proof JWT header.",
  ),
);

export class RelayDpopClientAuth extends HttpApiMiddleware.Service<
  RelayDpopClientAuth,
  { provides: RelayClientPrincipal }
>()("RelayDpopClientAuth", {
  error: [RelayAuthInvalidError, RelayUserNotAllowedError, RelayAdmissionUnavailableError],
  security: { relayDpop: RelayDpopAuthorization },
}) {}

export const RelayClientEnvironmentRecord = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  endpoint: RelayManagedEndpoint,
  linkedAt: TrimmedNonEmptyString,
});
export type RelayClientEnvironmentRecord = typeof RelayClientEnvironmentRecord.Type;

export const RelayListEnvironmentsResponse = Schema.Struct({
  environments: Schema.Array(RelayClientEnvironmentRecord),
});
export type RelayListEnvironmentsResponse = typeof RelayListEnvironmentsResponse.Type;

export const RelayEnvironmentConnectRequest = Schema.Struct({
  deviceId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Optional client device identifier requesting the connection.",
    }),
  ),
  clientKeyThumbprint: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Deprecated alias for clientProofKeyThumbprint.",
    }),
  ),
  clientProofKeyThumbprint: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "JWK thumbprint that the minted environment credential must be bound to.",
    }),
  ),
}).annotate({ description: "Requests a short-lived credential for connecting to an environment." });
export type RelayEnvironmentConnectRequest = typeof RelayEnvironmentConnectRequest.Type;

export const RelayEnvironmentConnectScope = "environment:connect" as const;
export const RelayEnvironmentStatusScope = "environment:status" as const;
export const RelayMobileRegistrationScope = "mobile:registration" as const;
export const RelayDpopAccessTokenScope = Schema.Literals([
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayMobileRegistrationScope,
]);
export type RelayDpopAccessTokenScope = typeof RelayDpopAccessTokenScope.Type;

export const RelayDpopTokenExchangeGrantType =
  "urn:ietf:params:oauth:grant-type:token-exchange" as const;
export const RelayJwtSubjectTokenType = "urn:ietf:params:oauth:token-type:jwt" as const;
export const RelayAccessTokenType = "urn:ietf:params:oauth:token-type:access_token" as const;
export const RelayPublicClientId = Schema.Literals(["t3-mobile", "t3-web"]);
export type RelayPublicClientId = typeof RelayPublicClientId.Type;
export const RelayMobileClientId = "t3-mobile" as const;
export const RelayWebClientId = "t3-web" as const;

export const RelayDpopAccessTokenRequest = Schema.Struct({
  grant_type: Schema.Literal(RelayDpopTokenExchangeGrantType),
  subject_token: TrimmedNonEmptyString.annotate({
    description: "Clerk bearer token for the signed-in cloud user.",
  }),
  subject_token_type: Schema.Literal(RelayJwtSubjectTokenType),
  requested_token_type: Schema.Literal(RelayAccessTokenType),
  resource: TrimmedNonEmptyString.annotate({
    description: "Relay issuer URL that will receive the DPoP-bound access token.",
  }),
  scope: TrimmedNonEmptyString.annotate({
    description: "Space-separated relay scopes requested by the client.",
  }),
  client_id: RelayPublicClientId,
})
  .annotate({ description: "OAuth token exchange request for a DPoP-bound relay access token." })
  .pipe(HttpApiSchema.asFormUrlEncoded());
export type RelayDpopAccessTokenRequest = typeof RelayDpopAccessTokenRequest.Type;

export const RelayDpopAccessTokenResponse = Schema.Struct({
  access_token: TrimmedNonEmptyString,
  issued_token_type: Schema.Literal(RelayAccessTokenType),
  token_type: Schema.Literal("DPoP"),
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  scope: TrimmedNonEmptyString,
});
export type RelayDpopAccessTokenResponse = typeof RelayDpopAccessTokenResponse.Type;

export const RelayBearerRequestHeaders = Schema.Struct({
  authorization: TrimmedNonEmptyString,
});

export const RelayDpopProofRequestHeaders = Schema.Struct({
  dpop: TrimmedNonEmptyString,
});

export const RelayDpopRequestHeaders = Schema.Struct({
  authorization: TrimmedNonEmptyString,
  dpop: TrimmedNonEmptyString,
});

export const RelayAuthorizationServerMetadata = Schema.Struct({
  issuer: TrimmedNonEmptyString,
  token_endpoint: TrimmedNonEmptyString,
  grant_types_supported: Schema.Array(Schema.Literal(RelayDpopTokenExchangeGrantType)),
  token_endpoint_auth_methods_supported: Schema.Array(Schema.Literal("none")),
  dpop_signing_alg_values_supported: Schema.Array(Schema.Literal("ES256")),
  scopes_supported: Schema.Array(RelayDpopAccessTokenScope),
});

export const RelayProtectedResourceMetadata = Schema.Struct({
  resource: TrimmedNonEmptyString,
  authorization_servers: Schema.Array(TrimmedNonEmptyString),
  scopes_supported: Schema.Array(RelayDpopAccessTokenScope),
  dpop_bound_access_tokens_required: Schema.Boolean,
  dpop_signing_alg_values_supported: Schema.Array(Schema.Literal("ES256")),
});

export const RelayEnvironmentUnlinkParams = Schema.Struct({
  environmentId: EnvironmentId,
});
export type RelayEnvironmentUnlinkParams = typeof RelayEnvironmentUnlinkParams.Type;

export const RelayEnvironmentConnectResponse = Schema.Struct({
  environmentId: EnvironmentId,
  endpoint: RelayManagedEndpoint,
  credential: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
});
export type RelayEnvironmentConnectResponse = typeof RelayEnvironmentConnectResponse.Type;

export const RelayEnvironmentStatusValue = Schema.Literals(["online", "offline"]);
export type RelayEnvironmentStatusValue = typeof RelayEnvironmentStatusValue.Type;

const RelayEnvironmentOfflineReason = Schema.Literals(["tunnel_released"]);
type RelayEnvironmentOfflineReason = typeof RelayEnvironmentOfflineReason.Type;

export const RelayEnvironmentStatusResponse = Schema.Struct({
  environmentId: EnvironmentId,
  endpoint: RelayManagedEndpoint,
  status: RelayEnvironmentStatusValue,
  checkedAt: TrimmedNonEmptyString,
  descriptor: Schema.optional(ExecutionEnvironmentDescriptor),
  error: Schema.optional(TrimmedNonEmptyString),
  endpointFailure: Schema.optional(RelayEnvironmentEndpointFailure),
  endpointStatus: Schema.optional(Schema.Number),
  offlineReason: Schema.optional(RelayEnvironmentOfflineReason),
  traceId: Schema.optional(TrimmedNonEmptyString),
});
export type RelayEnvironmentStatusResponse = typeof RelayEnvironmentStatusResponse.Type;

export const RelayCloudMintCredentialProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  clientProofKeyThumbprint: TrimmedNonEmptyString,
  cnf: Schema.Struct({
    jkt: TrimmedNonEmptyString,
  }),
  deviceId: Schema.optional(TrimmedNonEmptyString),
  nonce: TrimmedNonEmptyString,
  scope: Schema.Array(Schema.Literal("environment:connect")),
});
export type RelayCloudMintCredentialProofPayload = typeof RelayCloudMintCredentialProofPayload.Type;

export const RelayCloudMintCredentialProof = TrimmedNonEmptyString;
export type RelayCloudMintCredentialProof = typeof RelayCloudMintCredentialProof.Type;

export const RelayCloudMintCredentialRequest = Schema.Struct({
  proof: RelayCloudMintCredentialProof,
});
export type RelayCloudMintCredentialRequest = typeof RelayCloudMintCredentialRequest.Type;

export const RelayCloudEnvironmentHealthProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  nonce: TrimmedNonEmptyString,
  scope: Schema.Array(Schema.Literal("environment:status")),
});
export type RelayCloudEnvironmentHealthProofPayload =
  typeof RelayCloudEnvironmentHealthProofPayload.Type;

/** Verify x-t3-relay-delivery with the relay mint key before trusting delivery id, time, or trace context. */
export const RelayHookDeliveryProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  deliveryId: TrimmedNonEmptyString,
  receivedAt: TrimmedNonEmptyString,
  hookId: TrimmedNonEmptyString,
});
export type RelayHookDeliveryProofPayload = typeof RelayHookDeliveryProofPayload.Type;

export const RelayCloudEnvironmentHealthProof = TrimmedNonEmptyString;
export type RelayCloudEnvironmentHealthProof = typeof RelayCloudEnvironmentHealthProof.Type;

export const RelayCloudEnvironmentHealthRequest = Schema.Struct({
  proof: RelayCloudEnvironmentHealthProof,
});
export type RelayCloudEnvironmentHealthRequest = typeof RelayCloudEnvironmentHealthRequest.Type;

export const RelayEnvironmentHealthResponseProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  requestNonce: TrimmedNonEmptyString,
  status: Schema.Literal("online"),
  descriptor: ExecutionEnvironmentDescriptor,
  checkedAt: TrimmedNonEmptyString,
});
export type RelayEnvironmentHealthResponseProofPayload =
  typeof RelayEnvironmentHealthResponseProofPayload.Type;

export const RelayEnvironmentHealthResponse = Schema.Struct({
  environmentId: EnvironmentId,
  status: Schema.Literal("online"),
  descriptor: ExecutionEnvironmentDescriptor,
  checkedAt: TrimmedNonEmptyString,
  proof: TrimmedNonEmptyString,
});
export type RelayEnvironmentHealthResponse = typeof RelayEnvironmentHealthResponse.Type;

export const RelayEnvironmentMintResponseProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  clientProofKeyThumbprint: TrimmedNonEmptyString,
  requestNonce: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
});
export type RelayEnvironmentMintResponseProofPayload =
  typeof RelayEnvironmentMintResponseProofPayload.Type;

export const RelayEnvironmentMintResponse = Schema.Struct({
  credential: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
  proof: TrimmedNonEmptyString,
});
export type RelayEnvironmentMintResponse = typeof RelayEnvironmentMintResponse.Type;

export const RelayDeliveryKind = Schema.Literals([
  "live_activity_start",
  "live_activity_update",
  "live_activity_end",
  "push_notification",
]);
export type RelayDeliveryKind = typeof RelayDeliveryKind.Type;

export const RelayDeliveryResult = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  kind: RelayDeliveryKind,
  ok: Schema.Boolean,
  queued: Schema.optional(Schema.Boolean),
  apnsStatus: Schema.NullOr(Schema.Number),
  apnsReason: Schema.NullOr(Schema.String),
  apnsId: Schema.NullOr(Schema.String),
});
export type RelayDeliveryResult = typeof RelayDeliveryResult.Type;

export const RelayOkResponse = Schema.Struct({
  ok: Schema.Boolean,
});
export type RelayOkResponse = typeof RelayOkResponse.Type;

export const RelayT3ChatPlan = Schema.Literals(["free", "pro", "premier"]);
export type RelayT3ChatPlan = typeof RelayT3ChatPlan.Type;

export const DEFAULT_MANAGED_TUNNEL_LIMIT = 3;
export const DEFAULT_MAX_LINKED_ENVIRONMENTS = 20;

// A linked paid T3 Chat plan raises the default managed tunnel cap.
export const T3CHAT_PLAN_TUNNEL_LIMITS = { pro: 10, premier: 100 } as const;

export const RelayT3ChatLink = Schema.Struct({
  email: Schema.String,
  plan: RelayT3ChatPlan,
});
export type RelayT3ChatLink = typeof RelayT3ChatLink.Type;

export const RelayT3ChatLinkResponse = Schema.Struct({
  // False when this relay has no T3 Chat secret, so clients hide the feature.
  available: Schema.Boolean,
  link: Schema.NullOr(RelayT3ChatLink),
  // A manual cap that replaces the plan's; T3 Chat upgrades do not raise it.
  maxTunnelsOverride: Schema.optionalKey(Schema.Number),
});
export type RelayT3ChatLinkResponse = typeof RelayT3ChatLinkResponse.Type;

export const RelayT3ChatLinkRequestResponse = Schema.Struct({
  url: TrimmedNonEmptyString,
});
export type RelayT3ChatLinkRequestResponse = typeof RelayT3ChatLinkRequestResponse.Type;

export const RelayPublishResponse = Schema.Struct({
  ok: Schema.Boolean,
  deliveries: Schema.Array(RelayDeliveryResult),
});
export type RelayPublishResponse = typeof RelayPublishResponse.Type;

export const RelayHealthResponse = Schema.Struct({
  ok: Schema.Boolean,
  service: Schema.Literal("relay"),
});
export type RelayHealthResponse = typeof RelayHealthResponse.Type;

const RelayHealthGroup = HttpApiGroup.make("health")
  .add(
    HttpApiEndpoint.get("health", "/health", {
      success: RelayHealthResponse,
      error: [RelayRateLimitedError, RelayInternalError],
    }).annotate(OpenApi.Summary, "Check relay health"),
  )
  .annotate(OpenApi.Description, "Service health and readiness.");

/**
 * The relay's signed mint key manifests (`t3-relay-key-manifest+jwt`), oldest generation first.
 * Each is signed by a key of the generation before it; environments advance through them from the
 * key they pinned at link time, and keys a manifest omits are retired. Environments skip entries
 * that are not compact JWS strings, so later formats can be added beside them.
 */
export const RelayCloudMintKeysResponse = Schema.Struct({
  manifests: Schema.Array(TrimmedNonEmptyString),
});
export type RelayCloudMintKeysResponse = typeof RelayCloudMintKeysResponse.Type;

/**
 * `after` is the generation the environment already holds. The relay may then omit manifests of
 * that generation and older, but must keep every later one so any environment can catch up.
 */
export const RelayCloudMintKeysQuery = Schema.Struct({
  after: Schema.optionalKey(Schema.String),
});

export const RELAY_CLOUD_MINT_KEYS_PATH = "/v1/cloud-mint-keys";

/**
 * An environment that can verify more than one listed mint key says so, naming the keys by `kid`.
 * The relay answers with the manifests that retire the older key for it, or none for "not yet".
 * Once it sends them it must sign for that environment with a key they keep, and send the same
 * answer again if asked: the environment may not have received or stored the first one.
 */
export const RelayMintKeyReadinessRequest = Schema.Struct({
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  keys: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
});
export type RelayMintKeyReadinessRequest = typeof RelayMintKeyReadinessRequest.Type;

export const RelayMintKeyReadinessResponse = Schema.Struct({
  manifests: Schema.Array(TrimmedNonEmptyString),
  /** When to ask again after "not yet". Environments keep it between a minute and a day. */
  retryAfterSeconds: Schema.optionalKey(Schema.Int),
});
export type RelayMintKeyReadinessResponse = typeof RelayMintKeyReadinessResponse.Type;

const RelayMetadataGroup = HttpApiGroup.make("metadata")
  .add(
    HttpApiEndpoint.get("cloudMintKeys", RELAY_CLOUD_MINT_KEYS_PATH, {
      query: RelayCloudMintKeysQuery,
      success: RelayCloudMintKeysResponse,
    }).annotate(OpenApi.Summary, "List signed cloud mint key manifests"),
    HttpApiEndpoint.get("authorizationServer", "/.well-known/oauth-authorization-server", {
      success: RelayAuthorizationServerMetadata,
    }).annotate(OpenApi.Summary, "Read OAuth authorization-server metadata"),
    HttpApiEndpoint.get("protectedResource", "/.well-known/oauth-protected-resource", {
      success: RelayProtectedResourceMetadata,
    }).annotate(OpenApi.Summary, "Read OAuth protected-resource metadata"),
  )
  .annotate(OpenApi.Description, "OAuth and DPoP discovery metadata.");

export const RelayRegisterDeviceEndpoint = HttpApiEndpoint.post(
  "registerDevice",
  "/v1/mobile/devices",
  {
    headers: RelayDpopRequestHeaders,
    payload: RelayDeviceRegistrationRequest,
    success: RelayOkResponse,
    error: RelayAuthAndInternalErrors,
  },
).annotate(OpenApi.Summary, "Register or update a mobile device");

export const RelayRegisterLiveActivityEndpoint = HttpApiEndpoint.post(
  "registerLiveActivity",
  "/v1/mobile/live-activities",
  {
    headers: RelayDpopRequestHeaders,
    payload: RelayLiveActivityRegistrationRequest,
    success: RelayOkResponse,
    error: [...RelayAuthAndInternalErrors, RelayMobileDeviceNotRegisteredError],
  },
).annotate(OpenApi.Summary, "Register a Live Activity push token");

export const RelayAgentActivitySnapshotResponse = Schema.Struct({
  aggregate: Schema.NullOr(RelayAgentActivityAggregateState),
});
export type RelayAgentActivitySnapshotResponse = typeof RelayAgentActivitySnapshotResponse.Type;

export const RelayAgentActivitySnapshotEndpoint = HttpApiEndpoint.get(
  "getAgentActivitySnapshot",
  "/v1/mobile/agent-activity",
  {
    headers: RelayDpopRequestHeaders,
    success: RelayAgentActivitySnapshotResponse,
    error: RelayAuthAndInternalErrors,
  },
).annotate(OpenApi.Summary, "Read the current Live Activity aggregate");

export const RelayUnregisterDeviceEndpoint = HttpApiEndpoint.delete(
  "unregisterDevice",
  "/v1/mobile/devices/:deviceId",
  {
    headers: RelayDpopRequestHeaders,
    params: RelayDeviceUnregistrationParams,
    success: RelayOkResponse,
    error: RelayAuthAndInternalErrors,
  },
).annotate(OpenApi.Summary, "Unregister a mobile device");

const RelayMobileGroup = HttpApiGroup.make("mobile")
  .add(
    RelayRegisterDeviceEndpoint,
    RelayRegisterLiveActivityEndpoint,
    RelayAgentActivitySnapshotEndpoint,
    RelayUnregisterDeviceEndpoint,
  )
  .annotate(OpenApi.Description, "Mobile push-notification and Live Activity registration.")
  .middleware(RelayDpopClientAuth);

const RelayClientGroup = HttpApiGroup.make("client")
  .add(
    HttpApiEndpoint.get("listEnvironments", "/v1/environments", {
      headers: RelayBearerRequestHeaders,
      success: RelayListEnvironmentsResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "List linked environments"),
    HttpApiEndpoint.get("listDevices", "/v1/client/devices", {
      headers: RelayBearerRequestHeaders,
      success: RelayListDevicesResponseV1,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "List registered iOS devices (legacy clients)"),
    HttpApiEndpoint.get("listDevicesV2", "/v2/client/devices", {
      headers: RelayBearerRequestHeaders,
      success: RelayListDevicesResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "List registered mobile devices"),
    HttpApiEndpoint.post("linkEnvironment", "/v1/client/environment-links", {
      headers: RelayBearerRequestHeaders,
      payload: RelayEnvironmentLinkRequest,
      success: RelayEnvironmentLinkResponse,
      error: RelayEnvironmentLinkErrors,
    }).annotate(OpenApi.Summary, "Link an environment"),
    HttpApiEndpoint.post(
      "createEnvironmentLinkChallenge",
      "/v1/client/environment-link-challenges",
      {
        headers: RelayBearerRequestHeaders,
        payload: RelayEnvironmentLinkChallengeRequest,
        success: RelayEnvironmentLinkChallengeResponse,
        error: RelayAuthAndInternalErrors,
      },
    ).annotate(OpenApi.Summary, "Create an environment-link challenge"),
    HttpApiEndpoint.delete("unlinkEnvironment", "/v1/client/environment-links/:environmentId", {
      headers: RelayBearerRequestHeaders,
      params: RelayEnvironmentUnlinkParams,
      success: RelayOkResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "Unlink an environment"),
    HttpApiEndpoint.delete(
      "releaseEnvironmentTunnel",
      "/v1/client/environment-links/:environmentId/tunnel",
      {
        headers: RelayBearerRequestHeaders,
        params: RelayEnvironmentUnlinkParams,
        success: RelayOkResponse,
        error: RelayAuthAndInternalErrors,
      },
    )
      .annotate(OpenApi.Summary, "Release an environment's managed tunnel")
      .annotate(
        OpenApi.Description,
        "Deletes the provisioned Cloudflare tunnel while keeping the environment link and its hostname reservation, so a later link re-provisions the tunnel under the same URL. Environments call this when they shut down; Cloudflare bills per provisioned tunnel, so idle tunnels should not outlive their environment.",
      ),
    HttpApiEndpoint.get("listHostRequests", "/v1/client/host-requests", {
      headers: RelayBearerRequestHeaders,
      success: RelayListHostRequestsResponse,
      error: RelayHostRequestErrors,
    }).annotate(
      OpenApi.Summary,
      "List live pending and approved machines asking to join this account",
    ),
    HttpApiEndpoint.post("approveHostRequest", "/v1/client/host-requests/:requestId/approve", {
      headers: RelayBearerRequestHeaders,
      params: RelayHostRequestParams,
      payload: RelayApproveHostRequestPayload,
      success: RelayHostRequest,
      error: RelayHostRequestErrors,
    }).annotate(OpenApi.Summary, "Approve a host request for this exact host key"),
    HttpApiEndpoint.post("rejectHostRequest", "/v1/client/host-requests/:requestId/reject", {
      headers: RelayBearerRequestHeaders,
      params: RelayHostRequestParams,
      success: RelayHostRequest,
      error: RelayHostRequestErrors,
    }).annotate(OpenApi.Summary, "Reject a host request"),
    HttpApiEndpoint.get("getT3ChatLink", "/v1/client/t3chat-link", {
      headers: RelayBearerRequestHeaders,
      success: RelayT3ChatLinkResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "Get the linked T3 Chat account"),
    HttpApiEndpoint.post("createT3ChatLinkRequest", "/v1/client/t3chat-link-requests", {
      headers: RelayBearerRequestHeaders,
      success: RelayT3ChatLinkRequestResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "Start linking a T3 Chat account"),
    HttpApiEndpoint.delete("unlinkT3Chat", "/v1/client/t3chat-link", {
      headers: RelayBearerRequestHeaders,
      success: RelayOkResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "Unlink the T3 Chat account"),
  )
  .annotate(OpenApi.Description, "Cloud-user environment links and registered devices.")
  .middleware(RelayClientAuth);

export const RelayExchangeDpopAccessTokenEndpoint = HttpApiEndpoint.post(
  "exchangeDpopAccessToken",
  "/v1/client/dpop-token",
  {
    headers: RelayDpopProofRequestHeaders,
    payload: RelayDpopAccessTokenRequest,
    success: RelayDpopAccessTokenResponse,
    error: [
      ...RelayAuthAndInternalErrors,
      RelayUserNotAllowedError,
      RelayAdmissionUnavailableError,
    ],
  },
)
  .annotate(OpenApi.Summary, "Exchange a Clerk token for a DPoP access token")
  .annotate(
    OpenApi.Description,
    "Bootstrap endpoint. Send the DPoP proof JWT in the dpop header and the Clerk token in subject_token. The returned access token is bound to the proof key.",
  );

const RelayTokenGroup = HttpApiGroup.make("token")
  .add(RelayExchangeDpopAccessTokenEndpoint)
  .annotate(OpenApi.Description, "OAuth token exchange for DPoP-bound client access.");

export const RelayConnectEnvironmentEndpoint = HttpApiEndpoint.post(
  "connectEnvironment",
  "/v1/environments/:environmentId/connect",
  {
    headers: RelayDpopRequestHeaders,
    params: Schema.Struct({
      environmentId: EnvironmentId,
    }),
    payload: RelayEnvironmentConnectRequest,
    success: RelayEnvironmentConnectResponse,
    error: RelayEnvironmentConnectErrors,
  },
).annotate(OpenApi.Summary, "Connect to an environment");

export const RelayGetEnvironmentStatusEndpoint = HttpApiEndpoint.post(
  "getEnvironmentStatus",
  "/v1/environments/:environmentId/status",
  {
    headers: RelayDpopRequestHeaders,
    params: Schema.Struct({
      environmentId: EnvironmentId,
    }),
    success: RelayEnvironmentStatusResponse,
    error: RelayEnvironmentConnectErrors,
  },
).annotate(OpenApi.Summary, "Check environment status");

const RelayDpopClientGroup = HttpApiGroup.make("dpopClient")
  .add(RelayConnectEnvironmentEndpoint, RelayGetEnvironmentStatusEndpoint)
  .annotate(OpenApi.Description, "DPoP-authenticated client access to linked environments.")
  .middleware(RelayDpopClientAuth);

export const RelayEnvironmentLinkPreferencesRequest = Schema.Struct({
  holdWebhooksWhileOffline: Schema.Boolean,
});
export type RelayEnvironmentLinkPreferencesRequest =
  typeof RelayEnvironmentLinkPreferencesRequest.Type;

export const RelayWakeHeldHooksResponse = Schema.Struct({
  pending: Schema.Boolean,
});
export type RelayWakeHeldHooksResponse = typeof RelayWakeHeldHooksResponse.Type;

export class RelayShareNotFoundError extends Schema.TaggedError<RelayShareNotFoundError>()(
  "RelayShareNotFoundError",
  {
    code: Schema.Literal("share_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "Shared artifact was not found or has been revoked";
  }
}

export class RelayShareCommentNotFoundError extends Schema.TaggedError<RelayShareCommentNotFoundError>()(
  "RelayShareCommentNotFoundError",
  {
    code: Schema.Literal("comment_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "Shared artifact comment was not found";
  }
}

export class RelayShareForbiddenError extends Schema.TaggedError<RelayShareForbiddenError>()(
  "RelayShareForbiddenError",
  {
    code: Schema.Literal("share_forbidden"),
    reason: Schema.Literals(["owner_mismatch"]),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return "This shared artifact belongs to a different B3 Connect account";
  }
}

export class RelayShareSignInRequiredError extends Schema.TaggedError<RelayShareSignInRequiredError>()(
  "RelayShareSignInRequiredError",
  {
    error: Schema.Literal("sign_in_required"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return "Sign in is required to view this shared artifact";
  }
}

export class RelayShareAccessDeniedError extends Schema.TaggedError<RelayShareAccessDeniedError>()(
  "RelayShareAccessDeniedError",
  {
    error: Schema.Literal("access_denied"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return "Your account does not have access to this shared artifact";
  }
}

export class RelayShareIdentityUnavailableError extends Schema.TaggedError<RelayShareIdentityUnavailableError>()(
  "RelayShareIdentityUnavailableError",
  {
    error: Schema.Literal("identity_unavailable"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return "Identity verification is temporarily unavailable";
  }
}

export class RelayShareValidationError extends Schema.TaggedError<RelayShareValidationError>()(
  "RelayShareValidationError",
  {
    code: Schema.Literal("share_invalid"),
    reason: TrimmedNonEmptyString,
    publishedVersion: Schema.optional(PositiveInt),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `Invalid artifact share request: ${this.reason}`;
  }
}

export class RelayShareQuotaExceededError extends Schema.TaggedError<RelayShareQuotaExceededError>()(
  "RelayShareQuotaExceededError",
  {
    code: Schema.Literal("share_quota_exceeded"),
    reason: Schema.Literals([
      "snapshot_too_large",
      "body_too_large",
      "max_shares_exceeded",
      "storage_quota_exceeded",
      "max_grants_exceeded",
      "max_comments_exceeded",
    ]),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 413 },
) {
  override get message(): string {
    return `Artifact share quota exceeded: ${this.reason}`;
  }
}

export class RelayShareUnavailableError extends Schema.TaggedError<RelayShareUnavailableError>()(
  "RelayShareUnavailableError",
  {
    code: Schema.Literal("share_unavailable"),
    reason: TrimmedNonEmptyString,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return `Shared artifact service is temporarily unavailable: ${this.reason}`;
  }
}

export const RelayShareContentEncoding = Schema.Literals(["utf8", "base64"]);
export type RelayShareContentEncoding = typeof RelayShareContentEncoding.Type;

const RelayShareRole = ShareRole;
const RelayArtifactShareGrant = ArtifactShareGrant;

export const RelayServerSharePublishRequest = Schema.Struct({
  sourceProjectHash: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  sourceArtifactId: TrimmedNonEmptyString.check(Schema.isMaxLength(191)),
  slug: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  kind: ShareableArtifactKind,
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  summary: Schema.String.check(Schema.isMaxLength(4_000)),
  tags: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(
    Schema.isMaxLength(32),
  ),
  showOwnerName: Schema.optional(Schema.Boolean),
  ownerDisplayName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  accessMode: ActiveShareAccessMode,
  defaultRole: RelayShareRole,
  grants: Schema.Array(RelayArtifactShareGrant).check(
    Schema.isMaxLength(MAX_ARTIFACT_SHARE_GRANTS),
  ),
  publishedVersion: PositiveInt,
  content: Schema.String,
  contentEncoding: RelayShareContentEncoding,
});
export type RelayServerSharePublishRequest = typeof RelayServerSharePublishRequest.Type;

export const RelayServerSharePublishResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  shareToken: TrimmedNonEmptyString,
  accessMode: ActiveShareAccessMode,
  defaultRole: RelayShareRole,
  grants: Schema.Array(RelayArtifactShareGrant),
  publishedVersion: PositiveInt,
  snapshotSeq: PositiveInt,
  contentSha256: TrimmedNonEmptyString,
  contentByteSize: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RelayServerSharePublishResponse = typeof RelayServerSharePublishResponse.Type;

export const RelayServerShareUpdateSnapshotRequest = Schema.Struct({
  slug: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  kind: ShareableArtifactKind,
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  summary: Schema.String.check(Schema.isMaxLength(4_000)),
  tags: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(
    Schema.isMaxLength(32),
  ),
  publishedVersion: PositiveInt,
  content: Schema.String,
  contentEncoding: RelayShareContentEncoding,
  accessMode: Schema.optional(ActiveShareAccessMode),
  defaultRole: Schema.optional(RelayShareRole),
  grants: Schema.optional(
    Schema.Array(RelayArtifactShareGrant).check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_GRANTS)),
  ),
  showOwnerName: Schema.optional(Schema.Boolean),
  ownerDisplayName: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
});
export type RelayServerShareUpdateSnapshotRequest =
  typeof RelayServerShareUpdateSnapshotRequest.Type;

export const RelayServerShareUpdateSnapshotResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  accessMode: ActiveShareAccessMode,
  defaultRole: RelayShareRole,
  grants: Schema.Array(RelayArtifactShareGrant),
  publishedVersion: PositiveInt,
  snapshotSeq: PositiveInt,
  contentSha256: TrimmedNonEmptyString,
  contentByteSize: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type RelayServerShareUpdateSnapshotResponse =
  typeof RelayServerShareUpdateSnapshotResponse.Type;

export const RelayServerShareUpdateConfigRequest = Schema.Struct({
  accessMode: ActiveShareAccessMode,
  defaultRole: RelayShareRole,
  grants: Schema.Array(RelayArtifactShareGrant).check(
    Schema.isMaxLength(MAX_ARTIFACT_SHARE_GRANTS),
  ),
  showOwnerName: Schema.optional(Schema.Boolean),
  ownerDisplayName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
});
export type RelayServerShareUpdateConfigRequest = typeof RelayServerShareUpdateConfigRequest.Type;

export const RelayServerShareUpdateConfigResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  accessMode: ActiveShareAccessMode,
  defaultRole: RelayShareRole,
  grants: Schema.Array(RelayArtifactShareGrant),
  updatedAt: IsoDateTime,
});
export type RelayServerShareUpdateConfigResponse = typeof RelayServerShareUpdateConfigResponse.Type;

export const RelayServerShareRotateResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  shareToken: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
});
export type RelayServerShareRotateResponse = typeof RelayServerShareRotateResponse.Type;

export const RelayPublicShareViewResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: ShareableArtifactKind,
  mimeType: TrimmedNonEmptyString,
  summary: Schema.String,
  tags: Schema.Array(TrimmedNonEmptyString),
  ownerDisplayName: Schema.NullOr(Schema.String),
  accessMode: ActiveShareAccessMode,
  effectiveRole: ShareEffectiveRole,
  publishedVersion: PositiveInt,
  snapshotSeq: PositiveInt,
  contentByteSize: NonNegativeInt,
  /** Present for text artifacts (`markdown`, `html`, `json`, `code_ref`); null for `image` (fetched via `/blob`). */
  content: Schema.NullOr(Schema.String),
  hasBlob: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RelayPublicShareViewResponse = typeof RelayPublicShareViewResponse.Type;

export const RelayShareReportRequest = Schema.Struct({
  reason: ShareReportReason,
  details: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_REPORT_DETAILS_LENGTH)),
  ),
});
export type RelayShareReportRequest = typeof RelayShareReportRequest.Type;

export const RelayShareReportResponse = Schema.Struct({
  ok: Schema.Boolean,
  reportId: TrimmedNonEmptyString,
});
export type RelayShareReportResponse = typeof RelayShareReportResponse.Type;

export const RelayPublicShareComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  shareId: TrimmedNonEmptyString,
  seq: NonNegativeInt,
  parentCommentId: Schema.NullOr(TrimmedNonEmptyString),
  origin: ShareCommentOrigin,
  anchorKind: ShareCommentAnchorKind,
  elementSelector: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  artifactVersion: PositiveInt,
  quote: Schema.String,
  prefixContext: Schema.String,
  suffixContext: Schema.String,
  startOffset: NonNegativeInt,
  endOffset: NonNegativeInt,
  authorDisplayName: TrimmedNonEmptyString,
  /** Populated ONLY when the caller is the share owner; always null for viewers/commenters. */
  authorEmail: Schema.NullOr(Schema.String),
  isOwnComment: Schema.Boolean,
  isOwnerAuthor: Schema.Boolean,
  body: Schema.String,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.String),
  hiddenAt: Schema.NullOr(IsoDateTime),
  hiddenBy: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RelayPublicShareComment = typeof RelayPublicShareComment.Type;

export const RelayPublicShareCommentsListResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  effectiveRole: ShareEffectiveRole,
  canComment: Schema.Boolean,
  isSignedIn: Schema.Boolean,
  publishedVersion: Schema.optional(PositiveInt),
  snapshotSeq: Schema.optional(NonNegativeInt),
  comments: Schema.Array(RelayPublicShareComment),
});
export type RelayPublicShareCommentsListResponse = typeof RelayPublicShareCommentsListResponse.Type;

export const RelayPublicShareCommentCreateRequest = Schema.Struct({
  parentCommentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  anchorKind: Schema.optional(ShareCommentAnchorKind),
  elementSelector: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  artifactVersion: Schema.optional(PositiveInt),
  quote: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_COMMENT_QUOTE_LENGTH)),
  ),
  prefixContext: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH)),
  ),
  suffixContext: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH)),
  ),
  startOffset: Schema.optional(NonNegativeInt),
  endOffset: Schema.optional(NonNegativeInt),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH)),
});
export type RelayPublicShareCommentCreateRequest = typeof RelayPublicShareCommentCreateRequest.Type;

export const RelayPublicShareCommentResolveRequest = Schema.Struct({
  resolved: Schema.Boolean,
});
export type RelayPublicShareCommentResolveRequest =
  typeof RelayPublicShareCommentResolveRequest.Type;

export const RelayPublicShareCommentModerateRequest = Schema.Struct({
  action: ShareCommentModerationAction,
});
export type RelayPublicShareCommentModerateRequest =
  typeof RelayPublicShareCommentModerateRequest.Type;

export const RelayServerShareComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  shareId: TrimmedNonEmptyString,
  sourceArtifactId: TrimmedNonEmptyString,
  seq: NonNegativeInt,
  parentCommentId: Schema.NullOr(TrimmedNonEmptyString),
  origin: ShareCommentOrigin,
  anchorKind: ShareCommentAnchorKind,
  elementSelector: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  artifactVersion: PositiveInt,
  quote: Schema.String,
  prefixContext: Schema.String,
  suffixContext: Schema.String,
  startOffset: NonNegativeInt,
  endOffset: NonNegativeInt,
  authorUserId: TrimmedNonEmptyString,
  authorDisplayName: TrimmedNonEmptyString,
  authorEmail: Schema.NullOr(Schema.String),
  body: Schema.String,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.String),
  hiddenAt: Schema.NullOr(IsoDateTime),
  hiddenBy: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(IsoDateTime),
  deletedBy: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RelayServerShareComment = typeof RelayServerShareComment.Type;

export const RelayServerShareCommentsPullResponse = Schema.Struct({
  comments: Schema.Array(RelayServerShareComment),
  nextAfterSeq: NonNegativeInt,
  hasMore: Schema.Boolean,
});
export type RelayServerShareCommentsPullResponse = typeof RelayServerShareCommentsPullResponse.Type;

export const RelayServerShareCommentReplyRequest = Schema.Struct({
  parentCommentId: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH)),
  authorDisplayName: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
});
export type RelayServerShareCommentReplyRequest = typeof RelayServerShareCommentReplyRequest.Type;

export const RelayServerShareCommentResolveRequest = Schema.Struct({
  resolved: Schema.Boolean,
  resolvedBy: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
});
export type RelayServerShareCommentResolveRequest =
  typeof RelayServerShareCommentResolveRequest.Type;

export const RelayServerShareCommentModerateRequest = Schema.Struct({
  action: ShareCommentModerationAction,
});
export type RelayServerShareCommentModerateRequest =
  typeof RelayServerShareCommentModerateRequest.Type;

export const RelayShareSyncHintProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  shareId: TrimmedNonEmptyString,
  latestSeq: NonNegativeInt,
});
export type RelayShareSyncHintProofPayload = typeof RelayShareSyncHintProofPayload.Type;

export const RelayShareSyncHintRequest = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  latestSeq: NonNegativeInt,
  proof: TrimmedNonEmptyString,
});
export type RelayShareSyncHintRequest = typeof RelayShareSyncHintRequest.Type;

export const RelayCanvasRoomTicketPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  shareId: TrimmedNonEmptyString,
  role: ShareEffectiveRole,
  actorId: TrimmedNonEmptyString,
  actorLabel: TrimmedNonEmptyString,
  email: Schema.NullOr(Schema.String),
  verifiedEmails: Schema.Array(Schema.String),
  verifiedDomains: Schema.Array(Schema.String),
  grantEpoch: NonNegativeInt,
});
export type RelayCanvasRoomTicketPayload = typeof RelayCanvasRoomTicketPayload.Type;

export const RelayCanvasRoomTicketResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  ticket: TrimmedNonEmptyString,
  wsUrl: TrimmedNonEmptyString,
  role: ShareEffectiveRole,
  grantEpoch: NonNegativeInt,
  expiresAt: IsoDateTime,
});
export type RelayCanvasRoomTicketResponse = typeof RelayCanvasRoomTicketResponse.Type;

export const RelayCanvasBridgeAction = Schema.Literals(["ws_connect", "seed", "pull_state"]);
export type RelayCanvasBridgeAction = typeof RelayCanvasBridgeAction.Type;

export const RelayCanvasBridgeProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  shareId: TrimmedNonEmptyString,
  action: RelayCanvasBridgeAction,
  payloadSha256: Schema.optional(TrimmedNonEmptyString),
  baseVersion: Schema.optional(PositiveInt),
  freeze: Schema.optional(Schema.Boolean),
});
export type RelayCanvasBridgeProofPayload = typeof RelayCanvasBridgeProofPayload.Type;

export const RelayServerCanvasRoomSeedRequest = Schema.Struct({
  proof: TrimmedNonEmptyString,
  yjsStateBase64: Schema.String,
  baseVersion: PositiveInt,
});
export type RelayServerCanvasRoomSeedRequest = typeof RelayServerCanvasRoomSeedRequest.Type;

export const RelayServerCanvasRoomSeedResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  grantEpoch: NonNegativeInt,
  yjsStateBase64: Schema.String,
});
export type RelayServerCanvasRoomSeedResponse = typeof RelayServerCanvasRoomSeedResponse.Type;

export const RelayServerCanvasRoomPullStateRequest = Schema.Struct({
  proof: TrimmedNonEmptyString,
  freeze: Schema.optional(Schema.Boolean),
});
export type RelayServerCanvasRoomPullStateRequest =
  typeof RelayServerCanvasRoomPullStateRequest.Type;

export const RelayServerCanvasRoomPullStateResponse = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  initialized: Schema.Boolean,
  revision: NonNegativeInt,
  grantEpoch: NonNegativeInt,
  yjsStateBase64: Schema.NullOr(Schema.String),
  canonicalDocumentJson: Schema.NullOr(Schema.String),
  hasExternalEdits: Schema.Boolean,
});
export type RelayServerCanvasRoomPullStateResponse =
  typeof RelayServerCanvasRoomPullStateResponse.Type;

export const MAX_RELAY_SLACK_HOME_CHANNELS = 50;
export const MAX_RELAY_SLACK_SHARED_CHANNELS = 50;
export const MAX_RELAY_SLACK_SUBTEAM_ALIASES = 50;
export const RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;
const RELAY_SLACK_FILE_ID_PATTERN = /^F[A-Z0-9]{6,24}$/;
const RELAY_SLACK_CHANNEL_ID_PATTERN = /^[CDG][A-Z0-9]{6,24}$/;
const RELAY_SLACK_TS_PATTERN = /^\d{1,16}\.\d{1,12}$/;

export const RelaySlackFileDownloadRequest = Schema.Struct({
  fileId: TrimmedNonEmptyString.check(Schema.isPattern(RELAY_SLACK_FILE_ID_PATTERN)),
  channelId: TrimmedNonEmptyString.check(Schema.isPattern(RELAY_SLACK_CHANNEL_ID_PATTERN)),
  threadTs: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(RELAY_SLACK_TS_PATTERN))),
});
export type RelaySlackFileDownloadRequest = typeof RelaySlackFileDownloadRequest.Type;

export const RELAY_SLACK_ALLOWED_API_METHODS = [
  "chat.postMessage",
  "chat.update",
  "reactions.add",
  "reactions.remove",
  "conversations.history",
  "conversations.replies",
  "users.info",
  "usergroups.users.list",
  "usergroups.create",
] as const;

export const RelaySlackAllowedApiMethod = Schema.Literals(RELAY_SLACK_ALLOWED_API_METHODS);
export type RelaySlackAllowedApiMethod = typeof RelaySlackAllowedApiMethod.Type;

export const RelaySlackReturnSurface = Schema.Literals(["web", "desktop", "mobile"]);
export type RelaySlackReturnSurface = typeof RelaySlackReturnSurface.Type;

export const RelaySlackInstallationStatus = Schema.Literals(["active", "reauth_required"]);
export type RelaySlackInstallationStatus = typeof RelaySlackInstallationStatus.Type;

export const RelaySlackEventKind = Schema.Literals([
  "events_api",
  "interactive",
  "oauth_completed",
  "revoked",
  "superseded",
]);
export type RelaySlackEventKind = typeof RelaySlackEventKind.Type;

export const RelaySlackOAuthStartRequest = Schema.Struct({
  userId: TrimmedNonEmptyString,
  clientAttemptId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  returnSurface: Schema.optional(RelaySlackReturnSurface),
});
export type RelaySlackOAuthStartRequest = typeof RelaySlackOAuthStartRequest.Type;

export const RelaySlackOAuthStartResponse = Schema.Struct({
  authorizeUrl: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type RelaySlackOAuthStartResponse = typeof RelaySlackOAuthStartResponse.Type;

export const RelaySlackCapabilities = Schema.Struct({
  customPersona: Schema.Boolean,
  userGroups: Schema.Boolean,
  userGroupsWrite: Schema.optional(Schema.Boolean),
  channelPicker: Schema.Boolean,
});
export type RelaySlackCapabilities = typeof RelaySlackCapabilities.Type;

export const RelaySlackSubteamAlias = Schema.Struct({
  subteamId: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
});
export type RelaySlackSubteamAlias = typeof RelaySlackSubteamAlias.Type;

export const RelaySlackInstallationSummary = Schema.Struct({
  installationId: TrimmedNonEmptyString,
  teamId: TrimmedNonEmptyString,
  teamName: Schema.String,
  appId: TrimmedNonEmptyString,
  botUserId: TrimmedNonEmptyString,
  slackUserId: TrimmedNonEmptyString,
  status: RelaySlackInstallationStatus,
  dmChannelId: Schema.NullOr(TrimmedNonEmptyString),
  homeChannelIds: Schema.Array(TrimmedNonEmptyString),
  completedAttemptId: Schema.NullOr(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
  grantedScopes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  capabilities: Schema.optional(RelaySlackCapabilities),
  needsScopeUpgrade: Schema.optional(Schema.Boolean),
  hasEnabledHubs: Schema.optional(Schema.Boolean),
  sharedChannelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  subteamAliases: Schema.optional(Schema.Array(RelaySlackSubteamAlias)),
});
export type RelaySlackInstallationSummary = typeof RelaySlackInstallationSummary.Type;

export const RelaySlackStatusResponse = Schema.Struct({
  connected: Schema.Boolean,
  installation: Schema.NullOr(RelaySlackInstallationSummary),
});
export type RelaySlackStatusResponse = typeof RelaySlackStatusResponse.Type;

export const RelaySlackSyncChannelsRequest = Schema.Struct({
  channelIds: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(MAX_RELAY_SLACK_HOME_CHANNELS),
  ),
});
export type RelaySlackSyncChannelsRequest = typeof RelaySlackSyncChannelsRequest.Type;

export const RelaySlackSyncChannelsResponse = Schema.Struct({
  ok: Schema.Boolean,
  channelIds: Schema.Array(TrimmedNonEmptyString),
});
export type RelaySlackSyncChannelsResponse = typeof RelaySlackSyncChannelsResponse.Type;

export const RelaySlackSyncRoutingRequest = Schema.Struct({
  hasEnabledHubs: Schema.Boolean,
  homeChannelIds: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(MAX_RELAY_SLACK_HOME_CHANNELS),
  ),
  sharedChannelIds: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(MAX_RELAY_SLACK_SHARED_CHANNELS),
  ),
  subteamAliases: Schema.Array(RelaySlackSubteamAlias).check(
    Schema.isMaxLength(MAX_RELAY_SLACK_SUBTEAM_ALIASES),
  ),
});
export type RelaySlackSyncRoutingRequest = typeof RelaySlackSyncRoutingRequest.Type;

export const RelaySlackRoutingConflict = Schema.Struct({
  kind: Schema.Literals(["shared_channel", "subteam_alias"]),
  key: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type RelaySlackRoutingConflict = typeof RelaySlackRoutingConflict.Type;

export const RelaySlackSyncRoutingResponse = Schema.Struct({
  ok: Schema.Boolean,
  hasEnabledHubs: Schema.Boolean,
  homeChannelIds: Schema.Array(TrimmedNonEmptyString),
  sharedChannelIds: Schema.Array(TrimmedNonEmptyString),
  subteamAliases: Schema.Array(RelaySlackSubteamAlias),
  conflicts: Schema.Array(RelaySlackRoutingConflict),
});
export type RelaySlackSyncRoutingResponse = typeof RelaySlackSyncRoutingResponse.Type;

export const RelaySlackDirectoryUser = Schema.Struct({
  userId: TrimmedNonEmptyString,
  displayName: Schema.String,
  realName: Schema.String,
  handle: Schema.String,
  avatarUrl: Schema.NullOr(Schema.String),
  isGuest: Schema.Boolean,
});
export type RelaySlackDirectoryUser = typeof RelaySlackDirectoryUser.Type;

export const RelaySlackDirectoryUserGroup = Schema.Struct({
  id: TrimmedNonEmptyString,
  handle: Schema.String,
  name: Schema.String,
  userCount: NonNegativeInt,
});
export type RelaySlackDirectoryUserGroup = typeof RelaySlackDirectoryUserGroup.Type;

export const RelaySlackDirectoryChannel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  isPrivate: Schema.Boolean,
});
export type RelaySlackDirectoryChannel = typeof RelaySlackDirectoryChannel.Type;

export const RelaySlackDirectoryResponse = Schema.Struct({
  users: Schema.Array(RelaySlackDirectoryUser),
  userGroups: Schema.Array(RelaySlackDirectoryUserGroup),
  channels: Schema.Array(RelaySlackDirectoryChannel),
  fetchedAt: IsoDateTime,
  truncated: Schema.optional(Schema.Boolean),
});
export type RelaySlackDirectoryResponse = typeof RelaySlackDirectoryResponse.Type;

export const RelaySlackEventProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  deliveryId: TrimmedNonEmptyString,
  kind: RelaySlackEventKind,
  bodySha256: TrimmedNonEmptyString,
});
export type RelaySlackEventProofPayload = typeof RelaySlackEventProofPayload.Type;

export const RelaySlackDeliveryEnvelope = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("events_api"),
    deliveryId: TrimmedNonEmptyString,
    teamId: TrimmedNonEmptyString,
    installationId: TrimmedNonEmptyString,
    envelope: Schema.Unknown,
  }),
  Schema.Struct({
    kind: Schema.Literal("interactive"),
    deliveryId: TrimmedNonEmptyString,
    teamId: TrimmedNonEmptyString,
    installationId: TrimmedNonEmptyString,
    payload: Schema.Unknown,
  }),
  Schema.Struct({
    kind: Schema.Literal("oauth_completed"),
    deliveryId: TrimmedNonEmptyString,
    clientAttemptId: TrimmedNonEmptyString,
    installationId: TrimmedNonEmptyString,
    teamId: TrimmedNonEmptyString,
    teamName: Schema.String,
    appId: TrimmedNonEmptyString,
    botUserId: TrimmedNonEmptyString,
    slackUserId: TrimmedNonEmptyString,
    slackUserDisplayName: Schema.NullOr(Schema.String),
    installedAt: IsoDateTime,
    grantedScopes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    capabilities: Schema.optional(RelaySlackCapabilities),
    needsScopeUpgrade: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("revoked"),
    deliveryId: TrimmedNonEmptyString,
    teamId: TrimmedNonEmptyString,
    installationId: TrimmedNonEmptyString,
    reason: Schema.Literals(["app_uninstalled", "tokens_revoked"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("superseded"),
    deliveryId: TrimmedNonEmptyString,
    teamId: TrimmedNonEmptyString,
    installationId: TrimmedNonEmptyString,
    supersededByEnvironmentId: EnvironmentId,
  }),
]);
export type RelaySlackDeliveryEnvelope = typeof RelaySlackDeliveryEnvelope.Type;

export class RelaySlackNotConfiguredError extends Schema.TaggedError<RelaySlackNotConfiguredError>()(
  "RelaySlackNotConfiguredError",
  {
    code: Schema.Literal("slack_not_configured"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return "Relay Slack integration is not configured";
  }
}

export class RelaySlackReauthRequiredError extends Schema.TaggedError<RelaySlackReauthRequiredError>()(
  "RelaySlackReauthRequiredError",
  {
    code: Schema.Literal("slack_reauth_required"),
    reason: Schema.optional(TrimmedNonEmptyString),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return this.reason
      ? `Slack workspace requires reauthorization: ${this.reason}`
      : "Slack workspace requires reauthorization";
  }
}

export class RelaySlackMethodNotAllowedError extends Schema.TaggedError<RelaySlackMethodNotAllowedError>()(
  "RelaySlackMethodNotAllowedError",
  {
    code: Schema.Literal("method_not_allowed"),
    method: Schema.String,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `Slack API method is not allowed: ${this.method}`;
  }
}

export class RelaySlackForbiddenError extends Schema.TaggedError<RelaySlackForbiddenError>()(
  "RelaySlackForbiddenError",
  {
    code: Schema.Literal("slack_forbidden"),
    reason: TrimmedNonEmptyString,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `Slack operation forbidden: ${this.reason}`;
  }
}

export class RelaySlackValidationError extends Schema.TaggedError<RelaySlackValidationError>()(
  "RelaySlackValidationError",
  {
    code: Schema.Literal("slack_invalid"),
    reason: TrimmedNonEmptyString,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `Invalid Slack request: ${this.reason}`;
  }
}

export class RelaySlackNotFoundError extends Schema.TaggedError<RelaySlackNotFoundError>()(
  "RelaySlackNotFoundError",
  {
    code: Schema.Literal("slack_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "Slack installation not found";
  }
}

export class RelaySlackUpstreamError extends Schema.TaggedError<RelaySlackUpstreamError>()(
  "RelaySlackUpstreamError",
  {
    code: Schema.Literal("slack_upstream_error"),
    reason: TrimmedNonEmptyString,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 502 },
) {
  override get message(): string {
    return `Slack upstream request failed: ${this.reason}`;
  }
}

const RelaySlackServerErrors = [
  ...RelayAuthAndInternalErrors,
  RelayUserNotAllowedError,
  RelayAdmissionUnavailableError,
  RelaySlackNotConfiguredError,
  RelaySlackReauthRequiredError,
  RelaySlackMethodNotAllowedError,
  RelaySlackForbiddenError,
  RelaySlackValidationError,
  RelaySlackNotFoundError,
  RelaySlackUpstreamError,
] as const;

const RelayServerShareErrors = [
  ...RelayAuthAndInternalErrors,
  RelayUserNotAllowedError,
  RelayAdmissionUnavailableError,
  RelayShareNotFoundError,
  RelayShareCommentNotFoundError,
  RelayShareForbiddenError,
  RelayShareValidationError,
  RelayShareQuotaExceededError,
  RelayShareUnavailableError,
] as const;

const RelayPublicShareErrors = [
  RelayShareNotFoundError,
  RelayShareCommentNotFoundError,
  RelayShareSignInRequiredError,
  RelayShareAccessDeniedError,
  RelayShareIdentityUnavailableError,
  RelayShareValidationError,
  RelayShareQuotaExceededError,
  RelayShareUnavailableError,
  RelayRateLimitedError,
  RelayInternalError,
] as const;

const RelayServerGroup = HttpApiGroup.make("server")
  .add(
    HttpApiEndpoint.post(
      "registerManagedEndpointRecovery",
      "/v1/environments/:environmentId/tunnel/recovery",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
        }),
        payload: RelayManagedEndpointRecoveryRegistrationRequest,
        success: RelayManagedEndpointRecoveryRegistrationResponse,
        error: [
          ...RelayAuthAndInternalErrors,
          RelayUserNotAllowedError,
          RelayAdmissionUnavailableError,
        ],
      },
    ).annotate(OpenApi.Summary, "Register managed tunnel recovery without provisioning"),
    HttpApiEndpoint.post("recoverManagedEndpoint", "/v1/environments/:environmentId/tunnel", {
      params: Schema.Struct({
        environmentId: EnvironmentId,
      }),
      payload: RelayManagedEndpointRecoveryRequest,
      success: RelayManagedEndpointRecoveryResponse,
      error: [
        ...RelayAuthAndInternalErrors,
        RelayUserNotAllowedError,
        RelayAdmissionUnavailableError,
      ],
    }).annotate(OpenApi.Summary, "Recover an environment's managed tunnel"),
    HttpApiEndpoint.post(
      "publishAgentActivity",
      "/v1/environments/:environmentId/threads/:threadId/agent-activity",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          threadId: ThreadId,
        }),
        payload: RelayAgentActivityPublishRequest,
        success: RelayPublishResponse,
        error: RelayAgentActivityPublishErrors,
      },
    ).annotate(OpenApi.Summary, "Publish agent activity"),
    HttpApiEndpoint.post(
      "updateLinkPreferences",
      "/v1/environments/:environmentId/link-preferences",
      {
        params: Schema.Struct({ environmentId: EnvironmentId }),
        payload: RelayEnvironmentLinkPreferencesRequest,
        success: RelayEnvironmentLinkPreferencesRequest,
        error: RelayAuthAndInternalErrors,
      },
    ).annotate(OpenApi.Summary, "Update an environment's link preferences"),
    HttpApiEndpoint.post(
      "updateLiveActivityPreference",
      "/v1/environments/:environmentId/live-activity-preference",
      {
        params: Schema.Struct({ environmentId: EnvironmentId }),
        payload: Schema.Struct({
          cloudUserId: Schema.String,
          liveActivitiesEnabled: Schema.Boolean,
        }),
        success: RelayOkResponse,
        error: RelayAuthAndInternalErrors,
      },
    ),
    HttpApiEndpoint.post("mintKeyReadiness", "/v1/environments/:environmentId/mint-key-readiness", {
      params: Schema.Struct({ environmentId: EnvironmentId }),
      payload: RelayMintKeyReadinessRequest,
      success: RelayMintKeyReadinessResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(OpenApi.Summary, "Report which mint keys an environment can verify"),
    HttpApiEndpoint.post("wakeHeldHooks", "/v1/environments/:environmentId/hooks/wake", {
      params: Schema.Struct({ environmentId: EnvironmentId }),
      success: RelayWakeHeldHooksResponse,
      error: RelayAuthAndInternalErrors,
    }).annotate(
      OpenApi.Summary,
      "Deliver webhook requests held while the environment was offline now",
    ),
    HttpApiEndpoint.post("publishArtifactShare", "/v1/environments/:environmentId/shares/publish", {
      params: Schema.Struct({ environmentId: EnvironmentId }),
      payload: RelayServerSharePublishRequest,
      success: RelayServerSharePublishResponse,
      error: RelayServerShareErrors,
    }).annotate(OpenApi.Summary, "Publish a scrubbed Project Hub artifact snapshot for sharing"),
    HttpApiEndpoint.post(
      "updateArtifactShareSnapshot",
      "/v1/environments/:environmentId/shares/:shareId/snapshot",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          shareId: TrimmedNonEmptyString,
        }),
        payload: RelayServerShareUpdateSnapshotRequest,
        success: RelayServerShareUpdateSnapshotResponse,
        error: RelayServerShareErrors,
      },
    ).annotate(OpenApi.Summary, "Update the published snapshot of an existing shared artifact"),
    HttpApiEndpoint.post(
      "updateArtifactShareConfig",
      "/v1/environments/:environmentId/shares/:shareId/config",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          shareId: TrimmedNonEmptyString,
        }),
        payload: RelayServerShareUpdateConfigRequest,
        success: RelayServerShareUpdateConfigResponse,
        error: RelayServerShareErrors,
      },
    ).annotate(
      OpenApi.Summary,
      "Update access mode, default role, and grants of a shared artifact",
    ),
    HttpApiEndpoint.post(
      "rotateArtifactShareToken",
      "/v1/environments/:environmentId/shares/:shareId/rotate",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          shareId: TrimmedNonEmptyString,
        }),
        success: RelayServerShareRotateResponse,
        error: RelayServerShareErrors,
      },
    ).annotate(OpenApi.Summary, "Rotate the share link token while preserving share settings"),
    HttpApiEndpoint.delete(
      "revokeArtifactShare",
      "/v1/environments/:environmentId/shares/:shareId",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          shareId: TrimmedNonEmptyString,
        }),
        success: RelayOkResponse,
        error: RelayServerShareErrors,
      },
    ).annotate(OpenApi.Summary, "Revoke a shared artifact and purge its cloud snapshot"),
    HttpApiEndpoint.get("pullArtifactShareComments", "/v1/server/shares/comments", {
      query: Schema.Struct({
        afterSeq: Schema.optional(Schema.String),
        limit: Schema.optional(Schema.String),
        shareId: Schema.optional(TrimmedNonEmptyString),
      }),
      success: RelayServerShareCommentsPullResponse,
      error: RelayServerShareErrors,
    }).annotate(
      OpenApi.Summary,
      "Pull hosted share comments and state changes after a monotonic cursor",
    ),
    HttpApiEndpoint.post(
      "pushArtifactShareOwnerReply",
      "/v1/server/shares/:shareId/comments/reply",
      {
        params: Schema.Struct({
          shareId: TrimmedNonEmptyString,
        }),
        payload: RelayServerShareCommentReplyRequest,
        success: RelayServerShareComment,
        error: RelayServerShareErrors,
      },
    ).annotate(OpenApi.Summary, "Publish an owner reply from Project Hub onto a shared thread"),
    HttpApiEndpoint.post(
      "pushArtifactShareOwnerResolve",
      "/v1/server/shares/:shareId/comments/:commentId/resolve",
      {
        params: Schema.Struct({
          shareId: TrimmedNonEmptyString,
          commentId: TrimmedNonEmptyString,
        }),
        payload: RelayServerShareCommentResolveRequest,
        success: RelayServerShareComment,
        error: RelayServerShareErrors,
      },
    ).annotate(OpenApi.Summary, "Resolve or reopen a shared comment thread from Project Hub"),
    HttpApiEndpoint.post(
      "pushArtifactShareOwnerModerate",
      "/v1/server/shares/:shareId/comments/:commentId/moderate",
      {
        params: Schema.Struct({
          shareId: TrimmedNonEmptyString,
          commentId: TrimmedNonEmptyString,
        }),
        payload: RelayServerShareCommentModerateRequest,
        success: RelayServerShareComment,
        error: RelayServerShareErrors,
      },
    ).annotate(OpenApi.Summary, "Hide, unhide, or delete a shared artifact comment from Hub"),
    HttpApiEndpoint.post(
      "seedArtifactShareCanvasRoom",
      "/v1/environments/:environmentId/shares/:shareId/canvas-room/seed",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          shareId: TrimmedNonEmptyString,
        }),
        payload: RelayServerCanvasRoomSeedRequest,
        success: RelayServerCanvasRoomSeedResponse,
        error: RelayServerShareErrors,
      },
    ).annotate(
      OpenApi.Summary,
      "Seed or synchronize canonical Yjs state into a shared canvas Durable Object room",
    ),
    HttpApiEndpoint.post(
      "pullArtifactShareCanvasRoomState",
      "/v1/environments/:environmentId/shares/:shareId/canvas-room/pull-state",
      {
        params: Schema.Struct({
          environmentId: EnvironmentId,
          shareId: TrimmedNonEmptyString,
        }),
        payload: RelayServerCanvasRoomPullStateRequest,
        success: RelayServerCanvasRoomPullStateResponse,
        error: RelayServerShareErrors,
      },
    ).annotate(
      OpenApi.Summary,
      "Pull the final Yjs state from a shared canvas Durable Object room before authority handback",
    ),
  )
  .annotate(OpenApi.Description, "Environment-authenticated activity publication.")
  .middleware(RelayEnvironmentAuth);

/** Capabilities come from the approved request, so the host cannot widen them here. */
export const RelayHostRequestLinkRequest = Schema.Struct({ proof: RelayEnvironmentLinkProof });
export type RelayHostRequestLinkRequest = typeof RelayHostRequestLinkRequest.Type;

// No account credential: each call is authenticated by a proof signed with the host's own key.
const RelayHostEnrollmentGroup = HttpApiGroup.make("hostEnrollment")
  .add(
    HttpApiEndpoint.post("createHostRequest", "/v1/host-requests", {
      payload: RelayHostRequestProofRequest,
      success: RelayHostRequestHostView,
      error: RelayHostRequestErrors,
    }).annotate(OpenApi.Summary, "Ask to add this machine to an account"),
    HttpApiEndpoint.post("pollHostRequest", "/v1/host-requests/:requestId/poll", {
      params: RelayHostRequestParams,
      payload: RelayHostRequestProofRequest,
      success: RelayHostRequestHostView,
      error: RelayHostRequestErrors,
    }).annotate(OpenApi.Summary, "Check a host request"),
    HttpApiEndpoint.post("cancelHostRequest", "/v1/host-requests/:requestId/cancel", {
      params: RelayHostRequestParams,
      payload: RelayHostRequestProofRequest,
      success: RelayHostRequestHostView,
      error: RelayHostRequestErrors,
    }).annotate(OpenApi.Summary, "Cancel a host request"),
    HttpApiEndpoint.post("linkHostRequest", "/v1/host-requests/:requestId/link", {
      params: RelayHostRequestParams,
      payload: RelayHostRequestLinkRequest,
      success: RelayEnvironmentLinkResponse,
      error: [...RelayEnvironmentLinkErrors, ...RelayHostRequestErrors],
    }).annotate(
      OpenApi.Summary,
      "Claim an approval once and link the machine to the approving account",
    ),
  )
  .annotate(OpenApi.Description, "Host enrollment without an account credential on the host.");

// Path token authenticates; forward raw bytes for signature verification.
// endpointKey is the managed endpoint hash, not the account-linkable environment id.
const RelayHookParams = Schema.Struct({
  endpointKey: Schema.String,
  hookId: Schema.String,
  token: Schema.String,
});
const RELAY_HOOK_PATH = "/v1/hooks/:endpointKey/:hookId/:token";
const relayHookEndpoint = { params: RelayHookParams } as const;
const RelayHooksGroup = HttpApiGroup.make("hooks")
  .add(
    HttpApiEndpoint.post("forwardPost", RELAY_HOOK_PATH, relayHookEndpoint),
    HttpApiEndpoint.put("forwardPut", RELAY_HOOK_PATH, relayHookEndpoint),
    HttpApiEndpoint.patch("forwardPatch", RELAY_HOOK_PATH, relayHookEndpoint),
    HttpApiEndpoint.get("forwardGet", RELAY_HOOK_PATH, relayHookEndpoint),
  )
  .annotate(OpenApi.Description, "Forward webhook requests to an environment.");

export const RelayMobileTelemetrySignal = Schema.Literals(["logs", "metrics", "traces"]);
export type RelayMobileTelemetrySignal = typeof RelayMobileTelemetrySignal.Type;

// expo-observe appends `<easProjectId>/v1/<signal>` to its endpoint URL and cannot send credentials.
const RelayMobileTelemetryParams = Schema.Struct({
  projectId: Schema.String.check(Schema.isGUID()),
  signal: RelayMobileTelemetrySignal,
});
const RelayMobileTelemetryGroup = HttpApiGroup.make("mobileTelemetry")
  .add(
    HttpApiEndpoint.post("ingest", "/v1/mobile/observe/:projectId/v1/:signal", {
      params: RelayMobileTelemetryParams,
    }),
  )
  .annotate(OpenApi.Description, "Receive mobile app telemetry from expo-observe.");

// Clerk signs with Svix headers; the handler reads raw bytes to verify the signature.
const RelayAccountWebhooksGroup = HttpApiGroup.make("accountWebhooks")
  .add(HttpApiEndpoint.post("clerk", "/v1/webhooks/clerk"))
  .annotate(OpenApi.Description, "Receive Clerk account lifecycle events.");

const RelaySlackServerGroup = HttpApiGroup.make("slackServer")
  .add(
    HttpApiEndpoint.post("startSlackOAuth", "/v1/server/slack/oauth/start", {
      payload: RelaySlackOAuthStartRequest,
      success: RelaySlackOAuthStartResponse,
      error: RelaySlackServerErrors,
    }).annotate(OpenApi.Summary, "Start a server-initiated 1-click Slack OAuth v2 flow"),
    HttpApiEndpoint.get("getSlackStatus", "/v1/server/slack/status", {
      success: RelaySlackStatusResponse,
      error: RelaySlackServerErrors,
    }).annotate(OpenApi.Summary, "Read the active Slack relay installation for this environment"),
    HttpApiEndpoint.delete("disconnectSlackInstallation", "/v1/server/slack/installation", {
      success: RelayOkResponse,
      error: RelaySlackServerErrors,
    }).annotate(OpenApi.Summary, "Disconnect this environment's Slack relay installation"),
    HttpApiEndpoint.put("syncSlackHomeChannels", "/v1/server/slack/channels", {
      payload: RelaySlackSyncChannelsRequest,
      success: RelaySlackSyncChannelsResponse,
      error: RelaySlackServerErrors,
    }).annotate(OpenApi.Summary, "Sync allowed Slack home channel IDs for outbound proxying"),
    HttpApiEndpoint.put("syncSlackRouting", "/v1/server/slack/routing", {
      payload: RelaySlackSyncRoutingRequest,
      success: RelaySlackSyncRoutingResponse,
      error: RelaySlackServerErrors,
    }).annotate(
      OpenApi.Summary,
      "Sync enabled Hub state, home channels, shared Hub channels, and subteam aliases",
    ),
    HttpApiEndpoint.get("getSlackDirectory", "/v1/server/slack/directory", {
      query: Schema.Struct({
        refresh: Schema.optional(Schema.String),
      }),
      success: RelaySlackDirectoryResponse,
      error: RelaySlackServerErrors,
    }).annotate(
      OpenApi.Summary,
      "List active workspace users, user groups, and bot channels for Slack Hub settings",
    ),
    HttpApiEndpoint.post("proxySlackApi", "/v1/server/slack/api/:method", {
      params: Schema.Struct({
        method: TrimmedNonEmptyString,
      }),
    }).annotate(OpenApi.Summary, "Proxy an allowlisted Slack Web API method for this environment"),
    HttpApiEndpoint.post("downloadSlackFile", "/v1/server/slack/files/download").annotate(
      OpenApi.Summary,
      "Download an authorized Slack raster image file after ACL and magic-byte verification",
    ),
  )
  .annotate(OpenApi.Description, "Environment-authenticated Slack relay management and API proxy.")
  .middleware(RelayEnvironmentAuth);

const RelaySlackPublicGroup = HttpApiGroup.make("slackPublic")
  .add(
    HttpApiEndpoint.get("authorizeSlackOAuth", "/v1/slack/oauth/authorize").annotate(
      OpenApi.Summary,
      "Inspect a single-use launch ticket and render confirmation or redirect to Slack OAuth v2",
    ),
    HttpApiEndpoint.post("confirmAuthorizeSlackOAuth", "/v1/slack/oauth/authorize").annotate(
      OpenApi.Summary,
      "Confirm and redeem a single-use launch ticket, setting CSRF cookie and redirecting to Slack OAuth v2",
    ),
    HttpApiEndpoint.get("callbackSlackOAuth", "/v1/slack/oauth/callback").annotate(
      OpenApi.Summary,
      "Complete Slack OAuth v2 callback and notify the linked environment",
    ),
  )
  .annotate(OpenApi.Description, "Browser-facing Slack OAuth v2 redirect and callback endpoints.");

// Slack signs webhooks with X-Slack-Signature over raw bytes; handlers verify before parsing.
const RelaySlackWebhooksGroup = HttpApiGroup.make("slackWebhooks")
  .add(
    HttpApiEndpoint.post("events", "/v1/slack/events").annotate(
      OpenApi.Summary,
      "Receive Slack Events API webhooks",
    ),
    HttpApiEndpoint.post("interactions", "/v1/slack/interactions").annotate(
      OpenApi.Summary,
      "Receive Slack Block Kit interaction webhooks",
    ),
  )
  .annotate(OpenApi.Description, "Receive signed Slack Events API and interactivity webhooks.");

const RelayArtifactShareTokenParams = Schema.Struct({
  token: Schema.RedactedFromValue(TrimmedNonEmptyString),
});

const RelayArtifactShareCommentParams = Schema.Struct({
  token: Schema.RedactedFromValue(TrimmedNonEmptyString),
  commentId: TrimmedNonEmptyString,
});

const RelayArtifactSharesGroup = HttpApiGroup.make("artifactShares")
  .add(
    HttpApiEndpoint.get("getSharedArtifact", "/v1/shares/:token", {
      params: RelayArtifactShareTokenParams,
      success: RelayPublicShareViewResponse,
      error: RelayPublicShareErrors,
    }).annotate(OpenApi.Summary, "Fetch a shared artifact's metadata and text snapshot"),
    HttpApiEndpoint.get("getSharedArtifactBlob", "/v1/shares/:token/blob", {
      params: RelayArtifactShareTokenParams,
    }).annotate(OpenApi.Summary, "Stream a shared raster image artifact blob from R2"),
    HttpApiEndpoint.post("reportSharedArtifact", "/v1/shares/:token/report", {
      params: RelayArtifactShareTokenParams,
      payload: RelayShareReportRequest,
      success: RelayShareReportResponse,
      error: RelayPublicShareErrors,
    }).annotate(OpenApi.Summary, "Submit an abuse report for a shared artifact"),
    HttpApiEndpoint.get("listSharedArtifactComments", "/v1/shares/:token/comments", {
      params: RelayArtifactShareTokenParams,
      success: RelayPublicShareCommentsListResponse,
      error: RelayPublicShareErrors,
    }).annotate(OpenApi.Summary, "List visible comments on a shared artifact"),
    HttpApiEndpoint.post("createSharedArtifactComment", "/v1/shares/:token/comments", {
      params: RelayArtifactShareTokenParams,
      payload: RelayPublicShareCommentCreateRequest,
      success: RelayPublicShareComment,
      error: RelayPublicShareErrors,
    }).annotate(OpenApi.Summary, "Create a comment or reply on a shared artifact"),
    HttpApiEndpoint.post(
      "resolveSharedArtifactComment",
      "/v1/shares/:token/comments/:commentId/resolve",
      {
        params: RelayArtifactShareCommentParams,
        payload: RelayPublicShareCommentResolveRequest,
        success: RelayPublicShareComment,
        error: RelayPublicShareErrors,
      },
    ).annotate(OpenApi.Summary, "Resolve or reopen a shared artifact comment thread"),
    HttpApiEndpoint.post(
      "moderateSharedArtifactComment",
      "/v1/shares/:token/comments/:commentId/moderate",
      {
        params: RelayArtifactShareCommentParams,
        payload: RelayPublicShareCommentModerateRequest,
        success: RelayPublicShareComment,
        error: RelayPublicShareErrors,
      },
    ).annotate(OpenApi.Summary, "Hide, unhide, or delete a shared artifact comment as the owner"),
    HttpApiEndpoint.delete("deleteSharedArtifactComment", "/v1/shares/:token/comments/:commentId", {
      params: RelayArtifactShareCommentParams,
      success: RelayOkResponse,
      error: RelayPublicShareErrors,
    }).annotate(OpenApi.Summary, "Delete your own comment or moderate a comment as the owner"),
    HttpApiEndpoint.post("issueSharedCanvasRoomTicket", "/v1/shares/:token/canvas-room/ticket", {
      params: RelayArtifactShareTokenParams,
      success: RelayCanvasRoomTicketResponse,
      error: RelayPublicShareErrors,
    }).annotate(
      OpenApi.Summary,
      "Mint a short-lived signed WebSocket room ticket for a shared live canvas",
    ),
  )
  .annotate(OpenApi.Description, "Public and email-allowlisted shared artifact viewer endpoints.");

export const RelayApi = HttpApi.make("RelayApi")
  .add(
    RelayHealthGroup,
    RelayMetadataGroup,
    RelayMobileGroup,
    RelayClientGroup,
    RelayTokenGroup,
    RelayDpopClientGroup,
    RelayServerGroup,
    RelayArtifactSharesGroup,
    RelayHostEnrollmentGroup,
    RelayHooksGroup,
    RelayMobileTelemetryGroup,
    RelayAccountWebhooksGroup,
    RelaySlackServerGroup,
    RelaySlackPublicGroup,
    RelaySlackWebhooksGroup,
  )
  .annotate(OpenApi.Title, "T3 Code Relay API")
  .annotate(OpenApi.Version, "1.0.0")
  .annotate(
    OpenApi.Description,
    "Control-plane API for linking T3 environments, connecting authorized clients, and publishing agent activity.",
  );
export type RelayApi = typeof RelayApi;
