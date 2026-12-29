import {
  SLACK_USERGROUP_DESCRIPTION_MAX_LENGTH,
  SLACK_USERGROUP_HANDLE_PATTERN,
  SLACK_USERGROUP_NAME_MAX_LENGTH,
  SLACK_USERGROUP_RESERVED_HANDLES,
} from "@t3tools/contracts/projectHub";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  RELAY_SLACK_ALLOWED_API_METHODS,
  RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES,
  RelayAdmissionUnavailableError,
  RelayApi,
  RelayAuthInvalidError,
  RelayEnvironmentPrincipal,
  RelayInternalError,
  RelayRateLimitedError,
  RelaySlackFileDownloadRequest,
  RelaySlackForbiddenError,
  RelaySlackNotConfiguredError,
  RelaySlackNotFoundError,
  RelaySlackReauthRequiredError,
  RelaySlackUpstreamError,
  RelaySlackValidationError,
  RelayUserNotAllowedError,
  type RelaySlackAllowedApiMethod,
  type RelaySlackDirectoryChannel,
  type RelaySlackDirectoryResponse,
  type RelaySlackDirectoryUser,
  type RelaySlackDirectoryUserGroup,
} from "@t3tools/contracts/relay";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { and, eq, gt, gte, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as RelayDb from "../db.ts";
import { withoutRedirects } from "../environments/EnvironmentConnector.ts";
import {
  relayEnvironmentLinks,
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { decryptBotToken } from "./SlackCrypto.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";

export const SLACK_API_PROXY_MAX_BODY_BYTES = 64 * 1024;
const SLACK_FILES_INFO_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const SLACK_PROXY_TIMEOUT = Duration.seconds(8);
const SLACK_FILE_DOWNLOAD_TIMEOUT = Duration.seconds(15);
const SLACK_HISTORY_INBOUND_WINDOW = Duration.minutes(5);
const SLACK_THREAD_ROUTE_TTL = Duration.days(30);
const ALLOWED_SLACK_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const SLACK_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const PUBLIC_DNS_HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SLACK_FILE_REDIRECT_HOST_SUFFIXES = [
  ".slack.com",
  ".slack-edge.com",
  ".slack-files.com",
] as const;
const SLACK_DIRECTORY_CACHE_TTL_MS = 5 * 60_000;
const SLACK_DIRECTORY_REFRESH_COOLDOWN_MS = 60_000;
export const SLACK_DIRECTORY_TEAM_CACHE_CAPACITY = 200;
export const SLACK_DIRECTORY_USER_PRIVATE_CACHE_CAPACITY = 1_000;
const SLACK_DIRECTORY_MAX_USERS_PAGES = 5;
const SLACK_DIRECTORY_MAX_USERS = 1_000;
const SLACK_DIRECTORY_MAX_CONVERSATIONS_PAGES = 3;
const SLACK_USERGROUP_ID_PATTERN = /^S[A-Z0-9]{6,24}$/;
const SLACK_PERSONA_EMOJI_PATTERN = /^:[a-z0-9_+-]{1,100}:$/;
const SLACK_PERSONA_USERNAME_MAX_LENGTH = 80;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]/g;
const HAS_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

function mapSlackUsergroupCreateError(rawError: string): {
  readonly error: string;
  readonly reason: string;
} {
  switch (rawError) {
    case "paid_teams_only":
      return {
        error: "paid_teams_only",
        reason: "Slack User Groups require a paid Slack plan.",
      };
    case "permission_denied":
    case "no_permission":
    case "restricted_action":
    case "subteam_creation_disabled":
      return {
        error: "permission_denied",
        reason:
          "Your Slack workspace restricts who can create User Groups. Ask a Slack admin to create one or pick an existing group.",
      };
    case "handle_already_exists":
      return {
        error: "handle_already_exists",
        reason: "A Slack User Group with that @handle already exists.",
      };
    case "name_already_exists":
      return {
        error: "name_already_exists",
        reason: "A Slack User Group with that name already exists.",
      };
    case "not_allowed_token_type":
      return {
        error: "not_allowed_token_type",
        reason:
          "This Slack token type is not allowed to create User Groups. Ask a Slack admin to create one or pick an existing group.",
      };
    case "missing_scope":
      return {
        error: "missing_scope",
        reason: "Workspace lacks required usergroups:write scope.",
      };
    case "invalid_arguments":
    case "invalid_name":
    case "invalid_handle":
      return {
        error: "invalid_arguments",
        reason: "Invalid Slack User Group name or handle.",
      };
    default:
      return {
        error: "usergroup_create_failed",
        reason: "Could not create Slack User Group.",
      };
  }
}

/** Sanitizes an optional Hub persona display name (strips control chars, trims, max 80 chars). */
export function sanitizeSlackPersonaUsername(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_PATTERN, "").trim();
  if (cleaned.length === 0) return undefined;
  const truncated = cleaned.slice(0, SLACK_PERSONA_USERNAME_MAX_LENGTH).trimEnd();
  return truncated.length > 0 ? truncated : undefined;
}

/** Validates an optional Hub persona emoji shortcode (`:emoji_name:` only). */
export function sanitizeSlackPersonaIconEmoji(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return SLACK_PERSONA_EMOJI_PATTERN.test(trimmed) ? trimmed : undefined;
}

const ALLOWED_METHODS: ReadonlySet<string> = new Set(RELAY_SLACK_ALLOWED_API_METHODS);
const REVOCATION_SLACK_ERRORS: ReadonlySet<string> = new Set([
  "token_revoked",
  "invalid_auth",
  "account_inactive",
  "not_authed",
]);

const SlackLimitValue = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  Schema.String.check(Schema.isPattern(/^[1-9]\d{0,3}$/)),
]);

const SlackInclusiveValue = Schema.Union([Schema.Boolean, Schema.Literals(["true", "false"])]);

const ChatPostMessagePayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  text: Schema.optional(Schema.String),
  blocks: Schema.optional(Schema.Array(Schema.Unknown)),
  thread_ts: Schema.optional(TrimmedNonEmptyString),
  reply_broadcast: Schema.optional(Schema.Boolean),
  unfurl_links: Schema.optional(Schema.Boolean),
  unfurl_media: Schema.optional(Schema.Boolean),
  mrkdwn: Schema.optional(Schema.Boolean),
  username: Schema.optional(Schema.String),
  icon_emoji: Schema.optional(Schema.String),
  // Relay-only flag (stripped before forwarding to Slack); stateless hint replies pass false so they never confirm thread routes.
  confirmThreadRoute: Schema.optional(Schema.Boolean),
});

const ChatUpdatePayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  ts: TrimmedNonEmptyString,
  text: Schema.optional(Schema.String),
  blocks: Schema.optional(Schema.Array(Schema.Unknown)),
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});

const ReactionPayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  timestamp: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});

const ConversationsHistoryPayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  latest: Schema.optional(TrimmedNonEmptyString),
  oldest: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(SlackLimitValue),
  inclusive: Schema.optional(SlackInclusiveValue),
  cursor: Schema.optional(TrimmedNonEmptyString),
});

const ConversationsRepliesPayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  ts: TrimmedNonEmptyString,
  latest: Schema.optional(TrimmedNonEmptyString),
  oldest: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(SlackLimitValue),
  inclusive: Schema.optional(SlackInclusiveValue),
  cursor: Schema.optional(TrimmedNonEmptyString),
});

const UsersInfoPayload = Schema.Struct({
  user: TrimmedNonEmptyString,
});

const UsergroupsUsersListPayload = Schema.Struct({
  usergroup: TrimmedNonEmptyString.check(Schema.isPattern(SLACK_USERGROUP_ID_PATTERN)),
  include_disabled: Schema.optional(Schema.Boolean),
});

const UsergroupsCreatePayload = Schema.Struct({
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(SLACK_USERGROUP_NAME_MAX_LENGTH),
    Schema.makeFilter((value) => !HAS_CONTROL_CHAR_PATTERN.test(value), {
      expected: "no control characters",
    }),
  ),
  handle: TrimmedNonEmptyString.check(
    Schema.isPattern(SLACK_USERGROUP_HANDLE_PATTERN),
    Schema.makeFilter((value) => !SLACK_USERGROUP_RESERVED_HANDLES.has(value), {
      expected: "non-reserved Slack user group handle",
    }),
  ),
  description: Schema.optional(
    Schema.String.check(
      Schema.makeFilter(
        (value) =>
          !HAS_CONTROL_CHAR_PATTERN.test(value) &&
          value.trim().length <= SLACK_USERGROUP_DESCRIPTION_MAX_LENGTH,
        { expected: "description <= 140 chars with no control characters" },
      ),
    ),
  ),
});

const decodeChatPostMessage = Schema.decodeUnknownEffect(ChatPostMessagePayload);
const decodeChatUpdate = Schema.decodeUnknownEffect(ChatUpdatePayload);
const decodeReaction = Schema.decodeUnknownEffect(ReactionPayload);
const decodeConversationsHistory = Schema.decodeUnknownEffect(ConversationsHistoryPayload);
const decodeConversationsReplies = Schema.decodeUnknownEffect(ConversationsRepliesPayload);
const decodeUsersInfo = Schema.decodeUnknownEffect(UsersInfoPayload);
const decodeUsergroupsUsersList = Schema.decodeUnknownEffect(UsergroupsUsersListPayload);
const decodeUsergroupsCreate = Schema.decodeUnknownEffect(UsergroupsCreatePayload);
const decodeFileDownloadRequest = Schema.decodeUnknownEffect(RelaySlackFileDownloadRequest);

type ValidatedSlackProxyCall =
  | { readonly method: "chat.postMessage"; readonly payload: typeof ChatPostMessagePayload.Type }
  | { readonly method: "chat.update"; readonly payload: typeof ChatUpdatePayload.Type }
  | { readonly method: "reactions.add"; readonly payload: typeof ReactionPayload.Type }
  | { readonly method: "reactions.remove"; readonly payload: typeof ReactionPayload.Type }
  | {
      readonly method: "conversations.history";
      readonly payload: typeof ConversationsHistoryPayload.Type;
    }
  | {
      readonly method: "conversations.replies";
      readonly payload: typeof ConversationsRepliesPayload.Type;
    }
  | { readonly method: "users.info"; readonly payload: typeof UsersInfoPayload.Type }
  | {
      readonly method: "usergroups.users.list";
      readonly payload: typeof UsergroupsUsersListPayload.Type;
    }
  | {
      readonly method: "usergroups.create";
      readonly payload: typeof UsergroupsCreatePayload.Type;
    };

const decodeValidatedSlackProxyCall = (
  method: RelaySlackAllowedApiMethod,
  body: Readonly<Record<string, unknown>>,
): Effect.Effect<ValidatedSlackProxyCall, Schema.SchemaError> => {
  switch (method) {
    case "chat.postMessage":
      return decodeChatPostMessage(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "chat.update":
      return decodeChatUpdate(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "reactions.add":
      return decodeReaction(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "reactions.remove":
      return decodeReaction(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "conversations.history":
      return decodeConversationsHistory(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "conversations.replies":
      return decodeConversationsReplies(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "users.info":
      return decodeUsersInfo(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "usergroups.users.list":
      return decodeUsergroupsUsersList(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "usergroups.create":
      return decodeUsergroupsCreate(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
  }
};

function buildValidatedQueryParams(
  entries: ReadonlyArray<readonly [string, string | number | boolean | undefined]>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined) {
      params.set(key, String(value));
    }
  }
  return params.toString();
}

class ProxyBodyTooLarge extends Schema.TaggedError<ProxyBodyTooLarge>()("ProxyBodyTooLarge", {}) {}

class ProxyBodyReadError extends Schema.TaggedError<ProxyBodyReadError>()("ProxyBodyReadError", {
  cause: Schema.Defect(),
}) {}

class DownloadBodyTooLarge extends Schema.TaggedError<DownloadBodyTooLarge>()(
  "DownloadBodyTooLarge",
  {},
) {}

class DownloadBodyReadError extends Schema.TaggedError<DownloadBodyReadError>()(
  "DownloadBodyReadError",
  { cause: Schema.Defect() },
) {}

const isProxyBodyTooLarge = Schema.is(ProxyBodyTooLarge);
const isDownloadBodyTooLarge = Schema.is(DownloadBodyTooLarge);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const cancelHttpResponse = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<void> =>
  Effect.suspend(() => {
    const webResponse = HttpClientResponse.toWeb(response);
    if (Option.isSome(webResponse)) {
      const body = webResponse.value.body;
      return body === null
        ? Effect.void
        : Effect.promise(() => body.cancel().catch(() => undefined));
    }
    return Effect.scoped(Stream.toPull(response.stream)).pipe(Effect.asVoid, Effect.ignore);
  });

const readCappedResponseBody = (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
): Effect.Effect<Uint8Array, DownloadBodyTooLarge | DownloadBodyReadError> =>
  Effect.suspend(() => {
    const declaredLength = Number(response.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return cancelHttpResponse(response).pipe(
        Effect.andThen(Effect.fail(new DownloadBodyTooLarge({}))),
      );
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return response.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          return Effect.fail(new DownloadBodyTooLarge({}));
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.catchIf(
        (error) =>
          !isDownloadBodyTooLarge(error) &&
          error._tag === "HttpClientError" &&
          error.reason._tag === "EmptyBodyError",
        () => Effect.void,
      ),
      Effect.mapError((error) =>
        isDownloadBodyTooLarge(error) ? error : new DownloadBodyReadError({ cause: error }),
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

/** Strict SSRF guard for Slack `files.info` private download URLs (`https://files.slack.com` only). */
export function isAllowedSlackFileDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname.toLowerCase() !== "files.slack.com") return false;
    if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
    return parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

/** Strict SSRF guard for a single signed redirect hop to Slack-owned download hosts (never sends Authorization). */
export function isAllowedSlackFileRedirectUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
    const host = parsed.hostname.toLowerCase();
    if (host.length === 0 || host.length > 253) return false;
    if (!PUBLIC_DNS_HOSTNAME_PATTERN.test(host)) return false;
    if (!SLACK_FILE_REDIRECT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
    return parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

function resolveAllowedSlackFileRedirectUrl(location: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(location, baseUrl).toString();
    return isAllowedSlackFileRedirectUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function arrayContainsString(value: unknown, needle: string): boolean {
  return Array.isArray(value) && value.some((entry) => entry === needle);
}

/** Verifies a Slack `files.info` file object is actually shared in `channelId` (and `threadTs` when present). */
export function isSlackFileSharedInTarget(input: {
  readonly file: Readonly<Record<string, unknown>>;
  readonly channelId: string;
  readonly threadTs: string | undefined;
  readonly teamId: string;
}): boolean {
  const shares = asRecord(input.file.shares);
  const publicShares = asRecord(shares?.public);
  const privateShares = asRecord(shares?.private);
  const publicChannelShares = publicShares?.[input.channelId];
  const privateChannelShares = privateShares?.[input.channelId];

  const publicShareEntries: Array<Record<string, unknown>> = [];
  const privateShareEntries: Array<Record<string, unknown>> = [];
  let sawForeignTeamShare = false;

  const collectShareEntries = (raw: unknown, target: Array<Record<string, unknown>>): void => {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      const rec = asRecord(entry);
      if (rec === null) continue;
      const entryTeamId = readOptionalNonEmptyString(rec.team_id);
      if (entryTeamId !== null && entryTeamId !== input.teamId) {
        sawForeignTeamShare = true;
        continue;
      }
      target.push(rec);
    }
  };

  collectShareEntries(publicChannelShares, publicShareEntries);
  collectShareEntries(privateChannelShares, privateShareEntries);

  // Thread-scoped downloads (always required for non-DM channels) require positive thread membership in file.shares.
  if (input.threadTs !== undefined) {
    const shareEntries = [...publicShareEntries, ...privateShareEntries];
    return shareEntries.some((entry) => {
      const entryThreadTs =
        readOptionalNonEmptyString(entry.thread_ts) ?? readOptionalNonEmptyString(entry.ts);
      return entryThreadTs === input.threadTs;
    });
  }

  // Only DM channels may omit threadTs; fail closed for non-DM channels without an explicit threadTs.
  if (!input.channelId.startsWith("D")) {
    return false;
  }
  if (sawForeignTeamShare && privateShareEntries.length === 0) {
    return false;
  }
  return privateShareEntries.length > 0 || arrayContainsString(input.file.ims, input.channelId);
}

const hasNoBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.source instanceof Request && request.source.body === null;

const readCappedProxyBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, ProxyBodyTooLarge | ProxyBodyReadError> =>
  Effect.suspend(() => {
    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > SLACK_API_PROXY_MAX_BODY_BYTES) {
      return Effect.fail(new ProxyBodyTooLarge({}));
    }
    if (hasNoBody(request)) {
      return Effect.succeed(new Uint8Array(0));
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > SLACK_API_PROXY_MAX_BODY_BYTES) {
          return Effect.fail(new ProxyBodyTooLarge({}));
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((error) =>
        isProxyBodyTooLarge(error) ? error : new ProxyBodyReadError({ cause: error }),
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

function isAllowedSlackApiMethod(method: string): method is RelaySlackAllowedApiMethod {
  return ALLOWED_METHODS.has(method);
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface SlackApiProxyResponse {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter?: string | undefined;
}

export type SlackFileDownloadResponse =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly bytes: Uint8Array;
      readonly mimeType: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly body: unknown;
      readonly retryAfter?: string | undefined;
    };

export class SlackDirectoryNotConfiguredError extends Schema.TaggedError<SlackDirectoryNotConfiguredError>()(
  "SlackDirectoryNotConfiguredError",
  {},
) {}

export class SlackDirectoryNotFoundError extends Schema.TaggedError<SlackDirectoryNotFoundError>()(
  "SlackDirectoryNotFoundError",
  {},
) {}

export class SlackDirectoryReauthRequiredError extends Schema.TaggedError<SlackDirectoryReauthRequiredError>()(
  "SlackDirectoryReauthRequiredError",
  { reason: Schema.optional(Schema.String) },
) {}

export class SlackDirectoryRateLimitedError extends Schema.TaggedError<SlackDirectoryRateLimitedError>()(
  "SlackDirectoryRateLimitedError",
  { retryAfterSeconds: Schema.optional(Schema.Number) },
) {}

export class SlackDirectoryUpstreamError extends Schema.TaggedError<SlackDirectoryUpstreamError>()(
  "SlackDirectoryUpstreamError",
  { reason: Schema.String },
) {}

export class SlackDirectoryPersistenceError extends Schema.TaggedError<SlackDirectoryPersistenceError>()(
  "SlackDirectoryPersistenceError",
  { cause: Schema.Defect() },
) {}

export type SlackDirectoryError =
  | SlackDirectoryNotConfiguredError
  | SlackDirectoryNotFoundError
  | SlackDirectoryReauthRequiredError
  | SlackDirectoryRateLimitedError
  | SlackDirectoryUpstreamError
  | SlackDirectoryPersistenceError;

export class SlackApiProxy extends Context.Service<
  SlackApiProxy,
  {
    readonly proxy: (input: {
      readonly caller: SlackOAuth.SlackEnvironmentCaller;
      readonly method: string;
      readonly body: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<SlackApiProxyResponse>;
    readonly downloadFile: (input: {
      readonly caller: SlackOAuth.SlackEnvironmentCaller;
      readonly body: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<SlackFileDownloadResponse>;
    readonly getDirectory: (input: {
      readonly caller: SlackOAuth.SlackEnvironmentCaller;
      readonly refresh?: boolean;
    }) => Effect.Effect<RelaySlackDirectoryResponse, SlackDirectoryError>;
  }
>()("t3code-relay/slack/SlackApiProxy") {}

interface CachedTeamDirectory {
  readonly fetchedAtMs: number;
  readonly fetchedAtIso: string;
  readonly lastRefreshBypassAtMs: number | null;
  readonly scopesKey: string;
  readonly users: ReadonlyArray<RelaySlackDirectoryUser>;
  readonly userGroups: ReadonlyArray<RelaySlackDirectoryUserGroup>;
  readonly publicChannels: ReadonlyArray<RelaySlackDirectoryChannel>;
  readonly botPrivateChannels: ReadonlyArray<RelaySlackDirectoryChannel>;
  readonly truncated: boolean;
}

interface CachedUserPrivateChannels {
  readonly fetchedAtMs: number;
  readonly allowedPrivateIds: ReadonlySet<string>;
}

export interface SlackDirectoryCache {
  readonly teamDirectory: Map<string, CachedTeamDirectory>;
  readonly userPrivateChannels: Map<string, CachedUserPrivateChannels>;
}

export const makeSlackDirectoryCache = (): SlackDirectoryCache => ({
  teamDirectory: new Map(),
  userPrivateChannels: new Map(),
});

const defaultSlackDirectoryCache: SlackDirectoryCache = makeSlackDirectoryCache();

export const clearSlackDirectoryCache = (
  cache: SlackDirectoryCache = defaultSlackDirectoryCache,
): void => {
  cache.teamDirectory.clear();
  cache.userPrivateChannels.clear();
};

const touchBoundedMap = <V>(map: Map<string, V>, key: string, value: V, capacity: number): void => {
  map.delete(key);
  if (map.size >= capacity) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// Layer constructor; spans belong on the service operations below, not construction.
const makeWithCache = Effect.fnUntraced(function* (
  cache: SlackDirectoryCache = defaultSlackDirectoryCache,
) {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const webCrypto = yield* WebCrypto.WebCrypto;
  const httpClient = yield* HttpClient.HttpClient;
  const deliveryService = yield* SlackDeliveryQueueConsumer.SlackDeliveryService;
  const teamDirectoryCache = cache.teamDirectory;
  const userPrivateChannelsCache = cache.userPrivateChannels;

  const loadCallerInstallation = (caller: SlackOAuth.SlackEnvironmentCaller) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        teamId: relaySlackInstallations.teamId,
        slackUserId: relaySlackInstallations.slackUserId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        installationStatus: relaySlackInstallations.status,
        dmChannelId: relaySlackInstallations.dmChannelId,
        homeChannelsJson: relaySlackInstallations.homeChannelsJson,
        appId: relaySlackWorkspaces.appId,
        workspaceScopes: relaySlackWorkspaces.scopes,
        workspaceStatus: relaySlackWorkspaces.status,
        botTokenCiphertext: relaySlackWorkspaces.botTokenCiphertext,
        botTokenIv: relaySlackWorkspaces.botTokenIv,
        activeLinkEnvironmentId: relayEnvironmentLinks.environmentId,
      })
      .from(relaySlackInstallations)
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .leftJoin(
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
          eq(relaySlackInstallations.environmentId, caller.environmentId),
          eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
        ),
      )
      .limit(1);

  const authorizeChannelReadAccess = Effect.fn("relay.slack.proxy.authorizeChannelReadAccess")(
    function* (input: {
      readonly row: {
        readonly teamId: string;
        readonly installationId: string;
        readonly dmChannelId: string | null;
      };
      readonly channelId: string;
      readonly threadTs: string | undefined;
      readonly now: DateTime.Utc;
      readonly nowIso: string;
      readonly requireThreadTs?: boolean;
    }): Effect.fn.Return<
      | { readonly allowed: true }
      | { readonly allowed: false; readonly status: 403 | 500; readonly body: unknown }
    > {
      if (input.channelId.startsWith("D")) {
        if (input.row.dmChannelId !== input.channelId) {
          return {
            allowed: false,
            status: 403,
            body: {
              code: "slack_forbidden",
              reason: "DM channel is not owned by this installation.",
            },
          };
        }
        return { allowed: true };
      }

      if (input.requireThreadTs && input.threadTs === undefined) {
        return {
          allowed: false,
          status: 403,
          body: {
            code: "slack_forbidden",
            reason: "Channel file downloads require an explicit threadTs.",
          },
        };
      }

      const minInboundIso = DateTime.formatIso(
        DateTime.subtractDuration(input.now, SLACK_HISTORY_INBOUND_WINDOW),
      );
      const routesResult = yield* db
        .select({ threadTs: relaySlackThreadRoutes.threadTs })
        .from(relaySlackThreadRoutes)
        .where(
          and(
            eq(relaySlackThreadRoutes.teamId, input.row.teamId),
            eq(relaySlackThreadRoutes.channelId, input.channelId),
            eq(relaySlackThreadRoutes.installationId, input.row.installationId),
            ...(input.threadTs !== undefined
              ? [eq(relaySlackThreadRoutes.threadTs, input.threadTs)]
              : []),
            gt(relaySlackThreadRoutes.expiresAt, input.nowIso),
            gte(relaySlackThreadRoutes.lastInboundAt, minInboundIso),
          ),
        )
        .limit(1)
        .pipe(Effect.result);
      if (Result.isFailure(routesResult)) {
        return {
          allowed: false,
          status: 500,
          body: { code: "internal_error", reason: "persistence_failed" },
        };
      }
      if (routesResult.success.length > 0) {
        return { allowed: true };
      }
      if (input.threadTs === undefined) {
        return {
          allowed: false,
          status: 403,
          body: {
            code: "slack_forbidden",
            reason: "Channel history requires an inbound event in this thread within 5 minutes.",
          },
        };
      }
      const grantsResult = yield* db
        .select({ threadTs: relaySlackThreadGrants.threadTs })
        .from(relaySlackThreadGrants)
        .where(
          and(
            eq(relaySlackThreadGrants.teamId, input.row.teamId),
            eq(relaySlackThreadGrants.channelId, input.channelId),
            eq(relaySlackThreadGrants.threadTs, input.threadTs),
            eq(relaySlackThreadGrants.installationId, input.row.installationId),
            gt(relaySlackThreadGrants.expiresAt, input.nowIso),
            gte(relaySlackThreadGrants.lastInboundAt, minInboundIso),
          ),
        )
        .limit(1)
        .pipe(Effect.result);
      if (Result.isFailure(grantsResult)) {
        return {
          allowed: false,
          status: 500,
          body: { code: "internal_error", reason: "persistence_failed" },
        };
      }
      if (grantsResult.success.length === 0) {
        return {
          allowed: false,
          status: 403,
          body: {
            code: "slack_forbidden",
            reason: "Channel history requires an inbound event in this thread within 5 minutes.",
          },
        };
      }
      return { allowed: true };
    },
  );

  const proxy: SlackApiProxy["Service"]["proxy"] = Effect.fn("relay.slack.proxy.call")(
    function* (input): Effect.fn.Return<SlackApiProxyResponse> {
      if (!isAllowedSlackApiMethod(input.method)) {
        return {
          status: 403,
          body: { code: "method_not_allowed", method: input.method },
        };
      }

      if (
        input.method === "usergroups.create" &&
        ("users" in input.body || "channels" in input.body)
      ) {
        return {
          status: 400,
          body: {
            code: "slack_invalid",
            error: "invalid_arguments",
            reason:
              "usergroups.create only creates 0-member user groups without users or channels.",
          },
        };
      }

      const validatedResult = yield* decodeValidatedSlackProxyCall(input.method, input.body).pipe(
        Effect.result,
      );
      if (Result.isFailure(validatedResult)) {
        return {
          status: 400,
          body: { code: "slack_invalid", reason: `Invalid payload for ${input.method}.` },
        };
      }
      const validated = validatedResult.success;

      const slackConfig = config.slack;
      if (slackConfig === undefined) {
        return {
          status: 503,
          body: { code: "slack_not_configured" },
        };
      }

      const rows = yield* loadCallerInstallation(input.caller).pipe(
        Effect.orElseSucceed(() => null),
      );

      if (rows === null) {
        return { status: 500, body: { code: "internal_error", reason: "persistence_failed" } };
      }
      const row = rows[0];
      if (!row) {
        return { status: 404, body: { code: "slack_not_found" } };
      }
      if (row.activeLinkEnvironmentId === null) {
        return {
          status: 401,
          body: { code: "slack_reauth_required", reason: "relay_unlinked" },
        };
      }
      if (
        row.installationStatus !== "active" ||
        row.workspaceStatus !== "active" ||
        !row.botTokenCiphertext ||
        !row.botTokenIv
      ) {
        return {
          status: 401,
          body: { code: "slack_reauth_required", reason: "installation_inactive" },
        };
      }

      const grantedScopeSet = new Set(SlackOAuth.parseGrantedSlackScopes(row.workspaceScopes));
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      let threadAuthSource: "route" | "grant" | null = null;

      // Enforce per-method ACL and scope gates before decrypting the workspace bot token.
      if (validated.method === "usergroups.users.list") {
        if (!grantedScopeSet.has("usergroups:read")) {
          return {
            status: 403,
            body: {
              code: "slack_forbidden",
              reason: "Workspace lacks required usergroups:read scope.",
            },
          };
        }
      } else if (validated.method === "usergroups.create") {
        if (!grantedScopeSet.has("usergroups:write")) {
          return {
            status: 403,
            body: {
              code: "slack_forbidden",
              error: "missing_scope",
              reason: "Workspace lacks required usergroups:write scope.",
            },
          };
        }
      } else if (validated.method !== "users.info") {
        const targetChannel = validated.payload.channel;
        if (targetChannel.startsWith("D")) {
          if (row.dmChannelId !== targetChannel) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason: "DM channel is not owned by this installation.",
              },
            };
          }
        } else if (
          validated.method === "conversations.history" ||
          validated.method === "conversations.replies"
        ) {
          const auth = yield* authorizeChannelReadAccess({
            row,
            channelId: targetChannel,
            threadTs:
              validated.method === "conversations.replies" ? validated.payload.ts : undefined,
            now,
            nowIso,
          });
          if (!auth.allowed) {
            return { status: auth.status, body: auth.body };
          }
        } else if (validated.method === "chat.postMessage") {
          const threadTs = validated.payload.thread_ts;
          if (threadTs !== undefined) {
            // Threaded replies ALWAYS require an active owned route or explicit cross-owner tag grant.
            const routesResult = yield* db
              .select({ threadTs: relaySlackThreadRoutes.threadTs })
              .from(relaySlackThreadRoutes)
              .where(
                and(
                  eq(relaySlackThreadRoutes.teamId, row.teamId),
                  eq(relaySlackThreadRoutes.channelId, targetChannel),
                  eq(relaySlackThreadRoutes.threadTs, threadTs),
                  eq(relaySlackThreadRoutes.installationId, row.installationId),
                  gt(relaySlackThreadRoutes.expiresAt, nowIso),
                ),
              )
              .limit(1)
              .pipe(Effect.result);
            if (Result.isFailure(routesResult)) {
              return {
                status: 500,
                body: { code: "internal_error", reason: "persistence_failed" },
              };
            }
            if (routesResult.success.length > 0) {
              threadAuthSource = "route";
            } else {
              const grantsResult = yield* db
                .select({ threadTs: relaySlackThreadGrants.threadTs })
                .from(relaySlackThreadGrants)
                .where(
                  and(
                    eq(relaySlackThreadGrants.teamId, row.teamId),
                    eq(relaySlackThreadGrants.channelId, targetChannel),
                    eq(relaySlackThreadGrants.threadTs, threadTs),
                    eq(relaySlackThreadGrants.installationId, row.installationId),
                    gt(relaySlackThreadGrants.expiresAt, nowIso),
                  ),
                )
                .limit(1)
                .pipe(Effect.result);
              if (Result.isFailure(grantsResult)) {
                return {
                  status: 500,
                  body: { code: "internal_error", reason: "persistence_failed" },
                };
              }
              if (grantsResult.success.length === 0) {
                return {
                  status: 403,
                  body: {
                    code: "slack_forbidden",
                    reason: "Thread is not owned by this installation.",
                  },
                };
              }
              threadAuthSource = "grant";
            }
          } else if (!row.homeChannelsJson.includes(targetChannel)) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason: "Top-level channel posts require a registered home channel.",
              },
            };
          }
        } else {
          // chat.update, reactions.add, reactions.remove: target message must belong to an owned route or grant.
          const targetMessageTs =
            validated.method === "chat.update" ? validated.payload.ts : validated.payload.timestamp;
          const routesResult = yield* db
            .select({ threadTs: relaySlackThreadRoutes.threadTs })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.teamId, row.teamId),
                eq(relaySlackThreadRoutes.channelId, targetChannel),
                eq(relaySlackThreadRoutes.installationId, row.installationId),
                gt(relaySlackThreadRoutes.expiresAt, nowIso),
                or(
                  eq(relaySlackThreadRoutes.threadTs, targetMessageTs),
                  sql`${relaySlackThreadRoutes.authorizedMessageTsJson} @> jsonb_build_array(${targetMessageTs}::text)`,
                ),
              ),
            )
            .limit(1)
            .pipe(Effect.result);
          if (Result.isFailure(routesResult)) {
            return { status: 500, body: { code: "internal_error", reason: "persistence_failed" } };
          }
          if (routesResult.success.length > 0) {
            threadAuthSource = "route";
          } else {
            const grantsResult = yield* db
              .select({ threadTs: relaySlackThreadGrants.threadTs })
              .from(relaySlackThreadGrants)
              .where(
                and(
                  eq(relaySlackThreadGrants.teamId, row.teamId),
                  eq(relaySlackThreadGrants.channelId, targetChannel),
                  eq(relaySlackThreadGrants.installationId, row.installationId),
                  gt(relaySlackThreadGrants.expiresAt, nowIso),
                  sql`${relaySlackThreadGrants.authorizedMessageTsJson} @> jsonb_build_array(${targetMessageTs}::text)`,
                ),
              )
              .limit(1)
              .pipe(Effect.result);
            if (Result.isFailure(grantsResult)) {
              return {
                status: 500,
                body: { code: "internal_error", reason: "persistence_failed" },
              };
            }
            if (grantsResult.success.length === 0) {
              return {
                status: 403,
                body: {
                  code: "slack_forbidden",
                  reason: "Message is not authorized for this installation.",
                },
              };
            }
            threadAuthSource = "grant";
          }
        }
      }

      const botTokenResult = yield* decryptBotToken({
        key: slackConfig.tokenEncryptionKey,
        ciphertextBase64: row.botTokenCiphertext,
        ivBase64: row.botTokenIv,
        teamId: row.teamId,
        appId: row.appId,
      }).pipe(Effect.provideService(WebCrypto.WebCrypto, webCrypto), Effect.result);
      if (Result.isFailure(botTokenResult)) {
        return {
          status: 500,
          body: { code: "internal_error", reason: "token_decryption_failed" },
        };
      }

      const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(
        /\/+$/u,
        "",
      );
      let upstreamRequest: HttpClientRequest.HttpClientRequest;
      if (validated.method === "users.info") {
        const query = buildValidatedQueryParams([["user", validated.payload.user]]);
        upstreamRequest = HttpClientRequest.get(`${apiBaseUrl}/users.info?${query}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else if (validated.method === "usergroups.users.list") {
        const query = buildValidatedQueryParams([
          ["usergroup", validated.payload.usergroup],
          ["include_disabled", validated.payload.include_disabled],
        ]);
        upstreamRequest = HttpClientRequest.get(
          `${apiBaseUrl}/usergroups.users.list?${query}`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else if (validated.method === "conversations.history") {
        const query = buildValidatedQueryParams([
          ["channel", validated.payload.channel],
          ["latest", validated.payload.latest],
          ["oldest", validated.payload.oldest],
          ["limit", validated.payload.limit],
          ["inclusive", validated.payload.inclusive],
          ["cursor", validated.payload.cursor],
        ]);
        upstreamRequest = HttpClientRequest.get(
          `${apiBaseUrl}/conversations.history?${query}`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else if (validated.method === "conversations.replies") {
        const query = buildValidatedQueryParams([
          ["channel", validated.payload.channel],
          ["ts", validated.payload.ts],
          ["latest", validated.payload.latest],
          ["oldest", validated.payload.oldest],
          ["limit", validated.payload.limit],
          ["inclusive", validated.payload.inclusive],
          ["cursor", validated.payload.cursor],
        ]);
        upstreamRequest = HttpClientRequest.get(
          `${apiBaseUrl}/conversations.replies?${query}`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else {
        let forwardedBody: Readonly<Record<string, unknown>>;
        if (validated.method === "chat.postMessage") {
          const p = validated.payload;
          const allowCustomPersona = grantedScopeSet.has("chat:write.customize");
          const sanitizedUsername = allowCustomPersona
            ? sanitizeSlackPersonaUsername(p.username)
            : undefined;
          const sanitizedIconEmoji = allowCustomPersona
            ? sanitizeSlackPersonaIconEmoji(p.icon_emoji)
            : undefined;
          forwardedBody = {
            channel: p.channel,
            ...(p.text !== undefined ? { text: p.text } : {}),
            ...(p.blocks !== undefined ? { blocks: p.blocks } : {}),
            ...(p.thread_ts !== undefined ? { thread_ts: p.thread_ts } : {}),
            ...(p.reply_broadcast !== undefined ? { reply_broadcast: p.reply_broadcast } : {}),
            ...(p.unfurl_links !== undefined ? { unfurl_links: p.unfurl_links } : {}),
            ...(p.unfurl_media !== undefined ? { unfurl_media: p.unfurl_media } : {}),
            ...(p.mrkdwn !== undefined ? { mrkdwn: p.mrkdwn } : {}),
            ...(sanitizedUsername !== undefined ? { username: sanitizedUsername } : {}),
            ...(sanitizedIconEmoji !== undefined ? { icon_emoji: sanitizedIconEmoji } : {}),
          };
        } else if (validated.method === "chat.update") {
          const p = validated.payload;
          forwardedBody = {
            channel: p.channel,
            ts: p.ts,
            ...(p.text !== undefined ? { text: p.text } : {}),
            ...(p.blocks !== undefined ? { blocks: p.blocks } : {}),
            ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
          };
        } else if (validated.method === "usergroups.create") {
          const p = validated.payload;
          const trimmedDescription = p.description?.trim();
          forwardedBody = {
            name: p.name,
            handle: p.handle,
            ...(trimmedDescription !== undefined && trimmedDescription.length > 0
              ? { description: trimmedDescription }
              : {}),
          };
        } else {
          const p = validated.payload;
          forwardedBody = {
            channel: p.channel,
            timestamp: p.timestamp,
            name: p.name,
          };
        }

        const built = yield* HttpClientRequest.post(`${apiBaseUrl}/${validated.method}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.bodyJson(forwardedBody),
          Effect.result,
        );
        if (Result.isFailure(built)) {
          return {
            status: 400,
            body: { code: "slack_invalid", reason: "Unable to serialize proxy payload." },
          };
        }
        upstreamRequest = built.success;
      }

      const upstreamResponseResult = yield* withoutRedirects(
        httpClient.execute(upstreamRequest),
      ).pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(SLACK_PROXY_TIMEOUT),
        Effect.result,
      );
      if (Result.isFailure(upstreamResponseResult)) {
        return {
          status: 502,
          body: { code: "slack_upstream_error", reason: "slack_request_failed" },
        };
      }
      const upstreamResponse = upstreamResponseResult.success;

      if (upstreamResponse.status === 429) {
        const retryAfter = upstreamResponse.headers["retry-after"];
        return {
          status: 429,
          body: { ok: false, error: "ratelimited" },
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        };
      }

      if (upstreamResponse.status < 200 || upstreamResponse.status >= 300) {
        return {
          status: 502,
          body: {
            code: "slack_upstream_error",
            reason: `slack_http_${upstreamResponse.status}`,
          },
        };
      }

      const jsonResult = yield* upstreamResponse.json.pipe(Effect.result);
      if (
        Result.isFailure(jsonResult) ||
        jsonResult.success === null ||
        typeof jsonResult.success !== "object" ||
        Array.isArray(jsonResult.success)
      ) {
        return {
          status: 502,
          body: { code: "slack_upstream_error", reason: "invalid_slack_json" },
        };
      }

      const slackJson = jsonResult.success as Record<string, unknown>;
      if (slackJson.ok === false && typeof slackJson.error === "string") {
        if (REVOCATION_SLACK_ERRORS.has(slackJson.error)) {
          yield* deliveryService
            .revokeWorkspace({
              teamId: row.teamId,
              reason: "tokens_revoked",
              enqueueNotifications: true,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to persist Slack workspace revocation from proxy", {
                  teamId: row.teamId,
                  cause,
                }),
              ),
            );
          return {
            status: 401,
            body: { code: "slack_reauth_required", reason: slackJson.error },
          };
        }
      }

      if (validated.method === "usergroups.create") {
        if (slackJson.ok === false) {
          const rawError =
            typeof slackJson.error === "string" ? slackJson.error : "usergroup_create_failed";
          const mapped = mapSlackUsergroupCreateError(rawError);
          return {
            status: 200,
            body: {
              ok: false,
              error: mapped.error,
              reason: mapped.reason,
            },
          };
        }
        if (slackJson.ok !== true) {
          return {
            status: 502,
            body: { code: "slack_upstream_error", reason: "invalid_usergroup_response" },
          };
        }
        const createdGroup = asRecord(slackJson.usergroup);
        const createdId = readOptionalNonEmptyString(createdGroup?.id);
        const createdHandle =
          readOptionalNonEmptyString(createdGroup?.handle)?.toLowerCase() ?? null;
        const createdName = readOptionalNonEmptyString(createdGroup?.name);
        const createdDescription = readOptionalNonEmptyString(createdGroup?.description);
        const rawUserCount = createdGroup?.user_count;
        const rawUsers = createdGroup?.users;
        const hasZeroMembers =
          (rawUserCount === undefined || rawUserCount === 0 || rawUserCount === "0") &&
          (rawUsers === undefined ||
            rawUsers === null ||
            (Array.isArray(rawUsers) && rawUsers.length === 0));
        if (
          createdId === null ||
          !SLACK_USERGROUP_ID_PATTERN.test(createdId) ||
          createdHandle === null ||
          createdHandle !== validated.payload.handle ||
          createdName === null ||
          !hasZeroMembers
        ) {
          return {
            status: 502,
            body: { code: "slack_upstream_error", reason: "invalid_usergroup_response" },
          };
        }
        // Invalidate cached workspace directory immediately so the new group appears right away.
        teamDirectoryCache.delete(row.teamId);
        return {
          status: 200,
          body: {
            ok: true,
            usergroup: {
              id: createdId,
              handle: createdHandle,
              name: createdName,
              ...(createdDescription !== null ? { description: createdDescription } : {}),
            },
          },
        };
      }

      // Record outbound thread route / grant & atomically promote provisional routes to confirmed
      // without ever overwriting another tenant's route or touching last_inbound_at.
      // Stateless error/hint replies pass confirmThreadRoute: false so they never hijack another owner's thread.
      if (
        validated.method === "chat.postMessage" &&
        validated.payload.confirmThreadRoute !== false &&
        slackJson.ok === true &&
        !validated.payload.channel.startsWith("D")
      ) {
        const targetChannel = validated.payload.channel;
        const postedTs = readOptionalNonEmptyString(slackJson.ts);
        const routeThreadTs = validated.payload.thread_ts ?? postedTs;
        if (routeThreadTs !== null) {
          const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
          if (threadAuthSource === "grant") {
            if (postedTs !== null) {
              yield* db
                .update(relaySlackThreadGrants)
                .set({
                  expiresAt,
                  authorizedMessageTsJson: SlackOAuth.appendGrantAuthorizedMessageTsSql(postedTs),
                })
                .where(
                  and(
                    eq(relaySlackThreadGrants.teamId, row.teamId),
                    eq(relaySlackThreadGrants.channelId, targetChannel),
                    eq(relaySlackThreadGrants.threadTs, routeThreadTs),
                    eq(relaySlackThreadGrants.installationId, row.installationId),
                  ),
                )
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to record Slack outbound thread grant message", {
                      teamId: row.teamId,
                      channelId: targetChannel,
                      cause,
                    }),
                  ),
                );
            }
          } else {
            yield* db
              .insert(relaySlackThreadRoutes)
              .values({
                teamId: row.teamId,
                channelId: targetChannel,
                threadTs: routeThreadTs,
                installationId: row.installationId,
                environmentId: row.environmentId,
                authorizedMessageTsJson: postedTs !== null ? [postedTs] : [],
                confirmedAt: nowIso,
                lastInboundAt: null,
                lastOfflineNoticeAt: null,
                expiresAt,
              })
              .onConflictDoNothing({
                target: [
                  relaySlackThreadRoutes.teamId,
                  relaySlackThreadRoutes.channelId,
                  relaySlackThreadRoutes.threadTs,
                ],
              })
              .pipe(
                Effect.andThen(
                  db
                    .update(relaySlackThreadRoutes)
                    .set({
                      confirmedAt: sql`COALESCE(${relaySlackThreadRoutes.confirmedAt}, ${nowIso})`,
                      expiresAt,
                      ...(postedTs !== null
                        ? {
                            authorizedMessageTsJson:
                              SlackOAuth.appendAuthorizedMessageTsSql(postedTs),
                          }
                        : {}),
                    })
                    .where(
                      and(
                        eq(relaySlackThreadRoutes.teamId, row.teamId),
                        eq(relaySlackThreadRoutes.channelId, targetChannel),
                        eq(relaySlackThreadRoutes.threadTs, routeThreadTs),
                        eq(relaySlackThreadRoutes.installationId, row.installationId),
                      ),
                    ),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to record Slack outbound thread route", {
                    teamId: row.teamId,
                    channelId: targetChannel,
                    cause,
                  }),
                ),
              );
          }
        }
      } else if (
        validated.method === "reactions.add" &&
        slackJson.ok === true &&
        !validated.payload.channel.startsWith("D") &&
        threadAuthSource === "route"
      ) {
        const targetChannel = validated.payload.channel;
        const targetMessageTs = validated.payload.timestamp;
        const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
        yield* db
          .update(relaySlackThreadRoutes)
          .set({
            confirmedAt: sql`COALESCE(${relaySlackThreadRoutes.confirmedAt}, ${nowIso})`,
            expiresAt,
          })
          .where(
            and(
              eq(relaySlackThreadRoutes.teamId, row.teamId),
              eq(relaySlackThreadRoutes.channelId, targetChannel),
              eq(relaySlackThreadRoutes.installationId, row.installationId),
              or(
                eq(relaySlackThreadRoutes.threadTs, targetMessageTs),
                sql`${relaySlackThreadRoutes.authorizedMessageTsJson} @> jsonb_build_array(${targetMessageTs}::text)`,
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to promote provisional Slack thread route on reaction", {
                teamId: row.teamId,
                channelId: targetChannel,
                cause,
              }),
            ),
          );
      }

      return {
        status: 200,
        body: slackJson,
      };
    },
  );

  const downloadFile: SlackApiProxy["Service"]["downloadFile"] = Effect.fn(
    "relay.slack.proxy.downloadFile",
  )(function* (input): Effect.fn.Return<SlackFileDownloadResponse> {
    const validatedResult = yield* decodeFileDownloadRequest(input.body).pipe(Effect.result);
    if (Result.isFailure(validatedResult)) {
      return {
        ok: false,
        status: 400,
        body: { code: "slack_invalid", reason: "Invalid Slack file download request." },
      };
    }
    const validated = validatedResult.success;

    const slackConfig = config.slack;
    if (slackConfig === undefined) {
      return {
        ok: false,
        status: 503,
        body: { code: "slack_not_configured" },
      };
    }

    const rows = yield* loadCallerInstallation(input.caller).pipe(Effect.orElseSucceed(() => null));
    if (rows === null) {
      return {
        ok: false,
        status: 500,
        body: { code: "internal_error", reason: "persistence_failed" },
      };
    }
    const row = rows[0];
    if (!row) {
      return { ok: false, status: 404, body: { code: "slack_not_found" } };
    }
    if (row.activeLinkEnvironmentId === null) {
      return {
        ok: false,
        status: 401,
        body: { code: "slack_reauth_required", reason: "relay_unlinked" },
      };
    }
    if (
      row.installationStatus !== "active" ||
      row.workspaceStatus !== "active" ||
      !row.botTokenCiphertext ||
      !row.botTokenIv
    ) {
      return {
        ok: false,
        status: 401,
        body: { code: "slack_reauth_required", reason: "installation_inactive" },
      };
    }

    const grantedScopeSet = new Set(SlackOAuth.parseGrantedSlackScopes(row.workspaceScopes));
    if (!grantedScopeSet.has("files:read")) {
      return {
        ok: false,
        status: 403,
        body: {
          code: "slack_forbidden",
          reason: "missing_scope: Workspace lacks required files:read scope.",
        },
      };
    }

    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const channelAuth = yield* authorizeChannelReadAccess({
      row,
      channelId: validated.channelId,
      threadTs: validated.threadTs,
      now,
      nowIso,
      requireThreadTs: true,
    });
    if (!channelAuth.allowed) {
      return { ok: false, status: channelAuth.status, body: channelAuth.body };
    }

    const botTokenResult = yield* decryptBotToken({
      key: slackConfig.tokenEncryptionKey,
      ciphertextBase64: row.botTokenCiphertext,
      ivBase64: row.botTokenIv,
      teamId: row.teamId,
      appId: row.appId,
    }).pipe(Effect.provideService(WebCrypto.WebCrypto, webCrypto), Effect.result);
    if (Result.isFailure(botTokenResult)) {
      return {
        ok: false,
        status: 500,
        body: { code: "internal_error", reason: "token_decryption_failed" },
      };
    }
    const botToken = botTokenResult.success;

    const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/u, "");
    const filesInfoQuery = buildValidatedQueryParams([["file", validated.fileId]]);
    const filesInfoRequest = HttpClientRequest.get(
      `${apiBaseUrl}/files.info?${filesInfoQuery}`,
    ).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${botToken}`),
      HttpClientRequest.setHeader("accept", "application/json"),
    );

    const filesInfoOutcome = yield* Effect.gen(function* () {
      const filesInfoResponse = yield* withoutRedirects(httpClient.execute(filesInfoRequest)).pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
      if (filesInfoResponse.status === 429) {
        const retryAfter = filesInfoResponse.headers["retry-after"];
        yield* cancelHttpResponse(filesInfoResponse);
        return {
          ok: false as const,
          status: 429,
          body: { code: "rate_limited" },
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        };
      }
      if (filesInfoResponse.status < 200 || filesInfoResponse.status >= 300) {
        yield* cancelHttpResponse(filesInfoResponse);
        return {
          ok: false as const,
          status: 502,
          body: {
            code: "slack_upstream_error",
            reason: `slack_http_${filesInfoResponse.status}`,
          },
        };
      }

      const rawBytesResult = yield* readCappedResponseBody(
        filesInfoResponse,
        SLACK_FILES_INFO_MAX_BODY_BYTES,
      ).pipe(Effect.result);
      if (Result.isFailure(rawBytesResult)) {
        return {
          ok: false as const,
          status: 502,
          body: {
            code: "slack_upstream_error",
            reason: isDownloadBodyTooLarge(rawBytesResult.failure)
              ? "files_info_too_large"
              : "invalid_slack_json",
          },
        };
      }

      const filesInfoDecoded = yield* decodeUnknownJson(
        new TextDecoder().decode(rawBytesResult.success),
      ).pipe(Effect.result);
      const parsedJson = Result.isSuccess(filesInfoDecoded)
        ? asRecord(filesInfoDecoded.success)
        : null;
      if (parsedJson === null) {
        return {
          ok: false as const,
          status: 502,
          body: { code: "slack_upstream_error", reason: "invalid_slack_json" },
        };
      }
      return { ok: true as const, json: parsedJson };
    }).pipe(Effect.timeout(SLACK_PROXY_TIMEOUT), Effect.result);

    if (Result.isFailure(filesInfoOutcome)) {
      return {
        ok: false,
        status: 502,
        body: { code: "slack_upstream_error", reason: "slack_request_failed" },
      };
    }
    if (!filesInfoOutcome.success.ok) {
      return filesInfoOutcome.success;
    }
    const filesInfoJson = filesInfoOutcome.success.json;

    if (filesInfoJson.ok === false) {
      const slackError =
        typeof filesInfoJson.error === "string" ? filesInfoJson.error : "files_info_failed";
      if (REVOCATION_SLACK_ERRORS.has(slackError)) {
        yield* deliveryService
          .revokeWorkspace({
            teamId: row.teamId,
            reason: "tokens_revoked",
            enqueueNotifications: true,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist Slack workspace revocation from file download", {
                teamId: row.teamId,
                cause,
              }),
            ),
          );
        return {
          ok: false,
          status: 401,
          body: { code: "slack_reauth_required", reason: slackError },
        };
      }
      if (slackError === "missing_scope") {
        return {
          ok: false,
          status: 403,
          body: { code: "slack_forbidden", reason: "missing_scope" },
        };
      }
      if (slackError === "file_not_found" || slackError === "file_deleted") {
        return {
          ok: false,
          status: 404,
          body: { code: "slack_not_found" },
        };
      }
      return {
        ok: false,
        status: 502,
        body: { code: "slack_upstream_error", reason: slackError },
      };
    }

    const file = asRecord(filesInfoJson.file);
    if (file === null) {
      return {
        ok: false,
        status: 502,
        body: { code: "slack_upstream_error", reason: "invalid_slack_file" },
      };
    }
    if (readOptionalNonEmptyString(file.id) !== validated.fileId) {
      return {
        ok: false,
        status: 403,
        body: { code: "slack_forbidden", reason: "Slack file ID mismatch." },
      };
    }

    const fileUserTeam = readOptionalNonEmptyString(file.user_team);
    const fileSourceTeam = readOptionalNonEmptyString(file.source_team);
    if (
      (fileUserTeam !== null && fileUserTeam !== row.teamId) ||
      (fileSourceTeam !== null && fileSourceTeam !== row.teamId) ||
      file.is_external === true
    ) {
      return {
        ok: false,
        status: 403,
        body: { code: "slack_forbidden", reason: "File belongs to an external workspace." },
      };
    }

    if (
      !isSlackFileSharedInTarget({
        file,
        channelId: validated.channelId,
        threadTs: validated.threadTs,
        teamId: row.teamId,
      })
    ) {
      return {
        ok: false,
        status: 403,
        body: {
          code: "slack_forbidden",
          reason: "File is not shared in the authorized channel or thread.",
        },
      };
    }

    const declaredMime =
      readOptionalNonEmptyString(file.mimetype)?.split(";", 1)[0]?.trim().toLowerCase() ?? null;
    if (declaredMime === null || !ALLOWED_SLACK_IMAGE_MIME_TYPES.has(declaredMime)) {
      return {
        ok: false,
        status: 415,
        body: {
          code: "slack_unsupported_media_type",
          reason: "Only raster PNG, JPEG, WebP, and GIF images are allowed.",
        },
      };
    }

    if (typeof file.size === "number") {
      if (!Number.isFinite(file.size) || file.size <= 0) {
        return {
          ok: false,
          status: 400,
          body: { code: "slack_invalid", reason: "Slack image file is empty." },
        };
      }
      if (file.size > RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES) {
        return {
          ok: false,
          status: 413,
          body: { code: "slack_file_too_large", reason: "Slack image exceeds 10 MiB limit." },
        };
      }
    }

    const downloadUrl =
      readOptionalNonEmptyString(file.url_private_download) ??
      readOptionalNonEmptyString(file.url_private);
    if (downloadUrl === null || !isAllowedSlackFileDownloadUrl(downloadUrl)) {
      return {
        ok: false,
        status: 403,
        body: { code: "slack_forbidden", reason: "Disallowed Slack file download host." },
      };
    }

    const executeDownload = Effect.gen(function* () {
      const initialReq = HttpClientRequest.get(downloadUrl).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${botToken}`),
      );
      const initialRes = yield* withoutRedirects(httpClient.execute(initialReq)).pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );

      let finalRes = initialRes;
      if (SLACK_REDIRECT_STATUSES.has(initialRes.status)) {
        const location = readOptionalNonEmptyString(initialRes.headers.location);
        yield* cancelHttpResponse(initialRes);
        if (location === null) {
          return {
            ok: false as const,
            status: 502,
            body: { code: "slack_upstream_error", reason: "slack_download_missing_redirect" },
          };
        }
        const resolvedRedirectUrl = resolveAllowedSlackFileRedirectUrl(location, downloadUrl);
        if (resolvedRedirectUrl === null) {
          return {
            ok: false as const,
            status: 403,
            body: { code: "slack_forbidden", reason: "Disallowed Slack file redirect target." },
          };
        }
        // Slack url_private_download may 302 to a signed Slack CDN URL; follow at most 1 https hop without Authorization.
        const redirectReq = HttpClientRequest.get(resolvedRedirectUrl);
        finalRes = yield* withoutRedirects(httpClient.execute(redirectReq)).pipe(
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
        if (SLACK_REDIRECT_STATUSES.has(finalRes.status)) {
          yield* cancelHttpResponse(finalRes);
          return {
            ok: false as const,
            status: 502,
            body: { code: "slack_upstream_error", reason: "slack_download_too_many_redirects" },
          };
        }
      }

      if (finalRes.status === 429) {
        const retryAfter = finalRes.headers["retry-after"];
        yield* cancelHttpResponse(finalRes);
        return {
          ok: false as const,
          status: 429,
          body: { code: "rate_limited" },
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        };
      }
      if (finalRes.status < 200 || finalRes.status >= 300) {
        yield* cancelHttpResponse(finalRes);
        return {
          ok: false as const,
          status: 502,
          body: { code: "slack_upstream_error", reason: `slack_http_${finalRes.status}` },
        };
      }

      const bytesResult = yield* readCappedResponseBody(
        finalRes,
        RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES,
      ).pipe(Effect.result);
      if (Result.isFailure(bytesResult)) {
        if (isDownloadBodyTooLarge(bytesResult.failure)) {
          return {
            ok: false as const,
            status: 413,
            body: { code: "slack_file_too_large", reason: "Slack image exceeds 10 MiB limit." },
          };
        }
        return {
          ok: false as const,
          status: 502,
          body: { code: "slack_upstream_error", reason: "slack_download_read_failed" },
        };
      }

      const bytes = bytesResult.success;
      if (bytes.byteLength === 0) {
        return {
          ok: false as const,
          status: 502,
          body: { code: "slack_upstream_error", reason: "slack_download_empty_body" },
        };
      }

      const verifiedMime = imageMimeTypeFromBytes(bytes);
      if (verifiedMime === null || !ALLOWED_SLACK_IMAGE_MIME_TYPES.has(verifiedMime)) {
        return {
          ok: false as const,
          status: 415,
          body: {
            code: "slack_unsupported_media_type",
            reason: "Downloaded bytes do not match an allowed raster image signature.",
          },
        };
      }

      return {
        ok: true as const,
        status: 200 as const,
        bytes,
        mimeType: verifiedMime,
      };
    }).pipe(Effect.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT), Effect.result);

    const downloadOutcome = yield* executeDownload;
    if (Result.isFailure(downloadOutcome)) {
      return {
        ok: false,
        status: 502,
        body: { code: "slack_upstream_error", reason: "slack_download_failed" },
      };
    }
    return downloadOutcome.success;
  });

  const callSlackDirectoryGet = Effect.fn("relay.slack.directory.slackGet")(function* (input: {
    readonly apiBaseUrl: string;
    readonly botToken: string;
    readonly teamId: string;
    readonly method: string;
    readonly queryEntries: ReadonlyArray<readonly [string, string | number | boolean | undefined]>;
  }): Effect.fn.Return<Record<string, unknown>, SlackDirectoryError> {
    const query = buildValidatedQueryParams(input.queryEntries);
    const url =
      query.length > 0
        ? `${input.apiBaseUrl}/${input.method}?${query}`
        : `${input.apiBaseUrl}/${input.method}`;
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${input.botToken}`),
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    const responseResult = yield* withoutRedirects(httpClient.execute(request)).pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(SLACK_PROXY_TIMEOUT),
      Effect.result,
    );
    if (Result.isFailure(responseResult)) {
      return yield* new SlackDirectoryUpstreamError({ reason: "slack_request_failed" });
    }
    const response = responseResult.success;
    if (response.status === 429) {
      const parsedRetry = Number(response.headers["retry-after"] ?? "");
      return yield* new SlackDirectoryRateLimitedError(
        Number.isFinite(parsedRetry) && parsedRetry > 0
          ? { retryAfterSeconds: Math.ceil(parsedRetry) }
          : {},
      );
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new SlackDirectoryUpstreamError({ reason: `slack_http_${response.status}` });
    }
    const jsonResult = yield* response.json.pipe(Effect.result);
    const record = Result.isSuccess(jsonResult) ? asRecord(jsonResult.success) : null;
    if (record === null) {
      return yield* new SlackDirectoryUpstreamError({ reason: "invalid_slack_json" });
    }
    if (record.ok === false && typeof record.error === "string") {
      if (REVOCATION_SLACK_ERRORS.has(record.error)) {
        yield* deliveryService
          .revokeWorkspace({
            teamId: input.teamId,
            reason: "tokens_revoked",
            enqueueNotifications: true,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist Slack workspace revocation from directory", {
                teamId: input.teamId,
                cause,
              }),
            ),
          );
        return yield* new SlackDirectoryReauthRequiredError({ reason: record.error });
      }
    }
    return record;
  });

  const fetchUserAllowedPrivateChannelIds = Effect.fn(
    "relay.slack.directory.fetchUserPrivateChannels",
  )(function* (input: {
    readonly apiBaseUrl: string;
    readonly botToken: string;
    readonly teamId: string;
    readonly slackUserId: string;
    readonly nowMs: number;
    readonly forceRefresh: boolean;
  }): Effect.fn.Return<ReadonlySet<string>> {
    const cacheKey = `${input.teamId}:${input.slackUserId}`;
    const cached = userPrivateChannelsCache.get(cacheKey);
    if (
      !input.forceRefresh &&
      cached !== undefined &&
      input.nowMs >= cached.fetchedAtMs &&
      input.nowMs - cached.fetchedAtMs < SLACK_DIRECTORY_CACHE_TTL_MS
    ) {
      touchBoundedMap(
        userPrivateChannelsCache,
        cacheKey,
        cached,
        SLACK_DIRECTORY_USER_PRIVATE_CACHE_CAPACITY,
      );
      return cached.allowedPrivateIds;
    }
    if (cached !== undefined && input.nowMs - cached.fetchedAtMs >= SLACK_DIRECTORY_CACHE_TTL_MS) {
      userPrivateChannelsCache.delete(cacheKey);
    }
    const allowed = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < SLACK_DIRECTORY_MAX_CONVERSATIONS_PAGES; page += 1) {
      const pageResult = yield* callSlackDirectoryGet({
        apiBaseUrl: input.apiBaseUrl,
        botToken: input.botToken,
        teamId: input.teamId,
        method: "users.conversations",
        queryEntries: [
          ["user", input.slackUserId],
          ["types", "private_channel"],
          ["exclude_archived", "true"],
          ["limit", 200],
          ["cursor", cursor],
        ],
      }).pipe(Effect.result);
      if (Result.isFailure(pageResult) || pageResult.success.ok !== true) {
        // Fail closed on private channel lookup so we never leak another user's private channels.
        return new Set();
      }
      const channels = pageResult.success.channels;
      if (Array.isArray(channels)) {
        for (const entry of channels) {
          const rec = asRecord(entry);
          const id = readOptionalNonEmptyString(rec?.id);
          if (id !== null && rec?.is_archived !== true && rec?.is_ext_shared !== true) {
            allowed.add(id);
          }
        }
      }
      const nextCursor = readOptionalNonEmptyString(
        asRecord(pageResult.success.response_metadata)?.next_cursor,
      );
      if (nextCursor === null) break;
      cursor = nextCursor;
    }
    touchBoundedMap(
      userPrivateChannelsCache,
      cacheKey,
      {
        fetchedAtMs: input.nowMs,
        allowedPrivateIds: allowed,
      },
      SLACK_DIRECTORY_USER_PRIVATE_CACHE_CAPACITY,
    );
    return allowed;
  });

  const getDirectory: SlackApiProxy["Service"]["getDirectory"] = Effect.fn(
    "relay.slack.directory.get",
  )(function* ({ caller, refresh }) {
    const slackConfig = config.slack;
    if (slackConfig === undefined) {
      return yield* new SlackDirectoryNotConfiguredError({});
    }

    const rows = yield* loadCallerInstallation(caller).pipe(
      Effect.mapError((cause) => new SlackDirectoryPersistenceError({ cause })),
    );
    const row = rows[0];
    if (!row) {
      return yield* new SlackDirectoryNotFoundError({});
    }
    if (row.activeLinkEnvironmentId === null) {
      return yield* new SlackDirectoryReauthRequiredError({ reason: "relay_unlinked" });
    }
    if (
      row.installationStatus !== "active" ||
      row.workspaceStatus !== "active" ||
      !row.botTokenCiphertext ||
      !row.botTokenIv
    ) {
      return yield* new SlackDirectoryReauthRequiredError({ reason: "installation_inactive" });
    }

    const grantedScopes = SlackOAuth.parseGrantedSlackScopes(row.workspaceScopes);
    const grantedScopeSet = new Set(grantedScopes);
    const scopesKey = grantedScopes.join(",");
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    const existingCache = teamDirectoryCache.get(row.teamId);
    const cacheFresh =
      existingCache !== undefined &&
      existingCache.scopesKey === scopesKey &&
      nowMs >= existingCache.fetchedAtMs &&
      nowMs - existingCache.fetchedAtMs < SLACK_DIRECTORY_CACHE_TTL_MS;
    const canBypassForRefresh =
      refresh === true &&
      (existingCache === undefined ||
        existingCache.lastRefreshBypassAtMs === null ||
        nowMs < existingCache.lastRefreshBypassAtMs ||
        nowMs - existingCache.lastRefreshBypassAtMs >= SLACK_DIRECTORY_REFRESH_COOLDOWN_MS);

    let teamEntry: CachedTeamDirectory;
    let decryptedBotToken: string | null = null;
    const ensureBotToken = () =>
      decryptedBotToken !== null
        ? Effect.succeed(decryptedBotToken)
        : decryptBotToken({
            key: slackConfig.tokenEncryptionKey,
            ciphertextBase64: row.botTokenCiphertext!,
            ivBase64: row.botTokenIv!,
            teamId: row.teamId,
            appId: row.appId,
          }).pipe(
            Effect.provideService(WebCrypto.WebCrypto, webCrypto),
            Effect.tap((token) =>
              Effect.sync(() => {
                decryptedBotToken = token;
              }),
            ),
            Effect.mapError((cause) => new SlackDirectoryPersistenceError({ cause })),
          );

    const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/u, "");

    if (cacheFresh && !canBypassForRefresh) {
      touchBoundedMap(
        teamDirectoryCache,
        row.teamId,
        existingCache,
        SLACK_DIRECTORY_TEAM_CACHE_CAPACITY,
      );
      teamEntry = existingCache;
    } else {
      const botToken = yield* ensureBotToken();

      // 1. Paginate users.list (up to 5 pages / 1,000 active same-team human members).
      const users: Array<RelaySlackDirectoryUser> = [];
      let truncated = false;
      let userCursor: string | undefined;
      for (let page = 0; page < SLACK_DIRECTORY_MAX_USERS_PAGES; page += 1) {
        const usersPage = yield* callSlackDirectoryGet({
          apiBaseUrl,
          botToken,
          teamId: row.teamId,
          method: "users.list",
          queryEntries: [
            ["limit", 200],
            ["cursor", userCursor],
          ],
        });
        if (usersPage.ok !== true) {
          return yield* new SlackDirectoryUpstreamError({
            reason: typeof usersPage.error === "string" ? usersPage.error : "users_list_failed",
          });
        }
        const members = usersPage.members;
        if (Array.isArray(members)) {
          for (const rawMember of members) {
            const member = asRecord(rawMember);
            if (member === null) continue;
            const userId = readOptionalNonEmptyString(member.id);
            if (userId === null || userId === "USLACKBOT") continue;
            if (
              member.deleted === true ||
              member.is_bot === true ||
              member.is_app_user === true ||
              member.is_stranger === true
            ) {
              continue;
            }
            const memberTeamId = readOptionalNonEmptyString(member.team_id);
            const profile = asRecord(member.profile);
            const profileTeamId = readOptionalNonEmptyString(profile?.team);
            if (
              (memberTeamId !== null && memberTeamId !== row.teamId) ||
              (profileTeamId !== null && profileTeamId !== row.teamId)
            ) {
              continue;
            }
            const displayName =
              readOptionalNonEmptyString(profile?.display_name) ??
              readOptionalNonEmptyString(profile?.real_name) ??
              readOptionalNonEmptyString(member.real_name) ??
              readOptionalNonEmptyString(member.name) ??
              userId;
            const realName =
              readOptionalNonEmptyString(profile?.real_name) ??
              readOptionalNonEmptyString(member.real_name) ??
              readOptionalNonEmptyString(member.name) ??
              "";
            const handle = readOptionalNonEmptyString(member.name) ?? "";
            const avatarUrl =
              readOptionalNonEmptyString(profile?.image_72) ??
              readOptionalNonEmptyString(profile?.image_48) ??
              null;
            const isGuest = member.is_restricted === true || member.is_ultra_restricted === true;

            users.push({
              userId,
              displayName,
              realName,
              handle,
              avatarUrl,
              isGuest,
            });
            if (users.length >= SLACK_DIRECTORY_MAX_USERS) {
              truncated = true;
              break;
            }
          }
        }
        if (truncated) break;
        const nextCursor = readOptionalNonEmptyString(
          asRecord(usersPage.response_metadata)?.next_cursor,
        );
        if (nextCursor === null) break;
        if (page === SLACK_DIRECTORY_MAX_USERS_PAGES - 1) {
          truncated = true;
          break;
        }
        userCursor = nextCursor;
      }
      users.sort((a, b) => a.displayName.localeCompare(b.displayName));

      // 2. Fetch usergroups.list when usergroups:read is granted (gracefully empty on Free plans).
      const userGroups: Array<RelaySlackDirectoryUserGroup> = [];
      if (grantedScopeSet.has("usergroups:read")) {
        const groupsPage = yield* callSlackDirectoryGet({
          apiBaseUrl,
          botToken,
          teamId: row.teamId,
          method: "usergroups.list",
          queryEntries: [
            ["include_disabled", "false"],
            ["include_count", "true"],
          ],
        });
        if (groupsPage.ok === true && Array.isArray(groupsPage.usergroups)) {
          for (const rawGroup of groupsPage.usergroups) {
            const group = asRecord(rawGroup);
            if (group === null) continue;
            const id = readOptionalNonEmptyString(group.id);
            if (id === null) continue;
            if (typeof group.date_delete === "number" && group.date_delete > 0) continue;
            const rawCount = typeof group.user_count === "number" ? group.user_count : 0;
            userGroups.push({
              id,
              handle: readOptionalNonEmptyString(group.handle) ?? "",
              name: readOptionalNonEmptyString(group.name) ?? id,
              userCount: Number.isFinite(rawCount) && rawCount >= 0 ? Math.trunc(rawCount) : 0,
            });
          }
          userGroups.sort((a, b) => a.handle.localeCompare(b.handle));
        } else if (
          groupsPage.ok === false &&
          groupsPage.error !== "paid_teams_only" &&
          groupsPage.error !== "missing_scope"
        ) {
          return yield* new SlackDirectoryUpstreamError({
            reason:
              typeof groupsPage.error === "string" ? groupsPage.error : "usergroups_list_failed",
          });
        }
      }

      // 3. Fetch users.conversations (bot channels) when channels:read or groups:read is granted.
      const publicChannels: Array<RelaySlackDirectoryChannel> = [];
      const botPrivateChannels: Array<RelaySlackDirectoryChannel> = [];
      const hasChannelsRead = grantedScopeSet.has("channels:read");
      const hasGroupsRead = grantedScopeSet.has("groups:read");
      if (hasChannelsRead || hasGroupsRead) {
        const types = [
          ...(hasChannelsRead ? ["public_channel"] : []),
          ...(hasGroupsRead ? ["private_channel"] : []),
        ].join(",");
        let chanCursor: string | undefined;
        for (let page = 0; page < SLACK_DIRECTORY_MAX_CONVERSATIONS_PAGES; page += 1) {
          const chanPage = yield* callSlackDirectoryGet({
            apiBaseUrl,
            botToken,
            teamId: row.teamId,
            method: "users.conversations",
            queryEntries: [
              ["types", types],
              ["exclude_archived", "true"],
              ["limit", 200],
              ["cursor", chanCursor],
            ],
          });
          if (chanPage.ok === false && chanPage.error === "missing_scope") {
            break;
          }
          if (chanPage.ok !== true) {
            return yield* new SlackDirectoryUpstreamError({
              reason:
                typeof chanPage.error === "string" ? chanPage.error : "users_conversations_failed",
            });
          }
          if (Array.isArray(chanPage.channels)) {
            for (const rawChannel of chanPage.channels) {
              const ch = asRecord(rawChannel);
              if (ch === null) continue;
              const id = readOptionalNonEmptyString(ch.id);
              if (id === null) continue;
              if (ch.is_archived === true || ch.is_ext_shared === true) continue;
              const isPrivate = ch.is_private === true || id.startsWith("G");
              const entry: RelaySlackDirectoryChannel = {
                id,
                name: readOptionalNonEmptyString(ch.name) ?? id,
                isPrivate,
              };
              if (isPrivate) {
                botPrivateChannels.push(entry);
              } else {
                publicChannels.push(entry);
              }
            }
          }
          const nextCursor = readOptionalNonEmptyString(
            asRecord(chanPage.response_metadata)?.next_cursor,
          );
          if (nextCursor === null) break;
          chanCursor = nextCursor;
        }
        publicChannels.sort((a, b) => a.name.localeCompare(b.name));
        botPrivateChannels.sort((a, b) => a.name.localeCompare(b.name));
      }

      teamEntry = {
        fetchedAtMs: nowMs,
        fetchedAtIso: nowIso,
        lastRefreshBypassAtMs:
          canBypassForRefresh && cacheFresh
            ? nowMs
            : (existingCache?.lastRefreshBypassAtMs ?? null),
        scopesKey,
        users,
        userGroups,
        publicChannels,
        botPrivateChannels,
        truncated,
      };
      touchBoundedMap(
        teamDirectoryCache,
        row.teamId,
        teamEntry,
        SLACK_DIRECTORY_TEAM_CACHE_CAPACITY,
      );
    }

    // Filter private channels to those where the calling installation's Slack user is also a member.
    let visiblePrivateChannels: ReadonlyArray<RelaySlackDirectoryChannel> = [];
    if (teamEntry.botPrivateChannels.length > 0 && grantedScopeSet.has("groups:read")) {
      const botToken = yield* ensureBotToken();
      const allowedPrivateIds = yield* fetchUserAllowedPrivateChannelIds({
        apiBaseUrl,
        botToken,
        teamId: row.teamId,
        slackUserId: row.slackUserId,
        nowMs,
        forceRefresh: canBypassForRefresh,
      });
      visiblePrivateChannels = teamEntry.botPrivateChannels.filter((ch) =>
        allowedPrivateIds.has(ch.id),
      );
    }

    const channels = [...teamEntry.publicChannels, ...visiblePrivateChannels].toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );

    return {
      users: [...teamEntry.users],
      userGroups: [...teamEntry.userGroups],
      channels,
      fetchedAt: teamEntry.fetchedAtIso,
      truncated: teamEntry.truncated,
    };
  });

  return SlackApiProxy.of({ proxy, downloadFile, getDirectory });
});

export const layerWithCache = (cache: SlackDirectoryCache) =>
  Layer.effect(SlackApiProxy, makeWithCache(cache));

export const layer = layerWithCache(defaultSlackDirectoryCache);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const appendNoStore = HttpEffect.appendPreResponseHandler((_request, response) =>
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

export const layerServerApi = HttpApiBuilder.group(
  RelayApi,
  "slackServer",
  Effect.fnUntraced(function* (handlers) {
    const slackOAuth = yield* SlackOAuth.SlackOAuth;
    const slackApiProxy = yield* SlackApiProxy;
    const rateLimiter = yield* SlackRateLimiter.SlackRateLimiter;

    return handlers
      .handle(
        "startSlackOAuth",
        Effect.fn("relay.api.server.slack.startOAuth")(function* ({ payload }) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          const principal = yield* RelayEnvironmentPrincipal;
          const [allowedIp, allowedUser] = yield* Effect.all([
            rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`),
            rateLimiter.allowOAuth(`slack-oauth-user:${payload.userId}`),
          ]);
          if (!allowedIp || !allowedUser) {
            yield* appendRetryAfterSeconds(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds);
            const traceId = yield* currentTraceId;
            return yield* new RelayRateLimitedError({ code: "rate_limited", traceId });
          }
          yield* appendNoStore;
          return yield* slackOAuth
            .startOAuth({
              caller: principal,
              userId: payload.userId,
              clientAttemptId: payload.clientAttemptId,
              returnSurface: payload.returnSurface ?? "web",
            })
            .pipe(
              Effect.catchTags({
                SlackOAuthNotConfiguredError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackNotConfiguredError({
                          code: "slack_not_configured",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthUnauthorizedError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayAuthInvalidError({
                          code: "auth_invalid",
                          reason: "not_authorized",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthUserNotAllowedError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayUserNotAllowedError({
                          code: "user_not_allowed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthAdmissionUnavailableError: () =>
                  appendRetryAfterSeconds(UserAdmission.UNAVAILABLE_CACHE_TTL_SECONDS).pipe(
                    Effect.andThen(currentTraceId),
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayAdmissionUnavailableError({
                          code: "admission_unavailable",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthPersistenceError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayInternalError({
                          code: "internal_error",
                          reason: "persistence_failed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
              }),
            );
        }),
      )
      .handle(
        "getSlackStatus",
        Effect.fn("relay.api.server.slack.getStatus")(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          yield* appendNoStore;
          return yield* slackOAuth.getStatus({ caller: principal }).pipe(
            Effect.catchTags({
              SlackOAuthPersistenceError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayInternalError({
                        code: "internal_error",
                        reason: "persistence_failed",
                        traceId,
                      }),
                    ),
                  ),
                ),
            }),
          );
        }),
      )
      .handle(
        "disconnectSlackInstallation",
        Effect.fn("relay.api.server.slack.disconnect")(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          return yield* slackOAuth.disconnect({ caller: principal }).pipe(
            Effect.catchTags({
              SlackOAuthUnauthorizedError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayAuthInvalidError({
                        code: "auth_invalid",
                        reason: "not_authorized",
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackOAuthPersistenceError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayInternalError({
                        code: "internal_error",
                        reason: "persistence_failed",
                        traceId,
                      }),
                    ),
                  ),
                ),
            }),
          );
        }),
      )
      .handle(
        "syncSlackHomeChannels",
        Effect.fn("relay.api.server.slack.syncChannels")(function* ({ payload }) {
          const principal = yield* RelayEnvironmentPrincipal;
          return yield* slackOAuth
            .syncHomeChannels({
              caller: principal,
              channelIds: payload.channelIds,
            })
            .pipe(
              Effect.catchTags({
                SlackOAuthValidationError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackValidationError({
                          code: "slack_invalid",
                          reason: error.reason,
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthForbiddenError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackForbiddenError({
                          code: "slack_forbidden",
                          reason: error.reason,
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthNotFoundError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackNotFoundError({
                          code: "slack_not_found",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthReauthRequiredError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackReauthRequiredError({
                          code: "slack_reauth_required",
                          ...(error.reason !== undefined ? { reason: error.reason } : {}),
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthPersistenceError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayInternalError({
                          code: "internal_error",
                          reason: "persistence_failed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
              }),
            );
        }),
      )
      .handle(
        "syncSlackRouting",
        Effect.fn("relay.api.server.slack.syncRouting")(function* ({ payload }) {
          const principal = yield* RelayEnvironmentPrincipal;
          return yield* slackOAuth
            .syncRouting({
              caller: principal,
              hasEnabledHubs: payload.hasEnabledHubs,
              homeChannelIds: payload.homeChannelIds,
              sharedChannelIds: payload.sharedChannelIds,
              subteamAliases: payload.subteamAliases,
            })
            .pipe(
              Effect.catchTags({
                SlackOAuthValidationError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackValidationError({
                          code: "slack_invalid",
                          reason: error.reason,
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthForbiddenError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackForbiddenError({
                          code: "slack_forbidden",
                          reason: error.reason,
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthNotFoundError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackNotFoundError({
                          code: "slack_not_found",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthReauthRequiredError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackReauthRequiredError({
                          code: "slack_reauth_required",
                          ...(error.reason !== undefined ? { reason: error.reason } : {}),
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthPersistenceError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayInternalError({
                          code: "internal_error",
                          reason: "persistence_failed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
              }),
            );
        }),
      )
      .handle(
        "getSlackDirectory",
        Effect.fn("relay.api.server.slack.getDirectory")(function* ({ query }) {
          const principal = yield* RelayEnvironmentPrincipal;
          if (!(yield* rateLimiter.allowApiProxy(`slack-proxy:${principal.environmentId}`))) {
            yield* appendRetryAfterSeconds(
              SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.periodSeconds,
            );
            const traceId = yield* currentTraceId;
            return yield* new RelayRateLimitedError({ code: "rate_limited", traceId });
          }
          yield* appendNoStore;
          const refresh = query.refresh === "1" || query.refresh === "true";
          return yield* slackApiProxy.getDirectory({ caller: principal, refresh }).pipe(
            Effect.catchTags({
              SlackDirectoryNotConfiguredError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelaySlackNotConfiguredError({
                        code: "slack_not_configured",
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackDirectoryNotFoundError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelaySlackNotFoundError({
                        code: "slack_not_found",
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackDirectoryReauthRequiredError: (error) =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelaySlackReauthRequiredError({
                        code: "slack_reauth_required",
                        ...(error.reason !== undefined ? { reason: error.reason } : {}),
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackDirectoryRateLimitedError: (error) =>
                appendRetryAfterSeconds(
                  error.retryAfterSeconds ??
                    SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.periodSeconds,
                ).pipe(
                  Effect.andThen(currentTraceId),
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayRateLimitedError({
                        code: "rate_limited",
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackDirectoryUpstreamError: (error) =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelaySlackUpstreamError({
                        code: "slack_upstream_error",
                        reason: error.reason,
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackDirectoryPersistenceError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayInternalError({
                        code: "internal_error",
                        reason: "persistence_failed",
                        traceId,
                      }),
                    ),
                  ),
                ),
            }),
          );
        }),
      )
      .handleRaw(
        "proxySlackApi",
        Effect.fn("relay.api.server.slack.proxyApi")(function* ({ params, request }) {
          const principal = yield* RelayEnvironmentPrincipal;
          if (!(yield* rateLimiter.allowApiProxy(`slack-proxy:${principal.environmentId}`))) {
            return HttpServerResponse.jsonUnsafe(
              { code: "rate_limited" },
              {
                status: 429,
                headers: {
                  "retry-after": String(SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.periodSeconds),
                  "cache-control": "no-store",
                },
              },
            );
          }

          // Enforce strict method allowlist before reading body or querying Postgres.
          if (!isAllowedSlackApiMethod(params.method)) {
            return HttpServerResponse.jsonUnsafe(
              { code: "method_not_allowed", method: params.method },
              { status: 403, headers: { "cache-control": "no-store" } },
            );
          }

          if (
            params.method === "usergroups.create" &&
            !(yield* rateLimiter.allowOAuth(`slack-usergroup-create:${principal.environmentId}`))
          ) {
            return HttpServerResponse.jsonUnsafe(
              { code: "rate_limited" },
              {
                status: 429,
                headers: {
                  "retry-after": String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
                  "cache-control": "no-store",
                },
              },
            );
          }

          const rawBytes = yield* readCappedProxyBody(request).pipe(Effect.result);
          if (Result.isFailure(rawBytes)) {
            return HttpServerResponse.jsonUnsafe(
              {
                code: "slack_invalid",
                reason: isProxyBodyTooLarge(rawBytes.failure)
                  ? "Request body exceeds 64 KiB limit."
                  : "Unable to read request body.",
              },
              {
                status: isProxyBodyTooLarge(rawBytes.failure) ? 413 : 400,
                headers: { "cache-control": "no-store" },
              },
            );
          }

          let parsedBody: Record<string, unknown> = {};
          const bodyText = new TextDecoder().decode(rawBytes.success).trim();
          if (bodyText.length > 0) {
            const parsed = yield* decodeUnknownJson(bodyText).pipe(Effect.result);
            if (Result.isFailure(parsed)) {
              return HttpServerResponse.jsonUnsafe(
                { code: "slack_invalid", reason: "Malformed JSON body." },
                { status: 400, headers: { "cache-control": "no-store" } },
              );
            }
            if (
              parsed.success === null ||
              typeof parsed.success !== "object" ||
              Array.isArray(parsed.success)
            ) {
              return HttpServerResponse.jsonUnsafe(
                { code: "slack_invalid", reason: "Proxy body must be a JSON object." },
                { status: 400, headers: { "cache-control": "no-store" } },
              );
            }
            parsedBody = parsed.success as Record<string, unknown>;
          }

          const result = yield* slackApiProxy.proxy({
            caller: principal,
            method: params.method,
            body: parsedBody,
          });
          return HttpServerResponse.jsonUnsafe(result.body, {
            status: result.status,
            headers: {
              "cache-control": "no-store",
              ...(result.retryAfter !== undefined ? { "retry-after": result.retryAfter } : {}),
            },
          });
        }),
      )
      .handleRaw(
        "downloadSlackFile",
        Effect.fn("relay.api.server.slack.downloadFile")(function* ({ request }) {
          const principal = yield* RelayEnvironmentPrincipal;
          if (!(yield* rateLimiter.allowApiProxy(`slack-proxy:${principal.environmentId}`))) {
            return HttpServerResponse.jsonUnsafe(
              { code: "rate_limited" },
              {
                status: 429,
                headers: {
                  "retry-after": String(SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.periodSeconds),
                  "cache-control": "no-store",
                },
              },
            );
          }

          const rawBytes = yield* readCappedProxyBody(request).pipe(Effect.result);
          if (Result.isFailure(rawBytes)) {
            return HttpServerResponse.jsonUnsafe(
              {
                code: "slack_invalid",
                reason: isProxyBodyTooLarge(rawBytes.failure)
                  ? "Request body exceeds 64 KiB limit."
                  : "Unable to read request body.",
              },
              {
                status: isProxyBodyTooLarge(rawBytes.failure) ? 413 : 400,
                headers: { "cache-control": "no-store" },
              },
            );
          }

          const bodyText = new TextDecoder().decode(rawBytes.success).trim();
          if (bodyText.length === 0) {
            return HttpServerResponse.jsonUnsafe(
              { code: "slack_invalid", reason: "Request body is required." },
              { status: 400, headers: { "cache-control": "no-store" } },
            );
          }
          const parsed = yield* decodeUnknownJson(bodyText).pipe(Effect.result);
          if (
            Result.isFailure(parsed) ||
            parsed.success === null ||
            typeof parsed.success !== "object" ||
            Array.isArray(parsed.success)
          ) {
            return HttpServerResponse.jsonUnsafe(
              { code: "slack_invalid", reason: "Request body must be a JSON object." },
              { status: 400, headers: { "cache-control": "no-store" } },
            );
          }

          const result = yield* slackApiProxy.downloadFile({
            caller: principal,
            body: parsed.success as Record<string, unknown>,
          });
          if (result.ok) {
            return HttpServerResponse.uint8Array(result.bytes, {
              status: 200,
              headers: {
                "content-type": result.mimeType,
                "x-content-type-options": "nosniff",
                "cache-control": "no-store",
                pragma: "no-cache",
              },
            });
          }
          return HttpServerResponse.jsonUnsafe(result.body, {
            status: result.status,
            headers: {
              "cache-control": "no-store",
              ...(result.retryAfter !== undefined ? { "retry-after": result.retryAfter } : {}),
            },
          });
        }),
      );
  }),
);
