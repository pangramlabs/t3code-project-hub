import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import {
  SLACK_USERGROUP_DESCRIPTION_MAX_LENGTH,
  SLACK_USERGROUP_HANDLE_PATTERN,
  SLACK_USERGROUP_NAME_MAX_LENGTH,
  SLACK_USERGROUP_RESERVED_HANDLES,
  type ProjectHubSlackAccessPolicy,
  type ProjectHubSlackAccessPolicyMode,
  type ProjectHubSlackCapabilities,
  type ProjectHubSlackConnectionState,
  type ProjectHubSlackCreateLinkCodeResult,
  type ProjectHubSlackCreateUserGroupInput,
  type ProjectHubSlackCreateUserGroupResult,
  type ProjectHubSlackDirectory,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackHubUser,
  type ProjectHubSlackHubUserRole,
  type ProjectHubSlackListDirectoryInput,
  type ProjectHubSlackMirrorOutboxMode,
  type ProjectHubSlackReauthReason,
  type ProjectHubSlackRoutingConflict,
  type ProjectHubSlackStartOAuthInput,
  type ProjectHubSlackStartOAuthResult,
  type ProjectHubSlackStatus,
  type ProjectHubSlackStatusSummary,
  type ProjectHubSlackTransportMode,
  type ProjectHubSlackUpdateHubInput,
  type ProjectHubSlackUpdateUsersInput,
  type ProjectHubSlackUser,
} from "@t3tools/contracts/projectHub";
import {
  MAX_RELAY_SLACK_BOUND_THREADS,
  RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES,
  RelaySlackDeliveryEnvelope,
  RelaySlackEventProofPayload,
  type RelaySlackBoundThread,
  type RelaySlackEventKind,
  type RelaySlackSubteamAlias,
} from "@t3tools/contracts/relay";
import { imageMimeType, isSvgAttachment } from "@t3tools/shared/image";
import {
  normalizeRelayIssuer,
  RELAY_SLACK_EVENT_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  decodeRuntimeConfig,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../../cloud/config.ts";
import * as ConnectReachability from "../../cloud/ConnectReachability.ts";
import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { makeRelayEnvironmentClient } from "../../relay/relayEnvironmentClient.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "../ProjectHubErrors.ts";
import * as ProjectHubService from "../ProjectHubService.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import {
  encodeJson,
  isoFromEpochMs,
  nowEpochMs,
  nowIso,
  scrubInlineSecrets,
} from "../projectHubUtils.ts";
import {
  isSlackInteractiveOutboxFenced,
  parseStoredActionHandles,
  resolveOpaqueActionHandle,
  type SlackInteractiveEnvelope,
  validateInteractiveBlockAction,
} from "./SlackBlocks.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";
import {
  buildSlackCreateAppUrl,
  extractAppIdFromAppToken,
  extractSubteamIds,
  getEffectiveSlackHubTag,
  isHumanSideChatterInBoundThread,
  isValidSlackChannelId,
  isValidSlackPersonaEmoji,
  isValidSlackSubteamId,
  isValidSlackUserId,
  maskTokenLast4,
  matchSlackHubsByTarget,
  mentionsSlackBot,
  normalizeSlackHandle,
  parseLinkCommand,
  resolveExplicitSlackHubTarget,
  resolveSlackRoute,
  sanitizeSlackPersonaEmoji,
  sanitizeSlackPersonaName,
  SLACK_APP_MANIFEST_YAML,
  type SlackEventsApiEnvelope,
  type SlackFileMetadata,
  type SlackRoutableHub,
  type ValidatedSlackInboundEvent,
  unwrapSlackMrkdwn,
  validateInboundSlackEvent,
} from "./SlackRouting.ts";

const SLACK_APP_TOKEN_SECRET_NAME = "project-hub-slack-app-token";
const SLACK_BOT_TOKEN_SECRET_NAME = SlackOutboundMirror.SLACK_BOT_TOKEN_SECRET_NAME;

const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const LINK_CODE_MAX_ATTEMPTS = 5;
const LINK_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LINK_ATTEMPTS_PER_USER_PER_MINUTE = 3;

const OAUTH_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const RELAY_CONTROL_TIMEOUT_MS = 8_000;
const RELAY_STATUS_RECONCILE_TIMEOUT_MS = 4_000;
const RELAY_PROOF_MAX_AGE = "2 minutes" as const;
const RELAY_JTI_REPLAY_TTL_MS = 3 * 60 * 1000;
const RELAY_JTI_REPLAY_MAX_ENTRIES = 5_000;
const decodeRelaySlackDeliveryEnvelopeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelaySlackDeliveryEnvelope),
);

const OPERATOR_LIMIT_PER_MINUTE = 10;
const OPERATOR_LIMIT_PER_HOUR = 60;
const HUB_NON_OWNER_LIMIT_PER_MINUTE = 20;
const HUB_NON_OWNER_LIMIT_PER_HOUR = 120;
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const CHURN_WINDOW_MS = 120_000;
const CHURN_THRESHOLD = 3;

const INITIAL_RECONNECT_BACKOFF_MS = 1_500;
const MAX_RECONNECT_BACKOFF_MS = 30_000;
const INBOUND_DEDUPE_TTL_MS = 10 * 60 * 1000;
const INBOUND_DEDUPE_MAX_ENTRIES = 2_000;
const INBOUND_QUEUE_CAPACITY = 256;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000;
const USER_NAME_CACHE_TTL_MS = 60 * 60 * 1000;
const USER_NAME_CACHE_MAX_ENTRIES = 500;
const VERIFIED_USER_CACHE_TTL_MS = 5 * 60 * 1000;
const VERIFIED_USER_CACHE_MAX_ENTRIES = 500;
const USERGROUP_MEMBERS_CACHE_TTL_MS = 5 * 60 * 1000;
const USERGROUP_MEMBERS_CACHE_MAX_ENTRIES = 200;
const BYO_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;
const BYO_DIRECTORY_MAX_USERS_PAGES = 5;
const BYO_DIRECTORY_MAX_USERS = 1_000;
const BYO_DIRECTORY_MAX_CONVERSATIONS_PAGES = 3;
const USER_INFO_LOOKUP_TIMEOUT_MS = 3_000;
const CHANNEL_CONTEXT_FETCH_TIMEOUT_MS = 3_000;
const THREAD_CONTEXT_FETCH_TIMEOUT_MS = 8_000;
const CHANNEL_CONTEXT_LIMIT = 15;
const THREAD_CONTEXT_LIMIT = 200;
const THREAD_REPLIES_PAGE_LIMIT = 100;
const MAX_THREAD_REPLIES_PAGES = 10;
const MAX_SLACK_INBOUND_IMAGES = 8;
const SLACK_IMAGE_DOWNLOAD_CONCURRENCY = 3;
const SLACK_IMAGE_TOTAL_BUDGET_MS = 10_000;
const SLACK_FILE_ID_PATTERN = /^F[A-Z0-9]{6,24}$/;
const SLACK_GROUP_CHANNEL_ID_PATTERN = /^[CG][A-Z0-9]{6,24}$/;
const SLACK_TS_PATTERN = /^\d{1,16}\.\d{1,12}$/;
const HAS_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const SLACK_MISSING_FILES_READ_NOTE =
  "[Attachment skipped: grant Slack files:read permission to forward images]";

type SlackRecentContextMessage = {
  readonly author: string;
  readonly ts: string;
  readonly text: string;
  readonly files?: ReadonlyArray<SlackFileMetadata> | undefined;
};

type SlackRecentContext = {
  readonly source: "channel" | "thread";
  readonly messages: ReadonlyArray<SlackRecentContextMessage>;
};

type SlackPersistedContextMessage = {
  readonly author: string;
  readonly ts: string;
  readonly text: string;
};

type SlackPersistedRecentContext = {
  readonly source: "channel" | "thread";
  readonly messages: ReadonlyArray<SlackPersistedContextMessage>;
};

const sanitizeSlackFileName = (raw: string | null | undefined): string => {
  if (raw === null || raw === undefined) return "attachment";
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? " " : raw[i]!;
  }
  const normalized = scrubInlineSecrets(
    cleaned
      .replaceAll(/[/\\[\]<>]/g, " ")
      .replaceAll(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 120)
    .trim();
  return normalized.length > 0 ? normalized : "attachment";
};

const sanitizeSlackTypeHint = (raw: string | null | undefined): string => {
  if (raw === null || raw === undefined) return "non-image";
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9.+/_-]/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : "non-image";
};

const formatSlackDownloadSkipReason = (
  reason: SlackClient.SlackImageDownloadFailureReason,
): string => {
  switch (reason) {
    case "missing_scope":
      return "missing files:read permission";
    case "too_large":
      return "exceeds 10 MiB limit";
    case "unsupported_media_type":
      return "unsupported image type";
    case "invalid_image":
      return "invalid image content";
    case "not_found":
      return "file not found or deleted";
    case "forbidden":
      return "not accessible in this thread";
    case "timeout":
      return "download timed out";
    case "rate_limited":
      return "Slack rate limit";
    case "upstream_error":
      return "download failed";
  }
};

type FetchRecentSlackContextResult =
  | { readonly ok: true; readonly context: SlackRecentContext | null }
  | { readonly ok: false };

interface WorkspaceRow {
  readonly team_id: string;
  readonly team_name: string;
  readonly app_id: string;
  readonly bot_user_id: string;
  readonly enabled: number;
  readonly transport_mode: string;
  readonly installed_by_user_id: string | null;
  readonly reauth_reason: string | null;
  readonly granted_scopes_json: string | null;
  readonly updated_at: string;
}

interface PendingOAuthAttempt {
  readonly attemptId: string;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}

interface RelayConfigSnapshot {
  readonly relayUrl: string;
  readonly relayIssuer: string;
  readonly environmentCredential: string;
  readonly cloudUserId: string;
  readonly cloudMintPublicKey: string;
  readonly managedTunnelConfigured: boolean;
}

type RelaySlackLifecycle =
  | {
      readonly state: "disconnected";
      readonly reason: "none" | "user_disconnected" | "superseded" | "timeout";
    }
  | {
      readonly state: "connecting";
      readonly attemptId: string;
      readonly expiresAt: string;
    }
  | {
      readonly state: "connected";
      readonly teamId: string;
      readonly teamName: string;
      readonly botUserId: string;
      readonly installedByUserId: string | null;
      readonly tunnelReachable: boolean;
    }
  | {
      readonly state: "reauth_required";
      readonly teamId: string;
      readonly teamName: string;
      readonly reason: ProjectHubSlackReauthReason;
    };

export type SlackRelayEventHandleResult =
  | { readonly accepted: true; readonly kind: RelaySlackEventKind }
  | {
      readonly accepted: false;
      readonly status: 400 | 401 | 403 | 503;
      readonly reason: string;
    };

interface SlackUserRow {
  readonly team_id: string;
  readonly user_id: string;
  readonly display_name: string;
  readonly added_by: string;
  readonly added_at: string;
}

interface SlackHubUserRow {
  readonly project_id: string;
  readonly team_id: string;
  readonly user_id: string;
  readonly display_name: string;
  readonly role: string;
  readonly added_by: string;
  readonly added_at: string;
}

type SlackHubSenderAuthorization =
  | {
      readonly scope: "environment_admin";
      readonly role: "admin";
      readonly displayName: string;
    }
  | {
      readonly scope: "hub_collaborator";
      readonly role: ProjectHubSlackHubUserRole;
      readonly displayName: string;
    }
  | {
      readonly scope: "shared_channel_member";
      readonly role: "chat";
      readonly displayName: string;
    }
  | {
      readonly scope: "workspace_member";
      readonly role: "chat";
      readonly displayName: string;
    };

type VerifiedSlackUser =
  | {
      readonly ok: true;
      readonly displayName: string;
      readonly isGuest: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

interface SlackHubRow {
  readonly project_id: string;
  readonly hub_enabled: number;
  readonly slack_enabled: number | null;
  readonly handle: string | null;
  readonly home_channel_id: string | null;
  readonly mirror_outbox_mode: string | null;
  readonly access_policy_mode: string | null;
  readonly include_guests: number | null;
  readonly shared_home_channel: number | null;
  readonly access_user_group_ids_json: string | null;
  readonly alias_subteam_id: string | null;
  readonly persona_name: string | null;
  readonly persona_emoji: string | null;
}

interface BoundThreadRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly thread_ts: string;
  readonly project_id: string;
  readonly last_delivered_ts: string | null;
}

interface PendingLinkCodeState {
  readonly code: string;
  readonly expiresAtMs: number;
  readonly remainingAttempts: number;
}

interface RuntimeConnectionState {
  readonly state: ProjectHubSlackConnectionState;
  readonly numConnections: number;
  readonly disconnectTimestampsMs: ReadonlyArray<number>;
  readonly lastError: string | null;
  readonly lastConnectedAt: string | null;
}

export type SlackInboundHandleResult =
  | { readonly outcome: "ignored_disabled" }
  | { readonly outcome: "ignored_copied_state" }
  | { readonly outcome: "ignored_policy_denied" }
  | { readonly outcome: "ignored_invalid"; readonly reason: string }
  | { readonly outcome: "ignored_unbound_channel_message" }
  | { readonly outcome: "ignored_unauthorized" }
  | { readonly outcome: "ignored_unauthorized_hub" }
  | { readonly outcome: "ignored_side_chatter" }
  | { readonly outcome: "rate_limited" }
  | { readonly outcome: "enrolled_user"; readonly userId: string }
  | { readonly outcome: "link_failed"; readonly reason: string }
  | { readonly outcome: "command_replied"; readonly command: string }
  | { readonly outcome: "hint_replied"; readonly reason: string }
  | { readonly outcome: "deduplicated" }
  | { readonly outcome: "enqueued"; readonly projectId: ProjectId; readonly inboxEventId: string }
  | {
      readonly outcome: "enqueued_many";
      readonly deliveries: ReadonlyArray<{
        readonly projectId: ProjectId;
        readonly inboxEventId: string;
      }>;
    };

export type SlackInteractiveHandleResult =
  | { readonly outcome: "ignored_disabled" }
  | { readonly outcome: "ignored_copied_state" }
  | { readonly outcome: "ignored_policy_denied" }
  | { readonly outcome: "ignored_invalid"; readonly reason: string }
  | { readonly outcome: "ignored_link_button" }
  | { readonly outcome: "ignored_unauthorized" }
  | { readonly outcome: "ignored_hub_disabled" }
  | { readonly outcome: "rejected_unknown_message" }
  | { readonly outcome: "rejected_invalid_handle" }
  | { readonly outcome: "rejected_fenced_review" }
  | { readonly outcome: "rejected_validation"; readonly reason: string }
  | { readonly outcome: "stale_conflict"; readonly projectId: ProjectId; readonly outboxId: string }
  | {
      readonly outcome: "already_dismissed";
      readonly projectId: ProjectId;
      readonly outboxId: string;
    }
  | {
      readonly outcome: "answered";
      readonly projectId: ProjectId;
      readonly outboxId: string;
      readonly optionId: string;
      readonly revision: number;
    };

type SlackInboundEnvelope =
  | { readonly _tag: "events_api"; readonly envelope: SlackEventsApiEnvelope }
  | { readonly _tag: "interactive"; readonly envelope: SlackInteractiveEnvelope };

export type ProjectHubSlackServiceError =
  | ProjectHubValidationError
  | ProjectHubConflictError
  | ProjectHubNotFoundError
  | ProjectHubStorageError;

export class ProjectHubSlackService extends Context.Service<
  ProjectHubSlackService,
  {
    readonly start: () => Effect.Effect<void>;
    readonly getStatus: () => Effect.Effect<ProjectHubSlackStatus, ProjectHubStorageError>;
    readonly getHubStatusSummary: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubSlackStatusSummary | null, ProjectHubStorageError>;
    readonly listDirectory: (
      input?: ProjectHubSlackListDirectoryInput,
    ) => Effect.Effect<ProjectHubSlackDirectory, ProjectHubSlackServiceError>;
    readonly startOAuth: (
      input?: ProjectHubSlackStartOAuthInput,
    ) => Effect.Effect<ProjectHubSlackStartOAuthResult, ProjectHubSlackServiceError>;
    readonly connect: (input: {
      readonly appToken?: string | undefined;
      readonly botToken?: string | undefined;
      readonly enabled?: boolean | undefined;
    }) => Effect.Effect<ProjectHubSlackStatus, ProjectHubSlackServiceError>;
    readonly disconnect: (input?: {
      readonly clearTokens?: boolean | undefined;
    }) => Effect.Effect<ProjectHubSlackStatus, ProjectHubStorageError>;
    readonly createLinkCode: () => Effect.Effect<
      ProjectHubSlackCreateLinkCodeResult,
      ProjectHubSlackServiceError
    >;
    readonly updateUsers: (
      input: ProjectHubSlackUpdateUsersInput,
    ) => Effect.Effect<ProjectHubSlackStatus, ProjectHubSlackServiceError>;
    readonly updateHub: (
      input: ProjectHubSlackUpdateHubInput,
    ) => Effect.Effect<ProjectHubSlackStatus, ProjectHubSlackServiceError>;
    readonly createSlackUserGroup: (
      input: ProjectHubSlackCreateUserGroupInput,
    ) => Effect.Effect<ProjectHubSlackCreateUserGroupResult, ProjectHubSlackServiceError>;
    readonly handleRelayEvent: (input: {
      readonly proofToken: string;
      readonly rawBodyBytes: Uint8Array;
      readonly rawBodyText: string;
    }) => Effect.Effect<SlackRelayEventHandleResult>;
    readonly handleEventsApiEnvelope: (
      envelope: SlackEventsApiEnvelope,
    ) => Effect.Effect<SlackInboundHandleResult>;
    readonly handleInteractiveEnvelope: (
      envelope: SlackInteractiveEnvelope,
    ) => Effect.Effect<SlackInteractiveHandleResult>;
  }
>()("t3/projectHub/slack/ProjectHubSlackService") {}

const threadKey = (teamId: string, channelId: string, threadTs: string): string =>
  `${teamId}:${channelId}:${threadTs}`;

const normalizeMirrorMode = (raw: string | null | undefined): ProjectHubSlackMirrorOutboxMode =>
  raw === "off" || raw === "correlated_only" || raw === "attention" ? raw : "correlated_only";

const normalizeHubUserRole = (raw: string | null | undefined): ProjectHubSlackHubUserRole =>
  raw === "operator" ? "operator" : "chat";

const normalizeAccessPolicyMode = (
  raw: string | null | undefined,
): ProjectHubSlackAccessPolicyMode =>
  raw === "selected" || raw === "shared_channel" || raw === "workspace_members"
    ? raw
    : "owner_only";

const parseStringArrayJson = (raw: string | null | undefined): ReadonlyArray<string> => {
  if (raw === null || raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: Array<string> = [];
    for (const item of parsed) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
};

const buildAccessPolicy = (
  modeRaw: string | null | undefined,
  includeGuestsRaw: number | null | undefined,
  userGroupIdsJson: string | null | undefined,
): ProjectHubSlackAccessPolicy => {
  const mode = normalizeAccessPolicyMode(modeRaw);
  const includeGuests = includeGuestsRaw === 1;
  switch (mode) {
    case "owner_only":
      return { mode: "owner_only" };
    case "selected":
      return {
        mode: "selected",
        userGroupIds: parseStringArrayJson(userGroupIdsJson).filter(isValidSlackSubteamId),
      };
    case "shared_channel":
      return { mode: "shared_channel", includeGuests };
    case "workspace_members":
      return { mode: "workspace_members", includeGuests };
  }
};

const parseGrantedScopesJson = (raw: string | null | undefined): ReadonlyArray<string> | null => {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const seen = new Set<string>();
    const scopes: Array<string> = [];
    for (const item of parsed) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed);
          scopes.push(trimmed);
        }
      }
    }
    return scopes;
  } catch {
    return null;
  }
};

const deriveSlackCapabilities = (
  transportMode: ProjectHubSlackTransportMode,
  grantedScopes: ReadonlyArray<string> | null,
): {
  readonly capabilities: ProjectHubSlackCapabilities;
  readonly needsScopeUpgrade: boolean;
} => {
  if (transportMode === "socket_mode") {
    return {
      capabilities: {
        customPersona: true,
        userGroups: true,
        userGroupsWrite: true,
        channelPicker: true,
      },
      needsScopeUpgrade: false,
    };
  }
  if (grantedScopes === null) {
    return {
      capabilities: {
        customPersona: false,
        userGroups: false,
        userGroupsWrite: false,
        channelPicker: false,
      },
      needsScopeUpgrade: true,
    };
  }
  const scopeSet = new Set(grantedScopes);
  const customPersona = scopeSet.has("chat:write.customize");
  const userGroups = scopeSet.has("usergroups:read");
  const userGroupsWrite = scopeSet.has("usergroups:write");
  const channelPicker = scopeSet.has("channels:read") && scopeSet.has("groups:read");
  const filesRead = scopeSet.has("files:read");
  return {
    capabilities: { customPersona, userGroups, userGroupsWrite, channelPicker },
    needsScopeUpgrade: !(
      customPersona &&
      userGroups &&
      userGroupsWrite &&
      channelPicker &&
      filesRead
    ),
  };
};

const normalizeTransportMode = (raw: string | null | undefined): ProjectHubSlackTransportMode =>
  raw === "relay" ? "relay" : "socket_mode";

const normalizeReauthReason = (raw: string | null | undefined): ProjectHubSlackReauthReason => {
  if (raw === "relay_unlinked") return "relay_unlinked";
  if (raw === "app_uninstalled") return "app_uninstalled";
  return "tokens_revoked";
};

function deriveRelaySlackLifecycle(input: {
  readonly workspace: WorkspaceRow | null;
  readonly pendingAttempt: PendingOAuthAttempt | null;
  readonly relayAvailable: boolean;
  readonly tunnelReachable: boolean;
  readonly nowMs: number;
}): RelaySlackLifecycle {
  if (input.pendingAttempt !== null && input.nowMs < input.pendingAttempt.expiresAtMs) {
    return {
      state: "connecting",
      attemptId: input.pendingAttempt.attemptId,
      expiresAt: isoFromEpochMs(input.pendingAttempt.expiresAtMs),
    };
  }
  const workspace = input.workspace;
  if (workspace !== null && workspace.transport_mode === "relay" && workspace.enabled === 1) {
    const reason =
      workspace.reauth_reason !== null
        ? normalizeReauthReason(workspace.reauth_reason)
        : !input.relayAvailable
          ? ("relay_unlinked" as const)
          : null;
    if (reason !== null) {
      return {
        state: "reauth_required",
        teamId: workspace.team_id,
        teamName: workspace.team_name,
        reason,
      };
    }
    return {
      state: "connected",
      teamId: workspace.team_id,
      teamName: workspace.team_name,
      botUserId: workspace.bot_user_id,
      installedByUserId: workspace.installed_by_user_id,
      tunnelReachable: input.tunnelReachable,
    };
  }
  return { state: "disconnected", reason: "none" };
}

function readTaggedRelayError(error: unknown): {
  readonly tag: string | null;
  readonly reason: string | null;
} {
  if (typeof error === "object" && error !== null) {
    const rec = error as { readonly _tag?: unknown; readonly reason?: unknown };
    return {
      tag: typeof rec._tag === "string" ? rec._tag : null,
      reason: typeof rec.reason === "string" ? rec.reason : null,
    };
  }
  return { tag: null, reason: null };
}

const constantTimeCodeEquals = (expected: string, actual: string): boolean => {
  const maxLen = Math.max(expected.length, actual.length);
  let diff = expected.length ^ actual.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (expected.charCodeAt(i) || 0) ^ (actual.charCodeAt(i) || 0);
  }
  return diff === 0;
};

const pruneWindow = (timestamps: ReadonlyArray<number>, cutoffMs: number): Array<number> =>
  timestamps.filter((ts) => ts >= cutoffMs);

const parseSlackTsParts = (ts: string): readonly [number, number] | null => {
  const dot = ts.indexOf(".");
  const secStr = dot === -1 ? ts : ts.slice(0, dot);
  const fracStr =
    dot === -1
      ? "0"
      : ts
          .slice(dot + 1)
          .padEnd(6, "0")
          .slice(0, 6);
  const sec = Number.parseInt(secStr, 10);
  const frac = Number.parseInt(fracStr, 10);
  return Number.isFinite(sec) && Number.isFinite(frac) ? [sec, frac] : null;
};

const compareSlackTs = (a: string, b: string): number => {
  const pa = parseSlackTsParts(a);
  const pb = parseSlackTsParts(b);
  if (pa !== null && pb !== null) {
    if (pa[0] !== pb[0]) return pa[0] - pb[0];
    if (pa[1] !== pb[1]) return pa[1] - pb[1];
  }
  return a < b ? -1 : a > b ? 1 : 0;
};

const extractHistoryMessageText = (message: SlackClient.SlackHistoryMessage): string => {
  const mainText = message.text.trim();
  if (mainText.length > 0) {
    return unwrapSlackMrkdwn(mainText).trim();
  }
  const parts: Array<string> = [];
  for (const attachment of message.attachments) {
    const attParts: Array<string> = [];
    if (attachment.pretext !== undefined && attachment.pretext.trim().length > 0) {
      attParts.push(attachment.pretext.trim());
    }
    if (attachment.title !== undefined && attachment.title.trim().length > 0) {
      attParts.push(attachment.title.trim());
    }
    if (attachment.text !== undefined && attachment.text.trim().length > 0) {
      attParts.push(attachment.text.trim());
    }
    if (
      attParts.length === 0 &&
      attachment.fallback !== undefined &&
      attachment.fallback.trim().length > 0
    ) {
      attParts.push(attachment.fallback.trim());
    }
    if (attParts.length > 0) {
      parts.push(attParts.join("\n"));
    }
  }
  if (parts.length === 0) return "";
  return unwrapSlackMrkdwn(parts.join("\n")).trim();
};

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const hubServiceOpt = yield* Effect.serviceOption(ProjectHubService.ProjectHubService);
  const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const stateOwnership = yield* StateOwnership.StateOwnership;
  const slackClient = yield* SlackClient.SlackClient;
  const outboundMirror = yield* SlackOutboundMirror.SlackOutboundMirror;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystemOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const signatureOpt = yield* Effect.serviceOption(Signature.Signature);
  const digestOpt = yield* Effect.serviceOption(Digest.Digest);
  const endpointRuntimeOpt = yield* Effect.serviceOption(
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  );
  const connectReachabilityOpt = yield* Effect.serviceOption(
    ConnectReachability.ConnectReachability,
  );
  const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
  const provideRelayHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    Option.isSome(httpClientOpt)
      ? Effect.provideService(effect, HttpClient.HttpClient, httpClientOpt.value)
      : Effect.provide(effect, FetchHttpClient.layer);

  const inboundMutex = Semaphore.makeUnsafe(1);
  const socketControlMutex = Semaphore.makeUnsafe(1);
  const relayStateGenerationRef = yield* Ref.make(0);

  const boundThreads = new Map<string, ProjectId>();
  const enabledSubteamAliases = new Set<string>();
  let hydratedAliasesLifecycleVersion = -1;
  let lastSyncedRoutingJson: string | null = null;
  const recentInboundEvents = new Map<string, number>();
  const recentRelayProofJtis = new Map<string, number>();
  const userNameCache = new Map<
    string,
    { readonly displayName: string; readonly expiresAtMs: number }
  >();
  const verifiedUserCache = new Map<
    string,
    { readonly user: VerifiedSlackUser; readonly expiresAtMs: number }
  >();
  const usergroupMembersCache = new Map<
    string,
    { readonly users: ReadonlySet<string>; readonly expiresAtMs: number }
  >();
  const byoDirectoryCache = new Map<
    string,
    { readonly directory: ProjectHubSlackDirectory; readonly expiresAtMs: number }
  >();
  const operatorRateWindows = new Map<string, Array<number>>();
  const hubNonOwnerRateWindows = new Map<string, Array<number>>();
  const linkRateWindows = new Map<string, Array<number>>();

  const pendingLinkCodeRef = yield* Ref.make<PendingLinkCodeState | null>(null);
  const pendingOAuthAttemptRef = yield* Ref.make<PendingOAuthAttempt | null>(null);
  const routingConflictsRef = yield* Ref.make<ReadonlyArray<ProjectHubSlackRoutingConflict>>([]);
  const socketFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

  const clearWorkspaceCaches = () => {
    userNameCache.clear();
    verifiedUserCache.clear();
    usergroupMembersCache.clear();
    byoDirectoryCache.clear();
    recentInboundEvents.clear();
    hubNonOwnerRateWindows.clear();
    lastSyncedRoutingJson = null;
  };
  const connectionStateRef = yield* Ref.make<RuntimeConnectionState>({
    state: "disconnected",
    numConnections: 0,
    disconnectTimestampsMs: [],
    lastError: null,
    lastConnectedAt: null,
  });

  // Service-owned bounded queues & scope keep ACKed Socket Mode envelopes alive across reconnects
  // while keeping slow Slack HTTP calls (👀 reactions, command replies) off the SQLite commit path.
  const handlerScope = yield* Scope.make();
  const inboundQueue = yield* Queue.bounded<SlackInboundEnvelope, Cause.Done>(
    INBOUND_QUEUE_CAPACITY,
  );
  const reactionQueue = yield* Queue.dropping<
    { readonly teamId: string; readonly channelId: string; readonly ts: string },
    Cause.Done
  >(INBOUND_QUEUE_CAPACITY);
  const statelessReplyQueue = yield* Queue.dropping<
    {
      readonly botToken: SlackClient.SlackApiAuth;
      readonly channel: string;
      readonly threadTs: string;
      readonly text: string;
    },
    Cause.Done
  >(INBOUND_QUEUE_CAPACITY);

  const hasSeenRelayProofJti = (jti: string, nowMs: number): boolean => {
    const cutoff = nowMs - RELAY_JTI_REPLAY_TTL_MS;
    const existing = recentRelayProofJtis.get(jti);
    if (existing !== undefined && existing >= cutoff) {
      return true;
    }
    if (existing !== undefined) {
      recentRelayProofJtis.delete(jti);
    }
    for (const [entryKey, ts] of recentRelayProofJtis) {
      if (ts < cutoff) {
        recentRelayProofJtis.delete(entryKey);
      } else {
        break;
      }
    }
    return false;
  };

  const recordRelayProofJti = (jti: string, nowMs: number): void => {
    while (recentRelayProofJtis.size >= RELAY_JTI_REPLAY_MAX_ENTRIES) {
      const oldestKey = recentRelayProofJtis.keys().next().value;
      if (oldestKey === undefined) break;
      recentRelayProofJtis.delete(oldestKey);
    }
    recentRelayProofJtis.set(jti, nowMs);
  };

  const checkAndRecordInboundDedupe = (key: string, nowMs: number): boolean => {
    const cutoff = nowMs - INBOUND_DEDUPE_TTL_MS;
    const existing = recentInboundEvents.get(key);
    if (existing !== undefined && existing >= cutoff) {
      return true;
    }
    if (existing !== undefined) {
      recentInboundEvents.delete(key);
    }
    for (const [entryKey, ts] of recentInboundEvents) {
      if (ts < cutoff) {
        recentInboundEvents.delete(entryKey);
      } else {
        break;
      }
    }
    while (recentInboundEvents.size >= INBOUND_DEDUPE_MAX_ENTRIES) {
      const oldestKey = recentInboundEvents.keys().next().value;
      if (oldestKey === undefined) break;
      recentInboundEvents.delete(oldestKey);
    }
    recentInboundEvents.set(key, nowMs);
    return false;
  };

  const getPolicyDeniedBy = (): string | null =>
    Option.isSome(managedPolicyOpt)
      ? (ManagedPolicy.deniedBy(managedPolicyOpt.value, "webhookTasks") ?? null)
      : null;

  const canMutateRemoteRelay = (): boolean =>
    stateOwnership.copiedFrom === null && getPolicyDeniedBy() === null;

  const hydrateEnabledSubteamAliases = Effect.fn(
    "ProjectHubSlackService.hydrateEnabledSubteamAliases",
  )(function* () {
    const versionBefore = configService.getLifecycleVersionSync();
    const rows = yield* db.sql<{ readonly alias_subteam_id: string | null }>`
      SELECT h.alias_subteam_id
      FROM hub_slack_hubs h
      INNER JOIN hub_projects p ON p.project_id = h.project_id
      WHERE p.enabled = 1
        AND h.enabled = 1
        AND h.alias_subteam_id IS NOT NULL
    `.pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly alias_subteam_id: string | null }>),
    );
    enabledSubteamAliases.clear();
    for (const row of rows) {
      if (row.alias_subteam_id !== null && isValidSlackSubteamId(row.alias_subteam_id)) {
        enabledSubteamAliases.add(row.alias_subteam_id);
      }
    }
    hydratedAliasesLifecycleVersion = versionBefore;
  });

  const resetWorkspaceScopedHubBindings = (updatedAt: string) =>
    db.sql`
      UPDATE hub_slack_hubs
      SET access_policy_mode = 'owner_only',
          include_guests = 0,
          shared_home_channel = 0,
          access_user_group_ids_json = '[]',
          alias_subteam_id = NULL,
          home_channel_id = NULL,
          updated_at = ${updatedAt}
    `;

  const clearTaskSlackOriginThreads = (keepTeamId?: string) =>
    keepTeamId === undefined
      ? db.sql`
          UPDATE hub_tasks
          SET slack_origin_thread_json = NULL,
              slack_routing_ambiguous = 1
          WHERE slack_origin_thread_json IS NOT NULL
        `
      : db.sql`
          UPDATE hub_tasks
          SET slack_origin_thread_json = NULL,
              slack_routing_ambiguous = 1
          WHERE slack_origin_thread_json IS NOT NULL
            AND COALESCE(json_extract(slack_origin_thread_json, '$.teamId'), '') != ${keepTeamId}
        `;

  const hydrateBoundThreads = Effect.fn("ProjectHubSlackService.hydrateBoundThreads")(function* () {
    const rows = yield* db.sql<BoundThreadRow>`
      SELECT team_id, channel_id, thread_ts, project_id, last_delivered_ts
      FROM hub_slack_threads
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BoundThreadRow>));
    boundThreads.clear();
    for (const row of rows) {
      boundThreads.set(
        threadKey(row.team_id, row.channel_id, row.thread_ts),
        row.project_id as ProjectId,
      );
    }
    yield* hydrateEnabledSubteamAliases();
  });

  yield* hydrateBoundThreads();
  const unregisterBoundThreadListener = yield* outboundMirror.registerBoundThreadListener(
    (binding) => {
      boundThreads.set(
        threadKey(binding.teamId, binding.channelId, binding.threadTs),
        binding.projectId,
      );
    },
  );

  const readSecretString = (name: string) =>
    Option.isNone(secretStoreOpt)
      ? Effect.succeed<string | null>(null)
      : secretStoreOpt.value.get(name).pipe(
          Effect.map(
            Option.match({
              onNone: () => null,
              onSome: (bytes) => {
                const text = new TextDecoder().decode(bytes).trim();
                return text.length > 0 ? text : null;
              },
            }),
          ),
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: `slack.secret.get.${name}`, cause }),
          ),
        );

  const writeSecretString = (name: string, value: string) =>
    Option.isNone(secretStoreOpt)
      ? Effect.fail(
          new ProjectHubStorageError({
            operation: `slack.secret.set.${name}`,
            cause: "ServerSecretStore is unavailable",
          }),
        )
      : secretStoreOpt.value
          .set(name, new TextEncoder().encode(value.trim()))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: `slack.secret.set.${name}`, cause }),
            ),
          );

  const removeSecretString = (name: string) =>
    Option.isNone(secretStoreOpt)
      ? Effect.void
      : secretStoreOpt.value
          .remove(name)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: `slack.secret.remove.${name}`, cause }),
            ),
          );

  const readWorkspaceRow = Effect.fnUntraced(function* () {
    const rows = yield* db.sql<WorkspaceRow>`
      SELECT
        team_id,
        team_name,
        app_id,
        bot_user_id,
        enabled,
        transport_mode,
        installed_by_user_id,
        reauth_reason,
        granted_scopes_json,
        updated_at
      FROM hub_slack_workspace
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "slack.readWorkspace", cause }),
      ),
    );
    return rows[0] ?? null;
  });

  const readSecretStringSafe = (name: string) =>
    readSecretString(name).pipe(Effect.orElseSucceed(() => null));

  const readRelayConfigSnapshot = Effect.fnUntraced(
    function* (): Effect.fn.Return<RelayConfigSnapshot | null> {
      if (Option.isNone(secretStoreOpt)) {
        return null;
      }
      const [
        relayUrl,
        relayIssuer,
        environmentCredential,
        cloudUserId,
        cloudMintPublicKey,
        runtimeConfigRaw,
        revokedRaw,
      ] = yield* Effect.all(
        [
          readSecretStringSafe(RELAY_URL_SECRET),
          readSecretStringSafe(RELAY_ISSUER_SECRET),
          readSecretStringSafe(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
          readSecretStringSafe(CLOUD_LINKED_USER_ID),
          readSecretStringSafe(CLOUD_MINT_PUBLIC_KEY),
          readSecretStringSafe(CLOUD_ENDPOINT_RUNTIME_CONFIG),
          readSecretStringSafe(CLOUD_LINK_REVOKED),
        ],
        { concurrency: 7 },
      );
      if (
        revokedRaw !== null ||
        relayUrl === null ||
        environmentCredential === null ||
        cloudUserId === null ||
        cloudMintPublicKey === null ||
        runtimeConfigRaw === null
      ) {
        return null;
      }
      const decodedRuntime = decodeRuntimeConfig(runtimeConfigRaw);
      if (Option.isNone(decodedRuntime) || decodedRuntime.value.providerKind === "manual") {
        return null;
      }
      return {
        relayUrl,
        relayIssuer: relayIssuer ?? relayUrl,
        environmentCredential,
        cloudUserId,
        cloudMintPublicKey,
        managedTunnelConfigured: true,
      };
    },
  );

  const readTunnelReachable = Effect.fnUntraced(function* (
    relayConfig: RelayConfigSnapshot | null,
  ): Effect.fn.Return<boolean> {
    if (relayConfig === null || !relayConfig.managedTunnelConfigured) {
      return false;
    }
    let connectorPid: number | null = null;
    if (Option.isSome(endpointRuntimeOpt)) {
      const connector = yield* endpointRuntimeOpt.value.inspectConnector.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (connector === null || (connector.readyConnections ?? 0) <= 0) {
        return false;
      }
      connectorPid = connector.pid;
    }
    if (Option.isSome(connectReachabilityOpt)) {
      const latest = yield* connectReachabilityOpt.value
        .latest({
          configured: Option.isSome(endpointRuntimeOpt),
          connectorPid,
        })
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const relevantLatest = Option.filter(
        latest,
        (result) => !(result.status === "unreachable" && result.cause === "not_linked"),
      );
      if (Option.isSome(relevantLatest)) {
        return relevantLatest.value.status === "reachable";
      }
      const checked = yield* connectReachabilityOpt.value.check.pipe(
        Effect.timeoutOption(Duration.millis(RELAY_STATUS_RECONCILE_TIMEOUT_MS)),
        Effect.orElseSucceed(() => Option.none()),
      );
      return Option.isSome(checked) && checked.value.status === "reachable";
    }
    return false;
  });

  const readActiveOutboundAuth = Effect.fnUntraced(function* (
    workspace: WorkspaceRow,
  ): Effect.fn.Return<SlackClient.SlackApiAuth | null> {
    if (workspace.transport_mode === "relay") {
      if (workspace.reauth_reason !== null) {
        return null;
      }
      const relayConfig = yield* readRelayConfigSnapshot();
      if (relayConfig === null) {
        return null;
      }
      return {
        mode: "relay" as const,
        relayBaseUrl: relayConfig.relayUrl,
        environmentCredential: relayConfig.environmentCredential,
      };
    }
    return yield* readSecretStringSafe(SLACK_BOT_TOKEN_SECRET_NAME);
  });

  const markWorkspaceReauthRequired = Effect.fn(
    "ProjectHubSlackService.markWorkspaceReauthRequired",
  )(function* (teamId: string | null, rawReason: string | undefined) {
    const reason = normalizeReauthReason(rawReason);
    const updatedAt = yield* nowIso;
    if (teamId !== null) {
      yield* db.sql`
        UPDATE hub_slack_workspace
        SET reauth_reason = ${reason}, updated_at = ${updatedAt}
        WHERE team_id = ${teamId}
          AND transport_mode = 'relay'
      `.pipe(Effect.ignore);
    } else {
      yield* db.sql`
        UPDATE hub_slack_workspace
        SET reauth_reason = ${reason}, updated_at = ${updatedAt}
        WHERE transport_mode = 'relay'
      `.pipe(Effect.ignore);
    }
    yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
    yield* Ref.update(connectionStateRef, (prev) => ({
      ...prev,
      state: "reauth_required" as const,
      numConnections: 0,
    }));
  });

  const fetchRelayStatus = (relayConfig: RelayConfigSnapshot) =>
    makeRelayEnvironmentClient({
      url: relayConfig.relayUrl,
      environmentCredential: relayConfig.environmentCredential,
    }).pipe(
      provideRelayHttp,
      Effect.flatMap((client) => client.slackServer.getSlackStatus({})),
      Effect.timeout(Duration.millis(RELAY_STATUS_RECONCILE_TIMEOUT_MS)),
      Effect.option,
    );

  const disconnectRelayInstallationBestEffort = Effect.fnUntraced(function* () {
    if (!canMutateRemoteRelay()) return;
    const relayConfig = yield* readRelayConfigSnapshot();
    if (relayConfig === null) return;
    yield* makeRelayEnvironmentClient({
      url: relayConfig.relayUrl,
      environmentCredential: relayConfig.environmentCredential,
    }).pipe(
      provideRelayHttp,
      Effect.flatMap((client) => client.slackServer.disconnectSlackInstallation({})),
      Effect.timeout(Duration.millis(RELAY_CONTROL_TIMEOUT_MS)),
      Effect.ignore,
    );
  });

  const loadRecentBoundThreads = Effect.fnUntraced(function* (
    teamId: string,
    enabledProjectIds: ReadonlySet<string>,
  ): Effect.fn.Return<ReadonlyArray<RelaySlackBoundThread>> {
    if (enabledProjectIds.size === 0) return [];
    const rows = yield* db.sql<{
      readonly channel_id: string;
      readonly thread_ts: string;
      readonly project_id: string;
    }>`
      SELECT channel_id, thread_ts, project_id
      FROM hub_slack_threads
      WHERE team_id = ${teamId}
        AND channel_id NOT LIKE 'D%'
      ORDER BY updated_at DESC
      LIMIT ${MAX_RELAY_SLACK_BOUND_THREADS * 2}
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly channel_id: string;
            readonly thread_ts: string;
            readonly project_id: string;
          }>,
      ),
    );
    const out: Array<RelaySlackBoundThread> = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (out.length >= MAX_RELAY_SLACK_BOUND_THREADS) break;
      if (!enabledProjectIds.has(row.project_id)) continue;
      const channelId = row.channel_id.trim();
      const threadTs = row.thread_ts.trim();
      if (!SLACK_GROUP_CHANNEL_ID_PATTERN.test(channelId) || !SLACK_TS_PATTERN.test(threadTs)) {
        continue;
      }
      const key = `${channelId}:${threadTs}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ channelId, threadTs });
      }
    }
    return out;
  });

  const buildRoutingSyncPayload = (
    hubs: ReadonlyArray<ProjectHubSlackHubConfig>,
    boundThreads?: ReadonlyArray<RelaySlackBoundThread>,
  ) => {
    const homeSeen = new Set<string>();
    const homeChannelIds: Array<string> = [];
    const sharedSeen = new Set<string>();
    const sharedChannelIds: Array<string> = [];
    const subteamSeen = new Set<string>();
    const subteamAliases: Array<RelaySlackSubteamAlias> = [];
    let hasEnabledHubs = false;

    for (const hub of hubs) {
      if (!hub.hubEnabled || !hub.enabled) continue;
      hasEnabledHubs = true;
      if (hub.homeChannelId !== null) {
        if (!homeSeen.has(hub.homeChannelId)) {
          homeSeen.add(hub.homeChannelId);
          homeChannelIds.push(hub.homeChannelId);
        }
        if (hub.sharedHomeChannel === true && !sharedSeen.has(hub.homeChannelId)) {
          sharedSeen.add(hub.homeChannelId);
          sharedChannelIds.push(hub.homeChannelId);
        }
      }
      const subteamId = hub.aliasSubteamId ?? null;
      if (subteamId !== null && !subteamSeen.has(subteamId)) {
        subteamSeen.add(subteamId);
        subteamAliases.push({ subteamId, projectId: hub.projectId });
      }
    }

    return {
      hasEnabledHubs,
      homeChannelIds,
      sharedChannelIds,
      subteamAliases,
      ...(hasEnabledHubs && boundThreads !== undefined && boundThreads.length > 0
        ? { boundThreads }
        : {}),
    };
  };

  const syncRoutingWithRelay = Effect.fnUntraced(function* (
    relayConfig: RelayConfigSnapshot,
    payload: ReturnType<typeof buildRoutingSyncPayload>,
  ) {
    const payloadJson = encodeJson(payload);
    return yield* makeRelayEnvironmentClient({
      url: relayConfig.relayUrl,
      environmentCredential: relayConfig.environmentCredential,
    }).pipe(
      provideRelayHttp,
      Effect.flatMap((client) =>
        client.slackServer.syncSlackRouting({ payload }).pipe(
          Effect.tap((res) => Ref.set(routingConflictsRef, res.conflicts)),
          Effect.tap(() =>
            Effect.sync(() => {
              lastSyncedRoutingJson = payloadJson;
            }),
          ),
          Effect.as({ ok: true as const }),
          Effect.catch((error) => {
            const status =
              typeof error === "object" &&
              error !== null &&
              "response" in error &&
              typeof (error as { readonly response?: { readonly status?: unknown } }).response
                ?.status === "number"
                ? (error as { readonly response: { readonly status: number } }).response.status
                : null;
            if (status === 404) {
              return client.slackServer
                .syncSlackHomeChannels({ payload: { channelIds: payload.homeChannelIds } })
                .pipe(
                  Effect.tap(() => Ref.set(routingConflictsRef, [])),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      lastSyncedRoutingJson = payloadJson;
                    }),
                  ),
                  Effect.as({ ok: true as const }),
                  Effect.catch((fallbackError) =>
                    Effect.succeed({ ok: false as const, error: fallbackError }),
                  ),
                );
            }
            return Effect.succeed({ ok: false as const, error });
          }),
        ),
      ),
      Effect.timeoutOption(Duration.millis(RELAY_CONTROL_TIMEOUT_MS)),
      Effect.map(
        Option.match({
          onNone: () => ({ ok: false as const, error: new Error("timeout") as unknown }),
          onSome: (result) => result,
        }),
      ),
    );
  });

  const syncRoutingBestEffort = Effect.fnUntraced(function* (options?: {
    readonly onlyIfChanged?: boolean | undefined;
  }) {
    if (!canMutateRemoteRelay()) return;
    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    if (
      workspace === null ||
      workspace.enabled !== 1 ||
      workspace.transport_mode !== "relay" ||
      workspace.reauth_reason !== null
    ) {
      return;
    }
    const relayConfig = yield* readRelayConfigSnapshot();
    if (relayConfig === null) return;
    const hubs = yield* loadHubConfigs().pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectHubSlackHubConfig>),
    );
    const enabledProjectIds = new Set(
      hubs.filter((hub) => hub.hubEnabled && hub.enabled).map((hub) => hub.projectId),
    );
    const recentBoundThreads = yield* loadRecentBoundThreads(workspace.team_id, enabledProjectIds);
    const payload = buildRoutingSyncPayload(hubs, recentBoundThreads);
    if (options?.onlyIfChanged === true && encodeJson(payload) === lastSyncedRoutingJson) {
      return;
    }
    const syncResult = yield* syncRoutingWithRelay(relayConfig, payload);
    if (!syncResult.ok) {
      const tagged = readTaggedRelayError(syncResult.error);
      if (tagged.tag === "RelaySlackReauthRequiredError") {
        yield* markWorkspaceReauthRequired(workspace.team_id, tagged.reason ?? undefined);
      } else {
        yield* Effect.logWarning("ProjectHubSlackService best-effort routing sync failed", {
          error: String(syncResult.error),
        });
      }
    }
  });

  const loadProjectTitles = Effect.fnUntraced(function* () {
    const titles = new Map<string, string>();
    if (Option.isSome(projectServiceOpt)) {
      const snapshot = yield* projectServiceOpt.value.snapshot.pipe(
        Effect.orElseSucceed(() => ({
          projects: [] as ReadonlyArray<{ readonly id: string; readonly title: string }>,
        })),
      );
      for (const project of snapshot.projects) {
        titles.set(project.id, project.title);
      }
    }
    return titles;
  });

  const loadHubConfigs = Effect.fnUntraced(function* (teamId: string | null = null) {
    const rows = yield* db.sql<SlackHubRow>`
      SELECT
        p.project_id,
        p.enabled AS hub_enabled,
        s.enabled AS slack_enabled,
        s.handle,
        s.home_channel_id,
        s.mirror_outbox_mode,
        s.access_policy_mode,
        s.include_guests,
        s.shared_home_channel,
        s.access_user_group_ids_json,
        s.alias_subteam_id,
        s.persona_name,
        s.persona_emoji
      FROM hub_projects p
      LEFT JOIN hub_slack_hubs s ON s.project_id = p.project_id
      ORDER BY p.created_at ASC, p.project_id ASC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "slack.listHubs", cause }),
      ),
    );
    const hubUsersByProjectId = new Map<string, Array<ProjectHubSlackHubUser>>();
    if (teamId !== null) {
      const hubUserRows = yield* db.sql<SlackHubUserRow>`
        SELECT project_id, team_id, user_id, display_name, role, added_by, added_at
        FROM hub_slack_hub_users
        WHERE team_id = ${teamId}
        ORDER BY added_at ASC, user_id ASC
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "slack.listHubUsers", cause }),
        ),
      );
      for (const row of hubUserRows) {
        const list = hubUsersByProjectId.get(row.project_id) ?? [];
        list.push({
          userId: row.user_id,
          displayName: row.display_name,
          role: normalizeHubUserRole(row.role),
          addedBy: row.added_by,
          addedAt: row.added_at,
        });
        hubUsersByProjectId.set(row.project_id, list);
      }
    }
    const titles = yield* loadProjectTitles();
    return rows.map((row): ProjectHubSlackHubConfig => ({
      projectId: row.project_id as ProjectId,
      projectTitle: titles.get(row.project_id) ?? row.project_id,
      hubEnabled: row.hub_enabled === 1,
      enabled: row.slack_enabled === 1,
      handle: row.handle,
      homeChannelId: row.home_channel_id,
      mirrorOutboxMode: normalizeMirrorMode(row.mirror_outbox_mode),
      users: hubUsersByProjectId.get(row.project_id) ?? [],
      accessPolicy: buildAccessPolicy(
        row.access_policy_mode,
        row.include_guests,
        row.access_user_group_ids_json,
      ),
      sharedHomeChannel: row.shared_home_channel === 1,
      aliasSubteamId: row.alias_subteam_id,
      personaName: row.persona_name,
      personaEmoji: row.persona_emoji,
    }));
  });

  const toRoutableHub = (hub: ProjectHubSlackHubConfig): SlackRoutableHub => ({
    projectId: hub.projectId,
    projectTitle: hub.projectTitle,
    handle: hub.handle,
    homeChannelId: hub.homeChannelId,
    aliasSubteamId: hub.aliasSubteamId ?? null,
  });

  const verifyNonOwnerSlackUser = Effect.fn("ProjectHubSlackService.verifyNonOwnerSlackUser")(
    function* (
      teamId: string,
      botToken: SlackClient.SlackApiAuth | null,
      userId: string,
    ): Effect.fn.Return<VerifiedSlackUser> {
      if (botToken === null) {
        return { ok: false, reason: "missing_token" };
      }
      const cacheKey = `${teamId}:${userId}`;
      const currentMs = yield* nowEpochMs;
      const cached = verifiedUserCache.get(cacheKey);
      if (cached !== undefined && cached.expiresAtMs > currentMs) {
        verifiedUserCache.delete(cacheKey);
        verifiedUserCache.set(cacheKey, cached);
        return cached.user;
      }
      if (cached !== undefined) {
        verifiedUserCache.delete(cacheKey);
      }
      const fetched = yield* slackClient.usersInfo({ botToken, user: userId }).pipe(
        Effect.timeoutOption(Duration.millis(USER_INFO_LOOKUP_TIMEOUT_MS)),
        Effect.map((opt) =>
          Option.isSome(opt)
            ? ({ ok: true as const, info: opt.value } as const)
            : ({ ok: false as const, reason: "timeout" } as const),
        ),
        Effect.catchTags({
          SlackReauthRequiredError: (error) =>
            markWorkspaceReauthRequired(teamId, error.reason).pipe(
              Effect.as({ ok: false as const, reason: "reauth_required" } as const),
            ),
        }),
        Effect.catch((error) =>
          Effect.logWarning("ProjectHubSlackService users.info verification failed (fail-closed)", {
            userId,
            error: error.message,
          }).pipe(Effect.as({ ok: false as const, reason: "lookup_failed" } as const)),
        ),
      );
      if (!fetched.ok) {
        // Fail closed without caching transient errors.
        return { ok: false, reason: fetched.reason };
      }
      const info = fetched.info;
      let result: VerifiedSlackUser;
      if (info.teamId !== teamId) {
        result = { ok: false, reason: "external_team" };
      } else if (info.deleted === true) {
        result = { ok: false, reason: "deleted" };
      } else if (info.isBot === true || info.isAppUser === true || info.id === "USLACKBOT") {
        result = { ok: false, reason: "bot_or_app" };
      } else if (info.isStranger === true) {
        result = { ok: false, reason: "stranger" };
      } else {
        const displayName = scrubInlineSecrets(info.displayName.trim() || userId);
        result = {
          ok: true,
          displayName,
          isGuest: info.isRestricted === true || info.isUltraRestricted === true,
        };
      }
      if (verifiedUserCache.size >= VERIFIED_USER_CACHE_MAX_ENTRIES) {
        const oldestKey = verifiedUserCache.keys().next().value;
        if (oldestKey !== undefined) {
          verifiedUserCache.delete(oldestKey);
        }
      }
      verifiedUserCache.set(cacheKey, {
        user: result,
        expiresAtMs: currentMs + VERIFIED_USER_CACHE_TTL_MS,
      });
      return result;
    },
  );

  const isUserInSubteam = Effect.fn("ProjectHubSlackService.isUserInSubteam")(function* (
    teamId: string,
    botToken: SlackClient.SlackApiAuth | null,
    usergroupId: string,
    userId: string,
  ): Effect.fn.Return<boolean> {
    if (botToken === null || slackClient.usergroupsUsersList === undefined) {
      return false;
    }
    const cacheKey = `${teamId}:${usergroupId}`;
    const currentMs = yield* nowEpochMs;
    const cached = usergroupMembersCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs > currentMs) {
      usergroupMembersCache.delete(cacheKey);
      usergroupMembersCache.set(cacheKey, cached);
      return cached.users.has(userId);
    }
    if (cached !== undefined) {
      usergroupMembersCache.delete(cacheKey);
    }
    const fetched = yield* slackClient
      .usergroupsUsersList({ botToken, usergroup: usergroupId })
      .pipe(
        Effect.timeoutOption(Duration.millis(USER_INFO_LOOKUP_TIMEOUT_MS)),
        Effect.map((opt) => (Option.isSome(opt) ? opt.value.users : null)),
        Effect.catchTags({
          SlackReauthRequiredError: (error) =>
            markWorkspaceReauthRequired(teamId, error.reason).pipe(Effect.as(null)),
        }),
        Effect.catch((error) =>
          Effect.logWarning(
            "ProjectHubSlackService usergroups.users.list verification failed (fail-closed)",
            {
              usergroupId,
              error: error.message,
            },
          ).pipe(Effect.as(null)),
        ),
      );
    if (fetched === null) {
      // Fail closed without caching transient errors.
      return false;
    }
    const userSet = new Set(fetched);
    if (usergroupMembersCache.size >= USERGROUP_MEMBERS_CACHE_MAX_ENTRIES) {
      const oldestKey = usergroupMembersCache.keys().next().value;
      if (oldestKey !== undefined) {
        usergroupMembersCache.delete(oldestKey);
      }
    }
    usergroupMembersCache.set(cacheKey, {
      users: userSet,
      expiresAtMs: currentMs + USERGROUP_MEMBERS_CACHE_TTL_MS,
    });
    return userSet.has(userId);
  });

  const stopSocketLoop = Effect.fn("ProjectHubSlackService.stopSocketLoop")(function* () {
    const existing = yield* Ref.getAndSet(socketFiberRef, null);
    if (existing !== null) {
      yield* Fiber.interrupt(existing).pipe(Effect.ignore);
    }
    yield* Ref.update(connectionStateRef, (prev) => ({
      ...prev,
      state: "disconnected" as const,
      numConnections: 0,
    }));
  });

  const postStatelessReply = (
    botToken: SlackClient.SlackApiAuth,
    channel: string,
    threadTs: string,
    text: string,
  ) =>
    slackClient
      .chatPostMessage({
        botToken,
        channel,
        threadTs,
        text,
        unfurlLinks: false,
        unfurlMedia: false,
        // Stateless error/hint replies must never confirm or hijack relay_slack_thread_routes.
        confirmThreadRoute: false,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTags({
          SlackReauthRequiredError: (error) => markWorkspaceReauthRequired(null, error.reason),
        }),
        Effect.catch((error) =>
          Effect.logWarning("ProjectHubSlackService failed to post reply", {
            channel,
            error: error.message,
          }),
        ),
      );

  const enqueueStatelessReply = (
    botToken: SlackClient.SlackApiAuth,
    channel: string,
    threadTs: string,
    text: string,
  ): void => {
    Queue.offerUnsafe(statelessReplyQueue, { botToken, channel, threadTs, text });
  };

  const enqueueReactionEyes = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly ts: string;
  }): void => {
    Queue.offerUnsafe(reactionQueue, input);
  };

  const resolveSlackUserName = Effect.fn("ProjectHubSlackService.resolveSlackUserName")(function* (
    teamId: string,
    botToken: SlackClient.SlackApiAuth,
    userId: string,
  ) {
    const cacheKey = `${teamId}:${userId}`;
    const currentMs = yield* nowEpochMs;
    const cached = userNameCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs > currentMs) {
      userNameCache.delete(cacheKey);
      userNameCache.set(cacheKey, cached);
      return cached.displayName;
    }
    if (cached !== undefined) {
      userNameCache.delete(cacheKey);
    }
    const fetched = yield* slackClient.usersInfo({ botToken, user: userId }).pipe(
      Effect.map((info) => info.displayName.trim()),
      Effect.catchTags({
        SlackReauthRequiredError: (error) =>
          markWorkspaceReauthRequired(teamId, error.reason).pipe(Effect.as("")),
      }),
      Effect.catch((error) =>
        Effect.logWarning("ProjectHubSlackService failed to fetch Slack user info", {
          userId,
          error: error.message,
        }).pipe(Effect.as("")),
      ),
    );
    if (fetched.length === 0) {
      return `<@${userId}>`;
    }
    const safeName = scrubInlineSecrets(fetched);
    if (userNameCache.size >= USER_NAME_CACHE_MAX_ENTRIES) {
      const oldestKey = userNameCache.keys().next().value;
      if (oldestKey !== undefined) {
        userNameCache.delete(oldestKey);
      }
    }
    userNameCache.set(cacheKey, {
      displayName: safeName,
      expiresAtMs: currentMs + USER_NAME_CACHE_TTL_MS,
    });
    return safeName;
  });

  const fetchRecentSlackContext = Effect.fn("ProjectHubSlackService.fetchRecentSlackContext")(
    function* (input: {
      readonly botToken: SlackClient.SlackApiAuth;
      readonly teamId: string;
      readonly channelId: string;
      readonly ts: string;
      readonly threadTs: string;
      readonly source: "channel" | "thread";
      readonly oldest?: string | undefined;
    }): Effect.fn.Return<FetchRecentSlackContextResult> {
      const fetchEffect = Effect.gen(function* () {
        let rawMessages: ReadonlyArray<SlackClient.SlackHistoryMessage>;
        if (input.source === "channel") {
          const res = yield* slackClient.conversationsHistory({
            botToken: input.botToken,
            channel: input.channelId,
            latest: input.ts,
            limit: CHANNEL_CONTEXT_LIMIT,
          });
          rawMessages = res.messages;
        } else {
          const seenByTs = new Map<string, SlackClient.SlackHistoryMessage>();
          const seenCursors = new Set<string>();
          let cursor: string | undefined = undefined;
          for (let page = 0; page < MAX_THREAD_REPLIES_PAGES; page += 1) {
            const pageResult: SlackClient.SlackConversationsHistoryResult =
              yield* slackClient.conversationsReplies({
                botToken: input.botToken,
                channel: input.channelId,
                ts: input.threadTs,
                latest: input.ts,
                ...(input.oldest !== undefined ? { oldest: input.oldest } : {}),
                limit: THREAD_REPLIES_PAGE_LIMIT,
                ...(cursor !== undefined ? { cursor } : {}),
              });
            for (const msg of pageResult.messages) {
              if (!seenByTs.has(msg.ts)) {
                seenByTs.set(msg.ts, msg);
              }
            }
            const nextCursor = pageResult.nextCursor?.trim() ?? "";
            if (nextCursor.length === 0 || seenCursors.has(nextCursor)) {
              break;
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }
          rawMessages = Array.from(seenByTs.values());
        }

        // Never filter thread context by invoke permission: only enforce same-team boundary
        // and (ts < input.ts, and ts > input.oldest when catching up intervening replies).
        const filtered = rawMessages
          .filter((msg) => {
            if (msg.ts === input.ts || compareSlackTs(msg.ts, input.ts) >= 0) return false;
            if (input.oldest !== undefined && compareSlackTs(msg.ts, input.oldest) <= 0) {
              return false;
            }
            if (msg.team !== null && msg.team !== input.teamId) return false;
            if (msg.userTeam !== null && msg.userTeam !== input.teamId) return false;
            if (msg.sourceTeam !== null && msg.sourceTeam !== input.teamId) return false;
            return true;
          })
          .toSorted((a, b) => compareSlackTs(a.ts, b.ts));

        const extractedAll = filtered
          .map((msg) => ({ msg, text: extractHistoryMessageText(msg) }))
          .filter(
            (entry) =>
              entry.text.length > 0 ||
              (input.source === "thread" &&
                entry.msg.files !== undefined &&
                entry.msg.files.length > 0),
          );
        if (extractedAll.length === 0) {
          return { ok: true as const, context: null };
        }

        let extracted = extractedAll;
        if (input.source === "thread" && extractedAll.length > THREAD_CONTEXT_LIMIT) {
          const parentIdx = extractedAll.findIndex((entry) => entry.msg.ts === input.threadTs);
          if (parentIdx !== -1) {
            const parentEntry = extractedAll[parentIdx]!;
            const replies = extractedAll.filter((_, idx) => idx !== parentIdx);
            extracted = [parentEntry, ...replies.slice(-(THREAD_CONTEXT_LIMIT - 1))];
          } else {
            extracted = extractedAll.slice(-THREAD_CONTEXT_LIMIT);
          }
        }

        const uniqueUserIds = Array.from(
          new Set(
            extracted
              .map((entry) => entry.msg.user)
              .filter((userId): userId is string => userId !== null),
          ),
        );
        const resolvedUsers = new Map<string, string>();
        yield* Effect.forEach(
          uniqueUserIds,
          (userId) =>
            resolveSlackUserName(input.teamId, input.botToken, userId).pipe(
              Effect.tap((displayName) =>
                Effect.sync(() => {
                  resolvedUsers.set(userId, displayName);
                }),
              ),
            ),
          { concurrency: 5, discard: true },
        );

        const messages: Array<SlackRecentContextMessage> = extracted.map(({ msg, text }) => {
          const author =
            msg.user !== null
              ? (resolvedUsers.get(msg.user) ?? `<@${msg.user}>`)
              : msg.username !== null
                ? scrubInlineSecrets(msg.username.trim())
                : msg.botId !== null
                  ? `bot:${msg.botId}`
                  : "unknown";
          const files =
            input.source === "thread" && msg.files !== undefined && msg.files.length > 0
              ? msg.files
              : undefined;
          return {
            author,
            ts: msg.ts,
            text,
            ...(files !== undefined ? { files } : {}),
          };
        });

        return {
          ok: true as const,
          context: messages.length > 0 ? { source: input.source, messages } : null,
        };
      }).pipe(
        Effect.catchTags({
          SlackReauthRequiredError: (error) =>
            markWorkspaceReauthRequired(input.teamId, error.reason).pipe(
              Effect.as({ ok: false as const }),
            ),
        }),
        Effect.catch((error) =>
          Effect.logWarning("ProjectHubSlackService failed to fetch recent Slack context", {
            channelId: input.channelId,
            source: input.source,
            error: error.message,
          }).pipe(Effect.as({ ok: false as const })),
        ),
      );

      const timeoutMs =
        input.source === "thread"
          ? THREAD_CONTEXT_FETCH_TIMEOUT_MS
          : CHANNEL_CONTEXT_FETCH_TIMEOUT_MS;
      const timed = yield* fetchEffect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      if (Option.isNone(timed)) {
        yield* Effect.logWarning("ProjectHubSlackService timed out fetching recent Slack context", {
          channelId: input.channelId,
          source: input.source,
          timeoutMs,
        });
        return { ok: false };
      }
      return timed.value;
    },
  );

  const cleanupPersistedAttachments = (paths: ReadonlyArray<string>): Effect.Effect<void> => {
    if (paths.length === 0 || Option.isNone(fileSystemOpt)) {
      return Effect.void;
    }
    const fs = fileSystemOpt.value;
    return Effect.forEach(
      paths,
      (filePath) => fs.remove(filePath, { force: true }).pipe(Effect.ignore),
      { discard: true },
    );
  };

  const processInboundSlackFiles = Effect.fn("ProjectHubSlackService.processInboundSlackFiles")(
    function* (input: {
      readonly workspace: WorkspaceRow;
      readonly botToken: SlackClient.SlackApiAuth | null;
      readonly projectId: ProjectId;
      readonly event: ValidatedSlackInboundEvent;
      readonly recentContext: SlackRecentContext | null;
    }): Effect.fn.Return<{
      readonly attachments: ReadonlyArray<ChatImageAttachment>;
      readonly persistedPaths: ReadonlyArray<string>;
      readonly triggerAttachedNames: ReadonlyArray<string>;
      readonly triggerNotes: ReadonlyArray<string>;
      readonly recentContext: SlackPersistedRecentContext | null;
    }> {
      type IndexedFileRef = {
        readonly origin: "trigger" | "thread_context";
        readonly messageTs: string;
        readonly file: SlackFileMetadata;
      };

      const rawRefs: Array<IndexedFileRef> = [];
      const seenFileIds = new Set<string>();
      const pushRef = (ref: IndexedFileRef) => {
        if (ref.file.id.length > 0) {
          if (seenFileIds.has(ref.file.id)) return;
          seenFileIds.add(ref.file.id);
        }
        rawRefs.push(ref);
      };

      // Priority order: triggering message files first, then newest earlier thread files.
      for (const file of input.event.files) {
        pushRef({ origin: "trigger", messageTs: input.event.ts, file });
      }
      if (input.recentContext !== null && input.recentContext.source === "thread") {
        for (let idx = input.recentContext.messages.length - 1; idx >= 0; idx -= 1) {
          const msg = input.recentContext.messages[idx]!;
          if (msg.files === undefined) continue;
          for (const file of msg.files) {
            pushRef({ origin: "thread_context", messageTs: msg.ts, file });
          }
        }
      }

      const buildPersistedContext = (
        notesByTs: ReadonlyMap<string, ReadonlyArray<string>>,
      ): SlackPersistedRecentContext | null => {
        if (input.recentContext === null) return null;
        const messages: Array<SlackPersistedContextMessage> = [];
        for (const msg of input.recentContext.messages) {
          const notes = notesByTs.get(msg.ts) ?? [];
          const combinedText = [msg.text, ...notes].filter((part) => part.length > 0).join("\n");
          if (combinedText.length > 0) {
            messages.push({ author: msg.author, ts: msg.ts, text: combinedText });
          }
        }
        return messages.length > 0 ? { source: input.recentContext.source, messages } : null;
      };

      if (rawRefs.length === 0) {
        return {
          attachments: [],
          persistedPaths: [],
          triggerAttachedNames: [],
          triggerNotes: [],
          recentContext: buildPersistedContext(new Map()),
        };
      }

      const triggerNotes: Array<string> = [];
      const contextNotesByTs = new Map<string, Array<string>>();
      const addOriginNote = (
        origin: "trigger" | "thread_context",
        messageTs: string,
        note: string,
      ) => {
        if (origin === "trigger") {
          triggerNotes.push(note);
        } else {
          const existing = contextNotesByTs.get(messageTs) ?? [];
          existing.push(note);
          contextNotesByTs.set(messageTs, existing);
        }
      };

      type ImageCandidate = {
        readonly origin: "trigger" | "thread_context";
        readonly messageTs: string;
        readonly file: SlackFileMetadata;
        readonly safeName: string;
      };

      const candidates: Array<ImageCandidate> = [];
      for (const ref of rawRefs) {
        const safeName = sanitizeSlackFileName(ref.file.name);
        const rawMime = ref.file.mimetype ?? "";
        if (
          isSvgAttachment({ name: ref.file.name, mimeType: rawMime }) ||
          ref.file.filetype?.toLowerCase() === "svg"
        ) {
          addOriginNote(
            ref.origin,
            ref.messageTs,
            `[Attachment skipped: ${safeName} (SVG images are not supported)]`,
          );
          continue;
        }
        const detectedMime =
          imageMimeType({ name: ref.file.name, mimeType: rawMime }) ??
          (rawMime.length === 0 && ref.file.filetype !== null
            ? imageMimeType({ name: `file.${ref.file.filetype}`, mimeType: "" })
            : null);
        if (detectedMime === null) {
          const typeHint =
            rawMime.length > 0
              ? sanitizeSlackTypeHint(rawMime.split(";", 1)[0])
              : ref.file.filetype !== null
                ? sanitizeSlackTypeHint(ref.file.filetype)
                : "non-image";
          addOriginNote(
            ref.origin,
            ref.messageTs,
            `[Attachment skipped: ${safeName} (unsupported file type: ${typeHint})]`,
          );
          continue;
        }
        if (ref.file.size !== null && ref.file.size > RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES) {
          addOriginNote(
            ref.origin,
            ref.messageTs,
            `[Attachment skipped: ${safeName} (exceeds 10 MiB limit)]`,
          );
          continue;
        }
        if (ref.file.size === 0) {
          addOriginNote(
            ref.origin,
            ref.messageTs,
            `[Attachment skipped: ${safeName} (empty file)]`,
          );
          continue;
        }
        if (!SLACK_FILE_ID_PATTERN.test(ref.file.id)) {
          addOriginNote(
            ref.origin,
            ref.messageTs,
            `[Attachment skipped: ${safeName} (invalid file reference)]`,
          );
          continue;
        }
        if (candidates.length >= MAX_SLACK_INBOUND_IMAGES) {
          addOriginNote(
            ref.origin,
            ref.messageTs,
            `[Attachment skipped: ${safeName} (max ${MAX_SLACK_INBOUND_IMAGES} images per message)]`,
          );
          continue;
        }
        candidates.push({
          origin: ref.origin,
          messageTs: ref.messageTs,
          file: ref.file,
          safeName,
        });
      }

      if (candidates.length === 0) {
        return {
          attachments: [],
          persistedPaths: [],
          triggerAttachedNames: [],
          triggerNotes,
          recentContext: buildPersistedContext(contextNotesByTs),
        };
      }

      const grantedScopes = parseGrantedScopesJson(input.workspace.granted_scopes_json);
      if (
        input.workspace.transport_mode === "relay" &&
        (grantedScopes === null || !grantedScopes.includes("files:read"))
      ) {
        triggerNotes.push(SLACK_MISSING_FILES_READ_NOTE);
        for (const candidate of candidates) {
          if (candidate.origin === "thread_context") {
            addOriginNote(
              "thread_context",
              candidate.messageTs,
              `[Attachment skipped: ${candidate.safeName} (grant Slack files:read permission)]`,
            );
          }
        }
        return {
          attachments: [],
          persistedPaths: [],
          triggerAttachedNames: [],
          triggerNotes,
          recentContext: buildPersistedContext(contextNotesByTs),
        };
      }

      if (
        input.botToken === null ||
        slackClient.downloadSlackImage === undefined ||
        Option.isNone(serverConfigOpt) ||
        Option.isNone(fileSystemOpt)
      ) {
        for (const candidate of candidates) {
          addOriginNote(
            candidate.origin,
            candidate.messageTs,
            `[Attachment skipped: ${candidate.safeName} (image download unavailable)]`,
          );
        }
        return {
          attachments: [],
          persistedPaths: [],
          triggerAttachedNames: [],
          triggerNotes,
          recentContext: buildPersistedContext(contextNotesByTs),
        };
      }

      const botToken = input.botToken;
      const downloadSlackImage = slackClient.downloadSlackImage;
      const attachmentsDir = serverConfigOpt.value.attachmentsDir;
      const fileSystem = fileSystemOpt.value;
      const projectConfig = yield* configService
        .get(input.projectId)
        .pipe(Effect.orElseSucceed(() => null));
      const threadSegment = projectConfig?.coordinatorThreadId ?? `slack-${input.projectId}`;
      const startedAtMs = yield* nowEpochMs;
      const budgetDeadlineMs = startedAtMs + SLACK_IMAGE_TOTAL_BUDGET_MS;

      let missingScopeSeen = false;
      let reauthRequiredSeen = false;
      const persistedPaths: Array<string> = [];

      type CandidateOutcome =
        | {
            readonly kind: "attached";
            readonly candidate: ImageCandidate;
            readonly attachment: ChatImageAttachment;
            readonly persistedPath: string;
          }
        | { readonly kind: "missing_scope"; readonly candidate: ImageCandidate }
        | { readonly kind: "reauth_required"; readonly candidate: ImageCandidate }
        | { readonly kind: "skipped"; readonly candidate: ImageCandidate; readonly reason: string };

      const outcomes = yield* Effect.forEach(
        candidates,
        (candidate): Effect.Effect<CandidateOutcome> =>
          Effect.gen(function* () {
            if (missingScopeSeen) {
              return { kind: "missing_scope" as const, candidate };
            }
            if (reauthRequiredSeen) {
              return { kind: "reauth_required" as const, candidate };
            }
            const remainingMs = budgetDeadlineMs - (yield* nowEpochMs);
            if (remainingMs <= 0) {
              return { kind: "skipped" as const, candidate, reason: "download timed out" };
            }

            const downloadAttempt = yield* downloadSlackImage({
              botToken,
              fileId: candidate.file.id,
              channelId: input.event.channelId,
              // Relay requires threadTs on all non-DM channels (C.../G...) and checks file.ims on DMs when omitted.
              ...(input.event.isDm ? {} : { threadTs: input.event.threadTs }),
              teamId: input.workspace.team_id,
              declaredMimeType: candidate.file.mimetype,
              declaredSizeBytes: candidate.file.size,
            }).pipe(
              Effect.map((res) => ({ status: "done" as const, res })),
              Effect.catchTags({
                SlackReauthRequiredError: (error) =>
                  markWorkspaceReauthRequired(input.workspace.team_id, error.reason).pipe(
                    Effect.as({ status: "reauth" as const }),
                  ),
              }),
              Effect.timeoutOption(Duration.millis(remainingMs)),
            );

            if (Option.isNone(downloadAttempt)) {
              return { kind: "skipped" as const, candidate, reason: "download timed out" };
            }
            if (downloadAttempt.value.status === "reauth") {
              reauthRequiredSeen = true;
              return { kind: "reauth_required" as const, candidate };
            }
            const res = downloadAttempt.value.res;
            if (!res.ok) {
              if (res.reason === "missing_scope") {
                missingScopeSeen = true;
                return { kind: "missing_scope" as const, candidate };
              }
              return {
                kind: "skipped" as const,
                candidate,
                reason: formatSlackDownloadSkipReason(res.reason),
              };
            }

            const rawAttachmentId = createAttachmentId(threadSegment);
            if (rawAttachmentId === null) {
              return { kind: "skipped" as const, candidate, reason: "failed to store image" };
            }
            const attachment: ChatImageAttachment = {
              type: "image",
              id: ChatAttachmentId.make(rawAttachmentId),
              name: candidate.safeName,
              mimeType: res.image.mimeType,
              sizeBytes: res.image.bytes.byteLength,
            };
            const targetPath = resolveAttachmentPath({ attachmentsDir, attachment });
            if (targetPath === null) {
              return { kind: "skipped" as const, candidate, reason: "failed to store image" };
            }

            const persisted = yield* fileSystem
              .makeDirectory(attachmentsDir, { recursive: true })
              .pipe(
                Effect.andThen(fileSystem.writeFile(targetPath, res.image.bytes)),
                Effect.as(true),
                Effect.catch((error) =>
                  fileSystem.remove(targetPath, { force: true }).pipe(
                    Effect.ignore,
                    Effect.andThen(
                      Effect.logWarning("ProjectHubSlackService failed to persist Slack image", {
                        projectId: input.projectId,
                        fileId: candidate.file.id,
                        error: String(error),
                      }),
                    ),
                    Effect.as(false),
                  ),
                ),
              );
            if (!persisted) {
              return { kind: "skipped" as const, candidate, reason: "failed to store image" };
            }
            persistedPaths.push(targetPath);
            return {
              kind: "attached" as const,
              candidate,
              attachment,
              persistedPath: targetPath,
            };
          }),
        { concurrency: SLACK_IMAGE_DOWNLOAD_CONCURRENCY },
      ).pipe(Effect.onInterrupt(() => cleanupPersistedAttachments(persistedPaths)));

      const attachments: Array<ChatImageAttachment> = [];
      const triggerAttachedNames: Array<string> = [];
      let addedMissingScopeTriggerNote = false;
      let addedReauthTriggerNote = false;

      for (const outcome of outcomes) {
        if (outcome.kind === "attached") {
          attachments.push(outcome.attachment);
          if (outcome.candidate.origin === "trigger") {
            triggerAttachedNames.push(outcome.candidate.safeName);
          } else {
            addOriginNote(
              "thread_context",
              outcome.candidate.messageTs,
              `[Attached image: ${outcome.candidate.safeName}]`,
            );
          }
        } else if (outcome.kind === "missing_scope") {
          if (!addedMissingScopeTriggerNote) {
            addedMissingScopeTriggerNote = true;
            triggerNotes.push(SLACK_MISSING_FILES_READ_NOTE);
          }
          if (outcome.candidate.origin === "thread_context") {
            addOriginNote(
              "thread_context",
              outcome.candidate.messageTs,
              `[Attachment skipped: ${outcome.candidate.safeName} (grant Slack files:read permission)]`,
            );
          }
        } else if (outcome.kind === "reauth_required") {
          if (!addedReauthTriggerNote) {
            addedReauthTriggerNote = true;
            triggerNotes.push("[Attachment skipped: Slack reauthorization required]");
          }
          if (outcome.candidate.origin === "thread_context") {
            addOriginNote(
              "thread_context",
              outcome.candidate.messageTs,
              `[Attachment skipped: ${outcome.candidate.safeName} (Slack reauthorization required)]`,
            );
          }
        } else {
          addOriginNote(
            outcome.candidate.origin,
            outcome.candidate.messageTs,
            `[Attachment skipped: ${outcome.candidate.safeName} (${outcome.reason})]`,
          );
        }
      }

      return {
        attachments,
        persistedPaths,
        triggerAttachedNames,
        triggerNotes,
        recentContext: buildPersistedContext(contextNotesByTs),
      };
    },
  );

  const formatHubLabel = (hub: SlackRoutableHub): string => {
    const tag = getEffectiveSlackHubTag(hub);
    if (tag === null) {
      return `${hub.projectTitle} (set a custom handle in Settings)`;
    }
    return hub.projectTitle.trim().toLowerCase() === tag
      ? `\`${tag}\``
      : `\`${tag}\` (${hub.projectTitle})`;
  };

  const formatEnabledHubsList = (hubs: ReadonlyArray<SlackRoutableHub>): string => {
    if (hubs.length === 0) {
      return "No Project Hubs are currently enabled for Slack. Enable a Hub in B3 Settings → Project Hub → Slack.";
    }
    const tagCounts = new Map<string, number>();
    const titleCounts = new Map<string, number>();
    for (const hub of hubs) {
      const tag = getEffectiveSlackHubTag(hub);
      if (tag !== null) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
      const titleKey = hub.projectTitle.trim().toLowerCase();
      titleCounts.set(titleKey, (titleCounts.get(titleKey) ?? 0) + 1);
    }
    return hubs
      .map((hub) => {
        const tag = getEffectiveSlackHubTag(hub);
        const titleKey = hub.projectTitle.trim().toLowerCase();
        const isColliding =
          (tag !== null && (tagCounts.get(tag) ?? 0) > 1) || (titleCounts.get(titleKey) ?? 0) > 1;
        const idSuffix = isColliding ? ` [\`${hub.projectId}\`]` : "";
        const homeLabel = hub.homeChannelId ? ` (home: <#${hub.homeChannelId}>)` : "";
        return `• ${formatHubLabel(hub)}${idSuffix}${homeLabel}`;
      })
      .join("\n");
  };

  const handleEventsApiEnvelopeInternal = Effect.fn(
    "ProjectHubSlackService.handleEventsApiEnvelope",
  )(function* (envelope: SlackEventsApiEnvelope): Effect.fn.Return<SlackInboundHandleResult> {
    if (stateOwnership.copiedFrom !== null) {
      return { outcome: "ignored_copied_state" };
    }
    if (getPolicyDeniedBy() !== null) {
      return { outcome: "ignored_policy_denied" };
    }
    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    if (
      workspace === null ||
      workspace.enabled !== 1 ||
      (workspace.transport_mode === "relay" && workspace.reauth_reason !== null)
    ) {
      return { outcome: "ignored_disabled" };
    }

    const validation = validateInboundSlackEvent(envelope, {
      teamId: workspace.team_id,
      appId: workspace.app_id,
      botUserId: workspace.bot_user_id,
    });
    if (!validation.ok) {
      return { outcome: "ignored_invalid", reason: validation.reason };
    }
    const event = validation.event;

    // Strict Option C ingress filter: any non-mention channel message outside a bound thread is
    // discarded immediately in memory with zero SQLite queries and zero content logging, unless
    // it explicitly tags an enabled Hub's Slack User Group alias (`<!subteam^S...>`).
    const tKey = threadKey(event.teamId, event.channelId, event.threadTs);
    const cachedBoundProjectId = boundThreads.get(tKey) ?? null;
    const mentionedSubteamIds = extractSubteamIds(event.rawText);
    if (
      mentionedSubteamIds.length > 0 &&
      configService.getLifecycleVersionSync() !== hydratedAliasesLifecycleVersion
    ) {
      yield* hydrateEnabledSubteamAliases();
    }
    const hasMatchingSubteamAlias = mentionedSubteamIds.some((id) => enabledSubteamAliases.has(id));
    if (
      event.eventType === "message" &&
      !event.isDm &&
      cachedBoundProjectId === null &&
      !hasMatchingSubteamAlias
    ) {
      return { outcome: "ignored_unbound_channel_message" };
    }

    const botToken = yield* readActiveOutboundAuth(workspace);

    const userRows = yield* db.sql<SlackUserRow>`
      SELECT team_id, user_id, display_name, added_by, added_at
      FROM hub_slack_users
      WHERE team_id = ${event.teamId}
        AND user_id = ${event.userId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackUserRow>));
    const envAdminUser = userRows[0];

    const dmLinkCode =
      event.isDm && envAdminUser === undefined
        ? parseLinkCommand(event.rawText, workspace.bot_user_id)
        : null;
    if (dmLinkCode !== null) {
      const nowMs = yield* nowEpochMs;
      const recentAttempts = pruneWindow(
        linkRateWindows.get(event.userId) ?? [],
        nowMs - ONE_MINUTE_MS,
      );
      if (recentAttempts.length >= LINK_ATTEMPTS_PER_USER_PER_MINUTE) {
        linkRateWindows.set(event.userId, recentAttempts);
        return { outcome: "link_failed", reason: "rate_limited" };
      }
      recentAttempts.push(nowMs);
      linkRateWindows.set(event.userId, recentAttempts);

      const pending = yield* Ref.get(pendingLinkCodeRef);
      if (pending === null || nowMs > pending.expiresAtMs || pending.remainingAttempts <= 0) {
        yield* Ref.set(pendingLinkCodeRef, null);
        if (botToken !== null) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "That link code is invalid or expired. Generate a new code in B3 Settings → Project Hub → Slack.",
          );
        }
        return { outcome: "link_failed", reason: "expired_or_missing" };
      }
      if (!constantTimeCodeEquals(pending.code, dmLinkCode)) {
        const nextRemaining = Math.max(0, pending.remainingAttempts - 1);
        yield* Ref.set(
          pendingLinkCodeRef,
          nextRemaining > 0 ? { ...pending, remainingAttempts: nextRemaining } : null,
        );
        if (botToken !== null) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            nextRemaining > 0
              ? "Invalid link code. Double-check the code in B3 Settings → Project Hub → Slack."
              : "Too many failed attempts. Generate a new link code in B3 Settings → Project Hub → Slack.",
          );
        }
        return { outcome: "link_failed", reason: "mismatch" };
      }

      const addedAt = yield* nowIso;
      yield* db.sql`
        INSERT INTO hub_slack_users (team_id, user_id, display_name, added_by, added_at)
        VALUES (${event.teamId}, ${event.userId}, ${event.userId}, 'dm_link_code', ${addedAt})
        ON CONFLICT(team_id, user_id) DO NOTHING
      `.pipe(Effect.ignore);
      yield* Ref.set(pendingLinkCodeRef, null);
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Authorized. You can now message enabled B3 Project Hubs from Slack by project name or custom handle. Send `hubs` to see available Hubs or `help` for commands.",
        );
      }
      return { outcome: "enrolled_user", userId: event.userId };
    }

    const allHubConfigs = yield* loadHubConfigs(event.teamId).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectHubSlackHubConfig>),
    );
    const enabledHubConfigs = allHubConfigs.filter((hub) => hub.hubEnabled && hub.enabled);
    const allEnabledRoutableHubs: ReadonlyArray<SlackRoutableHub> =
      enabledHubConfigs.map(toRoutableHub);

    const boundThreadRow = yield* db.sql<{
      readonly project_id: string;
      readonly last_delivered_ts: string | null;
    }>`
      SELECT project_id, last_delivered_ts FROM hub_slack_threads
      WHERE team_id = ${event.teamId}
        AND channel_id = ${event.channelId}
        AND thread_ts = ${event.threadTs}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.orElseSucceed(() => null),
    );
    const boundProjectId: ProjectId | null =
      (boundThreadRow?.project_id as ProjectId | undefined) ?? cachedBoundProjectId;
    const boundLastDeliveredTs: string | null = boundThreadRow?.last_delivered_ts ?? null;
    if (boundProjectId !== null) {
      boundThreads.set(tKey, boundProjectId);
    }

    // Resolve any explicit Hub target against ALL enabled Hubs before per-sender authorization
    // so targeting an unauthorized Hub never silently falls back to a different authorized Hub.
    const explicitTarget = resolveExplicitSlackHubTarget({
      rawText: event.rawText,
      botUserId: workspace.bot_user_id,
      channelId: event.channelId,
      boundProjectId,
      enabledHubs: allEnabledRoutableHubs,
    });

    const isEnvironmentAdmin = envAdminUser !== undefined;
    const authorizationByProjectId = new Map<ProjectId, SlackHubSenderAuthorization>();
    let hasAnyExplicitHubRow = false;

    if (isEnvironmentAdmin) {
      const adminAuth: SlackHubSenderAuthorization = {
        scope: "environment_admin",
        role: "admin",
        displayName: envAdminUser.display_name,
      };
      for (const hub of enabledHubConfigs) {
        authorizationByProjectId.set(hub.projectId, adminAuth);
      }
    } else {
      const explicitHubUserRows = yield* db.sql<SlackHubUserRow>`
        SELECT project_id, team_id, user_id, display_name, role, added_by, added_at
        FROM hub_slack_hub_users
        WHERE team_id = ${event.teamId}
          AND user_id = ${event.userId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackHubUserRow>));
      hasAnyExplicitHubRow = explicitHubUserRows.length > 0;
      const explicitByProject = new Map<ProjectId, SlackHubUserRow>();
      for (const row of explicitHubUserRows) {
        explicitByProject.set(row.project_id as ProjectId, row);
      }

      // Every non-owner (including explicit collaborators) must pass cached users.info verification
      // (fail-closed on same-team, non-deleted, non-bot, non-app, non-stranger).
      let verifiedUserPromise: VerifiedSlackUser | null = null;
      const getVerifiedUser = Effect.fnUntraced(function* () {
        if (verifiedUserPromise !== null) return verifiedUserPromise;
        verifiedUserPromise = yield* verifyNonOwnerSlackUser(event.teamId, botToken, event.userId);
        return verifiedUserPromise;
      });

      for (const hub of enabledHubConfigs) {
        const policy = hub.accessPolicy ?? { mode: "owner_only" as const };
        if (policy.mode === "owner_only") {
          continue;
        }
        const explicitUser = explicitByProject.get(hub.projectId);
        if (policy.mode === "selected") {
          if (explicitUser === undefined && policy.userGroupIds.length === 0) continue;
          const verified = yield* getVerifiedUser();
          if (!verified.ok || verified.isGuest) continue;
          if (explicitUser !== undefined) {
            authorizationByProjectId.set(hub.projectId, {
              scope: "hub_collaborator",
              role: normalizeHubUserRole(explicitUser.role),
              displayName: explicitUser.display_name || verified.displayName,
            });
            continue;
          }
          let inGroup = false;
          for (const groupId of policy.userGroupIds) {
            if (yield* isUserInSubteam(event.teamId, botToken, groupId, event.userId)) {
              inGroup = true;
              break;
            }
          }
          if (inGroup) {
            authorizationByProjectId.set(hub.projectId, {
              scope: "hub_collaborator",
              role: "chat",
              displayName: verified.displayName,
            });
          }
          continue;
        }
        if (policy.mode === "shared_channel") {
          if (
            hub.sharedHomeChannel !== true ||
            hub.homeChannelId === null ||
            event.channelId !== hub.homeChannelId
          ) {
            continue;
          }
          const verified = yield* getVerifiedUser();
          if (!verified.ok) continue;
          if (verified.isGuest && !policy.includeGuests) continue;
          if (explicitUser !== undefined) {
            authorizationByProjectId.set(hub.projectId, {
              scope: "hub_collaborator",
              role: normalizeHubUserRole(explicitUser.role),
              displayName: explicitUser.display_name || verified.displayName,
            });
          } else {
            authorizationByProjectId.set(hub.projectId, {
              scope: "shared_channel_member",
              role: "chat",
              displayName: verified.displayName,
            });
          }
          continue;
        }
        if (policy.mode === "workspace_members") {
          const verified = yield* getVerifiedUser();
          if (!verified.ok) continue;
          if (verified.isGuest && !policy.includeGuests) continue;
          if (explicitUser !== undefined) {
            authorizationByProjectId.set(hub.projectId, {
              scope: "hub_collaborator",
              role: normalizeHubUserRole(explicitUser.role),
              displayName: explicitUser.display_name || verified.displayName,
            });
          } else {
            authorizationByProjectId.set(hub.projectId, {
              scope: "workspace_member",
              role: "chat",
              displayName: verified.displayName,
            });
          }
        }
      }
    }

    const unauthorizedOutcome = hasAnyExplicitHubRow
      ? ("ignored_unauthorized_hub" as const)
      : ("ignored_unauthorized" as const);

    if (!isEnvironmentAdmin && authorizationByProjectId.size === 0) {
      return { outcome: unauthorizedOutcome };
    }

    if (!isEnvironmentAdmin) {
      if (
        explicitTarget.kind === "single" &&
        !authorizationByProjectId.has(explicitTarget.projectId)
      ) {
        return { outcome: unauthorizedOutcome };
      }
      if (
        explicitTarget.kind === "many" &&
        !explicitTarget.projectIds.some((projectId) => authorizationByProjectId.has(projectId))
      ) {
        return { outcome: unauthorizedOutcome };
      }
      if (
        explicitTarget.kind === "ambiguous" &&
        explicitTarget.projectIds.some((projectId) => !authorizationByProjectId.has(projectId))
      ) {
        return { outcome: unauthorizedOutcome };
      }
      if (explicitTarget.kind === "none" && boundProjectId === null) {
        const channelHomeHub = allEnabledRoutableHubs.find(
          (hub) => hub.homeChannelId === event.channelId,
        );
        if (
          channelHomeHub !== undefined &&
          !authorizationByProjectId.has(channelHomeHub.projectId)
        ) {
          return { outcome: unauthorizedOutcome };
        }
      }
    }

    const allowedEnabledHubs: ReadonlyArray<SlackRoutableHub> = isEnvironmentAdmin
      ? allEnabledRoutableHubs
      : allEnabledRoutableHubs.filter((hub) => authorizationByProjectId.has(hub.projectId));
    const allowedSubteamIds = new Set(
      allowedEnabledHubs
        .map((hub) => hub.aliasSubteamId)
        .filter((id): id is string => id !== null && id !== undefined),
    );

    // Inside a bound channel thread, ignore human-to-human side-chatter starting with `<@U_OTHER>`
    // unless the bot itself or an allowed Hub subteam was also mentioned.
    if (
      event.eventType === "message" &&
      !event.isDm &&
      isHumanSideChatterInBoundThread(event.rawText, workspace.bot_user_id, allowedSubteamIds)
    ) {
      return { outcome: "ignored_side_chatter" };
    }

    // Resolve explicit single/multi targets against ALL enabled Hubs once and intersect with
    // authorizationByProjectId, so dropping an unauthorized target can never fall back to an
    // unrelated authorized Hub via handle/label matching.
    const routingHubs =
      explicitTarget.kind === "many" || explicitTarget.kind === "single"
        ? allEnabledRoutableHubs
        : allowedEnabledHubs;

    const isUnauthorizedBoundThread =
      !isEnvironmentAdmin &&
      boundProjectId !== null &&
      !authorizationByProjectId.has(boundProjectId);
    if (isUnauthorizedBoundThread) {
      const hasAllowedSubteamInMsg = mentionedSubteamIds.some((id) => allowedSubteamIds.has(id));
      if (!mentionsSlackBot(event.rawText, workspace.bot_user_id) && !hasAllowedSubteamInMsg) {
        return { outcome: "ignored_unauthorized_hub" };
      }
      // In a thread bound to a private Hub, only allow an explicit cross-hub mention to an authorized Hub.
      const crossHubDecision = resolveSlackRoute({
        rawText: event.rawText,
        botUserId: workspace.bot_user_id,
        channelId: event.channelId,
        isDm: event.isDm,
        boundProjectId: null,
        enabledHubs: routingHubs,
        hasFiles: event.files.length > 0,
      });
      const isExplicitAuthorizedRoute =
        (crossHubDecision.kind === "route_many" &&
          crossHubDecision.targets.some((target) =>
            authorizationByProjectId.has(target.projectId),
          )) ||
        (crossHubDecision.kind === "route" &&
          authorizationByProjectId.has(crossHubDecision.projectId) &&
          (crossHubDecision.matchedBy === "subteam_alias" ||
            crossHubDecision.matchedBy === "channel_tag" ||
            crossHubDecision.matchedBy === "explicit_colon" ||
            crossHubDecision.matchedBy === "explicit_handle" ||
            crossHubDecision.matchedBy === "explicit_tag"));
      if (!isExplicitAuthorizedRoute) {
        return { outcome: "ignored_unauthorized_hub" };
      }
    }

    // Deduplicate dual app_mention + message.channels/groups deliveries BEFORE rate limiting
    // and stateless command execution while keeping durable SQLite dedupe in enqueueIfUnseen.
    const nowMs = yield* nowEpochMs;
    const inboundDedupeKey = `${event.teamId}:${event.channelId}:${event.ts}`;
    if (checkAndRecordInboundDedupe(inboundDedupeKey, nowMs)) {
      return { outcome: "deduplicated" };
    }

    // In-memory per-sender rate limiting: 10/min and 60/hr.
    const hourWindow = pruneWindow(
      operatorRateWindows.get(event.userId) ?? [],
      nowMs - ONE_HOUR_MS,
    );
    const minuteCount = hourWindow.filter((ts) => ts >= nowMs - ONE_MINUTE_MS).length;
    if (minuteCount >= OPERATOR_LIMIT_PER_MINUTE || hourWindow.length >= OPERATOR_LIMIT_PER_HOUR) {
      operatorRateWindows.set(event.userId, hourWindow);
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Rate limit reached (max 10 messages/minute, 60/hour). Please wait a moment before sending another message.",
        );
      }
      return { outcome: "rate_limited" };
    }
    hourWindow.push(nowMs);
    operatorRateWindows.set(event.userId, hourWindow);

    const decision = resolveSlackRoute({
      rawText: event.rawText,
      botUserId: workspace.bot_user_id,
      channelId: event.channelId,
      isDm: event.isDm,
      boundProjectId: isUnauthorizedBoundThread ? null : boundProjectId,
      enabledHubs: routingHubs,
      hasFiles: event.files.length > 0,
    });

    if (decision.kind === "command") {
      if (botToken === null) {
        return { outcome: "command_replied", command: decision.command };
      }
      if (decision.command === "help") {
        const helpLines = isEnvironmentAdmin
          ? [
              "*B3 Project Hub Slack commands:*",
              "• `hubs`: list Slack-enabled Project Hubs and tags",
              "• `<project>: <message>`, `#<project> <message>`, `<#home-channel> <message>`, or `@<hub-group> <message>`: route a message to a specific Hub",
              "• `home <project>`: set this channel's default Hub",
              "• `home off`: clear this channel's default Hub",
              "• Follow-up replies in a bound thread route automatically without tagging the bot (start with `<@teammate>` to talk to a teammate undisturbed, or mention the bot with `<other-project>` for a one-off cross-hub message).",
            ]
          : [
              "*B3 Project Hub Slack commands:*",
              "• `hubs`: list your authorized Slack-enabled Project Hubs and tags",
              "• `<project>: <message>`, `#<project> <message>`, `<#home-channel> <message>`, or `@<hub-group> <message>`: route a message to a specific Hub",
              "• Follow-up replies in a bound thread route automatically without tagging the bot (start with `<@teammate>` to talk to a teammate undisturbed, or mention the bot with `<other-project>` for a one-off cross-hub message).",
            ];
        enqueueStatelessReply(botToken, event.channelId, event.threadTs, helpLines.join("\n"));
        return { outcome: "command_replied", command: "help" };
      }
      if (decision.command === "hubs") {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `*Slack-enabled Project Hubs:*\n${formatEnabledHubsList(allowedEnabledHubs)}`,
        );
        return { outcome: "command_replied", command: "hubs" };
      }
      if (decision.command === "link") {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          isEnvironmentAdmin
            ? "Your Slack account is already authorized for this B3 environment."
            : "Your Slack account is already authorized for one or more Project Hubs.",
        );
        return { outcome: "command_replied", command: "link" };
      }
      if (decision.command === "home_show") {
        const currentHome = allowedEnabledHubs.find((hub) => hub.homeChannelId === event.channelId);
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          currentHome !== undefined
            ? `This channel's default Hub is ${formatHubLabel(currentHome)}.`
            : isEnvironmentAdmin
              ? "This channel does not have a default Hub set. Run `home <project>` to set one."
              : "This channel does not have a default Hub set for your authorized Hubs.",
        );
        return { outcome: "command_replied", command: "home_show" };
      }
      if (decision.command === "home_off") {
        if (!isEnvironmentAdmin) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "Only environment admins can change a channel's default Hub.",
          );
          return { outcome: "command_replied", command: "home_off" };
        }
        if (event.isDm) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "`home` commands only apply to channels, not direct messages.",
          );
          return { outcome: "command_replied", command: "home_off" };
        }
        const updatedAt = yield* nowIso;
        yield* db.sql`
          UPDATE hub_slack_hubs
          SET home_channel_id = NULL, shared_home_channel = 0, updated_at = ${updatedAt}
          WHERE home_channel_id = ${event.channelId}
        `.pipe(Effect.ignore);
        if (workspace.transport_mode === "relay") {
          yield* syncRoutingBestEffort();
        }
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Cleared this channel's default Hub.",
        );
        return { outcome: "command_replied", command: "home_off" };
      }
      if (decision.command === "home_set") {
        if (!isEnvironmentAdmin) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "Only environment admins can change a channel's default Hub.",
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        if (event.isDm) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "`home <project>` only applies to channels, not direct messages.",
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        const matchedHubs = matchSlackHubsByTarget(allowedEnabledHubs, decision.handle);
        if (matchedHubs.length === 0) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            `No enabled Hub matches \`${decision.handle}\`.\n${formatEnabledHubsList(allowedEnabledHubs)}`,
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        if (matchedHubs.length > 1) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            `Multiple enabled Hubs match \`${decision.handle}\`:\n${formatEnabledHubsList(matchedHubs)}\nSet a custom handle in B3 Settings → Project Hub → Slack to disambiguate.`,
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        const targetHub = matchedHubs[0]!;
        const updatedAt = yield* nowIso;
        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.sql`
                UPDATE hub_slack_hubs
                SET home_channel_id = NULL, shared_home_channel = 0, updated_at = ${updatedAt}
                WHERE home_channel_id = ${event.channelId}
                  AND project_id != ${targetHub.projectId}
              `;
              yield* db.sql`
                UPDATE hub_slack_hubs
                SET home_channel_id = ${event.channelId}, updated_at = ${updatedAt}
                WHERE project_id = ${targetHub.projectId}
              `;
            }),
          )
          .pipe(Effect.ignore);
        if (workspace.transport_mode === "relay") {
          yield* syncRoutingBestEffort();
        }
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `Set this channel's default Hub to ${formatHubLabel(targetHub)}.`,
        );
        return { outcome: "command_replied", command: "home_set" };
      }
      return { outcome: "command_replied", command: decision.command };
    }

    if (decision.kind === "bound_thread_conflict") {
      if (botToken !== null) {
        const boundHub = allowedEnabledHubs.find(
          (hub) => hub.projectId === decision.boundProjectId,
        );
        const boundLabel = boundHub
          ? formatHubLabel(boundHub)
          : decision.boundHandle
            ? `\`${decision.boundHandle}\``
            : decision.boundProjectId;
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `This thread is already bound to ${boundLabel}. Mention the bot with \`${decision.requestedHandle}\` or start a new thread to message \`${decision.requestedHandle}\`.`,
        );
      }
      return { outcome: "hint_replied", reason: "bound_thread_conflict" };
    }

    if (decision.kind === "bound_hub_disabled") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "The Project Hub bound to this thread is currently disabled for Slack.",
        );
      }
      return { outcome: "hint_replied", reason: "bound_hub_disabled" };
    }

    if (decision.kind === "unknown_handle") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `No enabled Hub matches \`${decision.requestedHandle}:\`.\n${formatEnabledHubsList(decision.enabledHubs)}`,
        );
      }
      return { outcome: "hint_replied", reason: "unknown_handle" };
    }

    if (decision.kind === "ambiguous_tag") {
      if (botToken !== null) {
        const disambiguateHint = isEnvironmentAdmin
          ? "Set a custom handle in B3 Settings → Project Hub → Slack or set a channel default with `home <handle>` to disambiguate."
          : "Ask an environment admin to set a custom handle in B3 Settings → Project Hub → Slack to disambiguate.";
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `Multiple enabled Hubs match \`${decision.requestedTag}\`:\n${formatEnabledHubsList(decision.matchingHubs)}\n${disambiguateHint}`,
        );
      }
      return { outcome: "hint_replied", reason: "ambiguous_tag" };
    }

    if (decision.kind === "empty_message") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Include a message after addressing the Hub.",
        );
      }
      return { outcome: "hint_replied", reason: "empty_message" };
    }

    if (decision.kind === "ambiguous") {
      if (botToken !== null) {
        const prefixHint = isEnvironmentAdmin
          ? "Prefix with a project name or tag like `<project>:` or `#<project>` (or set a channel default with `home <project>`)."
          : "Prefix with a project name or tag like `<project>:` or `#<project>`.";
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `Which Project Hub should receive this message? ${prefixHint}\n${formatEnabledHubsList(decision.enabledHubs)}`,
        );
      }
      return { outcome: "hint_replied", reason: "ambiguous" };
    }

    const routeTargets =
      decision.kind === "route_many"
        ? decision.targets
        : [
            {
              projectId: decision.projectId,
              handle: decision.handle,
              body: decision.body,
              matchedBy: decision.matchedBy,
            },
          ];
    const isMultiTarget = routeTargets.length > 1;

    const authorizedTargets: Array<{
      readonly target: (typeof routeTargets)[number];
      readonly senderAuth: SlackHubSenderAuthorization;
    }> = [];
    for (const target of routeTargets) {
      const senderAuth = authorizationByProjectId.get(target.projectId);
      if (senderAuth !== undefined) {
        authorizedTargets.push({ target, senderAuth });
      }
    }
    if (authorizedTargets.length === 0) {
      return { outcome: "ignored_unauthorized_hub" };
    }

    // Per-Hub non-owner aggregate rate limit (20/min, 120/hr) alongside per-sender limit.
    const rateAllowedTargets: Array<{
      readonly target: (typeof routeTargets)[number];
      readonly senderAuth: SlackHubSenderAuthorization;
    }> = [];
    let anyHubRateLimited = false;
    for (const entry of authorizedTargets) {
      if (entry.senderAuth.scope !== "environment_admin") {
        const hubHourWindow = pruneWindow(
          hubNonOwnerRateWindows.get(entry.target.projectId) ?? [],
          nowMs - ONE_HOUR_MS,
        );
        const hubMinuteCount = hubHourWindow.filter((ts) => ts >= nowMs - ONE_MINUTE_MS).length;
        if (
          hubMinuteCount >= HUB_NON_OWNER_LIMIT_PER_MINUTE ||
          hubHourWindow.length >= HUB_NON_OWNER_LIMIT_PER_HOUR
        ) {
          hubNonOwnerRateWindows.set(entry.target.projectId, hubHourWindow);
          anyHubRateLimited = true;
          continue;
        }
        hubHourWindow.push(nowMs);
        hubNonOwnerRateWindows.set(entry.target.projectId, hubHourWindow);
      }
      rateAllowedTargets.push(entry);
    }
    if (rateAllowedTargets.length === 0) {
      if (anyHubRateLimited && botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "This Hub reached its participant message limit (max 20 messages/minute, 120/hour). Please wait a moment before sending another message.",
        );
      }
      return { outcome: "rate_limited" };
    }

    // Cache fetched Slack context per (source, oldest) across fanned-out targets so a multi-Hub
    // tag triggers at most one Slack history API call per distinct window.
    const contextCache = new Map<string, FetchRecentSlackContextResult>();
    const loadContextForPlan = Effect.fnUntraced(function* (
      plan:
        | { readonly source: "channel" }
        | { readonly source: "thread"; readonly oldest?: string | undefined }
        | null,
    ): Effect.fn.Return<FetchRecentSlackContextResult | null> {
      if (plan === null || botToken === null) return null;
      const cacheKey = plan.source === "channel" ? "channel" : `thread:${plan.oldest ?? ""}`;
      const cached = contextCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const fetched = yield* fetchRecentSlackContext({
        botToken,
        teamId: workspace.team_id,
        channelId: event.channelId,
        ts: event.ts,
        threadTs: event.threadTs,
        source: plan.source,
        ...(plan.source === "thread" && plan.oldest !== undefined ? { oldest: plan.oldest } : {}),
      });
      contextCache.set(cacheKey, fetched);
      return fetched;
    });

    const dedupeKey = `slack:${event.teamId}:${event.channelId}:${event.ts}`;
    const sourceId = `slack:${event.channelId}:${event.ts}`;
    const committedAt = yield* nowIso;

    // Phase 1: Prepare context and download attachments for ALL targets BEFORE committing any row
    // or waking any Coordinator, so sibling `hub_slack_messages` rows land atomically together.
    interface PreparedSlackDelivery {
      readonly target: (typeof routeTargets)[number];
      readonly payload: Schema.Json;
      readonly persistedPaths: ReadonlyArray<string>;
      readonly shouldTouchThreadBinding: boolean;
      readonly canAdvanceDeliveredTs: boolean;
      readonly nextDeliveredTs: string | null;
      ownershipTransferred: boolean;
    }
    const preparedDeliveries: Array<PreparedSlackDelivery> = [];

    const runCommit = Effect.gen(function* () {
      for (const { target, senderAuth } of rateAllowedTargets) {
        const isExplicitHubMention =
          event.eventType === "app_mention" ||
          mentionsSlackBot(event.rawText, workspace.bot_user_id) ||
          target.matchedBy === "subteam_alias";
        const contextPlan:
          | { readonly source: "channel" }
          | { readonly source: "thread"; readonly oldest?: string | undefined }
          | null =
          event.isDm || botToken === null
            ? null
            : event.threadTs === event.ts
              ? senderAuth.scope === "environment_admin"
                ? { source: "channel" }
                : null
              : isUnauthorizedBoundThread
                ? null
                : boundProjectId === null || target.projectId !== boundProjectId
                  ? { source: "thread" }
                  : isExplicitHubMention
                    ? {
                        source: "thread",
                        ...(boundLastDeliveredTs !== null ? { oldest: boundLastDeliveredTs } : {}),
                      }
                    : null;
        const contextResult = yield* loadContextForPlan(contextPlan);
        const rawRecentContext =
          contextResult !== null && contextResult.ok ? contextResult.context : null;
        const processedFiles = yield* processInboundSlackFiles({
          workspace,
          botToken,
          projectId: target.projectId,
          event,
          recentContext: rawRecentContext,
        });
        const recentContext = processedFiles.recentContext;
        const messageTextParts: Array<string> = [];
        if (target.body.length > 0) {
          messageTextParts.push(target.body);
        } else if (processedFiles.triggerAttachedNames.length > 0) {
          messageTextParts.push(
            `[Shared ${processedFiles.triggerAttachedNames.length === 1 ? "image" : `${processedFiles.triggerAttachedNames.length} images`}: ${processedFiles.triggerAttachedNames.join(", ")}]`,
          );
        }
        if (processedFiles.triggerNotes.length > 0) {
          messageTextParts.push(...processedFiles.triggerNotes);
        }
        const finalMessageText =
          messageTextParts.length > 0 ? messageTextParts.join("\n") : "[Shared attachment]";

        const payload = {
          text: finalMessageText,
          author:
            senderAuth.displayName.trim().length > 0
              ? `${senderAuth.displayName} (${event.userId})`
              : event.userId,
          ...(processedFiles.attachments.length > 0
            ? {
                attachments: processedFiles.attachments.map((att) => ({
                  type: att.type,
                  id: att.id,
                  name: att.name,
                  mimeType: att.mimeType,
                  sizeBytes: att.sizeBytes,
                })),
              }
            : {}),
          slack: {
            teamId: event.teamId,
            channelId: event.channelId,
            threadTs: event.threadTs,
            messageTs: event.ts,
            userId: event.userId,
            channelType: event.channelType,
            isDm: event.isDm,
            senderScope: senderAuth.scope,
            senderRole: senderAuth.role,
            ...(isMultiTarget ? { multiTarget: true } : {}),
            ...(target.handle !== null ? { handle: target.handle } : {}),
            ...(recentContext !== null ? { recentContext } : {}),
          },
        };

        // Never bind a new thread on multi-target fan-out (nor overwrite an existing binding's
        // project_id), so no single Hub hijacks a shared multi-Hub thread.
        const shouldTouchThreadBinding = isMultiTarget
          ? boundProjectId !== null && boundProjectId === target.projectId
          : boundProjectId === null || boundProjectId === target.projectId;
        // Only advance last_delivered_ts when thread history coverage is confirmed: either the initial
        // thread root message or a succeeded conversations.replies catch-up/full fetch.
        const canAdvanceDeliveredTs =
          event.threadTs === event.ts ||
          (contextPlan?.source === "thread" && contextResult !== null && contextResult.ok);
        const nextDeliveredTs: string | null = canAdvanceDeliveredTs
          ? boundLastDeliveredTs !== null && compareSlackTs(boundLastDeliveredTs, event.ts) >= 0
            ? boundLastDeliveredTs
            : event.ts
          : boundLastDeliveredTs;

        preparedDeliveries.push({
          target,
          payload,
          persistedPaths: processedFiles.persistedPaths,
          shouldTouchThreadBinding,
          canAdvanceDeliveredTs,
          nextDeliveredTs,
          ownershipTransferred: false,
        });
      }

      // Phase 2: Commit all sibling `hub_inbox_events` + `hub_slack_messages` rows in ONE atomic
      // SQLite transaction before publishing Coordinator wakeups.
      const committedRows = yield* inboxService
        .enqueueManyIfUnseen(
          preparedDeliveries.map((entry) => ({
            projectId: entry.target.projectId,
            kind: "user_message" as const,
            sourceType: "user" as const,
            sourceId,
            dedupeKey,
            priority: 10,
            includeAllStatuses: true,
            payload: entry.payload,
            onInTransaction: Effect.fnUntraced(
              function* (inboxEvent) {
                if (entry.shouldTouchThreadBinding) {
                  if (entry.canAdvanceDeliveredTs) {
                    yield* db.sql`
                      INSERT INTO hub_slack_threads (
                        team_id,
                        channel_id,
                        thread_ts,
                        project_id,
                        initiator_user_id,
                        linked_task_ids_json,
                        last_delivered_ts,
                        updated_at
                      ) VALUES (
                        ${event.teamId},
                        ${event.channelId},
                        ${event.threadTs},
                        ${entry.target.projectId},
                        ${event.userId},
                        '[]',
                        ${entry.nextDeliveredTs},
                        ${committedAt}
                      )
                      ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET
                        last_delivered_ts = excluded.last_delivered_ts,
                        updated_at = excluded.updated_at
                    `;
                  } else {
                    yield* db.sql`
                      INSERT INTO hub_slack_threads (
                        team_id,
                        channel_id,
                        thread_ts,
                        project_id,
                        initiator_user_id,
                        linked_task_ids_json,
                        last_delivered_ts,
                        updated_at
                      ) VALUES (
                        ${event.teamId},
                        ${event.channelId},
                        ${event.threadTs},
                        ${entry.target.projectId},
                        ${event.userId},
                        '[]',
                        ${entry.nextDeliveredTs},
                        ${committedAt}
                      )
                      ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET
                        updated_at = excluded.updated_at
                    `;
                  }
                }
                yield* db.sql`
                  INSERT INTO hub_slack_messages (
                    team_id,
                    channel_id,
                    ts,
                    thread_ts,
                    project_id,
                    direction,
                    inbox_event_id,
                    delivery_state,
                    created_at
                  ) VALUES (
                    ${event.teamId},
                    ${event.channelId},
                    ${event.ts},
                    ${event.threadTs},
                    ${entry.target.projectId},
                    'inbound',
                    ${inboxEvent.id},
                    'accepted',
                    ${committedAt}
                  )
                `;
              },
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "slack.persistInbound", cause }),
              ),
            ),
          })),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("ProjectHubSlackService failed to enqueue Slack message", {
              projectIds: preparedDeliveries.map((d) => d.target.projectId),
              channelId: event.channelId,
              error: String(error),
            }).pipe(Effect.as(preparedDeliveries.map(() => null))),
          ),
        );

      const deliveries: Array<{ readonly projectId: ProjectId; readonly inboxEventId: string }> =
        [];
      for (let i = 0; i < preparedDeliveries.length; i += 1) {
        const row = committedRows[i];
        if (row !== null && row !== undefined) {
          preparedDeliveries[i]!.ownershipTransferred = true;
          deliveries.push({
            projectId: preparedDeliveries[i]!.target.projectId,
            inboxEventId: row.id,
          });
        }
      }
      return deliveries;
    }).pipe(
      Effect.ensuring(
        Effect.forEach(
          preparedDeliveries,
          (entry) =>
            entry.ownershipTransferred
              ? Effect.void
              : cleanupPersistedAttachments(entry.persistedPaths),
          { discard: true },
        ),
      ),
    );

    const deliveries = yield* runCommit;

    if (deliveries.length === 0) {
      return { outcome: "deduplicated" };
    }

    // Preserve an existing thread binding on one-off cross-hub mentions and avoid binding on fan-out.
    if (!isMultiTarget && boundProjectId === null) {
      boundThreads.set(tKey, deliveries[0]!.projectId);
    }
    // Dispatch eyes reaction asynchronously strictly AFTER durable SQLite inbox commit so slow
    // Slack HTTP / Retry-After sleeps never block committing subsequent ACKed envelopes.
    enqueueReactionEyes({
      teamId: event.teamId,
      channelId: event.channelId,
      ts: event.ts,
    });

    if (deliveries.length === 1) {
      return {
        outcome: "enqueued",
        projectId: deliveries[0]!.projectId,
        inboxEventId: deliveries[0]!.inboxEventId,
      };
    }
    return {
      outcome: "enqueued_many",
      deliveries,
    };
  });

  const handleInteractiveEnvelopeInternal = Effect.fn(
    "ProjectHubSlackService.handleInteractiveEnvelope",
  )(function* (envelope: SlackInteractiveEnvelope): Effect.fn.Return<SlackInteractiveHandleResult> {
    if (stateOwnership.copiedFrom !== null) {
      return { outcome: "ignored_copied_state" };
    }
    if (getPolicyDeniedBy() !== null) {
      return { outcome: "ignored_policy_denied" };
    }
    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    if (
      workspace === null ||
      workspace.enabled !== 1 ||
      (workspace.transport_mode === "relay" && workspace.reauth_reason !== null)
    ) {
      return { outcome: "ignored_disabled" };
    }

    const validation = validateInteractiveBlockAction(envelope, {
      teamId: workspace.team_id,
      appId: workspace.app_id,
      botUserId: workspace.bot_user_id,
    });
    if (!validation.ok) {
      return { outcome: "ignored_invalid", reason: validation.reason };
    }
    if (validation.action.kind === "artifact_link") {
      return { outcome: "ignored_link_button" };
    }
    const action = validation.action;

    // Resolve server-side mapping strictly from persisted (team_id, channel_id, ts);
    // never trust client-submitted projectId/outboxId/optionId.
    const msgRows = yield* db.sql<{
      readonly project_id: string;
      readonly outbox_id: string | null;
      readonly action_handles_json: string | null;
      readonly delivery_state: string;
    }>`
      SELECT project_id, outbox_id, action_handles_json, delivery_state
      FROM hub_slack_messages
      WHERE team_id = ${action.teamId}
        AND channel_id = ${action.channelId}
        AND ts = ${action.messageTs}
        AND direction = 'outbound'
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly project_id: string;
            readonly outbox_id: string | null;
            readonly action_handles_json: string | null;
            readonly delivery_state: string;
          }>,
      ),
    );
    const msgRow = msgRows[0];
    if (msgRow === undefined || msgRow.outbox_id === null) {
      // Preserve unauthorized check before revealing whether an unknown message exists for non-admins.
      const envAdminCheck = yield* db.sql<SlackUserRow>`
        SELECT team_id, user_id, display_name, added_by, added_at
        FROM hub_slack_users
        WHERE team_id = ${action.teamId}
          AND user_id = ${action.userId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackUserRow>));
      if (envAdminCheck[0] === undefined) {
        return { outcome: "ignored_unauthorized" };
      }
      return { outcome: "rejected_unknown_message" };
    }
    const projectId = msgRow.project_id as ProjectId;
    const outboxId = msgRow.outbox_id;

    // Outbox approvals are allowed for environment admins or explicit per-Hub `operator`
    // collaborators (never `chat` collaborators, shared-channel members, or workspace members).
    const userRows = yield* db.sql<SlackUserRow>`
      SELECT team_id, user_id, display_name, added_by, added_at
      FROM hub_slack_users
      WHERE team_id = ${action.teamId}
        AND user_id = ${action.userId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackUserRow>));
    const isEnvAdmin = userRows[0] !== undefined;

    // Re-verify hub_projects.enabled = 1 and hub_slack_hubs.enabled = 1.
    const hubRows = yield* db.sql<{
      readonly hub_enabled: number;
      readonly slack_enabled: number;
      readonly access_policy_mode: string;
      readonly include_guests: number;
      readonly home_channel_id: string | null;
      readonly shared_home_channel: number;
    }>`
      SELECT
        p.enabled AS hub_enabled,
        h.enabled AS slack_enabled,
        h.access_policy_mode,
        h.include_guests,
        h.home_channel_id,
        h.shared_home_channel
      FROM hub_projects p
      INNER JOIN hub_slack_hubs h ON h.project_id = p.project_id
      WHERE p.project_id = ${projectId}
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly hub_enabled: number;
            readonly slack_enabled: number;
            readonly access_policy_mode: string;
            readonly include_guests: number;
            readonly home_channel_id: string | null;
            readonly shared_home_channel: number;
          }>,
      ),
    );
    const hubRow = hubRows[0];
    if (!isEnvAdmin) {
      if (hubRow === undefined) {
        return { outcome: "ignored_unauthorized" };
      }
      const policyMode = normalizeAccessPolicyMode(hubRow.access_policy_mode);
      if (policyMode === "owner_only") {
        return { outcome: "ignored_unauthorized" };
      }
      if (
        policyMode === "shared_channel" &&
        (hubRow.shared_home_channel !== 1 ||
          hubRow.home_channel_id === null ||
          action.channelId !== hubRow.home_channel_id)
      ) {
        return { outcome: "ignored_unauthorized" };
      }
      const operatorRows = yield* db.sql<{ readonly role: string }>`
        SELECT role
        FROM hub_slack_hub_users
        WHERE project_id = ${projectId}
          AND team_id = ${action.teamId}
          AND user_id = ${action.userId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly role: string }>));
      if (normalizeHubUserRole(operatorRows[0]?.role) !== "operator") {
        return { outcome: "ignored_unauthorized" };
      }
      const botToken = yield* readActiveOutboundAuth(workspace);
      const verified = yield* verifyNonOwnerSlackUser(action.teamId, botToken, action.userId);
      if (!verified.ok) {
        return { outcome: "ignored_unauthorized" };
      }
      const includeGuests =
        (policyMode === "shared_channel" || policyMode === "workspace_members") &&
        hubRow.include_guests === 1;
      if (verified.isGuest && !includeGuests) {
        return { outcome: "ignored_unauthorized" };
      }
    }
    if (hubRow === undefined || hubRow.hub_enabled !== 1 || hubRow.slack_enabled !== 1) {
      return { outcome: "ignored_hub_disabled" };
    }

    // Load authoritative Outbox row and enforce Maintainer-review / sensitive approval fence.
    const outboxPage = yield* outboxService
      .listPage(projectId, { messageId: outboxId })
      .pipe(Effect.orElseSucceed(() => null));
    const outboxMessage = outboxPage?.messages[0] ?? null;
    if (outboxMessage === null) {
      return { outcome: "rejected_unknown_message" };
    }
    if (isSlackInteractiveOutboxFenced(outboxMessage)) {
      return { outcome: "rejected_fenced_review" };
    }

    const storedHandles = parseStoredActionHandles(msgRow.action_handles_json);
    if (storedHandles === null) {
      if (outboxMessage.status === "dismissed") {
        yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
        return { outcome: "already_dismissed", projectId, outboxId };
      }
      if (outboxMessage.answer !== null && outboxMessage.answer !== undefined) {
        yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
        return { outcome: "stale_conflict", projectId, outboxId };
      }
      return { outcome: "rejected_invalid_handle" };
    }

    const resolvedHandle = resolveOpaqueActionHandle(storedHandles, action.opaqueHandle);
    if (resolvedHandle === null) {
      return { outcome: "rejected_invalid_handle" };
    }

    if (outboxMessage.status === "dismissed") {
      yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
      return { outcome: "already_dismissed", projectId, outboxId };
    }

    const answerInput = {
      projectId,
      messageId: outboxId,
      optionId: resolvedHandle.optionId,
      expectedRevision: resolvedHandle.expectedRevision,
      answerChannel: "slack" as const,
      actor: {
        sessionId: `slack:${action.teamId}:${action.userId}`,
        subject: `slack:${action.userId}`,
        method: "slack",
        role: "operator" as const,
      },
    };

    const answerResult = yield* (
      Option.isSome(hubServiceOpt)
        ? hubServiceOpt.value.answerOutbox(answerInput)
        : outboxService.answer(answerInput)
    ).pipe(
      Effect.map((answered) => ({ kind: "answered" as const, answered })),
      Effect.catchTags({
        ProjectHubConflictError: () => Effect.succeed({ kind: "conflict" as const }),
        ProjectHubNotFoundError: () => Effect.succeed({ kind: "dismissed" as const }),
        ProjectHubNotEnabledError: () => Effect.succeed({ kind: "hub_disabled" as const }),
        ProjectHubValidationError: (error) =>
          Effect.succeed({ kind: "validation" as const, reason: error.reason }),
      }),
      Effect.catch((error) =>
        Effect.logWarning("ProjectHubSlackService failed to answer Outbox from Slack", {
          projectId,
          outboxId,
          error: error.message,
        }).pipe(Effect.as({ kind: "validation" as const, reason: "storage_error" })),
      ),
    );

    if (answerResult.kind === "hub_disabled") {
      return { outcome: "ignored_hub_disabled" };
    }

    if (answerResult.kind === "conflict") {
      yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
      return { outcome: "stale_conflict", projectId, outboxId };
    }
    if (answerResult.kind === "dismissed") {
      yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
      return { outcome: "already_dismissed", projectId, outboxId };
    }
    if (answerResult.kind === "validation") {
      return { outcome: "rejected_validation", reason: answerResult.reason };
    }

    // Ensure the Slack card reflects the committed answer (idempotent if stateSync already ran).
    yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);

    return {
      outcome: "answered",
      projectId,
      outboxId,
      optionId: resolvedHandle.optionId,
      revision: answerResult.answered.answerRevision ?? resolvedHandle.expectedRevision + 1,
    };
  });

  const handleEventsApiEnvelope: ProjectHubSlackService["Service"]["handleEventsApiEnvelope"] = (
    envelope,
  ) => inboundMutex.withPermits(1)(handleEventsApiEnvelopeInternal(envelope));

  const handleInteractiveEnvelope: ProjectHubSlackService["Service"]["handleInteractiveEnvelope"] =
    (envelope) => inboundMutex.withPermits(1)(handleInteractiveEnvelopeInternal(envelope));

  // Long-lived inbound worker survives WebSocket reconnects and drains cleanly on shutdown.
  const inboundWorkerFiber = yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(inboundQueue).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() => Option.none<SlackInboundEnvelope>()),
        );
        if (Option.isNone(next)) return;
        if (next.value._tag === "events_api") {
          yield* handleEventsApiEnvelope(next.value.envelope).pipe(Effect.asVoid, Effect.ignore);
        } else {
          yield* handleInteractiveEnvelope(next.value.envelope).pipe(Effect.asVoid, Effect.ignore);
        }
      }
    }).pipe(Effect.ignoreCause),
    handlerScope,
  );

  // Separate background workers for Slack HTTP side effects (👀 reactions & stateless replies)
  // so 429 Retry-After sleeps never stall the inbound SQLite commit worker.
  yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(reactionQueue).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() =>
            Option.none<{
              readonly teamId: string;
              readonly channelId: string;
              readonly ts: string;
            }>(),
          ),
        );
        if (Option.isNone(next)) return;
        yield* outboundMirror.onInboundAccepted(next.value).pipe(Effect.ignore);
      }
    }).pipe(Effect.ignoreCause),
    handlerScope,
  );

  yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(statelessReplyQueue).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() =>
            Option.none<{
              readonly botToken: SlackClient.SlackApiAuth;
              readonly channel: string;
              readonly threadTs: string;
              readonly text: string;
            }>(),
          ),
        );
        if (Option.isNone(next)) return;
        yield* postStatelessReply(
          next.value.botToken,
          next.value.channel,
          next.value.threadTs,
          next.value.text,
        );
      }
    }).pipe(Effect.ignoreCause),
    handlerScope,
  );

  yield* Effect.forkIn(
    configService.changes.pipe(
      Stream.filter((change) => change.area === "config"),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          yield* hydrateEnabledSubteamAliases();
          yield* syncRoutingBestEffort({ onlyIfChanged: true });
        }).pipe(Effect.ignoreCause),
      ),
    ),
    handlerScope,
  );

  const startSocketLoopIfReady = Effect.fn("ProjectHubSlackService.startSocketLoopIfReady")(
    function* () {
      yield* stopSocketLoop();
      if (stateOwnership.copiedFrom !== null) {
        yield* Ref.update(connectionStateRef, (prev) => ({
          ...prev,
          state: "paused_copied_state" as const,
          numConnections: 0,
        }));
        return;
      }
      if (getPolicyDeniedBy() !== null) {
        yield* Ref.update(connectionStateRef, (prev) => ({
          ...prev,
          state: "policy_disabled" as const,
          numConnections: 0,
        }));
        return;
      }
      const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
      if (
        workspace === null ||
        workspace.enabled !== 1 ||
        workspace.transport_mode !== "socket_mode"
      ) {
        return;
      }
      const appToken = yield* readSecretString(SLACK_APP_TOKEN_SECRET_NAME).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (appToken === null) {
        return;
      }

      const loop = Effect.gen(function* () {
        let backoffMs = INITIAL_RECONNECT_BACKOFF_MS;
        while (true) {
          if (stateOwnership.copiedFrom !== null || getPolicyDeniedBy() !== null) {
            return;
          }
          yield* Ref.update(connectionStateRef, (prev) => ({
            ...prev,
            state: "connecting" as const,
          }));

          const opened = yield* slackClient.openSocketConnection(appToken).pipe(
            Effect.map((result) => ({ ok: true as const, url: result.url })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
          if (!opened.ok) {
            yield* Ref.update(connectionStateRef, (prev) => ({
              ...prev,
              state: "error" as const,
              numConnections: 0,
              lastError: opened.error.message,
            }));
            yield* Effect.sleep(Duration.millis(backoffMs));
            backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_BACKOFF_MS);
            continue;
          }

          const sessionResult = yield* slackClient
            .runSocketSession({
              socketUrl: opened.url,
              handlers: {
                // Socket lifecycle callbacks run inside the background socket loop.
                onHello: Effect.fnUntraced(function* (info) {
                  if (
                    workspace.app_id.length > 0 &&
                    info.appId !== null &&
                    info.appId.length > 0 &&
                    info.appId.toUpperCase() !== workspace.app_id
                  ) {
                    yield* Ref.update(connectionStateRef, (prev) => ({
                      ...prev,
                      state: "error" as const,
                      numConnections: 0,
                      lastError: `Slack Socket Mode app ID mismatch (expected ${workspace.app_id}, got ${info.appId}). Reconnect with App-Level (xapp-) and Bot (xoxb-) tokens from the same Slack app.`,
                    }));
                    return yield* new SlackClient.SlackClientError({
                      operation: "socket.hello",
                      slackError: "app_id_mismatch",
                    });
                  }
                  backoffMs = INITIAL_RECONNECT_BACKOFF_MS;
                  const connectedAt = yield* nowIso;
                  yield* Ref.update(connectionStateRef, (prev) => ({
                    ...prev,
                    state: "connected" as const,
                    numConnections: info.numConnections,
                    lastError: null,
                    lastConnectedAt: connectedAt,
                  }));
                }),
                onDisconnect: Effect.fnUntraced(function* (reason) {
                  const nowMs = yield* nowEpochMs;
                  yield* Ref.update(connectionStateRef, (prev) => ({
                    ...prev,
                    disconnectTimestampsMs: [
                      ...pruneWindow(prev.disconnectTimestampsMs, nowMs - CHURN_WINDOW_MS),
                      nowMs,
                    ],
                  }));
                  yield* Effect.logInfo("Slack Socket Mode received disconnect", { reason });
                }),
                tryEnqueueEventsApi: (envelope) =>
                  Queue.offerUnsafe(inboundQueue, { _tag: "events_api", envelope }),
                tryEnqueueInteractive: (envelope) =>
                  Queue.offerUnsafe(inboundQueue, { _tag: "interactive", envelope }),
              },
            })
            .pipe(
              Effect.map((outcome) => ({ ok: true as const, reason: outcome.reason })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            );

          if (!sessionResult.ok) {
            if (sessionResult.error.slackError === "app_id_mismatch") {
              // Fatal misconfiguration: stop reconnecting until the operator reconnects valid tokens.
              return;
            }
            const nowMs = yield* nowEpochMs;
            yield* Ref.update(connectionStateRef, (prev) => ({
              ...prev,
              state: "error" as const,
              numConnections: 0,
              lastError: sessionResult.error.message,
              disconnectTimestampsMs: [
                ...pruneWindow(prev.disconnectTimestampsMs, nowMs - CHURN_WINDOW_MS),
                nowMs,
              ],
            }));
            yield* Effect.sleep(Duration.millis(backoffMs));
            backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_BACKOFF_MS);
          } else {
            // Graceful refresh_requested reconnects quickly; other disconnects use gentle backoff.
            const delayMs =
              sessionResult.reason === "refresh_requested" ? 250 : INITIAL_RECONNECT_BACKOFF_MS;
            yield* Effect.sleep(Duration.millis(delayMs));
          }
        }
      }).pipe(Effect.ignoreCause);

      const fiber = yield* Effect.forkDetach(loop);
      yield* Ref.set(socketFiberRef, fiber);
    },
  );

  const completeRelayInstallation = Effect.fn("ProjectHubSlackService.completeRelayInstallation")(
    function* (input: {
      readonly teamId: string;
      readonly teamName: string;
      readonly appId: string;
      readonly botUserId: string;
      readonly slackUserId: string;
      readonly slackUserDisplayName: string | null;
      readonly grantedScopes?: ReadonlyArray<string> | undefined;
      readonly relayConfig: RelayConfigSnapshot | null;
    }) {
      const existingWorkspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));

      const normalizedUserId = input.slackUserId.trim().toUpperCase();
      let resolvedDisplayName = input.slackUserDisplayName?.trim() ?? "";
      if (resolvedDisplayName.length === 0 && input.relayConfig !== null) {
        const fetched = yield* slackClient
          .usersInfo({
            botToken: {
              mode: "relay",
              relayBaseUrl: input.relayConfig.relayUrl,
              environmentCredential: input.relayConfig.environmentCredential,
            },
            user: normalizedUserId,
          })
          .pipe(
            Effect.map((info) => info.displayName.trim()),
            Effect.timeoutOption(Duration.millis(3_000)),
            Effect.orElseSucceed(() => Option.none<string>()),
          );
        if (Option.isSome(fetched) && fetched.value.length > 0) {
          resolvedDisplayName = scrubInlineSecrets(fetched.value);
        }
      }
      const finalDisplayName =
        resolvedDisplayName.length > 0 ? resolvedDisplayName : normalizedUserId;
      const updatedAt = yield* nowIso;
      const grantedScopesJson =
        input.grantedScopes !== undefined ? encodeJson(input.grantedScopes) : null;

      // Commit SQLite first so a failed transaction preserves any active BYO Socket Mode tokens.
      let switchedTeam = existingWorkspace !== null && existingWorkspace.team_id !== input.teamId;
      yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            if (!switchedTeam) {
              const otherTeamRows = yield* db.sql<{ readonly team_id: string }>`
                SELECT team_id FROM hub_slack_users WHERE team_id != ${input.teamId} LIMIT 1
              `;
              switchedTeam = otherTeamRows.length > 0;
            }
            if (existingWorkspace !== null && existingWorkspace.team_id !== input.teamId) {
              yield* db.sql`DELETE FROM hub_slack_workspace`;
            }
            yield* db.sql`DELETE FROM hub_slack_users WHERE team_id != ${input.teamId}`;
            yield* db.sql`DELETE FROM hub_slack_hub_users WHERE team_id != ${input.teamId}`;
            yield* db.sql`DELETE FROM hub_slack_threads WHERE team_id != ${input.teamId}`;
            yield* clearTaskSlackOriginThreads(input.teamId);
            if (switchedTeam) {
              yield* resetWorkspaceScopedHubBindings(updatedAt);
            }
            yield* db.sql`
              INSERT INTO hub_slack_workspace (
                team_id,
                team_name,
                app_id,
                bot_user_id,
                enabled,
                transport_mode,
                installed_by_user_id,
                reauth_reason,
                granted_scopes_json,
                updated_at
              ) VALUES (
                ${input.teamId},
                ${input.teamName},
                ${input.appId},
                ${input.botUserId},
                1,
                'relay',
                ${normalizedUserId},
                NULL,
                ${grantedScopesJson},
                ${updatedAt}
              )
              ON CONFLICT(team_id) DO UPDATE SET
                team_name = excluded.team_name,
                app_id = excluded.app_id,
                bot_user_id = excluded.bot_user_id,
                enabled = 1,
                transport_mode = 'relay',
                installed_by_user_id = excluded.installed_by_user_id,
                reauth_reason = NULL,
                granted_scopes_json = COALESCE(excluded.granted_scopes_json, hub_slack_workspace.granted_scopes_json),
                updated_at = excluded.updated_at
            `;
            yield* db.sql`
              INSERT INTO hub_slack_users (team_id, user_id, display_name, added_by, added_at)
              VALUES (${input.teamId}, ${normalizedUserId}, ${finalDisplayName}, 'slack_oauth', ${updatedAt})
              ON CONFLICT(team_id, user_id) DO UPDATE SET
                display_name = CASE
                  WHEN excluded.display_name != '' AND excluded.display_name != excluded.user_id
                  THEN excluded.display_name
                  ELSE hub_slack_users.display_name
                END
            `;
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "slack.completeRelayOAuth", cause }),
          ),
        );

      yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
      yield* stopSocketLoop();
      yield* removeSecretString(SLACK_APP_TOKEN_SECRET_NAME).pipe(Effect.ignore);
      yield* removeSecretString(SLACK_BOT_TOKEN_SECRET_NAME).pipe(Effect.ignore);

      yield* Ref.set(pendingOAuthAttemptRef, null);
      yield* Ref.set(pendingLinkCodeRef, null);
      if (switchedTeam) {
        clearWorkspaceCaches();
        yield* Ref.set(routingConflictsRef, []);
      }
      yield* hydrateBoundThreads();
      yield* Ref.update(connectionStateRef, (prev) => ({
        ...prev,
        state: "connected" as const,
        numConnections: 0,
        lastError: null,
        lastConnectedAt: updatedAt,
      }));
      // Best-effort sync of pre-existing Hub routing (home channels, shared channels, subteams).
      yield* Effect.forkIn(syncRoutingBestEffort().pipe(Effect.ignoreCause), handlerScope);
    },
  );

  const reconcileRelayStatus = Effect.fn("ProjectHubSlackService.reconcileRelayStatus")(function* (
    relayConfig: RelayConfigSnapshot,
  ) {
    if (!canMutateRemoteRelay()) {
      return;
    }
    const nowMs = yield* nowEpochMs;
    const pendingAttempt = yield* Ref.get(pendingOAuthAttemptRef);
    const hasLiveAttempt = pendingAttempt !== null && nowMs < pendingAttempt.expiresAtMs;
    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    const isActiveRelayWorkspace =
      workspace !== null &&
      workspace.transport_mode === "relay" &&
      workspace.enabled === 1 &&
      workspace.reauth_reason === null;
    if (!hasLiveAttempt && !isActiveRelayWorkspace) {
      return;
    }

    const generationBeforeFetch = yield* Ref.get(relayStateGenerationRef);
    const remoteStatusOpt = yield* fetchRelayStatus(relayConfig);
    if (Option.isNone(remoteStatusOpt)) {
      return;
    }
    const remoteStatus = remoteStatusOpt.value;
    const installation = remoteStatus.installation;

    if (
      hasLiveAttempt &&
      pendingAttempt !== null &&
      remoteStatus.connected &&
      installation !== null &&
      installation.completedAttemptId !== null &&
      constantTimeCodeEquals(pendingAttempt.attemptId, installation.completedAttemptId)
    ) {
      yield* socketControlMutex.withPermits(1)(
        Effect.gen(function* () {
          const currentAttempt = yield* Ref.get(pendingOAuthAttemptRef);
          const currentMs = yield* nowEpochMs;
          if (
            currentAttempt === null ||
            currentMs >= currentAttempt.expiresAtMs ||
            !constantTimeCodeEquals(currentAttempt.attemptId, installation.completedAttemptId!)
          ) {
            if (currentAttempt !== null && currentMs >= currentAttempt.expiresAtMs) {
              yield* Ref.set(pendingOAuthAttemptRef, null);
            }
            return;
          }
          yield* completeRelayInstallation({
            teamId: installation.teamId,
            teamName: installation.teamName,
            appId: installation.appId,
            botUserId: installation.botUserId,
            slackUserId: installation.slackUserId,
            slackUserDisplayName: null,
            ...(installation.grantedScopes !== undefined
              ? { grantedScopes: installation.grantedScopes }
              : {}),
            relayConfig,
          }).pipe(Effect.ignore);
        }),
      );
      return;
    }

    if (isActiveRelayWorkspace && workspace !== null) {
      if (installation !== null && installation.status === "active") {
        if (installation.grantedScopes !== undefined) {
          const nextScopesJson = encodeJson(installation.grantedScopes);
          if (workspace.granted_scopes_json !== nextScopesJson) {
            const updatedAt = yield* nowIso;
            yield* db.sql`
              UPDATE hub_slack_workspace
              SET granted_scopes_json = ${nextScopesJson}, updated_at = ${updatedAt}
              WHERE team_id = ${workspace.team_id}
                AND transport_mode = 'relay'
            `.pipe(Effect.ignore);
          }
        }
        return;
      }
      if (installation === null || installation.status === "reauth_required") {
        yield* socketControlMutex.withPermits(1)(
          Effect.gen(function* () {
            const currentGeneration = yield* Ref.get(relayStateGenerationRef);
            if (currentGeneration !== generationBeforeFetch) {
              return;
            }
            const currentWorkspace = yield* readWorkspaceRow().pipe(
              Effect.orElseSucceed(() => null),
            );
            if (
              currentWorkspace === null ||
              currentWorkspace.transport_mode !== "relay" ||
              currentWorkspace.enabled !== 1 ||
              currentWorkspace.reauth_reason !== null ||
              currentWorkspace.team_id !== workspace.team_id
            ) {
              return;
            }
            const currentPending = yield* Ref.get(pendingOAuthAttemptRef);
            const currentMs = yield* nowEpochMs;
            if (currentPending !== null && currentMs < currentPending.expiresAtMs) {
              return;
            }
            if (installation === null) {
              yield* db.sql`
                DELETE FROM hub_slack_workspace
                WHERE team_id = ${currentWorkspace.team_id}
                  AND transport_mode = 'relay'
              `.pipe(Effect.ignore);
              yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
              yield* Ref.set(pendingLinkCodeRef, null);
              yield* Ref.set(routingConflictsRef, []);
              clearWorkspaceCaches();
              yield* Ref.update(connectionStateRef, (prev) => ({
                ...prev,
                state: "disconnected" as const,
                numConnections: 0,
                lastError: null,
              }));
            } else {
              yield* markWorkspaceReauthRequired(currentWorkspace.team_id, "tokens_revoked");
            }
          }),
        );
      }
    }
  });

  const getStatusInternal = Effect.fn("ProjectHubSlackService.getStatus")(function* (options: {
    readonly reconcileRelay: boolean;
  }) {
    const copiedStateBlocked = stateOwnership.copiedFrom !== null;
    const policyDeniedBy = getPolicyDeniedBy();
    const relayConfig = yield* readRelayConfigSnapshot();
    const relayAvailable = relayConfig !== null;

    if (
      options.reconcileRelay &&
      !copiedStateBlocked &&
      policyDeniedBy === null &&
      relayConfig !== null
    ) {
      yield* reconcileRelayStatus(relayConfig);
    }

    const workspace = yield* readWorkspaceRow();
    const [appToken, botToken, hubs, tunnelReachable] = yield* Effect.all([
      readSecretString(SLACK_APP_TOKEN_SECRET_NAME),
      readSecretString(SLACK_BOT_TOKEN_SECRET_NAME),
      loadHubConfigs(workspace?.team_id ?? null),
      readTunnelReachable(relayConfig),
    ]);
    const users =
      workspace === null
        ? []
        : (yield* db.sql<SlackUserRow>`
            SELECT team_id, user_id, display_name, added_by, added_at
            FROM hub_slack_users
            WHERE team_id = ${workspace.team_id}
            ORDER BY added_at ASC, user_id ASC
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.listUsers", cause }),
            ),
          )).map((row): ProjectHubSlackUser => ({
            userId: row.user_id,
            displayName: row.display_name,
            addedBy: row.added_by,
            addedAt: row.added_at,
          }));

    const runtime = yield* Ref.get(connectionStateRef);
    const nowMs = yield* nowEpochMs;
    const recentDisconnects = pruneWindow(runtime.disconnectTimestampsMs, nowMs - CHURN_WINDOW_MS);

    let pendingLinkCode = yield* Ref.get(pendingLinkCodeRef);
    if (
      pendingLinkCode !== null &&
      (nowMs > pendingLinkCode.expiresAtMs || pendingLinkCode.remainingAttempts <= 0)
    ) {
      pendingLinkCode = null;
      yield* Ref.set(pendingLinkCodeRef, null);
    }

    let pendingAttempt = yield* Ref.get(pendingOAuthAttemptRef);
    if (pendingAttempt !== null && nowMs >= pendingAttempt.expiresAtMs) {
      pendingAttempt = null;
      yield* Ref.set(pendingOAuthAttemptRef, null);
    }

    const workspaceTransportMode: ProjectHubSlackTransportMode | null =
      workspace !== null ? normalizeTransportMode(workspace.transport_mode) : null;
    const useRelayLifecycle = workspaceTransportMode === "relay" || pendingAttempt !== null;
    const transportMode: ProjectHubSlackTransportMode = useRelayLifecycle
      ? "relay"
      : workspaceTransportMode === "socket_mode"
        ? "socket_mode"
        : relayAvailable
          ? "relay"
          : "socket_mode";

    let configured: boolean;
    let enabled: boolean;
    let connectionState: ProjectHubSlackConnectionState;
    let reauthReason: ProjectHubSlackReauthReason | null = null;
    let installedByUserId: string | null = null;

    if (useRelayLifecycle) {
      const lifecycle = deriveRelaySlackLifecycle({
        workspace,
        pendingAttempt,
        relayAvailable,
        tunnelReachable,
        nowMs,
      });
      configured = workspace !== null && workspaceTransportMode === "relay";
      enabled = lifecycle.state === "connected";
      reauthReason = lifecycle.state === "reauth_required" ? lifecycle.reason : null;
      installedByUserId =
        workspace !== null && workspaceTransportMode === "relay"
          ? workspace.installed_by_user_id
          : null;
      connectionState = copiedStateBlocked
        ? "paused_copied_state"
        : policyDeniedBy !== null
          ? "policy_disabled"
          : lifecycle.state;
    } else {
      configured = workspace !== null && appToken !== null && botToken !== null;
      enabled = workspace !== null && configured && workspace.enabled === 1;
      connectionState = copiedStateBlocked
        ? "paused_copied_state"
        : policyDeniedBy !== null
          ? "policy_disabled"
          : enabled
            ? runtime.state
            : "disconnected";
    }

    const grantedScopes = parseGrantedScopesJson(workspace?.granted_scopes_json);
    const derivedCaps = deriveSlackCapabilities(transportMode, grantedScopes);
    const routingConflicts = yield* Ref.get(routingConflictsRef);

    return {
      configured,
      enabled,
      transportMode,
      relayAvailable,
      tunnelReachable,
      connectionState,
      copiedStateBlocked,
      policyDeniedBy,
      teamId: workspace?.team_id ?? null,
      teamName: workspace?.team_name ?? null,
      appId: workspace?.app_id ?? null,
      botUserId: workspace?.bot_user_id ?? null,
      installedByUserId,
      reauthReason,
      ...(grantedScopes !== null ? { grantedScopes } : {}),
      ...(configured ? { capabilities: derivedCaps.capabilities } : {}),
      ...(configured && transportMode === "relay"
        ? { needsScopeUpgrade: derivedCaps.needsScopeUpgrade }
        : {}),
      ...(routingConflicts.length > 0 ? { routingConflicts } : {}),
      appTokenLast4: maskTokenLast4(appToken),
      botTokenLast4: maskTokenLast4(botToken),
      numConnections: transportMode === "socket_mode" ? runtime.numConnections : 0,
      multiConnectionWarning:
        transportMode === "socket_mode" &&
        (runtime.numConnections > 1 || recentDisconnects.length >= CHURN_THRESHOLD),
      lastError: transportMode === "socket_mode" ? runtime.lastError : null,
      lastConnectedAt: runtime.lastConnectedAt,
      users,
      hubs,
      pendingLinkCode:
        pendingLinkCode === null
          ? null
          : {
              expiresAt: isoFromEpochMs(pendingLinkCode.expiresAtMs),
              remainingAttempts: pendingLinkCode.remainingAttempts,
            },
      manifestYaml: SLACK_APP_MANIFEST_YAML,
      createAppUrl: buildSlackCreateAppUrl(SLACK_APP_MANIFEST_YAML),
    };
  });

  const getStatus: ProjectHubSlackService["Service"]["getStatus"] = () =>
    getStatusInternal({ reconcileRelay: true });

  const getHubStatusSummary: ProjectHubSlackService["Service"]["getHubStatusSummary"] = Effect.fn(
    "ProjectHubSlackService.getHubStatusSummary",
  )(function* (projectId) {
    const workspace = yield* readWorkspaceRow();
    const hubRows = yield* db.sql<{
      readonly enabled: number;
      readonly handle: string | null;
      readonly home_channel_id: string | null;
      readonly shared_home_channel: number;
      readonly alias_subteam_id: string | null;
      readonly access_policy_mode: string;
    }>`
      SELECT
        enabled,
        handle,
        home_channel_id,
        shared_home_channel,
        alias_subteam_id,
        access_policy_mode
      FROM hub_slack_hubs
      WHERE project_id = ${projectId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "slack.getHubStatusSummary", cause }),
      ),
    );
    const hubRow = hubRows[0];
    const transportMode: ProjectHubSlackTransportMode =
      workspace !== null ? normalizeTransportMode(workspace.transport_mode) : "socket_mode";
    const runtime = yield* Ref.get(connectionStateRef);
    const connected =
      stateOwnership.copiedFrom === null &&
      getPolicyDeniedBy() === null &&
      workspace !== null &&
      workspace.enabled === 1 &&
      (transportMode === "relay"
        ? workspace.reauth_reason === null
        : runtime.state === "connected");
    const grantedScopes = parseGrantedScopesJson(workspace?.granted_scopes_json);
    const derivedCaps = deriveSlackCapabilities(transportMode, grantedScopes);

    return {
      connected,
      transportMode,
      enabled: hubRow?.enabled === 1,
      handle: hubRow?.handle ?? null,
      homeChannelId: hubRow?.home_channel_id ?? null,
      sharedHomeChannel: hubRow?.shared_home_channel === 1,
      aliasSubteamId: hubRow?.alias_subteam_id ?? null,
      accessPolicyMode: normalizeAccessPolicyMode(hubRow?.access_policy_mode),
      needsScopeUpgrade:
        transportMode === "relay" && workspace !== null && derivedCaps.needsScopeUpgrade,
    };
  });

  const listDirectory: ProjectHubSlackService["Service"]["listDirectory"] = Effect.fn(
    "ProjectHubSlackService.listDirectory",
  )(function* (input) {
    if (stateOwnership.copiedFrom !== null) {
      return yield* new ProjectHubConflictError({
        entity: "SlackWorkspace",
        id: "singleton",
        reason: "Cannot load Slack directory while running on copied server state.",
      });
    }
    const deniedBy = getPolicyDeniedBy();
    if (deniedBy !== null) {
      return yield* new ProjectHubValidationError({
        field: "managedPolicy",
        reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
      });
    }
    const workspace = yield* readWorkspaceRow();
    if (workspace === null || workspace.enabled !== 1) {
      return yield* new ProjectHubValidationError({
        field: "workspace",
        reason: "Connect Slack before loading the workspace directory.",
      });
    }

    if (workspace.transport_mode === "relay") {
      if (workspace.reauth_reason !== null) {
        return yield* new ProjectHubValidationError({
          field: "workspace",
          reason: "Reconnect Slack before loading the workspace directory.",
        });
      }
      const relayConfig = yield* readRelayConfigSnapshot();
      if (relayConfig === null) {
        return yield* new ProjectHubValidationError({
          field: "relay",
          reason: "T3 Connect link is unavailable. Re-link T3 Connect to load Slack directory.",
        });
      }
      const directory = yield* makeRelayEnvironmentClient({
        url: relayConfig.relayUrl,
        environmentCredential: relayConfig.environmentCredential,
      }).pipe(
        provideRelayHttp,
        Effect.flatMap((client) =>
          client.slackServer.getSlackDirectory({
            query: input?.refresh === true ? { refresh: "1" } : {},
          }),
        ),
        Effect.timeout(Duration.millis(RELAY_CONTROL_TIMEOUT_MS)),
        Effect.mapError((error) => {
          const tagged = readTaggedRelayError(error);
          if (tagged.tag === "RelaySlackReauthRequiredError") {
            return new ProjectHubValidationError({
              field: "workspace",
              reason: "Slack authorization expired. Reconnect Slack to load the directory.",
            });
          }
          if (tagged.tag === "RelayRateLimitedError") {
            return new ProjectHubValidationError({
              field: "directory",
              reason: "Slack directory refresh is rate-limited. Wait a moment and try again.",
            });
          }
          return new ProjectHubValidationError({
            field: "directory",
            reason: "Could not load Slack workspace directory from relay.",
          });
        }),
      );
      return directory;
    }

    // BYO Socket Mode: query Slack Web API directly with short-lived per-team cache.
    const nowMs = yield* nowEpochMs;
    const cached = byoDirectoryCache.get(workspace.team_id);
    if (input?.refresh !== true && cached !== undefined && cached.expiresAtMs > nowMs) {
      return cached.directory;
    }
    const botToken = yield* readSecretString(SLACK_BOT_TOKEN_SECRET_NAME);
    if (botToken === null) {
      return yield* new ProjectHubValidationError({
        field: "botToken",
        reason: "Bot User OAuth Token is missing. Reconnect Slack Socket Mode.",
      });
    }
    if (slackClient.usersList === undefined) {
      return yield* new ProjectHubValidationError({
        field: "directory",
        reason: "Slack directory listing is unavailable in this environment.",
      });
    }

    const users: Array<{
      readonly userId: string;
      readonly displayName: string;
      readonly realName: string;
      readonly handle: string;
      readonly avatarUrl: string | null;
      readonly isGuest: boolean;
    }> = [];
    const seenUserIds = new Set<string>();
    const seenCursors = new Set<string>();
    let userCursor: string | undefined = undefined;
    let truncated = false;
    for (let page = 0; page < BYO_DIRECTORY_MAX_USERS_PAGES; page += 1) {
      const pageRes: SlackClient.SlackUsersListResult = yield* slackClient
        .usersList({
          botToken,
          limit: 200,
          ...(userCursor !== undefined ? { cursor: userCursor } : {}),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "directory",
                reason: error.message,
              }),
          ),
        );
      for (const member of pageRes.members) {
        if (
          member.deleted ||
          member.isBot ||
          member.isAppUser ||
          member.isStranger ||
          member.userId === "USLACKBOT" ||
          (member.teamId !== null && member.teamId !== workspace.team_id) ||
          seenUserIds.has(member.userId)
        ) {
          continue;
        }
        seenUserIds.add(member.userId);
        users.push({
          userId: member.userId,
          displayName: scrubInlineSecrets(member.displayName),
          realName: scrubInlineSecrets(member.realName),
          handle: member.handle,
          avatarUrl: member.avatarUrl,
          isGuest: member.isGuest,
        });
        if (users.length >= BYO_DIRECTORY_MAX_USERS) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
      const next = pageRes.nextCursor?.trim() ?? "";
      if (next.length === 0 || seenCursors.has(next)) break;
      if (page === BYO_DIRECTORY_MAX_USERS_PAGES - 1) {
        truncated = true;
        break;
      }
      seenCursors.add(next);
      userCursor = next;
    }

    const userGroups: Array<{
      readonly id: string;
      readonly handle: string;
      readonly name: string;
      readonly userCount: number;
    }> = [];
    if (slackClient.usergroupsList !== undefined) {
      const ugRes = yield* slackClient
        .usergroupsList({ botToken })
        .pipe(Effect.orElseSucceed(() => ({ usergroups: [] })));
      for (const group of ugRes.usergroups) {
        if (group.disabled) continue;
        userGroups.push({
          id: group.id,
          handle: group.handle,
          name: scrubInlineSecrets(group.name),
          userCount: group.userCount,
        });
      }
    }

    const channels: Array<{
      readonly id: string;
      readonly name: string;
      readonly isPrivate: boolean;
    }> = [];
    if (slackClient.usersConversations !== undefined) {
      const seenChannelIds = new Set<string>();
      const seenChannelCursors = new Set<string>();
      let chanCursor: string | undefined = undefined;
      for (let page = 0; page < BYO_DIRECTORY_MAX_CONVERSATIONS_PAGES; page += 1) {
        const pageRes: SlackClient.SlackUsersConversationsResult | null = yield* slackClient
          .usersConversations({
            botToken,
            limit: 200,
            ...(chanCursor !== undefined ? { cursor: chanCursor } : {}),
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (pageRes === null) break;
        for (const ch of pageRes.channels) {
          if (ch.isArchived || seenChannelIds.has(ch.id)) continue;
          seenChannelIds.add(ch.id);
          channels.push({
            id: ch.id,
            name: scrubInlineSecrets(ch.name),
            isPrivate: ch.isPrivate,
          });
        }
        const next: string = pageRes.nextCursor?.trim() ?? "";
        if (next.length === 0 || seenChannelCursors.has(next)) break;
        seenChannelCursors.add(next);
        chanCursor = next;
      }
    }

    const directory: ProjectHubSlackDirectory = {
      users,
      userGroups,
      channels,
      fetchedAt: yield* nowIso,
      ...(truncated ? { truncated: true } : {}),
    };
    byoDirectoryCache.set(workspace.team_id, {
      directory,
      expiresAtMs: nowMs + BYO_DIRECTORY_CACHE_TTL_MS,
    });
    return directory;
  });

  const startOAuth: ProjectHubSlackService["Service"]["startOAuth"] = Effect.fn(
    "ProjectHubSlackService.startOAuth",
  )(function* (input) {
    return yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        if (stateOwnership.copiedFrom !== null) {
          return yield* new ProjectHubConflictError({
            entity: "SlackWorkspace",
            id: "singleton",
            reason:
              "Cannot connect to Slack while running on copied server state. Adopt or run on the primary environment instead.",
          });
        }
        const deniedBy = getPolicyDeniedBy();
        if (deniedBy !== null) {
          return yield* new ProjectHubValidationError({
            field: "managedPolicy",
            reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
          });
        }
        const relayConfig = yield* readRelayConfigSnapshot();
        if (relayConfig === null) {
          return yield* new ProjectHubValidationError({
            field: "relay",
            reason:
              "Link this environment to T3 Connect in Settings → Connections before using 1-click Slack setup.",
          });
        }

        const attemptId = yield* secureRandom
          .uuidV4()
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.startOAuth.uuid", cause }),
            ),
          );
        const started = yield* makeRelayEnvironmentClient({
          url: relayConfig.relayUrl,
          environmentCredential: relayConfig.environmentCredential,
        }).pipe(
          provideRelayHttp,
          Effect.flatMap((client) =>
            client.slackServer.startSlackOAuth({
              payload: {
                userId: relayConfig.cloudUserId,
                clientAttemptId: attemptId,
                returnSurface: input?.returnSurface ?? "web",
              },
            }),
          ),
          Effect.timeout(Duration.millis(RELAY_CONTROL_TIMEOUT_MS)),
          Effect.mapError((error) => {
            const tagged = readTaggedRelayError(error);
            if (tagged.tag === "RelaySlackNotConfiguredError") {
              return new ProjectHubValidationError({
                field: "relay",
                reason: "1-click Slack OAuth is not configured on this relay yet.",
              });
            }
            if (tagged.tag === "RelayAuthInvalidError") {
              return new ProjectHubValidationError({
                field: "relay",
                reason:
                  "This environment's T3 Connect link is no longer active. Re-link T3 Connect in Settings → Connections.",
              });
            }
            if (tagged.tag === "RelayUserNotAllowedError") {
              return new ProjectHubValidationError({
                field: "relay",
                reason: "Your account is not permitted to connect Slack on this relay.",
              });
            }
            if (tagged.tag === "RelayRateLimitedError") {
              return new ProjectHubValidationError({
                field: "relay",
                reason: "Too many Slack connect attempts. Please wait a minute and try again.",
              });
            }
            return new ProjectHubValidationError({
              field: "relay",
              reason: "Could not start Slack OAuth via relay. Check your connection and try again.",
            });
          }),
        );

        const nowMs = yield* nowEpochMs;
        yield* Ref.set(pendingOAuthAttemptRef, {
          attemptId,
          startedAtMs: nowMs,
          expiresAtMs: nowMs + OAUTH_ATTEMPT_TTL_MS,
        });
        const status = yield* getStatusInternal({ reconcileRelay: false });
        return {
          authorizeUrl: started.authorizeUrl,
          expiresAt: started.expiresAt,
          status,
        };
      }),
    );
  });

  const handleRelayEvent: ProjectHubSlackService["Service"]["handleRelayEvent"] = Effect.fn(
    "ProjectHubSlackService.handleRelayEvent",
  )(function* (input): Effect.fn.Return<SlackRelayEventHandleResult> {
    if (stateOwnership.copiedFrom !== null) {
      return { accepted: false, status: 403, reason: "copied_state" };
    }
    if (getPolicyDeniedBy() !== null) {
      return { accepted: false, status: 403, reason: "policy_disabled" };
    }
    if (
      Option.isNone(secretStoreOpt) ||
      Option.isNone(serverEnvOpt) ||
      Option.isNone(signatureOpt) ||
      Option.isNone(digestOpt)
    ) {
      return { accepted: false, status: 503, reason: "missing_auth_dependencies" };
    }

    const proofToken = input.proofToken.trim();
    if (proofToken.length === 0) {
      return { accepted: false, status: 401, reason: "missing_proof" };
    }

    const [publicKey, issuerSecret, relayUrlSecret, cloudUserId, revokedRaw] = yield* Effect.all(
      [
        readSecretStringSafe(CLOUD_MINT_PUBLIC_KEY),
        readSecretStringSafe(RELAY_ISSUER_SECRET),
        readSecretStringSafe(RELAY_URL_SECRET),
        readSecretStringSafe(CLOUD_LINKED_USER_ID),
        readSecretStringSafe(CLOUD_LINK_REVOKED),
      ],
      { concurrency: 5 },
    );
    const relayIssuer = issuerSecret ?? relayUrlSecret;
    if (revokedRaw !== null || publicKey === null || relayIssuer === null || cloudUserId === null) {
      return { accepted: false, status: 401, reason: "relay_not_linked" };
    }

    const environmentId = yield* serverEnvOpt.value.getEnvironmentId.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (environmentId === null) {
      return { accepted: false, status: 503, reason: "missing_environment_id" };
    }

    const verified = yield* verifyRelayJwt(RelaySlackEventProofPayload, {
      publicKey,
      token: proofToken,
      typ: RELAY_SLACK_EVENT_TYP,
      issuer: normalizeRelayIssuer(relayIssuer),
      audience: `t3-env:${environmentId}`,
      maxTokenAge: RELAY_PROOF_MAX_AGE,
    }).pipe(Effect.provideService(Signature.Signature, signatureOpt.value), Effect.option);

    if (Option.isNone(verified)) {
      return { accepted: false, status: 401, reason: "invalid_proof" };
    }
    const claims = verified.value;
    if (claims.environmentId !== environmentId || claims.sub !== cloudUserId) {
      return { accepted: false, status: 401, reason: "invalid_claims" };
    }

    const computedSha256 = yield* digestOpt.value
      .digestHex(Digest.sha256, input.rawBodyBytes)
      .pipe(Effect.option);
    if (
      Option.isNone(computedSha256) ||
      !constantTimeCodeEquals(claims.bodySha256.toLowerCase(), computedSha256.value.toLowerCase())
    ) {
      return { accepted: false, status: 401, reason: "body_hash_mismatch" };
    }

    const nowMs = yield* nowEpochMs;
    if (hasSeenRelayProofJti(claims.jti, nowMs)) {
      return { accepted: false, status: 401, reason: "replayed_proof" };
    }

    const envelopeOpt = yield* decodeRelaySlackDeliveryEnvelopeJson(input.rawBodyText).pipe(
      Effect.option,
    );
    if (Option.isNone(envelopeOpt)) {
      return { accepted: false, status: 400, reason: "invalid_body" };
    }
    const envelope = envelopeOpt.value;
    if (envelope.kind !== claims.kind || envelope.deliveryId !== claims.deliveryId) {
      return { accepted: false, status: 401, reason: "claim_mismatch" };
    }
    recordRelayProofJti(claims.jti, nowMs);

    if (envelope.kind === "oauth_completed") {
      const relayConfig = yield* readRelayConfigSnapshot();
      return yield* socketControlMutex.withPermits(1)(
        Effect.gen(function* () {
          const pending = yield* Ref.get(pendingOAuthAttemptRef);
          const currentMs = yield* nowEpochMs;
          if (
            pending === null ||
            currentMs >= pending.expiresAtMs ||
            !constantTimeCodeEquals(pending.attemptId, envelope.clientAttemptId)
          ) {
            if (pending !== null && currentMs >= pending.expiresAtMs) {
              yield* Ref.set(pendingOAuthAttemptRef, null);
            }
            return {
              accepted: false as const,
              status: 403 as const,
              reason: "unexpected_oauth_completion",
            };
          }
          const completed = yield* completeRelayInstallation({
            teamId: envelope.teamId,
            teamName: envelope.teamName,
            appId: envelope.appId,
            botUserId: envelope.botUserId,
            slackUserId: envelope.slackUserId,
            slackUserDisplayName: envelope.slackUserDisplayName,
            ...(envelope.grantedScopes !== undefined
              ? { grantedScopes: envelope.grantedScopes }
              : {}),
            relayConfig,
          }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!completed) {
            return {
              accepted: false as const,
              status: 503 as const,
              reason: "persistence_failed",
            };
          }
          return { accepted: true as const, kind: "oauth_completed" as const };
        }),
      );
    }

    if (envelope.kind === "revoked" || envelope.kind === "superseded") {
      const relayConfig = yield* readRelayConfigSnapshot();
      return yield* socketControlMutex.withPermits(1)(
        Effect.gen(function* () {
          const currentWorkspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
          if (
            currentWorkspace === null ||
            currentWorkspace.transport_mode !== "relay" ||
            currentWorkspace.team_id !== envelope.teamId
          ) {
            return { accepted: true as const, kind: envelope.kind };
          }
          if (relayConfig === null) {
            return {
              accepted: false as const,
              status: 503 as const,
              reason: "relay_status_unavailable",
            };
          }
          const remoteStatusOpt = yield* fetchRelayStatus(relayConfig);
          if (Option.isNone(remoteStatusOpt)) {
            return {
              accepted: false as const,
              status: 503 as const,
              reason: "relay_status_unavailable",
            };
          }
          const remote = remoteStatusOpt.value;
          const inst = remote.installation;
          if (
            remote.connected &&
            inst !== null &&
            inst.status === "active" &&
            inst.teamId === currentWorkspace.team_id
          ) {
            return { accepted: true as const, kind: envelope.kind };
          }
          if (
            envelope.kind === "superseded" &&
            inst !== null &&
            inst.teamId === currentWorkspace.team_id &&
            inst.installationId !== envelope.installationId
          ) {
            return { accepted: true as const, kind: envelope.kind };
          }
          if (envelope.kind === "revoked") {
            yield* markWorkspaceReauthRequired(currentWorkspace.team_id, envelope.reason);
            return { accepted: true as const, kind: "revoked" as const };
          }
          yield* db.sql`
            DELETE FROM hub_slack_workspace
            WHERE team_id = ${currentWorkspace.team_id}
              AND transport_mode = 'relay'
          `.pipe(Effect.ignore);
          yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
          yield* Ref.set(pendingLinkCodeRef, null);
          yield* Ref.set(routingConflictsRef, []);
          clearWorkspaceCaches();
          yield* Ref.update(connectionStateRef, (prev) => ({
            ...prev,
            state: "disconnected" as const,
            numConnections: 0,
            lastError: null,
          }));
          return { accepted: true as const, kind: "superseded" as const };
        }),
      );
    }

    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    if (
      workspace === null ||
      workspace.enabled !== 1 ||
      workspace.transport_mode !== "relay" ||
      workspace.reauth_reason !== null ||
      workspace.team_id !== envelope.teamId
    ) {
      return { accepted: false, status: 403, reason: "workspace_not_active" };
    }

    if (envelope.kind === "events_api") {
      if (
        envelope.envelope === null ||
        typeof envelope.envelope !== "object" ||
        Array.isArray(envelope.envelope)
      ) {
        return { accepted: false, status: 400, reason: "invalid_events_api_payload" };
      }
      const enqueued = Queue.offerUnsafe(inboundQueue, {
        _tag: "events_api",
        envelope: envelope.envelope as SlackEventsApiEnvelope,
      });
      if (!enqueued) {
        return { accepted: false, status: 503, reason: "inbound_queue_full" };
      }
      return { accepted: true, kind: "events_api" };
    }

    if (
      envelope.payload === null ||
      typeof envelope.payload !== "object" ||
      Array.isArray(envelope.payload)
    ) {
      return { accepted: false, status: 400, reason: "invalid_interactive_payload" };
    }
    const enqueued = Queue.offerUnsafe(inboundQueue, {
      _tag: "interactive",
      envelope: envelope.payload as SlackInteractiveEnvelope,
    });
    if (!enqueued) {
      return { accepted: false, status: 503, reason: "inbound_queue_full" };
    }
    return { accepted: true, kind: "interactive" };
  });

  const connect: ProjectHubSlackService["Service"]["connect"] = Effect.fn(
    "ProjectHubSlackService.connect",
  )(function* (input) {
    return yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        if (stateOwnership.copiedFrom !== null) {
          return yield* new ProjectHubConflictError({
            entity: "SlackWorkspace",
            id: "singleton",
            reason:
              "Cannot connect to Slack while running on copied server state. Adopt or run on the primary environment instead.",
          });
        }
        const deniedBy = getPolicyDeniedBy();
        if (deniedBy !== null) {
          return yield* new ProjectHubValidationError({
            field: "managedPolicy",
            reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
          });
        }

        const existingAppToken = yield* readSecretString(SLACK_APP_TOKEN_SECRET_NAME);
        const existingBotToken = yield* readSecretString(SLACK_BOT_TOKEN_SECRET_NAME);
        const appToken = (input.appToken ?? existingAppToken ?? "").trim();
        const botToken = (input.botToken ?? existingBotToken ?? "").trim();

        if (!appToken.startsWith("xapp-")) {
          return yield* new ProjectHubValidationError({
            field: "appToken",
            reason: "App-Level Token must start with 'xapp-'.",
          });
        }
        if (!botToken.startsWith("xoxb-")) {
          return yield* new ProjectHubValidationError({
            field: "botToken",
            reason: "Bot User OAuth Token must start with 'xoxb-'.",
          });
        }

        const authResult = yield* slackClient.authTest(botToken).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "botToken",
                reason: error.message,
              }),
          ),
        );

        const tokenAppId = extractAppIdFromAppToken(appToken);
        if (tokenAppId === null) {
          return yield* new ProjectHubValidationError({
            field: "appToken",
            reason: "App-Level Token must include a valid Slack App ID (format 'xapp-1-A...-...').",
          });
        }
        if (authResult.botId === null || authResult.botId.trim().length === 0) {
          return yield* new ProjectHubValidationError({
            field: "botToken",
            reason:
              "Slack auth.test did not return a bot_id. Verify you pasted a Bot User OAuth Token (xoxb-) from the same Slack app as your App-Level Token.",
          });
        }
        const botInfo = yield* slackClient.botsInfo({ botToken, botId: authResult.botId }).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "botToken",
                reason:
                  error.slackError === "missing_scope"
                    ? "Bot User OAuth Token is missing the 'users:read' scope required to verify it belongs to the same Slack app as the App-Level Token. Update your Slack app manifest and reinstall the app."
                    : error.message,
              }),
          ),
        );
        const verifiedBotAppId = botInfo.appId?.trim().toUpperCase() ?? null;
        if (verifiedBotAppId === null || verifiedBotAppId.length === 0) {
          return yield* new ProjectHubValidationError({
            field: "botToken",
            reason:
              "Could not verify the Bot User OAuth Token's Slack App ID via bots.info. Ensure the app has the 'users:read' scope and belongs to the same Slack app as the App-Level Token.",
          });
        }
        if (verifiedBotAppId !== tokenAppId) {
          return yield* new ProjectHubValidationError({
            field: "appToken",
            reason: `App-Level Token (${tokenAppId}) and Bot User OAuth Token (${verifiedBotAppId}) belong to different Slack apps.`,
          });
        }

        yield* slackClient.openSocketConnection(appToken).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "appToken",
                reason: error.message,
              }),
          ),
        );

        const existingWorkspace = yield* readWorkspaceRow();
        const pendingAttempt = yield* Ref.get(pendingOAuthAttemptRef);
        if (existingWorkspace?.transport_mode === "relay" || pendingAttempt !== null) {
          yield* Ref.set(pendingOAuthAttemptRef, null);
          yield* disconnectRelayInstallationBestEffort();
        }

        const appId = verifiedBotAppId;
        const enabled = input.enabled !== false;
        const updatedAt = yield* nowIso;

        yield* writeSecretString(SLACK_APP_TOKEN_SECRET_NAME, appToken);
        yield* writeSecretString(SLACK_BOT_TOKEN_SECRET_NAME, botToken);

        let switchedTeam =
          existingWorkspace !== null && existingWorkspace.team_id !== authResult.teamId;
        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              if (!switchedTeam) {
                const otherTeamRows = yield* db.sql<{ readonly team_id: string }>`
                  SELECT team_id FROM hub_slack_users WHERE team_id != ${authResult.teamId} LIMIT 1
                `;
                switchedTeam = otherTeamRows.length > 0;
              }
              if (existingWorkspace !== null && existingWorkspace.team_id !== authResult.teamId) {
                yield* db.sql`DELETE FROM hub_slack_workspace`;
              }
              yield* db.sql`DELETE FROM hub_slack_users WHERE team_id != ${authResult.teamId}`;
              yield* db.sql`DELETE FROM hub_slack_hub_users WHERE team_id != ${authResult.teamId}`;
              yield* db.sql`DELETE FROM hub_slack_threads WHERE team_id != ${authResult.teamId}`;
              yield* clearTaskSlackOriginThreads(authResult.teamId);
              if (switchedTeam) {
                yield* resetWorkspaceScopedHubBindings(updatedAt);
              }
              yield* db.sql`
                INSERT INTO hub_slack_workspace (
                  team_id,
                  team_name,
                  app_id,
                  bot_user_id,
                  enabled,
                  transport_mode,
                  installed_by_user_id,
                  reauth_reason,
                  updated_at
                ) VALUES (
                  ${authResult.teamId},
                  ${authResult.teamName},
                  ${appId},
                  ${authResult.botUserId},
                  ${enabled ? 1 : 0},
                  'socket_mode',
                  NULL,
                  NULL,
                  ${updatedAt}
                )
                ON CONFLICT(team_id) DO UPDATE SET
                  team_name = excluded.team_name,
                  app_id = excluded.app_id,
                  bot_user_id = excluded.bot_user_id,
                  enabled = excluded.enabled,
                  transport_mode = 'socket_mode',
                  installed_by_user_id = NULL,
                  reauth_reason = NULL,
                  updated_at = excluded.updated_at
              `;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.saveWorkspace", cause }),
            ),
          );

        yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
        yield* hydrateBoundThreads();
        if (switchedTeam) {
          clearWorkspaceCaches();
        }
        yield* Ref.set(routingConflictsRef, []);
        yield* enabled ? startSocketLoopIfReady() : stopSocketLoop();

        return yield* getStatusInternal({ reconcileRelay: false });
      }),
    );
  });

  const disconnect: ProjectHubSlackService["Service"]["disconnect"] = Effect.fn(
    "ProjectHubSlackService.disconnect",
  )(function* (input) {
    return yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        const existingWorkspace = yield* readWorkspaceRow();
        const pendingAttempt = yield* Ref.get(pendingOAuthAttemptRef);

        // Explicit cancel of an in-flight OAuth attempt preserves any pre-existing workspace.
        if (pendingAttempt !== null && input?.clearTokens === false) {
          yield* Ref.set(pendingOAuthAttemptRef, null);
          yield* disconnectRelayInstallationBestEffort();
          return yield* getStatusInternal({ reconcileRelay: false });
        }

        yield* Ref.set(pendingOAuthAttemptRef, null);
        yield* stopSocketLoop();
        const updatedAt = yield* nowIso;
        yield* Ref.set(pendingLinkCodeRef, null);

        if (existingWorkspace?.transport_mode === "relay") {
          yield* disconnectRelayInstallationBestEffort();
          yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                yield* db.sql`DELETE FROM hub_slack_workspace`;
                if (input?.clearTokens === true) {
                  yield* db.sql`DELETE FROM hub_slack_hub_users`;
                  yield* db.sql`DELETE FROM hub_slack_threads`;
                  yield* clearTaskSlackOriginThreads();
                  yield* resetWorkspaceScopedHubBindings(updatedAt);
                }
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "slack.clearWorkspace", cause }),
              ),
            );
          yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
          yield* Ref.set(routingConflictsRef, []);
          clearWorkspaceCaches();
          yield* hydrateBoundThreads();
        } else if (input?.clearTokens === true) {
          yield* removeSecretString(SLACK_APP_TOKEN_SECRET_NAME);
          yield* removeSecretString(SLACK_BOT_TOKEN_SECRET_NAME);
          yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                yield* db.sql`DELETE FROM hub_slack_workspace`;
                yield* db.sql`DELETE FROM hub_slack_hub_users`;
                yield* db.sql`DELETE FROM hub_slack_threads`;
                yield* clearTaskSlackOriginThreads();
                yield* resetWorkspaceScopedHubBindings(updatedAt);
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "slack.clearWorkspace", cause }),
              ),
            );
          yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
          yield* Ref.set(routingConflictsRef, []);
          clearWorkspaceCaches();
          yield* hydrateBoundThreads();
        } else {
          yield* db.sql`
            UPDATE hub_slack_workspace
            SET enabled = 0, updated_at = ${updatedAt}
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.disableWorkspace", cause }),
            ),
          );
          yield* Ref.update(relayStateGenerationRef, (n) => n + 1);
        }
        yield* Ref.update(connectionStateRef, (prev) => ({
          ...prev,
          state: "disconnected" as const,
          numConnections: 0,
          lastError: null,
        }));
        return yield* getStatusInternal({ reconcileRelay: false });
      }),
    );
  });

  const createLinkCode: ProjectHubSlackService["Service"]["createLinkCode"] = Effect.fn(
    "ProjectHubSlackService.createLinkCode",
  )(function* () {
    if (stateOwnership.copiedFrom !== null) {
      return yield* new ProjectHubConflictError({
        entity: "SlackWorkspace",
        id: "singleton",
        reason: "Cannot create a Slack link code while running on copied server state.",
      });
    }
    const deniedBy = getPolicyDeniedBy();
    if (deniedBy !== null) {
      return yield* new ProjectHubValidationError({
        field: "managedPolicy",
        reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
      });
    }
    const workspace = yield* readWorkspaceRow();
    if (workspace === null) {
      return yield* new ProjectHubValidationError({
        field: "workspace",
        reason: "Connect a Slack app before generating a link code.",
      });
    }
    const bytes = yield* secureRandom
      .randomBytes(8)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "slack.createLinkCode", cause }),
        ),
      );
    const chars: Array<string> = [];
    for (let i = 0; i < 8; i += 1) {
      const byte = bytes[i] ?? 0;
      chars.push(LINK_CODE_ALPHABET[byte % LINK_CODE_ALPHABET.length]!);
    }
    const code = `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}`;
    const expiresAtMs = (yield* nowEpochMs) + LINK_CODE_TTL_MS;
    yield* Ref.set(pendingLinkCodeRef, {
      code,
      expiresAtMs,
      remainingAttempts: LINK_CODE_MAX_ATTEMPTS,
    });
    const status = yield* getStatusInternal({ reconcileRelay: false });
    return {
      status,
      linkCode: {
        code,
        expiresAt: isoFromEpochMs(expiresAtMs),
        remainingAttempts: LINK_CODE_MAX_ATTEMPTS,
      },
    };
  });

  const updateUsers: ProjectHubSlackService["Service"]["updateUsers"] = Effect.fn(
    "ProjectHubSlackService.updateUsers",
  )(function* (input) {
    const isCollaboratorAction =
      input.action === "add_hub_collaborator" || input.action === "remove_hub_collaborator";
    const maybeExtraProjectId = (input as { readonly projectId?: unknown }).projectId;
    if (!isCollaboratorAction && maybeExtraProjectId !== undefined) {
      return yield* new ProjectHubValidationError({
        field: "projectId",
        reason: "projectId is only allowed for hub collaborator actions.",
      });
    }
    const targetProjectId = isCollaboratorAction ? input.projectId : undefined;
    if (
      isCollaboratorAction &&
      (typeof targetProjectId !== "string" || targetProjectId.trim().length === 0)
    ) {
      return yield* new ProjectHubValidationError({
        field: "projectId",
        reason: "projectId is required for hub collaborator actions.",
      });
    }

    const workspace = yield* readWorkspaceRow();
    if (workspace === null) {
      return yield* new ProjectHubValidationError({
        field: "workspace",
        reason: "Connect a Slack app before managing authorized operators.",
      });
    }
    const normalizedUserId = input.userId.trim().toUpperCase();
    if (!isValidSlackUserId(normalizedUserId)) {
      return yield* new ProjectHubValidationError({
        field: "userId",
        reason: "Slack user ID must look like 'U0123456789'.",
      });
    }
    if (targetProjectId !== undefined) {
      const hubConfig = yield* configService.get(targetProjectId);
      if (hubConfig === null) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectHub",
          id: targetProjectId,
        });
      }
    }

    const isAddAction = input.action === "add" || input.action === "add_hub_collaborator";
    let resolvedDisplayName = isAddAction ? (input.displayName ?? "").trim() : "";
    if (isAddAction && resolvedDisplayName.length === 0) {
      // Keep best-effort Slack users.info outside socketControlMutex so network I/O does not block workspace transitions.
      const botToken = yield* readActiveOutboundAuth(workspace);
      if (botToken !== null) {
        const fetched = yield* slackClient.usersInfo({ botToken, user: normalizedUserId }).pipe(
          Effect.map((info) => info.displayName.trim()),
          Effect.timeoutOption(Duration.millis(USER_INFO_LOOKUP_TIMEOUT_MS)),
          Effect.orElseSucceed(() => Option.none<string>()),
        );
        if (Option.isSome(fetched) && fetched.value.length > 0) {
          resolvedDisplayName = scrubInlineSecrets(fetched.value);
        }
      }
    }

    yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        const currentWorkspace = yield* readWorkspaceRow();
        if (currentWorkspace === null || currentWorkspace.team_id !== workspace.team_id) {
          return yield* new ProjectHubValidationError({
            field: "workspace",
            reason:
              currentWorkspace === null
                ? "Slack workspace was disconnected before the membership update completed."
                : "Slack workspace changed before the membership update completed.",
          });
        }
        if (targetProjectId !== undefined) {
          const currentHubConfig = yield* configService.get(targetProjectId);
          if (currentHubConfig === null) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectHub",
              id: targetProjectId,
            });
          }
        }
        if (input.action === "add_hub_collaborator") {
          const addedAt = yield* nowIso;
          const displayName = resolvedDisplayName || normalizedUserId;
          const role = normalizeHubUserRole(input.role);
          yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                yield* db.sql`
                  INSERT INTO hub_slack_hub_users (project_id, team_id, user_id, display_name, role, added_by, added_at)
                  VALUES (${input.projectId}, ${currentWorkspace.team_id}, ${normalizedUserId}, ${displayName}, ${role}, 'settings', ${addedAt})
                  ON CONFLICT(project_id, team_id, user_id) DO UPDATE SET
                    display_name = excluded.display_name,
                    role = excluded.role
                `;
                // Promote owner_only -> selected automatically (and initialize row if absent) when adding an explicit collaborator.
                yield* db.sql`
                  INSERT INTO hub_slack_hubs (
                    project_id,
                    enabled,
                    handle,
                    home_channel_id,
                    mirror_outbox_mode,
                    access_policy_mode,
                    include_guests,
                    shared_home_channel,
                    access_user_group_ids_json,
                    alias_subteam_id,
                    persona_name,
                    persona_emoji,
                    updated_at
                  ) VALUES (
                    ${input.projectId},
                    0,
                    NULL,
                    NULL,
                    'correlated_only',
                    'selected',
                    0,
                    0,
                    '[]',
                    NULL,
                    NULL,
                    NULL,
                    ${addedAt}
                  )
                  ON CONFLICT(project_id) DO UPDATE SET
                    access_policy_mode = CASE
                      WHEN hub_slack_hubs.access_policy_mode = 'owner_only' THEN 'selected'
                      ELSE hub_slack_hubs.access_policy_mode
                    END,
                    updated_at = CASE
                      WHEN hub_slack_hubs.access_policy_mode = 'owner_only' THEN excluded.updated_at
                      ELSE hub_slack_hubs.updated_at
                    END
                `;
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "slack.addHubUser", cause }),
              ),
            );
        } else if (input.action === "remove_hub_collaborator") {
          yield* db.sql`
            DELETE FROM hub_slack_hub_users
            WHERE project_id = ${input.projectId}
              AND team_id = ${currentWorkspace.team_id}
              AND user_id = ${normalizedUserId}
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.removeHubUser", cause }),
            ),
          );
        } else if (input.action === "add") {
          const addedAt = yield* nowIso;
          const displayName = resolvedDisplayName || normalizedUserId;
          yield* db.sql`
            INSERT INTO hub_slack_users (team_id, user_id, display_name, added_by, added_at)
            VALUES (${currentWorkspace.team_id}, ${normalizedUserId}, ${displayName}, 'settings', ${addedAt})
            ON CONFLICT(team_id, user_id) DO UPDATE SET
              display_name = excluded.display_name
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.addUser", cause }),
            ),
          );
        } else {
          yield* db.sql`
            DELETE FROM hub_slack_users
            WHERE team_id = ${currentWorkspace.team_id}
              AND user_id = ${normalizedUserId}
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.removeUser", cause }),
            ),
          );
        }
      }),
    );

    return yield* getStatusInternal({ reconcileRelay: false });
  });

  const updateHub: ProjectHubSlackService["Service"]["updateHub"] = Effect.fn(
    "ProjectHubSlackService.updateHub",
  )(function* (input) {
    const hubConfig = yield* configService.get(input.projectId);
    if (hubConfig === null) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectHub",
        id: input.projectId,
      });
    }

    // Serialize hub read, relay channel-ACL PUT, and local commit across concurrent writers.
    yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        const existingRows = yield* db.sql<{
          readonly enabled: number;
          readonly handle: string | null;
          readonly home_channel_id: string | null;
          readonly mirror_outbox_mode: string;
          readonly access_policy_mode: string;
          readonly include_guests: number;
          readonly shared_home_channel: number;
          readonly access_user_group_ids_json: string;
          readonly alias_subteam_id: string | null;
          readonly persona_name: string | null;
          readonly persona_emoji: string | null;
        }>`
          SELECT
            enabled,
            handle,
            home_channel_id,
            mirror_outbox_mode,
            access_policy_mode,
            include_guests,
            shared_home_channel,
            access_user_group_ids_json,
            alias_subteam_id,
            persona_name,
            persona_emoji
          FROM hub_slack_hubs
          WHERE project_id = ${input.projectId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "slack.getHub", cause }),
          ),
        );
        const existing = existingRows[0];

        const nextEnabled = input.enabled ?? existing?.enabled === 1;
        let nextHandle = existing?.handle ?? null;
        if (input.handle !== undefined) {
          const trimmed = input.handle === null ? "" : input.handle.trim();
          if (trimmed.length === 0) {
            nextHandle = null;
          } else {
            const normalized = normalizeSlackHandle(trimmed);
            if (normalized === null) {
              return yield* new ProjectHubValidationError({
                field: "handle",
                reason:
                  "Handle must be 1-32 lowercase letters, digits, hyphens, or underscores, and cannot be a reserved command (help, hubs, home, link).",
              });
            }
            const collision = yield* db.sql<{ readonly project_id: string }>`
              SELECT project_id FROM hub_slack_hubs
              WHERE handle = ${normalized}
                AND project_id != ${input.projectId}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "slack.checkHandle", cause }),
              ),
            );
            if (collision[0] !== undefined) {
              return yield* new ProjectHubConflictError({
                entity: "SlackHubHandle",
                id: normalized,
                reason: `Handle '${normalized}' is already assigned to another Project Hub.`,
              });
            }
            nextHandle = normalized;
          }
        }

        let nextHomeChannelId = existing?.home_channel_id ?? null;
        if (input.homeChannelId !== undefined) {
          const trimmed =
            input.homeChannelId === null ? "" : input.homeChannelId.trim().toUpperCase();
          if (trimmed.length === 0) {
            nextHomeChannelId = null;
          } else if (!isValidSlackChannelId(trimmed)) {
            return yield* new ProjectHubValidationError({
              field: "homeChannelId",
              reason: "Home channel ID must look like 'C0123456789' or 'G0123456789'.",
            });
          } else {
            nextHomeChannelId = trimmed;
          }
        }

        const nextMirrorMode =
          input.mirrorOutboxMode ?? normalizeMirrorMode(existing?.mirror_outbox_mode);

        const existingPolicy = buildAccessPolicy(
          existing?.access_policy_mode,
          existing?.include_guests,
          existing?.access_user_group_ids_json,
        );
        let nextPolicy: ProjectHubSlackAccessPolicy = existingPolicy;
        if (input.accessPolicy !== undefined) {
          if (input.accessPolicy.mode === "selected") {
            const cleanedGroups: Array<string> = [];
            const seenGroups = new Set<string>();
            for (const rawGroup of input.accessPolicy.userGroupIds) {
              const normalizedGroup = rawGroup.trim().toUpperCase();
              if (!isValidSlackSubteamId(normalizedGroup)) {
                return yield* new ProjectHubValidationError({
                  field: "accessPolicy",
                  reason: `Slack User Group ID '${rawGroup}' must look like 'S0123456789'.`,
                });
              }
              if (!seenGroups.has(normalizedGroup)) {
                seenGroups.add(normalizedGroup);
                cleanedGroups.push(normalizedGroup);
              }
            }
            nextPolicy = { mode: "selected", userGroupIds: cleanedGroups };
          } else {
            nextPolicy = input.accessPolicy;
          }
        }

        let nextSharedHomeChannel =
          input.sharedHomeChannel ??
          (nextHomeChannelId === null ? false : existing?.shared_home_channel === 1);
        if (nextHomeChannelId === null) {
          if (input.sharedHomeChannel === true) {
            return yield* new ProjectHubValidationError({
              field: "sharedHomeChannel",
              reason: "Set a home channel before enabling Shared Hub Channel.",
            });
          }
          nextSharedHomeChannel = false;
        }
        if (nextPolicy.mode === "shared_channel" && nextHomeChannelId !== null) {
          if (input.sharedHomeChannel === false) {
            return yield* new ProjectHubValidationError({
              field: "sharedHomeChannel",
              reason:
                "Shared Hub Channel must remain enabled while access policy is 'shared_channel'.",
            });
          }
          nextSharedHomeChannel = true;
        }

        let nextAliasSubteamId = existing?.alias_subteam_id ?? null;
        if (input.aliasSubteamId !== undefined) {
          const trimmed =
            input.aliasSubteamId === null ? "" : input.aliasSubteamId.trim().toUpperCase();
          if (trimmed.length === 0) {
            nextAliasSubteamId = null;
          } else if (!isValidSlackSubteamId(trimmed)) {
            return yield* new ProjectHubValidationError({
              field: "aliasSubteamId",
              reason: "Slack User Group ID must look like 'S0123456789'.",
            });
          } else {
            const subteamCollision = yield* db.sql<{ readonly project_id: string }>`
              SELECT project_id FROM hub_slack_hubs
              WHERE alias_subteam_id = ${trimmed}
                AND project_id != ${input.projectId}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "slack.checkSubteam", cause }),
              ),
            );
            if (subteamCollision[0] !== undefined) {
              return yield* new ProjectHubConflictError({
                entity: "SlackHubSubteamAlias",
                id: trimmed,
                reason: `User Group '${trimmed}' is already assigned to another Project Hub.`,
              });
            }
            nextAliasSubteamId = trimmed;
          }
        }

        let nextPersonaName = existing?.persona_name ?? null;
        if (input.personaName !== undefined) {
          nextPersonaName = sanitizeSlackPersonaName(input.personaName);
        }

        let nextPersonaEmoji = existing?.persona_emoji ?? null;
        if (input.personaEmoji !== undefined) {
          const trimmed = input.personaEmoji === null ? "" : input.personaEmoji.trim();
          if (trimmed.length === 0) {
            nextPersonaEmoji = null;
          } else if (!isValidSlackPersonaEmoji(trimmed)) {
            return yield* new ProjectHubValidationError({
              field: "personaEmoji",
              reason: "Persona emoji must be a Slack shortcode like ':rocket:'.",
            });
          } else {
            nextPersonaEmoji = sanitizeSlackPersonaEmoji(trimmed);
          }
        }

        const nextAccessPolicyMode = nextPolicy.mode;
        const nextIncludeGuests =
          nextPolicy.mode === "shared_channel" || nextPolicy.mode === "workspace_members"
            ? nextPolicy.includeGuests
            : false;
        const nextUserGroupIdsJson =
          nextPolicy.mode === "selected" ? encodeJson(nextPolicy.userGroupIds) : "[]";

        // In active Relay mode, validate & sync unified routing (enabled Hubs, home channels,
        // shared Hub channels, subteam aliases) with relay before committing.
        const workspace = yield* readWorkspaceRow();
        if (
          canMutateRemoteRelay() &&
          workspace !== null &&
          workspace.enabled === 1 &&
          workspace.transport_mode === "relay" &&
          workspace.reauth_reason === null
        ) {
          const allHubs = yield* loadHubConfigs();
          const projectedHubs = allHubs.map((hub): ProjectHubSlackHubConfig => {
            if (hub.projectId === input.projectId) {
              return {
                ...hub,
                enabled: nextEnabled,
                handle: nextHandle,
                homeChannelId: nextHomeChannelId,
                mirrorOutboxMode: nextMirrorMode,
                accessPolicy: nextPolicy,
                sharedHomeChannel: nextSharedHomeChannel,
                aliasSubteamId: nextAliasSubteamId,
                personaName: nextPersonaName,
                personaEmoji: nextPersonaEmoji,
              };
            }
            if (nextHomeChannelId !== null && hub.homeChannelId === nextHomeChannelId) {
              return { ...hub, homeChannelId: null, sharedHomeChannel: false };
            }
            return hub;
          });
          const enabledProjectIds = new Set(
            projectedHubs
              .filter((hub) => hub.hubEnabled && hub.enabled)
              .map((hub) => hub.projectId),
          );
          const recentBoundThreads = yield* loadRecentBoundThreads(
            workspace.team_id,
            enabledProjectIds,
          );
          const routingPayload = buildRoutingSyncPayload(projectedHubs, recentBoundThreads);
          const relayConfig = yield* readRelayConfigSnapshot();
          if (relayConfig === null) {
            return yield* new ProjectHubValidationError({
              field: "homeChannelId",
              reason:
                "Slack authorization expired. Reconnect Slack before updating Slack Hub routing.",
            });
          }
          const syncResult = yield* syncRoutingWithRelay(relayConfig, routingPayload);
          if (!syncResult.ok) {
            const tagged = readTaggedRelayError(syncResult.error);
            if (tagged.tag === "RelaySlackForbiddenError") {
              return yield* new ProjectHubValidationError({
                field: "homeChannelId",
                reason:
                  "Mention @B3 Hub once in that Slack channel before setting it as a home channel.",
              });
            }
            if (tagged.tag === "RelaySlackReauthRequiredError") {
              yield* markWorkspaceReauthRequired(workspace.team_id, tagged.reason ?? undefined);
              return yield* new ProjectHubValidationError({
                field: "homeChannelId",
                reason:
                  "Slack authorization expired. Reconnect Slack before updating Slack Hub routing.",
              });
            }
            return yield* new ProjectHubValidationError({
              field: "homeChannelId",
              reason: "Could not sync Slack routing with B3 Relay. Please try again.",
            });
          }
        }

        const updatedAt = yield* nowIso;

        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              if (nextHomeChannelId !== null) {
                yield* db.sql`
                  UPDATE hub_slack_hubs
                  SET home_channel_id = NULL, shared_home_channel = 0, updated_at = ${updatedAt}
                  WHERE home_channel_id = ${nextHomeChannelId}
                    AND project_id != ${input.projectId}
                `;
              }
              yield* db.sql`
                INSERT INTO hub_slack_hubs (
                  project_id,
                  enabled,
                  handle,
                  home_channel_id,
                  mirror_outbox_mode,
                  access_policy_mode,
                  include_guests,
                  shared_home_channel,
                  access_user_group_ids_json,
                  alias_subteam_id,
                  persona_name,
                  persona_emoji,
                  updated_at
                ) VALUES (
                  ${input.projectId},
                  ${nextEnabled ? 1 : 0},
                  ${nextHandle},
                  ${nextHomeChannelId},
                  ${nextMirrorMode},
                  ${nextAccessPolicyMode},
                  ${nextIncludeGuests ? 1 : 0},
                  ${nextSharedHomeChannel ? 1 : 0},
                  ${nextUserGroupIdsJson},
                  ${nextAliasSubteamId},
                  ${nextPersonaName},
                  ${nextPersonaEmoji},
                  ${updatedAt}
                )
                ON CONFLICT(project_id) DO UPDATE SET
                  enabled = excluded.enabled,
                  handle = excluded.handle,
                  home_channel_id = excluded.home_channel_id,
                  mirror_outbox_mode = excluded.mirror_outbox_mode,
                  access_policy_mode = excluded.access_policy_mode,
                  include_guests = excluded.include_guests,
                  shared_home_channel = excluded.shared_home_channel,
                  access_user_group_ids_json = excluded.access_user_group_ids_json,
                  alias_subteam_id = excluded.alias_subteam_id,
                  persona_name = excluded.persona_name,
                  persona_emoji = excluded.persona_emoji,
                  updated_at = excluded.updated_at
              `;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.updateHub", cause }),
            ),
          );
        yield* hydrateEnabledSubteamAliases();
      }),
    );

    return yield* getStatusInternal({ reconcileRelay: false });
  });

  const mapUserGroupCreateClientError = (error: SlackClient.SlackClientError) => {
    const code = error.slackError ?? "";
    switch (code) {
      case "paid_teams_only":
        return new ProjectHubValidationError({
          field: "slackUserGroup:paid_teams_only",
          reason: "Slack User Groups require a paid Slack plan.",
        });
      case "permission_denied":
      case "no_permission":
      case "restricted_action":
      case "subteam_creation_disabled":
        return new ProjectHubValidationError({
          field: "slackUserGroup:permission_denied",
          reason:
            "Your Slack workspace restricts who can create User Groups. Ask a Slack admin to create it or select an existing group.",
        });
      case "handle_already_exists":
        return new ProjectHubValidationError({
          field: "slackUserGroup:handle_already_exists",
          reason:
            "A Slack User Group with that @handle already exists. Select it from the list or try another handle.",
        });
      case "name_already_exists":
        return new ProjectHubValidationError({
          field: "slackUserGroup:name_already_exists",
          reason:
            "A Slack User Group with that name already exists. Try a different name or handle.",
        });
      case "not_allowed_token_type":
        return new ProjectHubValidationError({
          field: "slackUserGroup:not_allowed_token_type",
          reason:
            "This Slack app token cannot create User Groups. Ask a Slack admin to create it or select an existing group.",
        });
      case "missing_scope":
      case "slack_forbidden":
        return new ProjectHubValidationError({
          field: "slackUserGroup:missing_scope",
          reason: "Upgrade Slack permissions to create User Groups directly from B3 Settings.",
        });
      case "invalid_arguments":
      case "invalid_name":
      case "invalid_handle":
        return new ProjectHubValidationError({
          field: "slackUserGroup:invalid_arguments",
          reason: "Invalid Slack User Group name or handle.",
        });
      case "ratelimited":
      case "rate_limited":
        return new ProjectHubValidationError({
          field: "slackUserGroup:rate_limited",
          reason: "Too many User Group creation requests. Wait a moment and try again.",
        });
      default:
        return new ProjectHubValidationError({
          field: "slackUserGroup:create_failed",
          reason: "Could not create Slack User Group. Try again or select an existing group.",
        });
    }
  };

  const createSlackUserGroup: ProjectHubSlackService["Service"]["createSlackUserGroup"] = Effect.fn(
    "ProjectHubSlackService.createSlackUserGroup",
  )(function* (input) {
    if (stateOwnership.copiedFrom !== null) {
      return yield* new ProjectHubConflictError({
        entity: "SlackWorkspace",
        id: "singleton",
        reason: "Cannot create Slack User Groups while running on copied server state.",
      });
    }
    const deniedBy = getPolicyDeniedBy();
    if (deniedBy !== null) {
      return yield* new ProjectHubValidationError({
        field: "managedPolicy",
        reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
      });
    }
    const hubConfig = yield* configService.get(input.projectId);
    if (hubConfig === null) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectHub",
        id: input.projectId,
      });
    }

    const trimmedName = input.name.trim();
    if (
      trimmedName.length === 0 ||
      trimmedName.length > SLACK_USERGROUP_NAME_MAX_LENGTH ||
      HAS_CONTROL_CHAR_PATTERN.test(trimmedName)
    ) {
      return yield* new ProjectHubValidationError({
        field: "slackUserGroup:invalid_arguments",
        reason: "Group name must be 1–80 characters with no control characters.",
      });
    }
    const normalizedHandle = input.handle.trim().replace(/^@+/, "").toLowerCase();
    if (
      !SLACK_USERGROUP_HANDLE_PATTERN.test(normalizedHandle) ||
      SLACK_USERGROUP_RESERVED_HANDLES.has(normalizedHandle)
    ) {
      return yield* new ProjectHubValidationError({
        field: "slackUserGroup:invalid_arguments",
        reason:
          "Handle must be 1–21 lowercase letters, digits, dots, hyphens, or underscores, and cannot be a reserved Slack mention.",
      });
    }
    const trimmedDescription = input.description?.trim();
    if (
      trimmedDescription !== undefined &&
      (trimmedDescription.length > SLACK_USERGROUP_DESCRIPTION_MAX_LENGTH ||
        HAS_CONTROL_CHAR_PATTERN.test(trimmedDescription))
    ) {
      return yield* new ProjectHubValidationError({
        field: "slackUserGroup:invalid_arguments",
        reason: "Description must be at most 140 characters with no control characters.",
      });
    }

    const createdUserGroup = yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        const workspace = yield* readWorkspaceRow();
        if (workspace === null || workspace.enabled !== 1) {
          return yield* new ProjectHubValidationError({
            field: "workspace",
            reason: "Connect Slack before creating a User Group.",
          });
        }
        let relayConfig: RelayConfigSnapshot | null = null;
        if (workspace.transport_mode === "relay") {
          if (workspace.reauth_reason !== null) {
            return yield* new ProjectHubValidationError({
              field: "workspace",
              reason: "Reconnect Slack before creating a User Group.",
            });
          }
          const grantedScopes = parseGrantedScopesJson(workspace.granted_scopes_json);
          if (grantedScopes === null || !grantedScopes.includes("usergroups:write")) {
            return yield* new ProjectHubValidationError({
              field: "slackUserGroup:missing_scope",
              reason: "Upgrade Slack permissions to create User Groups directly from B3 Settings.",
            });
          }
          relayConfig = yield* readRelayConfigSnapshot();
          if (relayConfig === null) {
            return yield* new ProjectHubValidationError({
              field: "relay",
              reason: "T3 Connect link is unavailable. Re-link T3 Connect to create a User Group.",
            });
          }
        }

        const botToken = yield* readActiveOutboundAuth(workspace);
        if (botToken === null) {
          return yield* new ProjectHubValidationError({
            field: "workspace",
            reason: "Slack bot authorization is unavailable. Reconnect Slack and try again.",
          });
        }
        if (slackClient.usergroupsCreate === undefined) {
          return yield* new ProjectHubValidationError({
            field: "slackUserGroup:create_failed",
            reason: "Slack User Group creation is unavailable in this environment.",
          });
        }

        const created = yield* slackClient
          .usergroupsCreate({
            botToken,
            name: trimmedName,
            handle: normalizedHandle,
            ...(trimmedDescription !== undefined && trimmedDescription.length > 0
              ? { description: trimmedDescription }
              : {}),
          })
          .pipe(
            Effect.catchTags({
              SlackReauthRequiredError: (error) =>
                markWorkspaceReauthRequired(workspace.team_id, error.reason).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProjectHubValidationError({
                        field: "workspace",
                        reason: "Slack authorization expired. Reconnect Slack and try again.",
                      }),
                    ),
                  ),
                ),
              SlackClientError: (error) => Effect.fail(mapUserGroupCreateClientError(error)),
            }),
          );

        const createdId = created.id.trim().toUpperCase();
        if (!isValidSlackSubteamId(createdId)) {
          return yield* new ProjectHubValidationError({
            field: "slackUserGroup:create_failed",
            reason: "Slack returned an invalid User Group ID.",
          });
        }

        const subteamCollision = yield* db.sql<{ readonly project_id: string }>`
          SELECT project_id FROM hub_slack_hubs
          WHERE alias_subteam_id = ${createdId}
            AND project_id != ${input.projectId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "slack.checkSubteam", cause }),
          ),
        );
        if (subteamCollision[0] !== undefined) {
          return yield* new ProjectHubConflictError({
            entity: "SlackHubSubteamAlias",
            id: createdId,
            reason: `User Group '${createdId}' is already assigned to another Project Hub.`,
          });
        }

        const updatedAt = yield* nowIso;
        yield* db.sql`
          INSERT INTO hub_slack_hubs (
            project_id,
            enabled,
            handle,
            home_channel_id,
            mirror_outbox_mode,
            access_policy_mode,
            include_guests,
            shared_home_channel,
            access_user_group_ids_json,
            alias_subteam_id,
            persona_name,
            persona_emoji,
            updated_at
          ) VALUES (
            ${input.projectId},
            1,
            NULL,
            NULL,
            'correlated_only',
            'owner_only',
            0,
            0,
            '[]',
            ${createdId},
            NULL,
            NULL,
            ${updatedAt}
          )
          ON CONFLICT(project_id) DO UPDATE SET
            enabled = 1,
            alias_subteam_id = excluded.alias_subteam_id,
            updated_at = excluded.updated_at
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "slack.bindCreatedUserGroup", cause }),
          ),
        );

        yield* hydrateEnabledSubteamAliases();
        byoDirectoryCache.delete(workspace.team_id);

        if (
          canMutateRemoteRelay() &&
          workspace.transport_mode === "relay" &&
          relayConfig !== null
        ) {
          const hubs = yield* loadHubConfigs();
          const enabledProjectIds = new Set(
            hubs.filter((hub) => hub.hubEnabled && hub.enabled).map((hub) => hub.projectId),
          );
          const recentBoundThreads = yield* loadRecentBoundThreads(
            workspace.team_id,
            enabledProjectIds,
          );
          const routingPayload = buildRoutingSyncPayload(hubs, recentBoundThreads);
          const syncResult = yield* syncRoutingWithRelay(relayConfig, routingPayload);
          if (!syncResult.ok) {
            const tagged = readTaggedRelayError(syncResult.error);
            if (tagged.tag === "RelaySlackReauthRequiredError") {
              yield* markWorkspaceReauthRequired(workspace.team_id, tagged.reason ?? undefined);
            } else {
              yield* Effect.logWarning(
                "ProjectHubSlackService routing sync after usergroups.create failed",
                { error: String(syncResult.error) },
              );
            }
          }
        }

        return {
          id: createdId,
          handle: created.handle,
          name: created.name,
          userCount: 0,
        };
      }),
    );

    const status = yield* getStatusInternal({ reconcileRelay: false });
    return {
      userGroup: createdUserGroup,
      status,
    };
  });

  const start: ProjectHubSlackService["Service"]["start"] = Effect.fn(
    "ProjectHubSlackService.start",
  )(function* () {
    yield* hydrateBoundThreads();
    yield* socketControlMutex.withPermits(1)(startSocketLoopIfReady());
    yield* Effect.forkIn(syncRoutingBestEffort().pipe(Effect.ignoreCause), handlerScope);
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Effect.sync(() => unregisterBoundThreadListener());
      yield* stopSocketLoop().pipe(Effect.ignore);
      yield* Queue.end(inboundQueue).pipe(Effect.ignore);
      yield* Fiber.await(inboundWorkerFiber).pipe(
        Effect.timeoutOption(Duration.millis(SHUTDOWN_DRAIN_TIMEOUT_MS)),
        Effect.ignore,
      );
      yield* Queue.end(reactionQueue).pipe(Effect.ignore);
      yield* Queue.end(statelessReplyQueue).pipe(Effect.ignore);
      yield* Scope.close(handlerScope, Exit.void).pipe(Effect.ignore);
    }).pipe(Effect.ignore),
  );

  return ProjectHubSlackService.of({
    start,
    getStatus,
    getHubStatusSummary,
    listDirectory,
    startOAuth,
    connect,
    disconnect,
    createLinkCode,
    updateUsers,
    updateHub,
    createSlackUserGroup,
    handleRelayEvent,
    handleEventsApiEnvelope,
    handleInteractiveEnvelope,
  });
});

export const layer = Layer.effect(ProjectHubSlackService, make);
