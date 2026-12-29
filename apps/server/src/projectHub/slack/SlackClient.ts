import * as NodeWS from "@effect/platform-node/NodeWS";
import { RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES } from "@t3tools/contracts/relay";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { encodeJson, scrubInlineSecrets } from "../projectHubUtils.ts";
import { scrubSlackBlocks, type SlackBlock, type SlackInteractiveEnvelope } from "./SlackBlocks.ts";
import {
  parseSlackFiles,
  type SlackEventsApiEnvelope,
  type SlackFileMetadata,
} from "./SlackRouting.ts";

const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_AFTER_SECONDS = 2;
const MAX_RETRY_AFTER_SECONDS = 60;
const DEFAULT_LIVENESS_WATCHDOG_MS = 45_000;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;
const SLACK_FILES_INFO_MAX_BODY_BYTES = 256 * 1024;
const SLACK_IMAGE_DOWNLOAD_TIMEOUT = Duration.seconds(8);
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

export type SlackApiAuth =
  | string
  | {
      readonly mode: "socket_mode";
      readonly botToken: string;
    }
  | {
      readonly mode: "relay";
      readonly relayBaseUrl: string;
      readonly environmentCredential: string;
    };

export class SlackReauthRequiredError extends Schema.TaggedError<SlackReauthRequiredError>()(
  "SlackReauthRequiredError",
  {
    operation: Schema.String,
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.reason !== undefined
      ? `Slack ${this.operation} requires reauthorization: ${this.reason}.`
      : `Slack ${this.operation} requires reauthorization.`;
  }
}

export const isSlackReauthRequiredError = Schema.is(SlackReauthRequiredError);

export class SlackClientError extends Schema.TaggedError<SlackClientError>()("SlackClientError", {
  operation: Schema.String,
  slackError: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.slackError !== undefined) {
      return `Slack ${this.operation} failed: ${this.slackError}.`;
    }
    if (this.status !== undefined) {
      return `Slack ${this.operation} failed with HTTP ${this.status}.`;
    }
    return `Slack ${this.operation} failed.`;
  }
}

export interface SlackAuthTestResult {
  readonly teamId: string;
  readonly teamName: string;
  readonly botUserId: string;
  readonly botId: string | null;
}

export interface SlackBotInfoResult {
  readonly botId: string;
  readonly appId: string | null;
}

export interface SlackHistoryAttachment {
  readonly pretext?: string | undefined;
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly fallback?: string | undefined;
}

export interface SlackHistoryMessage {
  readonly ts: string;
  readonly user: string | null;
  readonly botId: string | null;
  readonly username: string | null;
  readonly text: string;
  readonly team: string | null;
  readonly userTeam: string | null;
  readonly sourceTeam: string | null;
  readonly subtype: string | null;
  readonly attachments: ReadonlyArray<SlackHistoryAttachment>;
  readonly files?: ReadonlyArray<SlackFileMetadata> | undefined;
}

export interface SlackDownloadedImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export type SlackImageDownloadFailureReason =
  | "missing_scope"
  | "not_found"
  | "forbidden"
  | "unsupported_media_type"
  | "too_large"
  | "invalid_image"
  | "timeout"
  | "rate_limited"
  | "upstream_error";

export type SlackImageDownloadResult =
  | { readonly ok: true; readonly image: SlackDownloadedImage }
  | {
      readonly ok: false;
      readonly reason: SlackImageDownloadFailureReason;
      readonly detail?: string | undefined;
    };

export interface SlackConversationsHistoryResult {
  readonly messages: ReadonlyArray<SlackHistoryMessage>;
  readonly nextCursor?: string | null | undefined;
}

export interface SlackUserInfoResult {
  readonly id: string;
  readonly displayName: string;
  readonly teamId?: string | null | undefined;
  readonly deleted?: boolean | undefined;
  readonly isBot?: boolean | undefined;
  readonly isAppUser?: boolean | undefined;
  readonly isStranger?: boolean | undefined;
  readonly isRestricted?: boolean | undefined;
  readonly isUltraRestricted?: boolean | undefined;
}

export interface SlackDirectoryRawMember {
  readonly userId: string;
  readonly teamId: string | null;
  readonly displayName: string;
  readonly realName: string;
  readonly handle: string;
  readonly avatarUrl: string | null;
  readonly deleted: boolean;
  readonly isBot: boolean;
  readonly isAppUser: boolean;
  readonly isStranger: boolean;
  readonly isGuest: boolean;
}

export interface SlackUsersListResult {
  readonly members: ReadonlyArray<SlackDirectoryRawMember>;
  readonly nextCursor?: string | null | undefined;
}

export interface SlackUsergroupsListResult {
  readonly usergroups: ReadonlyArray<{
    readonly id: string;
    readonly handle: string;
    readonly name: string;
    readonly userCount: number;
    readonly disabled: boolean;
  }>;
}

export interface SlackUsergroupsUsersListResult {
  readonly users: ReadonlyArray<string>;
}

export interface SlackUsergroupsCreateResult {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly description?: string | undefined;
}

export interface SlackUsersConversationsResult {
  readonly channels: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly isPrivate: boolean;
    readonly isArchived: boolean;
  }>;
  readonly nextCursor?: string | null | undefined;
}

export interface SlackOpenConnectionResult {
  readonly url: string;
}

export interface SlackPostMessageResult {
  readonly channel: string;
  readonly ts: string;
}

export interface SlackSocketHelloInfo {
  readonly numConnections: number;
  readonly appId: string | null;
  readonly approximateConnectionTimeSeconds: number | null;
}

export interface SlackSocketSessionHandlers {
  readonly onHello?: (info: SlackSocketHelloInfo) => Effect.Effect<void, SlackClientError>;
  readonly onDisconnect?: (reason: string) => Effect.Effect<void>;
  readonly tryEnqueueEventsApi?: (envelope: SlackEventsApiEnvelope) => boolean;
  readonly tryEnqueueInteractive?: (envelope: SlackInteractiveEnvelope) => boolean;
}

export interface SlackSocketSessionOutcome {
  readonly reason: string;
}

export class SlackClient extends Context.Service<
  SlackClient,
  {
    readonly authTest: (botToken: string) => Effect.Effect<SlackAuthTestResult, SlackClientError>;
    readonly botsInfo: (input: {
      readonly botToken: string;
      readonly botId: string;
    }) => Effect.Effect<SlackBotInfoResult, SlackClientError>;
    readonly conversationsHistory: (input: {
      readonly botToken: SlackApiAuth;
      readonly channel: string;
      readonly latest: string;
      readonly limit: number;
    }) => Effect.Effect<
      SlackConversationsHistoryResult,
      SlackClientError | SlackReauthRequiredError
    >;
    readonly conversationsReplies: (input: {
      readonly botToken: SlackApiAuth;
      readonly channel: string;
      readonly ts: string;
      readonly latest: string;
      readonly oldest?: string | undefined;
      readonly limit: number;
      readonly cursor?: string | undefined;
    }) => Effect.Effect<
      SlackConversationsHistoryResult,
      SlackClientError | SlackReauthRequiredError
    >;
    readonly usersInfo: (input: {
      readonly botToken: SlackApiAuth;
      readonly user: string;
    }) => Effect.Effect<SlackUserInfoResult, SlackClientError | SlackReauthRequiredError>;
    readonly usergroupsUsersList?: (input: {
      readonly botToken: SlackApiAuth;
      readonly usergroup: string;
    }) => Effect.Effect<
      SlackUsergroupsUsersListResult,
      SlackClientError | SlackReauthRequiredError
    >;
    readonly usergroupsCreate?: (input: {
      readonly botToken: SlackApiAuth;
      readonly name: string;
      readonly handle: string;
      readonly description?: string | undefined;
    }) => Effect.Effect<SlackUsergroupsCreateResult, SlackClientError | SlackReauthRequiredError>;
    readonly usersList?: (input: {
      readonly botToken: string;
      readonly limit?: number | undefined;
      readonly cursor?: string | undefined;
    }) => Effect.Effect<SlackUsersListResult, SlackClientError>;
    readonly usergroupsList?: (input: {
      readonly botToken: string;
    }) => Effect.Effect<SlackUsergroupsListResult, SlackClientError>;
    readonly usersConversations?: (input: {
      readonly botToken: string;
      readonly limit?: number | undefined;
      readonly cursor?: string | undefined;
    }) => Effect.Effect<SlackUsersConversationsResult, SlackClientError>;
    readonly openSocketConnection: (
      appToken: string,
    ) => Effect.Effect<SlackOpenConnectionResult, SlackClientError>;
    readonly chatPostMessage: (input: {
      readonly botToken: SlackApiAuth;
      readonly channel: string;
      readonly threadTs?: string | undefined;
      readonly text: string;
      readonly blocks?: ReadonlyArray<SlackBlock> | undefined;
      readonly unfurlLinks?: boolean | undefined;
      readonly unfurlMedia?: boolean | undefined;
      readonly username?: string | undefined;
      readonly iconEmoji?: string | undefined;
      readonly confirmThreadRoute?: boolean | undefined;
    }) => Effect.Effect<SlackPostMessageResult, SlackClientError | SlackReauthRequiredError>;
    readonly chatUpdate: (input: {
      readonly botToken: SlackApiAuth;
      readonly channel: string;
      readonly ts: string;
      readonly text: string;
      readonly blocks?: ReadonlyArray<SlackBlock> | undefined;
    }) => Effect.Effect<SlackPostMessageResult, SlackClientError | SlackReauthRequiredError>;
    readonly addReaction: (input: {
      readonly botToken: SlackApiAuth;
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    }) => Effect.Effect<void, SlackClientError | SlackReauthRequiredError>;
    readonly removeReaction: (input: {
      readonly botToken: SlackApiAuth;
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    }) => Effect.Effect<void, SlackClientError | SlackReauthRequiredError>;
    readonly runSocketSession: (input: {
      readonly socketUrl: string;
      readonly handlers: SlackSocketSessionHandlers;
      readonly livenessTimeoutMs?: number | undefined;
      readonly pingIntervalMs?: number | undefined;
    }) => Effect.Effect<SlackSocketSessionOutcome, SlackClientError>;
    readonly downloadSlackImage?: (input: {
      readonly botToken: SlackApiAuth;
      readonly fileId: string;
      readonly channelId: string;
      readonly threadTs?: string | undefined;
      readonly teamId?: string | undefined;
      readonly declaredMimeType?: string | null | undefined;
      readonly declaredSizeBytes?: number | null | undefined;
    }) => Effect.Effect<SlackImageDownloadResult, SlackReauthRequiredError>;
  }
>()("t3/projectHub/slack/SlackClient") {}

const parseRetryAfterSeconds = (rawHeader: string | undefined): number => {
  if (rawHeader === undefined) return DEFAULT_RETRY_AFTER_SECONDS;
  const parsed = Number.parseFloat(rawHeader.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.max(1, Math.min(Math.ceil(parsed), MAX_RETRY_AFTER_SECONDS));
};

const isAllowedSlackSocketUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "wss:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "slack.com" || host.endsWith(".slack.com");
  } catch {
    return false;
  }
};

/** Strict SSRF guard for Slack private image downloads (`https://files.slack.com` only). */
function isAllowedSlackFileDownloadUrl(rawUrl: string): boolean {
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

/** Strict SSRF guard for at most 1 Slack-owned HTTPS redirect hop (never sends Authorization). */
function isAllowedSlackFileRedirectUrl(rawUrl: string): boolean {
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arrayContainsString(value: unknown, needle: string): boolean {
  return Array.isArray(value) && value.some((entry) => entry === needle);
}

/** Verifies a Slack `files.info` file object is actually shared in `channelId` (and `threadTs` when present). */
function isSlackFileSharedInTarget(input: {
  readonly file: Readonly<Record<string, unknown>>;
  readonly channelId: string;
  readonly threadTs: string | undefined;
  readonly teamId: string | undefined;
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
      if (input.teamId !== undefined && entryTeamId !== null && entryTeamId !== input.teamId) {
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

function normalizeAllowedSlackImageMime(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const base = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const normalized = base === "image/jpg" ? "image/jpeg" : base;
  return ALLOWED_SLACK_IMAGE_MIME_TYPES.has(normalized) ? normalized : null;
}

class DownloadBodyTooLarge extends Schema.TaggedError<DownloadBodyTooLarge>()(
  "DownloadBodyTooLarge",
  {},
) {}

class DownloadBodyReadError extends Schema.TaggedError<DownloadBodyReadError>()(
  "DownloadBodyReadError",
  { cause: Schema.Defect() },
) {}

const isDownloadBodyTooLarge = Schema.is(DownloadBodyTooLarge);

const withoutRedirects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));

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

const rawDataToString = (data: NodeWS.RawData): string => {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
};

const decodeSocketFrame = (raw: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const readOptionalNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

const parseHistoryAttachments = (raw: unknown): ReadonlyArray<SlackHistoryAttachment> => {
  if (!Array.isArray(raw)) return [];
  const attachments: Array<SlackHistoryAttachment> = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const pretext = readOptionalNonEmptyString(rec.pretext) ?? undefined;
    const title = readOptionalNonEmptyString(rec.title) ?? undefined;
    const text = readOptionalNonEmptyString(rec.text) ?? undefined;
    const fallback = readOptionalNonEmptyString(rec.fallback) ?? undefined;
    if (
      pretext !== undefined ||
      title !== undefined ||
      text !== undefined ||
      fallback !== undefined
    ) {
      attachments.push({ pretext, title, text, fallback });
    }
  }
  return attachments;
};

const parseHistoryMessages = (raw: unknown): ReadonlyArray<SlackHistoryMessage> => {
  if (!Array.isArray(raw)) return [];
  const messages: Array<SlackHistoryMessage> = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const ts = readOptionalNonEmptyString(rec.ts);
    if (ts === null) continue;
    const botProfile =
      rec.bot_profile !== null &&
      typeof rec.bot_profile === "object" &&
      !Array.isArray(rec.bot_profile)
        ? (rec.bot_profile as Record<string, unknown>)
        : null;
    const files = parseSlackFiles(rec.files);
    messages.push({
      ts,
      user: readOptionalNonEmptyString(rec.user),
      botId: readOptionalNonEmptyString(rec.bot_id),
      username:
        readOptionalNonEmptyString(rec.username) ?? readOptionalNonEmptyString(botProfile?.name),
      text: typeof rec.text === "string" ? rec.text : "",
      team: readOptionalNonEmptyString(rec.team),
      userTeam: readOptionalNonEmptyString(rec.user_team),
      sourceTeam: readOptionalNonEmptyString(rec.source_team),
      subtype: readOptionalNonEmptyString(rec.subtype),
      attachments: parseHistoryAttachments(rec.attachments),
      ...(files.length > 0 ? { files } : {}),
    });
  }
  return messages;
};

type RawSocketEvent =
  | { readonly _tag: "message"; readonly raw: string }
  | { readonly _tag: "close"; readonly code: number; readonly reason: string }
  | { readonly _tag: "error"; readonly error: unknown };

export interface SlackClientOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly allowCustomSocketHost?: boolean | undefined;
}

export const makeSlackClient = Effect.fn("SlackClient.make")(function* (
  options?: SlackClientOptions,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const apiBaseUrl = (options?.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/, "");
  const allowCustomSocketHost = options?.allowCustomSocketHost === true;

  const callSlackApi = <T extends Record<string, unknown>>(
    method: string,
    auth: SlackApiAuth,
    body?: Readonly<Record<string, unknown>>,
    callOptions?: {
      readonly disableTracing?: boolean | undefined;
      readonly httpMethod?: "GET" | "POST" | undefined;
      readonly query?: Readonly<Record<string, string>> | undefined;
    },
  ): Effect.Effect<T, SlackClientError | SlackReauthRequiredError> => {
    const relayAuth = typeof auth !== "string" && auth.mode === "relay" ? auth : null;
    const directToken =
      typeof auth === "string" ? auth : auth.mode === "socket_mode" ? auth.botToken : null;
    const requestOnce = Effect.gen(function* () {
      let request: HttpClientRequest.HttpClientRequest;
      if (relayAuth !== null) {
        const relayBase = relayAuth.relayBaseUrl.replace(/\/+$/, "");
        const url = `${relayBase}/v1/server/slack/api/${encodeURIComponent(method)}`;
        const proxyBody = body ?? callOptions?.query ?? {};
        request = yield* HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${relayAuth.environmentCredential}`),
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.bodyJson(proxyBody),
          Effect.mapError((cause) => new SlackClientError({ operation: method, cause })),
        );
      } else {
        const token = directToken ?? "";
        const queryParams =
          callOptions?.query !== undefined
            ? new URLSearchParams(Object.entries(callOptions.query)).toString()
            : "";
        const url =
          queryParams.length > 0
            ? `${apiBaseUrl}/${method}?${queryParams}`
            : `${apiBaseUrl}/${method}`;
        request = (
          callOptions?.httpMethod === "GET"
            ? HttpClientRequest.get(url)
            : HttpClientRequest.post(url)
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
        if (body !== undefined && callOptions?.httpMethod !== "GET") {
          request = yield* HttpClientRequest.bodyJson(request, body).pipe(
            Effect.mapError((cause) => new SlackClientError({ operation: method, cause })),
          );
        }
      }
      const response = yield* httpClient
        .execute(request)
        .pipe(Effect.mapError((cause) => new SlackClientError({ operation: method, cause })));
      if (response.status === 429) {
        const retryAfter = parseRetryAfterSeconds(response.headers["retry-after"]);
        return { rateLimited: true as const, retryAfter };
      }
      if (relayAuth !== null && response.status === 401) {
        const errorJson = yield* response.json.pipe(Effect.orElseSucceed(() => null));
        const rec =
          errorJson !== null && typeof errorJson === "object" && !Array.isArray(errorJson)
            ? (errorJson as Record<string, unknown>)
            : null;
        const code = typeof rec?.code === "string" ? rec.code : undefined;
        const reason =
          typeof rec?.reason === "string" && rec.reason.trim().length > 0
            ? rec.reason.trim()
            : undefined;
        if (code === "slack_reauth_required") {
          return yield* new SlackReauthRequiredError({
            operation: method,
            ...(reason !== undefined ? { reason } : {}),
          });
        }
        return yield* new SlackClientError({
          operation: method,
          status: 401,
          ...(code !== undefined ? { slackError: code } : {}),
        });
      }
      if (response.status < 200 || response.status >= 300) {
        if (relayAuth !== null) {
          const errorJson = yield* response.json.pipe(Effect.orElseSucceed(() => null));
          const rec =
            errorJson !== null && typeof errorJson === "object" && !Array.isArray(errorJson)
              ? (errorJson as Record<string, unknown>)
              : null;
          const errorCode =
            typeof rec?.error === "string" && rec.error.length > 0
              ? rec.error
              : typeof rec?.code === "string" && rec.code.length > 0
                ? rec.code
                : undefined;
          return yield* new SlackClientError({
            operation: method,
            status: response.status,
            ...(errorCode !== undefined ? { slackError: errorCode } : {}),
          });
        }
        return yield* new SlackClientError({ operation: method, status: response.status });
      }
      const json = yield* response.json.pipe(
        Effect.mapError((cause) => new SlackClientError({ operation: method, cause })),
      );
      if (json === null || typeof json !== "object" || Array.isArray(json)) {
        return yield* new SlackClientError({ operation: method, slackError: "invalid_json" });
      }
      const record = json as Record<string, unknown>;
      if (record.ok !== true) {
        const slackError =
          typeof record.error === "string" && record.error.length > 0
            ? record.error
            : "unknown_error";
        return yield* new SlackClientError({ operation: method, slackError });
      }
      return { rateLimited: false as const, data: record as T };
    });

    const runWithRetry = Effect.gen(function* () {
      for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
        const outcome = yield* requestOnce;
        if (!outcome.rateLimited) {
          return outcome.data;
        }
        if (attempt === MAX_RATE_LIMIT_RETRIES) {
          return yield* new SlackClientError({
            operation: method,
            status: 429,
            slackError: "ratelimited",
          });
        }
        yield* Effect.sleep(Duration.seconds(outcome.retryAfter));
      }
      return yield* new SlackClientError({ operation: method, slackError: "ratelimited" });
    });

    return callOptions?.disableTracing === true
      ? runWithRetry.pipe(Effect.withTracerEnabled(false))
      : runWithRetry;
  };

  const callDirectSlackApi = <T extends Record<string, unknown>>(
    method: string,
    token: string,
    body?: Readonly<Record<string, unknown>>,
    callOptions?: {
      readonly disableTracing?: boolean | undefined;
      readonly httpMethod?: "GET" | "POST" | undefined;
      readonly query?: Readonly<Record<string, string>> | undefined;
    },
  ): Effect.Effect<T, SlackClientError> =>
    callSlackApi<T>(method, token, body, callOptions).pipe(
      Effect.catchTags({
        SlackReauthRequiredError: (error) =>
          Effect.fail(
            new SlackClientError({
              operation: error.operation,
              status: 401,
              slackError: "slack_reauth_required",
            }),
          ),
      }),
    );

  const authTest: SlackClient["Service"]["authTest"] = Effect.fn("SlackClient.authTest")(
    function* (botToken) {
      const res = yield* callDirectSlackApi<{
        readonly team_id?: unknown;
        readonly team?: unknown;
        readonly user_id?: unknown;
        readonly bot_id?: unknown;
      }>("auth.test", botToken);
      if (typeof res.team_id !== "string" || typeof res.user_id !== "string") {
        return yield* new SlackClientError({
          operation: "auth.test",
          slackError: "missing_identity",
        });
      }
      return {
        teamId: res.team_id,
        teamName: typeof res.team === "string" ? res.team : "",
        botUserId: res.user_id,
        botId: typeof res.bot_id === "string" ? res.bot_id : null,
      };
    },
  );

  const botsInfo: SlackClient["Service"]["botsInfo"] = Effect.fn("SlackClient.botsInfo")(
    function* (input) {
      const res = yield* callDirectSlackApi<{
        readonly bot?:
          | {
              readonly id?: unknown;
              readonly app_id?: unknown;
            }
          | undefined;
      }>("bots.info", input.botToken, undefined, {
        httpMethod: "GET",
        query: { bot: input.botId },
      });
      const bot = res.bot;
      return {
        botId: typeof bot?.id === "string" && bot.id.length > 0 ? bot.id : input.botId,
        appId: typeof bot?.app_id === "string" && bot.app_id.length > 0 ? bot.app_id : null,
      };
    },
  );

  const conversationsHistory: SlackClient["Service"]["conversationsHistory"] = Effect.fn(
    "SlackClient.conversationsHistory",
  )(function* (input) {
    const res = yield* callSlackApi<{ readonly messages?: unknown }>(
      "conversations.history",
      input.botToken,
      undefined,
      {
        httpMethod: "GET",
        query: {
          channel: input.channel,
          latest: input.latest,
          limit: String(input.limit),
          inclusive: "false",
        },
      },
    );
    return { messages: parseHistoryMessages(res.messages) };
  });

  const conversationsReplies: SlackClient["Service"]["conversationsReplies"] = Effect.fn(
    "SlackClient.conversationsReplies",
  )(function* (input) {
    const res = yield* callSlackApi<{
      readonly messages?: unknown;
      readonly response_metadata?: { readonly next_cursor?: unknown } | undefined;
    }>("conversations.replies", input.botToken, undefined, {
      httpMethod: "GET",
      query: {
        channel: input.channel,
        ts: input.ts,
        latest: input.latest,
        limit: String(input.limit),
        inclusive: "false",
        ...(input.oldest !== undefined && input.oldest.length > 0 ? { oldest: input.oldest } : {}),
        ...(input.cursor !== undefined && input.cursor.length > 0 ? { cursor: input.cursor } : {}),
      },
    });
    const nextCursor = readOptionalNonEmptyString(res.response_metadata?.next_cursor);
    return {
      messages: parseHistoryMessages(res.messages),
      ...(nextCursor !== null ? { nextCursor } : {}),
    };
  });

  const usersInfo: SlackClient["Service"]["usersInfo"] = Effect.fn("SlackClient.usersInfo")(
    function* (input) {
      const res = yield* callSlackApi<{
        readonly user?:
          | {
              readonly id?: unknown;
              readonly team_id?: unknown;
              readonly name?: unknown;
              readonly real_name?: unknown;
              readonly deleted?: unknown;
              readonly is_bot?: unknown;
              readonly is_app_user?: unknown;
              readonly is_stranger?: unknown;
              readonly is_restricted?: unknown;
              readonly is_ultra_restricted?: unknown;
              readonly profile?:
                | {
                    readonly display_name?: unknown;
                    readonly real_name?: unknown;
                  }
                | undefined;
            }
          | undefined;
      }>("users.info", input.botToken, undefined, {
        httpMethod: "GET",
        query: { user: input.user },
      });
      const user = res.user;
      const profile =
        user?.profile !== null && typeof user?.profile === "object" ? user.profile : undefined;
      const displayName =
        readOptionalNonEmptyString(profile?.display_name)?.trim() ??
        readOptionalNonEmptyString(profile?.real_name)?.trim() ??
        readOptionalNonEmptyString(user?.real_name)?.trim() ??
        readOptionalNonEmptyString(user?.name)?.trim() ??
        input.user;
      return {
        id: readOptionalNonEmptyString(user?.id) ?? input.user,
        displayName,
        teamId: readOptionalNonEmptyString(user?.team_id),
        deleted: user?.deleted === true,
        isBot: user?.is_bot === true,
        isAppUser: user?.is_app_user === true,
        isStranger: user?.is_stranger === true,
        isRestricted: user?.is_restricted === true,
        isUltraRestricted: user?.is_ultra_restricted === true,
      };
    },
  );

  const usergroupsUsersList: NonNullable<SlackClient["Service"]["usergroupsUsersList"]> = Effect.fn(
    "SlackClient.usergroupsUsersList",
  )(function* (input) {
    const res = yield* callSlackApi<{ readonly users?: unknown }>(
      "usergroups.users.list",
      input.botToken,
      undefined,
      {
        httpMethod: "GET",
        query: { usergroup: input.usergroup },
      },
    );
    const users = Array.isArray(res.users)
      ? res.users.filter((value): value is string => typeof value === "string" && value.length > 0)
      : [];
    return { users };
  });

  const usergroupsCreate: NonNullable<SlackClient["Service"]["usergroupsCreate"]> = Effect.fn(
    "SlackClient.usergroupsCreate",
  )(function* (input) {
    const trimmedDescription = input.description?.trim();
    // Always create a 0-member user group (never pass users or channels).
    const res = yield* callSlackApi<{ readonly usergroup?: unknown }>(
      "usergroups.create",
      input.botToken,
      {
        name: input.name,
        handle: input.handle,
        ...(trimmedDescription !== undefined && trimmedDescription.length > 0
          ? { description: trimmedDescription }
          : {}),
      },
    );
    const group = asRecord(res.usergroup);
    const id = readOptionalNonEmptyString(group?.id);
    const handle = readOptionalNonEmptyString(group?.handle)?.toLowerCase() ?? null;
    const expectedHandle = input.handle.trim().replace(/^@+/, "").toLowerCase();
    const name = readOptionalNonEmptyString(group?.name);
    const rawUserCount = group?.user_count;
    const rawUsers = group?.users;
    const hasZeroMembers =
      (rawUserCount === undefined || rawUserCount === 0 || rawUserCount === "0") &&
      (rawUsers === undefined ||
        rawUsers === null ||
        (Array.isArray(rawUsers) && rawUsers.length === 0));
    if (
      id === null ||
      !/^S[A-Z0-9]{6,24}$/.test(id) ||
      handle === null ||
      handle !== expectedHandle ||
      name === null ||
      !hasZeroMembers
    ) {
      return yield* new SlackClientError({
        operation: "usergroups.create",
        slackError: "invalid_usergroup_response",
      });
    }
    const description = readOptionalNonEmptyString(group?.description) ?? undefined;
    return {
      id,
      handle,
      name,
      ...(description !== undefined ? { description } : {}),
    };
  });

  const usersList: NonNullable<SlackClient["Service"]["usersList"]> = Effect.fn(
    "SlackClient.usersList",
  )(function* (input) {
    const res = yield* callDirectSlackApi<{
      readonly members?: unknown;
      readonly response_metadata?: { readonly next_cursor?: unknown } | undefined;
    }>("users.list", input.botToken, undefined, {
      httpMethod: "GET",
      query: {
        limit: String(input.limit ?? 200),
        ...(input.cursor !== undefined && input.cursor.length > 0 ? { cursor: input.cursor } : {}),
      },
    });
    const rawMembers = Array.isArray(res.members) ? res.members : [];
    const members: Array<SlackDirectoryRawMember> = [];
    for (const item of rawMembers) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const userId = readOptionalNonEmptyString(rec.id);
      if (userId === null) continue;
      const profile =
        rec.profile !== null && typeof rec.profile === "object" && !Array.isArray(rec.profile)
          ? (rec.profile as Record<string, unknown>)
          : null;
      const handle = readOptionalNonEmptyString(rec.name) ?? "";
      const realName =
        readOptionalNonEmptyString(profile?.real_name) ??
        readOptionalNonEmptyString(rec.real_name) ??
        handle;
      const displayName =
        readOptionalNonEmptyString(profile?.display_name) ??
        readOptionalNonEmptyString(profile?.real_name) ??
        realName ??
        userId;
      const avatarUrl =
        readOptionalNonEmptyString(profile?.image_72) ??
        readOptionalNonEmptyString(profile?.image_48) ??
        readOptionalNonEmptyString(profile?.image_32);
      members.push({
        userId,
        teamId: readOptionalNonEmptyString(rec.team_id),
        displayName,
        realName,
        handle,
        avatarUrl,
        deleted: rec.deleted === true,
        isBot: rec.is_bot === true,
        isAppUser: rec.is_app_user === true,
        isStranger: rec.is_stranger === true,
        isGuest: rec.is_restricted === true || rec.is_ultra_restricted === true,
      });
    }
    const nextCursor = readOptionalNonEmptyString(res.response_metadata?.next_cursor);
    return {
      members,
      ...(nextCursor !== null ? { nextCursor } : {}),
    };
  });

  const usergroupsList: NonNullable<SlackClient["Service"]["usergroupsList"]> = Effect.fn(
    "SlackClient.usergroupsList",
  )(function* (input) {
    const res = yield* callDirectSlackApi<{ readonly usergroups?: unknown }>(
      "usergroups.list",
      input.botToken,
      undefined,
      {
        httpMethod: "GET",
        query: { include_disabled: "false", include_count: "true" },
      },
    );
    const rawGroups = Array.isArray(res.usergroups) ? res.usergroups : [];
    const usergroups: Array<{
      readonly id: string;
      readonly handle: string;
      readonly name: string;
      readonly userCount: number;
      readonly disabled: boolean;
    }> = [];
    for (const item of rawGroups) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = readOptionalNonEmptyString(rec.id);
      if (id === null) continue;
      const handle = readOptionalNonEmptyString(rec.handle) ?? "";
      const name = readOptionalNonEmptyString(rec.name) ?? handle;
      const userCount =
        typeof rec.user_count === "number" && Number.isFinite(rec.user_count) && rec.user_count >= 0
          ? Math.trunc(rec.user_count)
          : 0;
      const dateDelete = typeof rec.date_delete === "number" ? rec.date_delete : 0;
      usergroups.push({
        id,
        handle,
        name,
        userCount,
        disabled: dateDelete > 0,
      });
    }
    return { usergroups };
  });

  const usersConversations: NonNullable<SlackClient["Service"]["usersConversations"]> = Effect.fn(
    "SlackClient.usersConversations",
  )(function* (input) {
    const res = yield* callDirectSlackApi<{
      readonly channels?: unknown;
      readonly response_metadata?: { readonly next_cursor?: unknown } | undefined;
    }>("users.conversations", input.botToken, undefined, {
      httpMethod: "GET",
      query: {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: String(input.limit ?? 200),
        ...(input.cursor !== undefined && input.cursor.length > 0 ? { cursor: input.cursor } : {}),
      },
    });
    const rawChannels = Array.isArray(res.channels) ? res.channels : [];
    const channels: Array<{
      readonly id: string;
      readonly name: string;
      readonly isPrivate: boolean;
      readonly isArchived: boolean;
    }> = [];
    for (const item of rawChannels) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = readOptionalNonEmptyString(rec.id);
      if (id === null) continue;
      const name = readOptionalNonEmptyString(rec.name) ?? id;
      channels.push({
        id,
        name,
        isPrivate: rec.is_private === true,
        isArchived: rec.is_archived === true,
      });
    }
    const nextCursor = readOptionalNonEmptyString(res.response_metadata?.next_cursor);
    return {
      channels,
      ...(nextCursor !== null ? { nextCursor } : {}),
    };
  });

  // Tracing is disabled around apps.connections.open so the WSS ticket URL never leaks into spans.
  const openSocketConnection: SlackClient["Service"]["openSocketConnection"] = Effect.fnUntraced(
    function* (appToken: string) {
      const res = yield* callDirectSlackApi<{ readonly url?: unknown }>(
        "apps.connections.open",
        appToken,
        undefined,
        { disableTracing: true },
      );
      if (typeof res.url !== "string" || res.url.length === 0) {
        return yield* new SlackClientError({
          operation: "apps.connections.open",
          slackError: "missing_socket_url",
        });
      }
      if (!allowCustomSocketHost && !isAllowedSlackSocketUrl(res.url)) {
        return yield* new SlackClientError({
          operation: "apps.connections.open",
          slackError: "disallowed_socket_url",
        });
      }
      return { url: res.url };
    },
    Effect.withTracerEnabled(false),
  );

  const chatPostMessage: SlackClient["Service"]["chatPostMessage"] = Effect.fn(
    "SlackClient.chatPostMessage",
  )(function* (input) {
    // Always scrub inline secrets across fallback text and every Block Kit text field.
    const safeText = scrubInlineSecrets(input.text);
    const safeBlocks =
      input.blocks !== undefined && input.blocks.length > 0
        ? scrubSlackBlocks(input.blocks)
        : undefined;
    const isRelayAuth = typeof input.botToken !== "string" && input.botToken.mode === "relay";
    const res = yield* callSlackApi<{ readonly channel?: unknown; readonly ts?: unknown }>(
      "chat.postMessage",
      input.botToken,
      {
        channel: input.channel,
        text: safeText,
        ...(safeBlocks !== undefined ? { blocks: safeBlocks } : {}),
        ...(input.threadTs !== undefined ? { thread_ts: input.threadTs } : {}),
        ...(input.username !== undefined && input.username.trim().length > 0
          ? { username: scrubInlineSecrets(input.username.trim()) }
          : {}),
        ...(input.iconEmoji !== undefined && input.iconEmoji.trim().length > 0
          ? { icon_emoji: input.iconEmoji.trim() }
          : {}),
        ...(isRelayAuth && input.confirmThreadRoute === false ? { confirmThreadRoute: false } : {}),
        unfurl_links: input.unfurlLinks ?? false,
        unfurl_media: input.unfurlMedia ?? false,
      },
    );
    if (typeof res.channel !== "string" || typeof res.ts !== "string") {
      return yield* new SlackClientError({
        operation: "chat.postMessage",
        slackError: "missing_message_receipt",
      });
    }
    return { channel: res.channel, ts: res.ts };
  });

  const chatUpdate: SlackClient["Service"]["chatUpdate"] = Effect.fn("SlackClient.chatUpdate")(
    function* (input) {
      // Always scrub inline secrets across fallback text and every Block Kit text field.
      const safeText = scrubInlineSecrets(input.text);
      const safeBlocks =
        input.blocks !== undefined && input.blocks.length > 0
          ? scrubSlackBlocks(input.blocks)
          : undefined;
      const res = yield* callSlackApi<{ readonly channel?: unknown; readonly ts?: unknown }>(
        "chat.update",
        input.botToken,
        {
          channel: input.channel,
          ts: input.ts,
          text: safeText,
          ...(safeBlocks !== undefined ? { blocks: safeBlocks } : {}),
        },
      );
      return {
        channel: typeof res.channel === "string" ? res.channel : input.channel,
        ts: typeof res.ts === "string" ? res.ts : input.ts,
      };
    },
  );

  const addReaction: SlackClient["Service"]["addReaction"] = Effect.fn("SlackClient.addReaction")(
    function* (input) {
      yield* callSlackApi("reactions.add", input.botToken, {
        channel: input.channel,
        timestamp: input.timestamp,
        name: input.name,
      }).pipe(
        Effect.catchIf(
          (error) => error._tag === "SlackClientError" && error.slackError === "already_reacted",
          () => Effect.void,
        ),
      );
    },
  );

  const removeReaction: SlackClient["Service"]["removeReaction"] = Effect.fn(
    "SlackClient.removeReaction",
  )(function* (input) {
    yield* callSlackApi("reactions.remove", input.botToken, {
      channel: input.channel,
      timestamp: input.timestamp,
      name: input.name,
    }).pipe(
      Effect.catchIf(
        (error) => error._tag === "SlackClientError" && error.slackError === "no_reaction",
        () => Effect.void,
      ),
    );
  });

  const runSocketSession: SlackClient["Service"]["runSocketSession"] = (input) =>
    // Ticket URLs live in socketUrl; keep tracing off so the ticket never reaches span attributes.
    Effect.scoped(
      Effect.gen(function* () {
        if (!allowCustomSocketHost && !isAllowedSlackSocketUrl(input.socketUrl)) {
          return yield* new SlackClientError({
            operation: "socket.open",
            slackError: "disallowed_socket_url",
          });
        }
        const livenessTimeoutMs = input.livenessTimeoutMs ?? DEFAULT_LIVENESS_WATCHDOG_MS;
        const pingIntervalMs =
          input.pingIntervalMs ?? Math.max(50, Math.min(15_000, Math.floor(livenessTimeoutMs / 3)));

        const clock = yield* Clock.Clock;
        const eventQueue = yield* Queue.unbounded<RawSocketEvent>();
        let lastActivityMs = clock.currentTimeMillisUnsafe();
        const disconnectReasonRef = yield* Ref.make<string | null>(null);

        const ws = yield* Effect.acquireRelease(
          Effect.callback<NodeWS.WebSocket, SlackClientError>((resume) => {
            let settled = false;
            const socket = new NodeWS.WebSocket(input.socketUrl, {
              handshakeTimeout: SOCKET_OPEN_TIMEOUT_MS,
            });
            const onOpen = () => {
              if (settled) return;
              settled = true;
              lastActivityMs = clock.currentTimeMillisUnsafe();
              socket.off("error", onOpenError);
              socket.off("close", onOpenClose);
              resume(Effect.succeed(socket));
            };
            const onOpenError = (error: Error) => {
              if (settled) return;
              settled = true;
              socket.off("open", onOpen);
              socket.off("close", onOpenClose);
              resume(Effect.fail(new SlackClientError({ operation: "socket.open", cause: error })));
            };
            const onOpenClose = (code: number, reasonBuf: Buffer) => {
              if (settled) return;
              settled = true;
              socket.off("open", onOpen);
              socket.off("error", onOpenError);
              resume(
                Effect.fail(
                  new SlackClientError({
                    operation: "socket.open",
                    cause: new Error(
                      `Socket closed during handshake (${code}): ${reasonBuf.toString("utf8")}`,
                    ),
                  }),
                ),
              );
            };
            // Always keep a no-op error listener so late ws errors after close never crash Node.
            socket.on("error", () => undefined);
            socket.once("open", onOpen);
            socket.once("error", onOpenError);
            socket.once("close", onOpenClose);
            return Effect.sync(() => {
              if (!settled) {
                settled = true;
                socket.off("open", onOpen);
                socket.off("error", onOpenError);
                socket.off("close", onOpenClose);
                try {
                  socket.terminate();
                } catch {
                  // ignore
                }
              }
            });
          }),
          (socket) =>
            Effect.sync(() => {
              socket.removeAllListeners("message");
              socket.removeAllListeners("ping");
              socket.removeAllListeners("pong");
              socket.removeAllListeners("close");
              // Preserve a no-op error listener while terminating so ws never throws unhandled errors.
              socket.removeAllListeners("error");
              socket.on("error", () => undefined);
              if (
                socket.readyState === NodeWS.WebSocket.OPEN ||
                socket.readyState === NodeWS.WebSocket.CONNECTING
              ) {
                try {
                  socket.terminate();
                } catch {
                  // ignore
                }
              }
            }),
        );

        const onMessage = (data: NodeWS.RawData) => {
          lastActivityMs = clock.currentTimeMillisUnsafe();
          Queue.offerUnsafe(eventQueue, { _tag: "message", raw: rawDataToString(data) });
        };
        const onPing = () => {
          lastActivityMs = clock.currentTimeMillisUnsafe();
        };
        const onPong = () => {
          lastActivityMs = clock.currentTimeMillisUnsafe();
        };
        const onClose = (code: number, reasonBuf: Buffer) => {
          Queue.offerUnsafe(eventQueue, {
            _tag: "close",
            code,
            reason: reasonBuf.toString("utf8"),
          });
        };
        const onError = (error: Error) => {
          Queue.offerUnsafe(eventQueue, { _tag: "error", error });
        };

        ws.on("message", onMessage);
        ws.on("ping", onPing);
        ws.on("pong", onPong);
        ws.on("close", onClose);
        ws.on("error", onError);

        // Protocol-level ping/pong liveness keeps healthy idle sockets open while detecting dead links.
        const watchdog = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(Duration.millis(pingIntervalMs));
            if (clock.currentTimeMillisUnsafe() - lastActivityMs >= livenessTimeoutMs) {
              yield* Ref.set(disconnectReasonRef, "liveness_timeout");
              yield* Effect.sync(() => {
                try {
                  ws.terminate();
                } catch {
                  // ignore
                }
              });
              return;
            }
            yield* Effect.sync(() => {
              if (ws.readyState === NodeWS.WebSocket.OPEN) {
                try {
                  ws.ping();
                } catch {
                  // ignore
                }
              }
            });
          }
        });

        const pump = Effect.gen(function* () {
          let lastBackpressureWarnMs = 0;
          let withheldAckCount = 0;
          const sendAck = (envelopeId: string | null) =>
            envelopeId === null
              ? Effect.void
              : Effect.sync(() => {
                  if (ws.readyState === NodeWS.WebSocket.OPEN) {
                    try {
                      ws.send(encodeJson({ envelope_id: envelopeId }));
                    } catch {
                      // ignore
                    }
                  }
                });

          while (true) {
            const ev = yield* Queue.take(eventQueue);
            if (ev._tag === "error") {
              const reason = yield* Ref.get(disconnectReasonRef);
              if (reason !== null) return;
              return yield* new SlackClientError({ operation: "socket.run", cause: ev.error });
            }
            if (ev._tag === "close") {
              const reason = yield* Ref.get(disconnectReasonRef);
              if (reason !== null || ev.code === 1000) return;
              return yield* new SlackClientError({
                operation: "socket.run",
                cause: new Error(`Slack socket closed unexpectedly (${ev.code}): ${ev.reason}`),
              });
            }

            const frame = decodeSocketFrame(ev.raw);
            if (frame === null) continue;

            const envelopeId =
              typeof frame.envelope_id === "string" && frame.envelope_id.length > 0
                ? frame.envelope_id
                : null;
            const frameType = typeof frame.type === "string" ? frame.type : "";

            if (
              (frameType === "events_api" || frameType === "interactive") &&
              frame.payload !== null &&
              typeof frame.payload === "object" &&
              !Array.isArray(frame.payload)
            ) {
              const admitted =
                frameType === "events_api"
                  ? input.handlers.tryEnqueueEventsApi !== undefined
                    ? input.handlers.tryEnqueueEventsApi(frame.payload as SlackEventsApiEnvelope)
                    : true
                  : input.handlers.tryEnqueueInteractive !== undefined
                    ? input.handlers.tryEnqueueInteractive(
                        frame.payload as SlackInteractiveEnvelope,
                      )
                    : true;
              // Gate Socket Mode ACK on non-blocking bounded admission so full queues
              // never leak suspended fibers or ACK envelopes that cannot be buffered.
              if (!admitted) {
                withheldAckCount += 1;
                const nowMs = clock.currentTimeMillisUnsafe();
                if (lastBackpressureWarnMs === 0 || nowMs - lastBackpressureWarnMs >= 5_000) {
                  const count = withheldAckCount;
                  withheldAckCount = 0;
                  lastBackpressureWarnMs = nowMs;
                  yield* Effect.logWarning(
                    "Slack Socket Mode inbound queue full; withholding ACK for redelivery",
                    { envelopeId, frameType, withheldAckCount: count },
                  );
                }
                continue;
              }
              yield* sendAck(envelopeId);
              continue;
            }

            yield* sendAck(envelopeId);
            if (frameType === "hello") {
              const numConnections =
                typeof frame.num_connections === "number" && Number.isFinite(frame.num_connections)
                  ? Math.max(0, Math.trunc(frame.num_connections))
                  : 1;
              const connInfo =
                frame.connection_info !== null &&
                typeof frame.connection_info === "object" &&
                !Array.isArray(frame.connection_info)
                  ? (frame.connection_info as Record<string, unknown>)
                  : null;
              const debugInfo =
                frame.debug_info !== null &&
                typeof frame.debug_info === "object" &&
                !Array.isArray(frame.debug_info)
                  ? (frame.debug_info as Record<string, unknown>)
                  : null;
              const appId =
                typeof connInfo?.app_id === "string" && connInfo.app_id.length > 0
                  ? connInfo.app_id
                  : null;
              const approxSeconds =
                typeof debugInfo?.approximate_connection_time === "number" &&
                Number.isFinite(debugInfo.approximate_connection_time)
                  ? debugInfo.approximate_connection_time
                  : null;
              if (input.handlers.onHello !== undefined) {
                yield* input.handlers.onHello({
                  numConnections,
                  appId,
                  approximateConnectionTimeSeconds: approxSeconds,
                });
              }
              continue;
            }

            if (frameType === "disconnect") {
              const reason =
                typeof frame.reason === "string" && frame.reason.length > 0
                  ? frame.reason
                  : "disconnect";
              yield* Ref.set(disconnectReasonRef, reason);
              if (input.handlers.onDisconnect !== undefined) {
                yield* input.handlers.onDisconnect(reason).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Slack Socket Mode disconnect handler failed", {
                      cause: String(cause),
                    }),
                  ),
                );
              }
              yield* Effect.sync(() => {
                if (ws.readyState === NodeWS.WebSocket.OPEN) {
                  try {
                    ws.close(1000, reason);
                  } catch {
                    // ignore
                  }
                }
              });
              return;
            }
          }
        });

        yield* Effect.raceFirst(pump, watchdog).pipe(
          Effect.catchTags({
            SlackClientError: (error) =>
              Ref.get(disconnectReasonRef).pipe(
                Effect.flatMap((reason) => (reason !== null ? Effect.void : Effect.fail(error))),
              ),
          }),
        );

        const reason = (yield* Ref.get(disconnectReasonRef)) ?? "closed";
        return { reason };
      }),
    ).pipe(Effect.withTracerEnabled(false));

  const downloadSlackImage: NonNullable<SlackClient["Service"]["downloadSlackImage"]> =
    Effect.fnUntraced(function* (input) {
      if (
        input.declaredSizeBytes !== null &&
        input.declaredSizeBytes !== undefined &&
        input.declaredSizeBytes > RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES
      ) {
        return { ok: false as const, reason: "too_large" as const };
      }
      if (
        input.declaredMimeType !== null &&
        input.declaredMimeType !== undefined &&
        input.declaredMimeType.trim().length > 0 &&
        normalizeAllowedSlackImageMime(input.declaredMimeType) === null
      ) {
        return { ok: false as const, reason: "unsupported_media_type" as const };
      }

      const relayAuth =
        typeof input.botToken !== "string" && input.botToken.mode === "relay"
          ? input.botToken
          : null;
      const directToken =
        typeof input.botToken === "string"
          ? input.botToken
          : input.botToken.mode === "socket_mode"
            ? input.botToken.botToken
            : null;

      const execute = Effect.gen(function* (): Effect.fn.Return<
        SlackImageDownloadResult,
        SlackReauthRequiredError
      > {
        if (relayAuth !== null) {
          const relayBase = relayAuth.relayBaseUrl.replace(/\/+$/, "");
          const url = `${relayBase}/v1/server/slack/files/download`;
          const payload = {
            fileId: input.fileId,
            channelId: input.channelId,
            ...(input.threadTs !== undefined && input.threadTs.length > 0
              ? { threadTs: input.threadTs }
              : {}),
          };
          const requestResult = yield* HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader(
              "authorization",
              `Bearer ${relayAuth.environmentCredential}`,
            ),
            HttpClientRequest.setHeader("accept", "image/*, application/json"),
            HttpClientRequest.bodyJson(payload),
            Effect.result,
          );
          if (Result.isFailure(requestResult)) {
            return { ok: false, reason: "upstream_error", detail: "request_encode_failed" };
          }
          const responseResult = yield* withoutRedirects(
            httpClient.execute(requestResult.success),
          ).pipe(Effect.result);
          if (Result.isFailure(responseResult)) {
            return { ok: false, reason: "upstream_error", detail: "relay_request_failed" };
          }
          const response = responseResult.success;
          if (response.status === 401) {
            const errJson = yield* response.json.pipe(Effect.orElseSucceed(() => null));
            const rec =
              errJson !== null && typeof errJson === "object" && !Array.isArray(errJson)
                ? (errJson as Record<string, unknown>)
                : null;
            const code = readOptionalNonEmptyString(rec?.code);
            const reason = readOptionalNonEmptyString(rec?.reason) ?? undefined;
            if (code === "slack_reauth_required") {
              return yield* new SlackReauthRequiredError({
                operation: "files.download",
                ...(reason !== undefined ? { reason } : {}),
              });
            }
            return { ok: false, reason: "forbidden", detail: reason ?? code ?? "unauthorized" };
          }
          if (response.status === 403) {
            const errJson = yield* response.json.pipe(Effect.orElseSucceed(() => null));
            const rec =
              errJson !== null && typeof errJson === "object" && !Array.isArray(errJson)
                ? (errJson as Record<string, unknown>)
                : null;
            const reason = readOptionalNonEmptyString(rec?.reason) ?? "";
            if (reason.includes("missing_scope") || reason.includes("files:read")) {
              return { ok: false, reason: "missing_scope" };
            }
            return { ok: false, reason: "forbidden", detail: reason || undefined };
          }
          if (response.status === 404) {
            yield* cancelHttpResponse(response);
            return { ok: false, reason: "not_found" };
          }
          if (response.status === 413) {
            yield* cancelHttpResponse(response);
            return { ok: false, reason: "too_large" };
          }
          if (response.status === 415) {
            yield* cancelHttpResponse(response);
            return { ok: false, reason: "unsupported_media_type" };
          }
          if (response.status === 429) {
            yield* cancelHttpResponse(response);
            return { ok: false, reason: "rate_limited" };
          }
          if (response.status === 400) {
            yield* cancelHttpResponse(response);
            return { ok: false, reason: "invalid_image" };
          }
          if (response.status < 200 || response.status >= 300) {
            yield* cancelHttpResponse(response);
            return { ok: false, reason: "upstream_error", detail: `http_${response.status}` };
          }
          const bytesResult = yield* readCappedResponseBody(
            response,
            RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES,
          ).pipe(Effect.result);
          if (Result.isFailure(bytesResult)) {
            return isDownloadBodyTooLarge(bytesResult.failure)
              ? { ok: false, reason: "too_large" }
              : { ok: false, reason: "upstream_error", detail: "read_failed" };
          }
          const bytes = bytesResult.success;
          if (bytes.byteLength === 0) {
            return { ok: false, reason: "invalid_image", detail: "empty_body" };
          }
          const verifiedMime = imageMimeTypeFromBytes(bytes);
          if (verifiedMime === null || !ALLOWED_SLACK_IMAGE_MIME_TYPES.has(verifiedMime)) {
            return { ok: false, reason: "invalid_image", detail: "magic_byte_mismatch" };
          }
          return { ok: true, image: { bytes, mimeType: verifiedMime } };
        }

        // BYO Socket Mode path: call files.info, enforce strict fail-closed host/size/MIME/team guards,
        // and follow at most 1 Slack-owned HTTPS redirect hop with Authorization stripped.
        const token = directToken ?? "";
        const infoQuery = new URLSearchParams({ file: input.fileId }).toString();
        const infoReq = HttpClientRequest.get(`${apiBaseUrl}/files.info?${infoQuery}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
        const infoResResult = yield* withoutRedirects(httpClient.execute(infoReq)).pipe(
          Effect.result,
        );
        if (Result.isFailure(infoResResult)) {
          return { ok: false, reason: "upstream_error", detail: "files_info_request_failed" };
        }
        const infoRes = infoResResult.success;
        if (infoRes.status === 429) {
          yield* cancelHttpResponse(infoRes);
          return { ok: false, reason: "rate_limited" };
        }
        if (infoRes.status < 200 || infoRes.status >= 300) {
          yield* cancelHttpResponse(infoRes);
          return {
            ok: false,
            reason: "upstream_error",
            detail: `files_info_http_${infoRes.status}`,
          };
        }
        const infoRawResult = yield* readCappedResponseBody(
          infoRes,
          SLACK_FILES_INFO_MAX_BODY_BYTES,
        ).pipe(Effect.result);
        if (Result.isFailure(infoRawResult)) {
          return { ok: false, reason: "upstream_error", detail: "files_info_read_failed" };
        }
        const infoJson = decodeSocketFrame(new TextDecoder().decode(infoRawResult.success));
        if (infoJson === null) {
          return { ok: false, reason: "upstream_error", detail: "invalid_files_info_json" };
        }
        if (infoJson.ok !== true) {
          const slackErr = readOptionalNonEmptyString(infoJson.error) ?? "files_info_failed";
          if (slackErr === "missing_scope") {
            return { ok: false, reason: "missing_scope" };
          }
          if (slackErr === "file_not_found" || slackErr === "file_deleted") {
            return { ok: false, reason: "not_found" };
          }
          if (
            slackErr === "token_revoked" ||
            slackErr === "invalid_auth" ||
            slackErr === "account_inactive" ||
            slackErr === "not_authed"
          ) {
            return { ok: false, reason: "forbidden", detail: slackErr };
          }
          return { ok: false, reason: "upstream_error", detail: slackErr };
        }

        const fileRec =
          infoJson.file !== null &&
          typeof infoJson.file === "object" &&
          !Array.isArray(infoJson.file)
            ? (infoJson.file as Record<string, unknown>)
            : null;
        if (fileRec === null || readOptionalNonEmptyString(fileRec.id) !== input.fileId) {
          return { ok: false, reason: "forbidden", detail: "file_id_mismatch" };
        }
        const fileUserTeam = readOptionalNonEmptyString(fileRec.user_team);
        const fileSourceTeam = readOptionalNonEmptyString(fileRec.source_team);
        if (
          fileRec.is_external === true ||
          (input.teamId !== undefined &&
            ((fileUserTeam !== null && fileUserTeam !== input.teamId) ||
              (fileSourceTeam !== null && fileSourceTeam !== input.teamId)))
        ) {
          return { ok: false, reason: "forbidden", detail: "external_workspace_file" };
        }

        const normalizedThreadTs =
          input.threadTs !== undefined && input.threadTs.trim().length > 0
            ? input.threadTs.trim()
            : undefined;
        if (
          !isSlackFileSharedInTarget({
            file: fileRec,
            channelId: input.channelId,
            threadTs: normalizedThreadTs,
            teamId: input.teamId,
          })
        ) {
          return { ok: false, reason: "forbidden", detail: "file_not_shared_in_target" };
        }

        if (normalizeAllowedSlackImageMime(readOptionalNonEmptyString(fileRec.mimetype)) === null) {
          return { ok: false, reason: "unsupported_media_type" };
        }
        if (typeof fileRec.size === "number") {
          if (!Number.isFinite(fileRec.size) || fileRec.size <= 0) {
            return { ok: false, reason: "invalid_image", detail: "empty_file" };
          }
          if (fileRec.size > RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES) {
            return { ok: false, reason: "too_large" };
          }
        }

        const downloadUrl =
          readOptionalNonEmptyString(fileRec.url_private_download) ??
          readOptionalNonEmptyString(fileRec.url_private);
        if (downloadUrl === null || !isAllowedSlackFileDownloadUrl(downloadUrl)) {
          return { ok: false, reason: "forbidden", detail: "disallowed_download_host" };
        }

        const initialReq = HttpClientRequest.get(downloadUrl).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        );
        const initialResResult = yield* withoutRedirects(httpClient.execute(initialReq)).pipe(
          Effect.result,
        );
        if (Result.isFailure(initialResResult)) {
          return { ok: false, reason: "upstream_error", detail: "download_request_failed" };
        }
        let finalRes = initialResResult.success;
        if (SLACK_REDIRECT_STATUSES.has(finalRes.status)) {
          const location = readOptionalNonEmptyString(finalRes.headers.location);
          yield* cancelHttpResponse(finalRes);
          if (location === null) {
            return { ok: false, reason: "upstream_error", detail: "missing_redirect_location" };
          }
          const resolvedRedirectUrl = resolveAllowedSlackFileRedirectUrl(location, downloadUrl);
          if (resolvedRedirectUrl === null) {
            return { ok: false, reason: "forbidden", detail: "disallowed_redirect_host" };
          }
          // Strip Authorization on the single allowed Slack CDN redirect hop.
          const redirectReq = HttpClientRequest.get(resolvedRedirectUrl);
          const redirectResResult = yield* withoutRedirects(httpClient.execute(redirectReq)).pipe(
            Effect.result,
          );
          if (Result.isFailure(redirectResResult)) {
            return { ok: false, reason: "upstream_error", detail: "redirect_request_failed" };
          }
          finalRes = redirectResResult.success;
          if (SLACK_REDIRECT_STATUSES.has(finalRes.status)) {
            yield* cancelHttpResponse(finalRes);
            return { ok: false, reason: "upstream_error", detail: "too_many_redirects" };
          }
        }

        if (finalRes.status === 429) {
          yield* cancelHttpResponse(finalRes);
          return { ok: false, reason: "rate_limited" };
        }
        if (finalRes.status < 200 || finalRes.status >= 300) {
          yield* cancelHttpResponse(finalRes);
          return {
            ok: false,
            reason: "upstream_error",
            detail: `download_http_${finalRes.status}`,
          };
        }
        const bytesResult = yield* readCappedResponseBody(
          finalRes,
          RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES,
        ).pipe(Effect.result);
        if (Result.isFailure(bytesResult)) {
          return isDownloadBodyTooLarge(bytesResult.failure)
            ? { ok: false, reason: "too_large" }
            : { ok: false, reason: "upstream_error", detail: "download_read_failed" };
        }
        const bytes = bytesResult.success;
        if (bytes.byteLength === 0) {
          return { ok: false, reason: "invalid_image", detail: "empty_body" };
        }
        const verifiedMime = imageMimeTypeFromBytes(bytes);
        if (verifiedMime === null || !ALLOWED_SLACK_IMAGE_MIME_TYPES.has(verifiedMime)) {
          return { ok: false, reason: "invalid_image", detail: "magic_byte_mismatch" };
        }
        return { ok: true, image: { bytes, mimeType: verifiedMime } };
      }).pipe(Effect.withTracerEnabled(false));

      const timed = yield* execute.pipe(Effect.timeoutOption(SLACK_IMAGE_DOWNLOAD_TIMEOUT));
      if (Option.isNone(timed)) {
        return { ok: false as const, reason: "timeout" as const };
      }
      return timed.value;
    });

  return SlackClient.of({
    authTest,
    botsInfo,
    conversationsHistory,
    conversationsReplies,
    usersInfo,
    usergroupsUsersList,
    usergroupsCreate,
    usersList,
    usergroupsList,
    usersConversations,
    openSocketConnection,
    chatPostMessage,
    chatUpdate,
    addReaction,
    removeReaction,
    runSocketSession,
    downloadSlackImage,
  });
});

export const layer = Layer.effect(SlackClient, makeSlackClient());
