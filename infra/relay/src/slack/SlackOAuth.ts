import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_RELAY_SLACK_HOME_CHANNELS,
  MAX_RELAY_SLACK_SHARED_CHANNELS,
  MAX_RELAY_SLACK_SUBTEAM_ALIASES,
  RelayApi,
  type RelaySlackCapabilities,
  type RelaySlackReturnSurface,
  type RelaySlackRoutingConflict,
  type RelaySlackStatusResponse,
  type RelaySlackSubteamAlias,
  type RelaySlackSyncChannelsResponse,
  type RelaySlackSyncRoutingResponse,
} from "@t3tools/contracts/relay";
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import { and, eq, gt, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as RelayDb from "../db.ts";
import { withoutRedirects } from "../environments/EnvironmentConnector.ts";
import {
  relayEnvironmentLinks,
  relaySlackAliasRoutes,
  relaySlackChannelRoutes,
  relaySlackInstallations,
  relaySlackOAuthStates,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import {
  decryptBotToken,
  encryptBotToken,
  generateRandomTokenBase64Url,
  sha256Hex,
} from "./SlackCrypto.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";

/** Core minimal bot scopes required by all Slack Relay installations. */
export const RELAY_SLACK_CORE_BOT_SCOPES = [
  "app_mentions:read",
  "chat:write",
  "im:history",
  "reactions:write",
  "channels:history",
  "groups:history",
  "users:read",
] as const;

/** Optional scopes unlocking custom personas, User Group aliases/creation/access, channel picker, and inbound image downloads. */
export const RELAY_SLACK_ENHANCED_BOT_SCOPES = [
  "usergroups:read",
  "usergroups:write",
  "chat:write.customize",
  "channels:read",
  "groups:read",
  "files:read",
] as const;

/** Full bot scope set requested during OAuth authorize — zero files:write, zero channel-write scopes, zero user scopes. */
export const RELAY_SLACK_BOT_SCOPES = [
  ...RELAY_SLACK_CORE_BOT_SCOPES,
  ...RELAY_SLACK_ENHANCED_BOT_SCOPES,
] as const;

export const SLACK_OAUTH_CSRF_COOKIE = "__Host-b3_slack_oauth";
const SLACK_OAUTH_LAUNCH_TTL = Duration.minutes(2);
const SLACK_OAUTH_STATE_TTL = Duration.minutes(10);
const SLACK_OAUTH_EXCHANGE_TIMEOUT = Duration.seconds(8);
const SLACK_USERS_INFO_TIMEOUT = Duration.seconds(3);
const SLACK_CONVERSATIONS_VERIFY_TIMEOUT = Duration.seconds(4);
const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const DEFAULT_SLACK_OAUTH_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const SLACK_HOME_CHANNEL_ID_PATTERN = /^[CG][A-Z0-9]{6,24}$/;
const SLACK_SUBTEAM_ID_PATTERN = /^S[A-Z0-9]{6,24}$/;
const RELAY_SLACK_OAUTH_PATH_PREFIX = "/v1/slack/oauth/";
const SLACK_OAUTH_CONFIRM_MAX_BODY_BYTES = 4 * 1024;
const ALLOWED_SLACK_BOT_SCOPE_SET: ReadonlySet<string> = new Set(RELAY_SLACK_BOT_SCOPES);

export function parseGrantedSlackScopes(
  rawScopes: string | null | undefined,
): ReadonlyArray<string> {
  if (typeof rawScopes !== "string") return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const part of rawScopes.split(",")) {
    const scope = part.trim();
    if (scope.length > 0 && !seen.has(scope)) {
      seen.add(scope);
      out.push(scope);
    }
  }
  return out;
}

/**
 * Validates Slack's returned OAuth bot scopes: requires ALL core scopes and rejects any scope
 * outside Core U Enhanced (zero files:write, zero user scopes, zero unknown scopes).
 */
export function validateGrantedBotScopes(rawScopes: string | null): ReadonlyArray<string> | null {
  if (rawScopes === null) return null;
  const parts = rawScopes.split(",").map((scope) => scope.trim());
  const seen = new Set<string>();
  for (const scope of parts) {
    if (scope.length === 0 || !ALLOWED_SLACK_BOT_SCOPE_SET.has(scope) || seen.has(scope)) {
      return null;
    }
    seen.add(scope);
  }
  for (const required of RELAY_SLACK_CORE_BOT_SCOPES) {
    if (!seen.has(required)) {
      return null;
    }
  }
  return RELAY_SLACK_BOT_SCOPES.filter((scope) => seen.has(scope));
}

export function deriveSlackCapabilities(grantedScopes: ReadonlyArray<string>): {
  readonly capabilities: RelaySlackCapabilities;
  readonly needsScopeUpgrade: boolean;
} {
  const scopeSet = new Set(grantedScopes);
  const capabilities: RelaySlackCapabilities = {
    customPersona: scopeSet.has("chat:write.customize"),
    userGroups: scopeSet.has("usergroups:read"),
    userGroupsWrite: scopeSet.has("usergroups:write"),
    channelPicker: scopeSet.has("channels:read") || scopeSet.has("groups:read"),
  };
  const needsScopeUpgrade = RELAY_SLACK_ENHANCED_BOT_SCOPES.some((scope) => !scopeSet.has(scope));
  return { capabilities, needsScopeUpgrade };
}

export const MAX_AUTHORIZED_MESSAGE_TS = 50;

function appendAuthorizedMessageTsColumnSql(
  column:
    | typeof relaySlackThreadRoutes.authorizedMessageTsJson
    | typeof relaySlackThreadGrants.authorizedMessageTsJson,
  messageTs: string,
) {
  return sql<ReadonlyArray<string>>`(
    SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
    FROM (
      SELECT elem, ord
      FROM (
        SELECT elem, ord
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(${column}) = 'array'
            THEN ${column}
            ELSE '[]'::jsonb
          END
        ) WITH ORDINALITY AS t(elem, ord)
        WHERE elem <> ${messageTs}
        UNION ALL
        SELECT ${messageTs}::text AS elem, 999999999::bigint AS ord
      ) combined
      ORDER BY ord DESC
      LIMIT ${MAX_AUTHORIZED_MESSAGE_TS}
    ) capped
  )`;
}

/** Atomically appends a message ts to `relay_slack_thread_routes.authorized_message_ts_json`, capped at 50. */
export function appendAuthorizedMessageTsSql(messageTs: string) {
  return appendAuthorizedMessageTsColumnSql(
    relaySlackThreadRoutes.authorizedMessageTsJson,
    messageTs,
  );
}

/** Atomically appends a message ts to `relay_slack_thread_grants.authorized_message_ts_json`, capped at 50. */
export function appendGrantAuthorizedMessageTsSql(messageTs: string) {
  return appendAuthorizedMessageTsColumnSql(
    relaySlackThreadGrants.authorizedMessageTsJson,
    messageTs,
  );
}

/** Acquires a row lock on the workspace before checking for remaining installations and deleting. */
export const deleteOrphanSlackWorkspace = Effect.fn("relay.slack.oauth.deleteOrphanWorkspace")(
  function* (db: RelayDb.RelayDb["Service"], teamId: string) {
    yield* db.execute(
      sql`SELECT team_id FROM relay_slack_workspaces WHERE team_id = ${teamId} FOR UPDATE`,
    );
    const remaining = yield* db
      .select({ installationId: relaySlackInstallations.installationId })
      .from(relaySlackInstallations)
      .where(eq(relaySlackInstallations.teamId, teamId))
      .limit(1);
    if (remaining.length === 0) {
      yield* db.delete(relaySlackWorkspaces).where(eq(relaySlackWorkspaces.teamId, teamId));
    }
  },
);

function normalizeUrlForSlackRedaction(url: string): {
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

export function isSlackOAuthPath(url: string): boolean {
  const { pathname } = normalizeUrlForSlackRedaction(url);
  return pathname.startsWith(RELAY_SLACK_OAUTH_PATH_PREFIX);
}

/** Strips query strings (`t`, `code`, `state`, `ticket`) on `/v1/slack/oauth/*` before trace/log export. */
export function redactRelaySlackOAuthUrl(url: string): string {
  const { origin, pathname } = normalizeUrlForSlackRedaction(url);
  return `${origin}${pathname}`;
}

export class SlackOAuthNotConfiguredError extends Schema.TaggedError<SlackOAuthNotConfiguredError>()(
  "SlackOAuthNotConfiguredError",
  {},
) {}

export class SlackOAuthUnauthorizedError extends Schema.TaggedError<SlackOAuthUnauthorizedError>()(
  "SlackOAuthUnauthorizedError",
  { reason: Schema.String },
) {}

export class SlackOAuthUserNotAllowedError extends Schema.TaggedError<SlackOAuthUserNotAllowedError>()(
  "SlackOAuthUserNotAllowedError",
  {},
) {}

export class SlackOAuthAdmissionUnavailableError extends Schema.TaggedError<SlackOAuthAdmissionUnavailableError>()(
  "SlackOAuthAdmissionUnavailableError",
  {},
) {}

export class SlackOAuthValidationError extends Schema.TaggedError<SlackOAuthValidationError>()(
  "SlackOAuthValidationError",
  { reason: Schema.String },
) {}

export class SlackOAuthConflictError extends Schema.TaggedError<SlackOAuthConflictError>()(
  "SlackOAuthConflictError",
  { reason: Schema.String },
) {}

export class SlackOAuthForbiddenError extends Schema.TaggedError<SlackOAuthForbiddenError>()(
  "SlackOAuthForbiddenError",
  { reason: Schema.String },
) {}

export class SlackOAuthNotFoundError extends Schema.TaggedError<SlackOAuthNotFoundError>()(
  "SlackOAuthNotFoundError",
  {},
) {}

export class SlackOAuthReauthRequiredError extends Schema.TaggedError<SlackOAuthReauthRequiredError>()(
  "SlackOAuthReauthRequiredError",
  { reason: Schema.optional(Schema.String) },
) {}

export class SlackOAuthUpstreamError extends Schema.TaggedError<SlackOAuthUpstreamError>()(
  "SlackOAuthUpstreamError",
  { reason: Schema.String },
) {}

const isSlackOAuthUpstreamError = Schema.is(SlackOAuthUpstreamError);
const isSlackOAuthConflictError = Schema.is(SlackOAuthConflictError);
const isSlackOAuthUnauthorizedError = Schema.is(SlackOAuthUnauthorizedError);
const isSlackOAuthReauthRequiredError = Schema.is(SlackOAuthReauthRequiredError);

export class SlackOAuthPersistenceError extends Schema.TaggedError<SlackOAuthPersistenceError>()(
  "SlackOAuthPersistenceError",
  { cause: Schema.Defect() },
) {}

/** Optional verifier override for Clerk browser sessions on GET /v1/slack/oauth/authorize. */
export class SlackOAuthSessionVerifier extends Context.Service<
  SlackOAuthSessionVerifier,
  {
    readonly verifyClerkSession: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<string | null>;
  }
>()("t3code-relay/slack/SlackOAuth/SlackOAuthSessionVerifier") {}

export interface SlackEnvironmentCaller {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}

export type SlackOAuthCallbackResult =
  | {
      readonly outcome: "connected";
      readonly teamId: string;
      readonly teamName: string;
      readonly returnSurface: RelaySlackReturnSurface;
    }
  | {
      readonly outcome: "cancelled";
      readonly returnSurface: RelaySlackReturnSurface;
    };

export class SlackOAuth extends Context.Service<
  SlackOAuth,
  {
    readonly startOAuth: (input: {
      readonly caller: SlackEnvironmentCaller;
      readonly userId: string;
      readonly clientAttemptId: string;
      readonly returnSurface: RelaySlackReturnSurface;
    }) => Effect.Effect<
      { readonly authorizeUrl: string; readonly expiresAt: string },
      | SlackOAuthNotConfiguredError
      | SlackOAuthUnauthorizedError
      | SlackOAuthUserNotAllowedError
      | SlackOAuthAdmissionUnavailableError
      | SlackOAuthPersistenceError
    >;
    readonly inspectLaunchTicket: (input: {
      readonly launchToken: string;
    }) => Effect.Effect<
      { readonly ownerUserId: string; readonly environmentId: string },
      SlackOAuthNotConfiguredError | SlackOAuthValidationError | SlackOAuthPersistenceError
    >;
    readonly authorize: (input: {
      readonly launchToken: string;
    }) => Effect.Effect<
      { readonly redirectUrl: string; readonly csrfNonce: string },
      SlackOAuthNotConfiguredError | SlackOAuthValidationError | SlackOAuthPersistenceError
    >;
    readonly callback: (input: {
      readonly code: string | undefined;
      readonly state: string | undefined;
      readonly csrfNonce: string | undefined;
      readonly error: string | undefined;
    }) => Effect.Effect<
      SlackOAuthCallbackResult,
      | SlackOAuthNotConfiguredError
      | SlackOAuthValidationError
      | SlackOAuthConflictError
      | SlackOAuthUnauthorizedError
      | SlackOAuthUserNotAllowedError
      | SlackOAuthAdmissionUnavailableError
      | SlackOAuthUpstreamError
      | SlackOAuthPersistenceError
    >;
    readonly getStatus: (input: {
      readonly caller: SlackEnvironmentCaller;
    }) => Effect.Effect<RelaySlackStatusResponse, SlackOAuthPersistenceError>;
    readonly disconnect: (input: {
      readonly caller: SlackEnvironmentCaller;
    }) => Effect.Effect<
      { readonly ok: boolean },
      SlackOAuthUnauthorizedError | SlackOAuthPersistenceError
    >;
    readonly syncHomeChannels: (input: {
      readonly caller: SlackEnvironmentCaller;
      readonly channelIds: ReadonlyArray<string>;
    }) => Effect.Effect<
      RelaySlackSyncChannelsResponse,
      | SlackOAuthValidationError
      | SlackOAuthForbiddenError
      | SlackOAuthNotFoundError
      | SlackOAuthReauthRequiredError
      | SlackOAuthPersistenceError
    >;
    readonly syncRouting: (input: {
      readonly caller: SlackEnvironmentCaller;
      readonly hasEnabledHubs: boolean;
      readonly homeChannelIds: ReadonlyArray<string>;
      readonly sharedChannelIds: ReadonlyArray<string>;
      readonly subteamAliases: ReadonlyArray<RelaySlackSubteamAlias>;
    }) => Effect.Effect<
      RelaySlackSyncRoutingResponse,
      | SlackOAuthValidationError
      | SlackOAuthForbiddenError
      | SlackOAuthNotFoundError
      | SlackOAuthReauthRequiredError
      | SlackOAuthPersistenceError
    >;
    readonly pruneExpired: Effect.Effect<
      { readonly deletedStates: number; readonly deletedThreadRoutes: number },
      SlackOAuthPersistenceError
    >;
  }
>()("t3code-relay/slack/SlackOAuth") {}

const SlackOAuthAccessResponse = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  app_id: Schema.optional(Schema.String),
  access_token: Schema.optional(Schema.String),
  scope: Schema.optional(Schema.String),
  bot_user_id: Schema.optional(Schema.String),
  is_enterprise_install: Schema.optional(Schema.Boolean),
  team: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optional(Schema.String),
    }),
  ),
  authed_user: Schema.optional(
    Schema.Struct({
      id: Schema.String,
    }),
  ),
});
const decodeSlackOAuthAccessResponse = Schema.decodeUnknownEffect(SlackOAuthAccessResponse);

const SlackUsersInfoResponse = Schema.Struct({
  ok: Schema.Boolean,
  user: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      real_name: Schema.optional(Schema.String),
      profile: Schema.optional(
        Schema.Struct({
          display_name: Schema.optional(Schema.String),
          real_name: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});
const decodeSlackUsersInfoResponse = Schema.decodeUnknownEffect(SlackUsersInfoResponse);

function readNonEmptyString(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const userAdmission = yield* UserAdmission.UserAdmission;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const webCrypto = yield* WebCrypto.WebCrypto;
  const httpClient = yield* HttpClient.HttpClient;
  const queueSender = yield* SlackDeliveryQueueSender;

  const hasActiveOwnerLink = (input: {
    readonly ownerUserId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
  }) =>
    db
      .select({ environmentId: relayEnvironmentLinks.environmentId })
      .from(relayEnvironmentLinks)
      .where(
        and(
          eq(relayEnvironmentLinks.userId, input.ownerUserId),
          eq(relayEnvironmentLinks.environmentId, input.environmentId),
          eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
          isNull(relayEnvironmentLinks.revokedAt),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows) => rows.length > 0));

  const consumePendingOAuthStatesForEnv = (caller: SlackEnvironmentCaller, nowIso: string) =>
    db
      .update(relaySlackOAuthStates)
      .set({ consumedAt: nowIso })
      .where(
        and(
          eq(relaySlackOAuthStates.environmentId, caller.environmentId),
          eq(relaySlackOAuthStates.environmentPublicKey, caller.environmentPublicKey),
          isNull(relaySlackOAuthStates.consumedAt),
        ),
      );

  const requireSlackConfig = () =>
    config.slack !== undefined
      ? Effect.succeed(config.slack)
      : Effect.fail(new SlackOAuthNotConfiguredError({}));

  const requireActiveManagedLink = Effect.fn("relay.slack.oauth.requireActiveManagedLink")(
    function* (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) {
      const links = yield* db
        .select({
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));
      const link = links[0];
      if (!link || link.endpointProviderKind === "manual") {
        return yield* new SlackOAuthUnauthorizedError({
          reason: "Environment does not have an active managed T3 Connect link.",
        });
      }
    },
  );

  const requireAdmittedUser = Effect.fn("relay.slack.oauth.requireAdmittedUser")(function* (
    userId: string,
  ) {
    const decision = yield* userAdmission.check(userId);
    if (decision === "allowed") return;
    if (decision === "unavailable") {
      return yield* new SlackOAuthAdmissionUnavailableError({});
    }
    return yield* new SlackOAuthUserNotAllowedError({});
  });

  const redirectUri = () => `${normalizeRelayIssuer(config.relayIssuer)}/v1/slack/oauth/callback`;

  const startOAuth: SlackOAuth["Service"]["startOAuth"] = Effect.fn("relay.slack.oauth.start")(
    function* (input) {
      yield* requireSlackConfig();
      yield* requireActiveManagedLink({
        userId: input.userId,
        environmentId: input.caller.environmentId,
        environmentPublicKey: input.caller.environmentPublicKey,
      });
      yield* requireAdmittedUser(input.userId);

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_OAUTH_LAUNCH_TTL));
      const stateId = yield* random.uuidV4();
      const launchToken = yield* generateRandomTokenBase64Url(32).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const launchTokenHash = yield* sha256Hex(launchToken).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      yield* db
        .insert(relaySlackOAuthStates)
        .values({
          stateId,
          launchTokenHash,
          stateHash: null,
          csrfNonceHash: null,
          ownerUserId: input.userId,
          environmentId: input.caller.environmentId,
          environmentPublicKey: input.caller.environmentPublicKey,
          clientAttemptId: input.clientAttemptId,
          returnSurface: input.returnSurface,
          launchConsumedAt: null,
          expiresAt,
          consumedAt: null,
          createdAt: nowIso,
        })
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      const authorizeUrl = `${normalizeRelayIssuer(config.relayIssuer)}/v1/slack/oauth/authorize?t=${encodeURIComponent(launchToken)}`;
      return { authorizeUrl, expiresAt };
    },
  );

  const inspectLaunchTicket: SlackOAuth["Service"]["inspectLaunchTicket"] = Effect.fn(
    "relay.slack.oauth.inspectLaunchTicket",
  )(function* (input) {
    yield* requireSlackConfig();
    const launchToken = input.launchToken.trim();
    if (launchToken.length === 0) {
      return yield* new SlackOAuthValidationError({ reason: "Missing launch ticket." });
    }
    const launchTokenHash = yield* sha256Hex(launchToken).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
    );
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* db
      .select({
        ownerUserId: relaySlackOAuthStates.ownerUserId,
        environmentId: relaySlackOAuthStates.environmentId,
        expiresAt: relaySlackOAuthStates.expiresAt,
        launchConsumedAt: relaySlackOAuthStates.launchConsumedAt,
        consumedAt: relaySlackOAuthStates.consumedAt,
      })
      .from(relaySlackOAuthStates)
      .where(eq(relaySlackOAuthStates.launchTokenHash, launchTokenHash))
      .limit(1)
      .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));
    const row = rows[0];
    if (
      !row ||
      row.launchConsumedAt !== null ||
      row.consumedAt !== null ||
      row.expiresAt <= nowIso
    ) {
      return yield* new SlackOAuthValidationError({
        reason: "Slack connect link expired or was already used. Start again from B3 Settings.",
      });
    }
    return {
      ownerUserId: row.ownerUserId,
      environmentId: row.environmentId,
    };
  });

  const authorize: SlackOAuth["Service"]["authorize"] = Effect.fn("relay.slack.oauth.authorize")(
    function* (input) {
      const slackConfig = yield* requireSlackConfig();
      const launchToken = input.launchToken.trim();
      if (launchToken.length === 0) {
        return yield* new SlackOAuthValidationError({ reason: "Missing launch ticket." });
      }
      const launchTokenHash = yield* sha256Hex(launchToken).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const state = yield* generateRandomTokenBase64Url(32).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const csrfNonce = yield* generateRandomTokenBase64Url(32).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const [stateHash, csrfNonceHash] = yield* Effect.all([
        sha256Hex(state),
        sha256Hex(csrfNonce),
      ]).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const stateExpiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_OAUTH_STATE_TTL));

      const consumed = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* db
              .select({
                stateId: relaySlackOAuthStates.stateId,
                expiresAt: relaySlackOAuthStates.expiresAt,
                launchConsumedAt: relaySlackOAuthStates.launchConsumedAt,
                consumedAt: relaySlackOAuthStates.consumedAt,
              })
              .from(relaySlackOAuthStates)
              .where(eq(relaySlackOAuthStates.launchTokenHash, launchTokenHash))
              .limit(1);
            const row = rows[0];
            if (
              !row ||
              row.launchConsumedAt !== null ||
              row.consumedAt !== null ||
              row.expiresAt <= nowIso
            ) {
              return false;
            }
            const updated = yield* db
              .update(relaySlackOAuthStates)
              .set({
                launchConsumedAt: nowIso,
                stateHash,
                csrfNonceHash,
                expiresAt: stateExpiresAt,
              })
              .where(
                and(
                  eq(relaySlackOAuthStates.stateId, row.stateId),
                  isNull(relaySlackOAuthStates.launchConsumedAt),
                  isNull(relaySlackOAuthStates.consumedAt),
                ),
              )
              .returning({ stateId: relaySlackOAuthStates.stateId });
            return updated.length === 1;
          }),
        )
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      if (!consumed) {
        return yield* new SlackOAuthValidationError({
          reason: "Slack connect link expired or was already used. Start again from B3 Settings.",
        });
      }

      const authorizeBase = slackConfig.oauthAuthorizeBaseUrl ?? DEFAULT_SLACK_OAUTH_AUTHORIZE_URL;
      const params = new URLSearchParams({
        client_id: slackConfig.clientId,
        scope: RELAY_SLACK_BOT_SCOPES.join(","),
        redirect_uri: redirectUri(),
        state,
      });
      return {
        redirectUrl: `${authorizeBase}?${params.toString()}`,
        csrfNonce,
      };
    },
  );

  const lookupSlackDisplayName = Effect.fn("relay.slack.oauth.lookupSlackDisplayName")(function* (
    apiBaseUrl: string,
    botToken: string,
    slackUserId: string,
  ): Effect.fn.Return<string | null> {
    const query = new URLSearchParams({ user: slackUserId }).toString();
    const request = HttpClientRequest.get(`${apiBaseUrl}/users.info?${query}`).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${botToken}`),
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    return yield* withoutRedirects(httpClient.execute(request)).pipe(
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300 ? response.json : Effect.succeed(null),
      ),
      Effect.flatMap((json) => decodeSlackUsersInfoResponse(json)),
      Effect.map((parsed) => {
        if (!parsed.ok || !parsed.user) return null;
        return (
          readNonEmptyString(parsed.user.profile?.display_name) ??
          readNonEmptyString(parsed.user.profile?.real_name) ??
          readNonEmptyString(parsed.user.real_name) ??
          readNonEmptyString(parsed.user.name)
        );
      }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(SLACK_USERS_INFO_TIMEOUT),
      Effect.orElseSucceed(() => null),
    );
  });

  const callback: SlackOAuth["Service"]["callback"] = Effect.fn("relay.slack.oauth.callback")(
    function* (input) {
      const slackConfig = yield* requireSlackConfig();
      const rawState = input.state?.trim() ?? "";
      const rawCsrfNonce = input.csrfNonce?.trim() ?? "";
      if (rawState.length === 0 || rawCsrfNonce.length === 0) {
        return yield* new SlackOAuthValidationError({
          reason: "Missing OAuth state or CSRF cookie. Please restart from B3 Settings.",
        });
      }

      const [stateHash, csrfNonceHash] = yield* Effect.all([
        sha256Hex(rawState),
        sha256Hex(rawCsrfNonce),
      ]).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);

      // Atomically verify double-submit CSRF hash + state hash and consume the state row.
      const stateRow = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* db
              .select()
              .from(relaySlackOAuthStates)
              .where(
                and(
                  eq(relaySlackOAuthStates.stateHash, stateHash),
                  eq(relaySlackOAuthStates.csrfNonceHash, csrfNonceHash),
                  isNull(relaySlackOAuthStates.consumedAt),
                ),
              )
              .limit(1);
            const row = rows[0];
            if (!row || row.expiresAt <= nowIso) {
              return null;
            }
            const updated = yield* db
              .update(relaySlackOAuthStates)
              .set({ consumedAt: nowIso })
              .where(
                and(
                  eq(relaySlackOAuthStates.stateId, row.stateId),
                  isNull(relaySlackOAuthStates.consumedAt),
                ),
              )
              .returning({ stateId: relaySlackOAuthStates.stateId });
            return updated.length === 1 ? row : null;
          }),
        )
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      if (stateRow === null) {
        return yield* new SlackOAuthValidationError({
          reason: "OAuth session expired or invalid CSRF token. Please restart from B3 Settings.",
        });
      }

      if (input.error && input.error.trim().length > 0) {
        return {
          outcome: "cancelled",
          returnSurface: stateRow.returnSurface,
        };
      }

      const code = input.code?.trim() ?? "";
      if (code.length === 0) {
        return yield* new SlackOAuthValidationError({
          reason: "Missing Slack authorization code.",
        });
      }

      yield* requireActiveManagedLink({
        userId: stateRow.ownerUserId,
        environmentId: stateRow.environmentId,
        environmentPublicKey: stateRow.environmentPublicKey,
      });
      yield* requireAdmittedUser(stateRow.ownerUserId);

      const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(
        /\/+$/u,
        "",
      );
      const formBody = new URLSearchParams({
        code,
        client_id: slackConfig.clientId,
        client_secret: Redacted.value(slackConfig.clientSecret),
        redirect_uri: redirectUri(),
      }).toString();

      const tokenRequest = HttpClientRequest.post(`${apiBaseUrl}/oauth.v2.access`).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bodyText(formBody, "application/x-www-form-urlencoded"),
      );
      const tokenJson = yield* withoutRedirects(httpClient.execute(tokenRequest)).pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? response.json.pipe(
                Effect.mapError(
                  // oxlint-disable-next-line t3code/require-error-cause -- strips raw HTTP body parse error so OAuth secrets never leak
                  () => new SlackOAuthUpstreamError({ reason: "invalid_oauth_json" }),
                ),
              )
            : Effect.fail(new SlackOAuthUpstreamError({ reason: `http_${response.status}` })),
        ),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(SLACK_OAUTH_EXCHANGE_TIMEOUT),
        Effect.mapError((cause) =>
          isSlackOAuthUpstreamError(cause)
            ? cause
            : new SlackOAuthUpstreamError({ reason: "oauth_exchange_failed" }),
        ),
      );

      const parsed = yield* decodeSlackOAuthAccessResponse(tokenJson).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- strips raw schema error so OAuth token payload never leaks
        Effect.mapError(() => new SlackOAuthUpstreamError({ reason: "invalid_oauth_response" })),
      );
      if (!parsed.ok) {
        return yield* new SlackOAuthUpstreamError({
          reason: parsed.error ?? "oauth_access_rejected",
        });
      }
      if (parsed.is_enterprise_install === true) {
        return yield* new SlackOAuthValidationError({
          reason: "Slack Enterprise Grid org-wide installs are not supported.",
        });
      }
      const appId = readNonEmptyString(parsed.app_id);
      if (appId !== slackConfig.appId) {
        return yield* new SlackOAuthValidationError({
          reason: "Slack app_id mismatch.",
        });
      }
      const botToken = readNonEmptyString(parsed.access_token);
      const teamId = readNonEmptyString(parsed.team?.id);
      const teamName = readNonEmptyString(parsed.team?.name) ?? teamId ?? "Slack Workspace";
      const botUserId = readNonEmptyString(parsed.bot_user_id);
      const slackUserId = readNonEmptyString(parsed.authed_user?.id);
      const rawScopes = readNonEmptyString(parsed.scope);
      if (!botToken || !teamId || !botUserId || !slackUserId) {
        return yield* new SlackOAuthUpstreamError({
          reason: "incomplete_oauth_identity",
        });
      }
      if (!botToken.startsWith("xoxb-")) {
        return yield* new SlackOAuthUpstreamError({
          reason: "invalid_bot_token",
        });
      }
      const validatedScopes = validateGrantedBotScopes(rawScopes);
      if (validatedScopes === null) {
        return yield* new SlackOAuthUpstreamError({
          reason: "invalid_oauth_scopes",
        });
      }
      const scopes = validatedScopes.join(",");
      const { capabilities, needsScopeUpgrade } = deriveSlackCapabilities(validatedScopes);

      const encrypted = yield* encryptBotToken({
        key: slackConfig.tokenEncryptionKey,
        plaintext: botToken,
        teamId,
        appId,
      }).pipe(
        Effect.provideService(WebCrypto.WebCrypto, webCrypto),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const newInstallationId = yield* random.uuidV4();
      const persisted = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            // Guard against disconnect or unlink racing while oauth.v2.access was in flight.
            const activeState = yield* db
              .select({ stateId: relaySlackOAuthStates.stateId })
              .from(relaySlackOAuthStates)
              .where(eq(relaySlackOAuthStates.stateId, stateRow.stateId))
              .for("update");
            if (activeState.length === 0) {
              return { cancelled: true as const };
            }

            // Check existing active installation for (team_id, slack_user_id) before mutating state.
            const existingForUser = yield* db
              .select({
                installationId: relaySlackInstallations.installationId,
                ownerUserId: relaySlackInstallations.ownerUserId,
                environmentId: relaySlackInstallations.environmentId,
                environmentPublicKey: relaySlackInstallations.environmentPublicKey,
              })
              .from(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.teamId, teamId),
                  eq(relaySlackInstallations.slackUserId, slackUserId),
                  eq(relaySlackInstallations.status, "active"),
                ),
              );

            if (existingForUser.some((prior) => prior.ownerUserId !== stateRow.ownerUserId)) {
              return yield* new SlackOAuthConflictError({
                reason:
                  "This Slack account is already connected to another B3 account. Disconnect it there first.",
              });
            }

            // Lock existing environment row's old workspace (in sorted teamId order) before upserting
            // so concurrent workspace-switches or orphan cleanups cannot deadlock or cascade-delete.
            const existingForEnv = yield* db
              .select({
                installationId: relaySlackInstallations.installationId,
                teamId: relaySlackInstallations.teamId,
                slackUserId: relaySlackInstallations.slackUserId,
              })
              .from(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.environmentId, stateRow.environmentId),
                  eq(relaySlackInstallations.environmentPublicKey, stateRow.environmentPublicKey),
                ),
              )
              .limit(1);
            const currentEnvRow = existingForEnv[0];
            const teamsToLock =
              currentEnvRow && currentEnvRow.teamId !== teamId
                ? [currentEnvRow.teamId, teamId].toSorted()
                : [teamId];
            for (const lockTeamId of teamsToLock) {
              yield* db.execute(
                sql`SELECT team_id FROM relay_slack_workspaces WHERE team_id = ${lockTeamId} FOR UPDATE`,
              );
            }

            yield* db
              .insert(relaySlackWorkspaces)
              .values({
                teamId,
                teamName,
                appId,
                botUserId,
                botTokenCiphertext: encrypted.ciphertextBase64,
                botTokenIv: encrypted.ivBase64,
                tokenKeyVersion: encrypted.keyVersion,
                scopes,
                status: "active",
                installedAt: nowIso,
                revokedAt: null,
                updatedAt: nowIso,
              })
              .onConflictDoUpdate({
                target: relaySlackWorkspaces.teamId,
                set: {
                  teamName,
                  appId,
                  botUserId,
                  botTokenCiphertext: encrypted.ciphertextBase64,
                  botTokenIv: encrypted.ivBase64,
                  tokenKeyVersion: encrypted.keyVersion,
                  scopes,
                  status: "active",
                  revokedAt: null,
                  updatedAt: nowIso,
                },
              });

            // Re-check after workspace lock in case a teammate committed concurrently for the same Slack user.
            // Select both active and reauth_required rows so same-owner unlink-first re-links transfer
            // unexpired thread routes/grants while cross-owner conflict checks remain strictly on active rows.
            const lockedExistingForUser = yield* db
              .select({
                installationId: relaySlackInstallations.installationId,
                ownerUserId: relaySlackInstallations.ownerUserId,
                environmentId: relaySlackInstallations.environmentId,
                environmentPublicKey: relaySlackInstallations.environmentPublicKey,
                status: relaySlackInstallations.status,
              })
              .from(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.teamId, teamId),
                  eq(relaySlackInstallations.slackUserId, slackUserId),
                ),
              );
            if (
              lockedExistingForUser.some(
                (prior) => prior.status === "active" && prior.ownerUserId !== stateRow.ownerUserId,
              )
            ) {
              return yield* new SlackOAuthConflictError({
                reason:
                  "This Slack account is already connected to another B3 account. Disconnect it there first.",
              });
            }

            const superseded: Array<{
              readonly installationId: string;
              readonly ownerUserId: string;
              readonly environmentId: string;
              readonly environmentPublicKey: string;
              readonly wasActive: boolean;
            }> = [];
            for (const prior of lockedExistingForUser) {
              if (prior.ownerUserId !== stateRow.ownerUserId) {
                continue;
              }
              if (
                prior.environmentId === stateRow.environmentId &&
                prior.environmentPublicKey === stateRow.environmentPublicKey
              ) {
                continue;
              }
              // Deactivate active predecessors before inserting/activating the successor row so the partial
              // active-team-user unique index is free while FK-cascaded thread routes/grants stay alive for re-parenting.
              if (prior.status === "active") {
                yield* db
                  .update(relaySlackInstallations)
                  .set({ status: "reauth_required", updatedAt: nowIso })
                  .where(eq(relaySlackInstallations.installationId, prior.installationId));
              }
              superseded.push({
                installationId: prior.installationId,
                ownerUserId: prior.ownerUserId,
                environmentId: prior.environmentId,
                environmentPublicKey: prior.environmentPublicKey,
                wasActive: prior.status === "active",
              });
            }

            let installationId: string;
            if (currentEnvRow) {
              installationId = currentEnvRow.installationId;
              const identityChanged =
                currentEnvRow.teamId !== teamId || currentEnvRow.slackUserId !== slackUserId;
              if (identityChanged) {
                yield* db
                  .delete(relaySlackThreadRoutes)
                  .where(eq(relaySlackThreadRoutes.installationId, installationId));
                yield* db
                  .delete(relaySlackThreadGrants)
                  .where(eq(relaySlackThreadGrants.installationId, installationId));
                yield* db
                  .delete(relaySlackChannelRoutes)
                  .where(eq(relaySlackChannelRoutes.installationId, installationId));
                yield* db
                  .delete(relaySlackAliasRoutes)
                  .where(eq(relaySlackAliasRoutes.installationId, installationId));
              }
              yield* db
                .update(relaySlackInstallations)
                .set({
                  teamId,
                  slackUserId,
                  ownerUserId: stateRow.ownerUserId,
                  status: "active",
                  completedAttemptId: stateRow.clientAttemptId,
                  ...(identityChanged
                    ? {
                        dmChannelId: null,
                        homeChannelsJson: [],
                        hasEnabledHubs: null,
                        lastOfflineNoticeAt: null,
                      }
                    : {}),
                  updatedAt: nowIso,
                })
                .where(eq(relaySlackInstallations.installationId, installationId));
              // Clean up old workspace if this env switched workspaces and left it orphaned.
              if (currentEnvRow.teamId !== teamId) {
                yield* deleteOrphanSlackWorkspace(db, currentEnvRow.teamId);
              }
            } else {
              installationId = newInstallationId;
              yield* db.insert(relaySlackInstallations).values({
                installationId,
                teamId,
                slackUserId,
                ownerUserId: stateRow.ownerUserId,
                environmentId: stateRow.environmentId,
                environmentPublicKey: stateRow.environmentPublicKey,
                status: "active",
                dmChannelId: null,
                homeChannelsJson: [],
                hasEnabledHubs: null,
                completedAttemptId: stateRow.clientAttemptId,
                lastOfflineNoticeAt: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }

            // Re-parent Relay-authoritative unexpired thread routes and grants from same-owner
            // superseded installations (preserving existing TTL/timestamps) before deleting them.
            if (superseded.length > 0) {
              const supersededIds = superseded.map((prior) => prior.installationId);
              yield* db
                .update(relaySlackThreadRoutes)
                .set({
                  installationId,
                  environmentId: stateRow.environmentId,
                })
                .where(
                  and(
                    eq(relaySlackThreadRoutes.teamId, teamId),
                    inArray(relaySlackThreadRoutes.installationId, supersededIds),
                    gt(relaySlackThreadRoutes.expiresAt, nowIso),
                  ),
                );
              const unexpiredGrants = yield* db
                .select({
                  teamId: relaySlackThreadGrants.teamId,
                  channelId: relaySlackThreadGrants.channelId,
                  threadTs: relaySlackThreadGrants.threadTs,
                  authorizedMessageTsJson: relaySlackThreadGrants.authorizedMessageTsJson,
                  lastInboundAt: relaySlackThreadGrants.lastInboundAt,
                  expiresAt: relaySlackThreadGrants.expiresAt,
                })
                .from(relaySlackThreadGrants)
                .where(
                  and(
                    eq(relaySlackThreadGrants.teamId, teamId),
                    inArray(relaySlackThreadGrants.installationId, supersededIds),
                    gt(relaySlackThreadGrants.expiresAt, nowIso),
                  ),
                );
              for (const grant of unexpiredGrants) {
                yield* db
                  .insert(relaySlackThreadGrants)
                  .values({
                    teamId: grant.teamId,
                    channelId: grant.channelId,
                    threadTs: grant.threadTs,
                    installationId,
                    authorizedMessageTsJson: grant.authorizedMessageTsJson,
                    lastInboundAt: grant.lastInboundAt,
                    expiresAt: grant.expiresAt,
                  })
                  .onConflictDoNothing({
                    target: [
                      relaySlackThreadGrants.teamId,
                      relaySlackThreadGrants.channelId,
                      relaySlackThreadGrants.threadTs,
                      relaySlackThreadGrants.installationId,
                    ],
                  });
              }
              for (const prior of superseded) {
                yield* db
                  .delete(relaySlackInstallations)
                  .where(eq(relaySlackInstallations.installationId, prior.installationId));
                yield* consumePendingOAuthStatesForEnv(
                  {
                    environmentId: prior.environmentId,
                    environmentPublicKey: prior.environmentPublicKey,
                  },
                  nowIso,
                );
              }
            }

            // Finalize this attempt and invalidate any other pending OAuth attempts for this environment.
            yield* db
              .delete(relaySlackOAuthStates)
              .where(eq(relaySlackOAuthStates.stateId, stateRow.stateId));
            yield* consumePendingOAuthStatesForEnv(
              {
                environmentId: stateRow.environmentId,
                environmentPublicKey: stateRow.environmentPublicKey,
              },
              nowIso,
            );

            return { cancelled: false as const, installationId, superseded };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isSlackOAuthConflictError(cause) ? cause : new SlackOAuthPersistenceError({ cause }),
          ),
        );

      if (persisted.cancelled) {
        return {
          outcome: "cancelled",
          returnSurface: stateRow.returnSurface,
        };
      }

      const displayName = yield* lookupSlackDisplayName(apiBaseUrl, botToken, slackUserId);

      // Enqueue signed oauth_completed asynchronously so the HTTP callback never blocks on a slow tunnel.
      const completedDeliveryId = yield* random.uuidV4();
      const completedJob: SlackDeliveryJob = {
        deliveryId: completedDeliveryId,
        ownerUserId: stateRow.ownerUserId,
        environmentId: stateRow.environmentId,
        environmentPublicKey: stateRow.environmentPublicKey,
        envelope: {
          kind: "oauth_completed",
          deliveryId: completedDeliveryId,
          clientAttemptId: stateRow.clientAttemptId,
          installationId: persisted.installationId,
          teamId,
          teamName,
          appId,
          botUserId,
          slackUserId,
          slackUserDisplayName: displayName,
          installedAt: nowIso,
          grantedScopes: validatedScopes,
          capabilities,
          needsScopeUpgrade,
        },
      };
      yield* queueSender.send(completedJob).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to enqueue Slack oauth_completed event", {
            installationId: persisted.installationId,
            cause,
          }),
        ),
      );

      // Notify any active superseded environment (best-effort via queue).
      for (const prior of persisted.superseded) {
        if (!prior.wasActive) continue;
        const supersededDeliveryId = yield* random.uuidV4();
        yield* queueSender
          .send({
            deliveryId: supersededDeliveryId,
            ownerUserId: prior.ownerUserId,
            environmentId: prior.environmentId,
            environmentPublicKey: prior.environmentPublicKey,
            envelope: {
              kind: "superseded",
              deliveryId: supersededDeliveryId,
              teamId,
              installationId: prior.installationId,
              supersededByEnvironmentId: EnvironmentId.make(stateRow.environmentId),
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to enqueue Slack superseded notification", {
                installationId: prior.installationId,
                cause,
              }),
            ),
          );
      }

      return {
        outcome: "connected",
        teamId,
        teamName,
        returnSurface: stateRow.returnSurface,
      };
    },
  );

  const getStatus: SlackOAuth["Service"]["getStatus"] = Effect.fn("relay.slack.oauth.getStatus")(
    function* ({ caller }) {
      const rows = yield* db
        .select({
          installationId: relaySlackInstallations.installationId,
          teamId: relaySlackInstallations.teamId,
          slackUserId: relaySlackInstallations.slackUserId,
          ownerUserId: relaySlackInstallations.ownerUserId,
          status: relaySlackInstallations.status,
          dmChannelId: relaySlackInstallations.dmChannelId,
          homeChannelsJson: relaySlackInstallations.homeChannelsJson,
          hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
          completedAttemptId: relaySlackInstallations.completedAttemptId,
          updatedAt: relaySlackInstallations.updatedAt,
          teamName: relaySlackWorkspaces.teamName,
          appId: relaySlackWorkspaces.appId,
          botUserId: relaySlackWorkspaces.botUserId,
          workspaceScopes: relaySlackWorkspaces.scopes,
          workspaceStatus: relaySlackWorkspaces.status,
        })
        .from(relaySlackInstallations)
        .innerJoin(
          relaySlackWorkspaces,
          eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
        )
        .where(
          and(
            eq(relaySlackInstallations.environmentId, caller.environmentId),
            eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
          ),
        )
        .limit(1);

      const row = rows[0];
      if (!row) {
        return { connected: false, installation: null };
      }
      const ownerLinked = yield* hasActiveOwnerLink({
        ownerUserId: row.ownerUserId,
        environmentId: caller.environmentId,
        environmentPublicKey: caller.environmentPublicKey,
      });
      if (!ownerLinked) {
        return { connected: false, installation: null };
      }
      const [channelRouteRows, aliasRouteRows] = yield* Effect.all([
        db
          .select({ channelId: relaySlackChannelRoutes.channelId })
          .from(relaySlackChannelRoutes)
          .where(eq(relaySlackChannelRoutes.installationId, row.installationId)),
        db
          .select({
            aliasKey: relaySlackAliasRoutes.aliasKey,
            projectId: relaySlackAliasRoutes.projectId,
          })
          .from(relaySlackAliasRoutes)
          .where(
            and(
              eq(relaySlackAliasRoutes.installationId, row.installationId),
              eq(relaySlackAliasRoutes.aliasType, "subteam"),
            ),
          ),
      ]);
      const grantedScopes = parseGrantedSlackScopes(row.workspaceScopes);
      const { capabilities, needsScopeUpgrade } = deriveSlackCapabilities(grantedScopes);
      const effectiveStatus =
        row.status === "active" && row.workspaceStatus === "active"
          ? ("active" as const)
          : ("reauth_required" as const);
      return {
        connected: effectiveStatus === "active",
        installation: {
          installationId: row.installationId,
          teamId: row.teamId,
          teamName: row.teamName,
          appId: row.appId,
          botUserId: row.botUserId,
          slackUserId: row.slackUserId,
          status: effectiveStatus,
          dmChannelId: row.dmChannelId,
          homeChannelIds: row.homeChannelsJson,
          completedAttemptId: row.completedAttemptId,
          updatedAt: row.updatedAt,
          grantedScopes,
          capabilities,
          needsScopeUpgrade,
          ...(row.hasEnabledHubs !== null ? { hasEnabledHubs: row.hasEnabledHubs } : {}),
          sharedChannelIds: channelRouteRows.map((entry) => entry.channelId),
          subteamAliases: aliasRouteRows.map((entry) => ({
            subteamId: entry.aliasKey,
            ...(entry.projectId !== null ? { projectId: ProjectId.make(entry.projectId) } : {}),
          })),
        },
      };
    },
    Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
  );

  const disconnect: SlackOAuth["Service"]["disconnect"] = Effect.fn("relay.slack.oauth.disconnect")(
    function* ({ caller }) {
      yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            // Delete all OAuth states (including consumed in-flight attempts) first so any concurrent
            // callback serializes on the state row lock before installation lookup/cleanup.
            yield* db
              .delete(relaySlackOAuthStates)
              .where(
                and(
                  eq(relaySlackOAuthStates.environmentId, caller.environmentId),
                  eq(relaySlackOAuthStates.environmentPublicKey, caller.environmentPublicKey),
                ),
              );

            const existing = yield* db
              .select({
                installationId: relaySlackInstallations.installationId,
                ownerUserId: relaySlackInstallations.ownerUserId,
                teamId: relaySlackInstallations.teamId,
              })
              .from(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.environmentId, caller.environmentId),
                  eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
                ),
              )
              .limit(1);

            const row = existing[0];
            if (row) {
              const ownerLinked = yield* hasActiveOwnerLink({
                ownerUserId: row.ownerUserId,
                environmentId: caller.environmentId,
                environmentPublicKey: caller.environmentPublicKey,
              });
              if (!ownerLinked) {
                return yield* new SlackOAuthUnauthorizedError({
                  reason: "Environment does not have an active link for the Slack owner.",
                });
              }
              yield* db
                .delete(relaySlackInstallations)
                .where(eq(relaySlackInstallations.installationId, row.installationId));
              yield* deleteOrphanSlackWorkspace(db, row.teamId);
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isSlackOAuthUnauthorizedError(cause)
              ? cause
              : new SlackOAuthPersistenceError({ cause }),
          ),
        );
      return { ok: true };
    },
  );

  const validateChannelIdList = (
    rawChannelIds: ReadonlyArray<string>,
    maxCount: number,
    label: string,
  ): Effect.Effect<ReadonlyArray<string>, SlackOAuthValidationError> =>
    Effect.suspend(() => {
      if (rawChannelIds.length > maxCount) {
        return Effect.fail(
          new SlackOAuthValidationError({
            reason: `At most ${maxCount} ${label} are allowed.`,
          }),
        );
      }
      const deduped: Array<string> = [];
      const seen = new Set<string>();
      for (const rawId of rawChannelIds) {
        const id = rawId.trim();
        if (id.startsWith("D")) {
          return Effect.fail(
            new SlackOAuthValidationError({
              reason: "DM channel IDs (D...) cannot be registered as home channels.",
            }),
          );
        }
        if (!SLACK_HOME_CHANNEL_ID_PATTERN.test(id)) {
          return Effect.fail(
            new SlackOAuthValidationError({
              reason: `Invalid Slack channel ID: ${id}`,
            }),
          );
        }
        if (!seen.has(id)) {
          seen.add(id);
          deduped.push(id);
        }
      }
      return Effect.succeed(deduped);
    });

  const fetchVerifiedConversationsForUser = Effect.fn(
    "relay.slack.oauth.fetchVerifiedConversationsForUser",
  )(function* (input: {
    readonly apiBaseUrl: string;
    readonly botToken: string;
    readonly types: string;
    readonly slackUserId?: string;
  }): Effect.fn.Return<
    Map<string, { readonly isPrivate: boolean; readonly isExtShared: boolean }>
  > {
    const found = new Map<string, { readonly isPrivate: boolean; readonly isExtShared: boolean }>();
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const params = new URLSearchParams({
        types: input.types,
        exclude_archived: "true",
        limit: "200",
      });
      if (input.slackUserId !== undefined) {
        params.set("user", input.slackUserId);
      }
      if (cursor !== undefined) {
        params.set("cursor", cursor);
      }
      const request = HttpClientRequest.get(
        `${input.apiBaseUrl}/users.conversations?${params.toString()}`,
      ).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${input.botToken}`),
        HttpClientRequest.setHeader("accept", "application/json"),
      );
      const pageJson = yield* withoutRedirects(httpClient.execute(request)).pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300 ? response.json : Effect.succeed(null),
        ),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(SLACK_CONVERSATIONS_VERIFY_TIMEOUT),
        Effect.orElseSucceed(() => null),
      );
      if (
        pageJson === null ||
        typeof pageJson !== "object" ||
        Array.isArray(pageJson) ||
        (pageJson as Record<string, unknown>).ok !== true
      ) {
        return new Map();
      }
      const channels = (pageJson as Record<string, unknown>).channels;
      if (Array.isArray(channels)) {
        for (const entry of channels) {
          if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          const id = typeof rec.id === "string" ? rec.id.trim() : "";
          if (id.length === 0 || rec.is_archived === true) continue;
          found.set(id, {
            isPrivate: rec.is_private === true || id.startsWith("G"),
            isExtShared: rec.is_ext_shared === true,
          });
        }
      }
      const meta = (pageJson as Record<string, unknown>).response_metadata;
      const nextCursor =
        meta !== null &&
        typeof meta === "object" &&
        !Array.isArray(meta) &&
        typeof (meta as Record<string, unknown>).next_cursor === "string"
          ? ((meta as Record<string, unknown>).next_cursor as string).trim()
          : "";
      if (nextCursor.length === 0) break;
      cursor = nextCursor;
    }
    return found;
  });

  const verifyInstallationChannels = Effect.fn("relay.slack.oauth.verifyInstallationChannels")(
    function* (input: {
      readonly installationId: string;
      readonly teamId: string;
      readonly slackUserId: string;
      readonly existingHomeChannelIds: ReadonlyArray<string>;
      readonly workspaceAppId: string;
      readonly workspaceScopes: string;
      readonly botTokenCiphertext: string | null;
      readonly botTokenIv: string | null;
      readonly channelIds: ReadonlyArray<string>;
      readonly allowConversationsFallback: boolean;
    }): Effect.fn.Return<void, SlackOAuthForbiddenError | SlackOAuthPersistenceError> {
      if (input.channelIds.length === 0) return;

      const verifiedSet = new Set<string>();
      if (!input.allowConversationsFallback) {
        const [observedThreadRows, ownedChannelRouteRows] = yield* Effect.all([
          db
            .select({ channelId: relaySlackThreadRoutes.channelId })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.installationId, input.installationId),
                eq(relaySlackThreadRoutes.teamId, input.teamId),
                inArray(relaySlackThreadRoutes.channelId, [...input.channelIds]),
              ),
            ),
          db
            .select({ channelId: relaySlackChannelRoutes.channelId })
            .from(relaySlackChannelRoutes)
            .where(
              and(
                eq(relaySlackChannelRoutes.installationId, input.installationId),
                eq(relaySlackChannelRoutes.teamId, input.teamId),
                inArray(relaySlackChannelRoutes.channelId, [...input.channelIds]),
              ),
            ),
        ]).pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

        for (const id of input.existingHomeChannelIds) verifiedSet.add(id);
        for (const row of observedThreadRows) verifiedSet.add(row.channelId);
        for (const row of ownedChannelRouteRows) verifiedSet.add(row.channelId);
      }

      let unverified = input.channelIds.filter((channelId) => !verifiedSet.has(channelId));
      if (unverified.length === 0) return;

      if (
        input.allowConversationsFallback &&
        config.slack !== undefined &&
        input.botTokenCiphertext !== null &&
        input.botTokenIv !== null
      ) {
        const grantedScopeSet = new Set(parseGrantedSlackScopes(input.workspaceScopes));
        const types = [
          ...(grantedScopeSet.has("channels:read") ? ["public_channel"] : []),
          ...(grantedScopeSet.has("groups:read") ? ["private_channel"] : []),
        ];
        if (types.length > 0) {
          const decrypted = yield* decryptBotToken({
            key: config.slack.tokenEncryptionKey,
            ciphertextBase64: input.botTokenCiphertext,
            ivBase64: input.botTokenIv,
            teamId: input.teamId,
            appId: input.workspaceAppId,
          }).pipe(Effect.provideService(WebCrypto.WebCrypto, webCrypto), Effect.result);
          if (Result.isSuccess(decrypted)) {
            const apiBaseUrl = (config.slack.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(
              /\/+$/u,
              "",
            );
            const botChannels = yield* fetchVerifiedConversationsForUser({
              apiBaseUrl,
              botToken: decrypted.success,
              types: types.join(","),
            });
            const needsPrivateCheck = unverified.some((channelId) => {
              const meta = botChannels.get(channelId);
              return (
                meta !== undefined &&
                !meta.isExtShared &&
                (meta.isPrivate || channelId.startsWith("G"))
              );
            });
            const userPrivateChannels =
              needsPrivateCheck && grantedScopeSet.has("groups:read")
                ? yield* fetchVerifiedConversationsForUser({
                    apiBaseUrl,
                    botToken: decrypted.success,
                    types: "private_channel",
                    slackUserId: input.slackUserId,
                  })
                : new Map();
            for (const channelId of unverified) {
              const meta = botChannels.get(channelId);
              if (meta === undefined || meta.isExtShared) continue;
              const isPrivate = meta.isPrivate || channelId.startsWith("G");
              if (
                !isPrivate ||
                (grantedScopeSet.has("groups:read") && userPrivateChannels.has(channelId))
              ) {
                verifiedSet.add(channelId);
              }
            }
            unverified = input.channelIds.filter((channelId) => !verifiedSet.has(channelId));
          }
        }
      }

      if (unverified.length > 0) {
        return yield* new SlackOAuthForbiddenError({
          reason:
            "Home channels must first receive a routed Slack event for this installation before registration.",
        });
      }
    },
  );

  const syncHomeChannels: SlackOAuth["Service"]["syncHomeChannels"] = Effect.fn(
    "relay.slack.oauth.syncHomeChannels",
  )(function* ({ caller, channelIds }) {
    const deduped = yield* validateChannelIdList(
      channelIds,
      MAX_RELAY_SLACK_HOME_CHANNELS,
      "home channels",
    );

    const rows = yield* db
      .select({
        installationId: relaySlackInstallations.installationId,
        teamId: relaySlackInstallations.teamId,
        slackUserId: relaySlackInstallations.slackUserId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        status: relaySlackInstallations.status,
        homeChannelsJson: relaySlackInstallations.homeChannelsJson,
        appId: relaySlackWorkspaces.appId,
        workspaceScopes: relaySlackWorkspaces.scopes,
        workspaceStatus: relaySlackWorkspaces.status,
        botTokenCiphertext: relaySlackWorkspaces.botTokenCiphertext,
        botTokenIv: relaySlackWorkspaces.botTokenIv,
      })
      .from(relaySlackInstallations)
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackInstallations.environmentId, caller.environmentId),
          eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

    const installation = rows[0];
    if (!installation) {
      return yield* new SlackOAuthNotFoundError({});
    }
    const ownerLinked = yield* hasActiveOwnerLink({
      ownerUserId: installation.ownerUserId,
      environmentId: caller.environmentId,
      environmentPublicKey: caller.environmentPublicKey,
    }).pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));
    if (!ownerLinked) {
      return yield* new SlackOAuthReauthRequiredError({ reason: "relay_unlinked" });
    }
    if (installation.status !== "active" || installation.workspaceStatus !== "active") {
      return yield* new SlackOAuthReauthRequiredError({ reason: "installation_reauth_required" });
    }

    yield* verifyInstallationChannels({
      installationId: installation.installationId,
      teamId: installation.teamId,
      slackUserId: installation.slackUserId,
      existingHomeChannelIds: installation.homeChannelsJson,
      workspaceAppId: installation.appId,
      workspaceScopes: installation.workspaceScopes,
      botTokenCiphertext: installation.botTokenCiphertext,
      botTokenIv: installation.botTokenIv,
      channelIds: deduped,
      allowConversationsFallback: false,
    });

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          const lockedWorkspaces = yield* db
            .select({ status: relaySlackWorkspaces.status })
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, installation.teamId))
            .for("update");
          if (lockedWorkspaces[0]?.status !== "active") {
            return yield* new SlackOAuthReauthRequiredError({
              reason: "installation_reauth_required",
            });
          }

          const stillLinked = yield* hasActiveOwnerLink({
            ownerUserId: installation.ownerUserId,
            environmentId: caller.environmentId,
            environmentPublicKey: caller.environmentPublicKey,
          });
          if (!stillLinked) {
            return yield* new SlackOAuthReauthRequiredError({ reason: "relay_unlinked" });
          }

          const updated = yield* db
            .update(relaySlackInstallations)
            .set({
              homeChannelsJson: deduped,
              hasEnabledHubs: deduped.length > 0 ? true : null,
              updatedAt: nowIso,
            })
            .where(
              and(
                eq(relaySlackInstallations.installationId, installation.installationId),
                eq(relaySlackInstallations.teamId, installation.teamId),
                eq(relaySlackInstallations.slackUserId, installation.slackUserId),
                eq(relaySlackInstallations.ownerUserId, installation.ownerUserId),
                eq(relaySlackInstallations.environmentId, caller.environmentId),
                eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
                eq(relaySlackInstallations.status, "active"),
              ),
            )
            .returning({ installationId: relaySlackInstallations.installationId });
          if (updated.length === 0) {
            return yield* new SlackOAuthReauthRequiredError({
              reason: "installation_reauth_required",
            });
          }
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isSlackOAuthReauthRequiredError(cause)
            ? cause
            : new SlackOAuthPersistenceError({ cause }),
        ),
      );

    return { ok: true, channelIds: deduped };
  });

  const syncRouting: SlackOAuth["Service"]["syncRouting"] = Effect.fn(
    "relay.slack.oauth.syncRouting",
  )(function* ({ caller, hasEnabledHubs, homeChannelIds, sharedChannelIds, subteamAliases }) {
    const dedupedHome = yield* validateChannelIdList(
      homeChannelIds,
      MAX_RELAY_SLACK_HOME_CHANNELS,
      "home channels",
    );
    const dedupedShared = yield* validateChannelIdList(
      sharedChannelIds,
      MAX_RELAY_SLACK_SHARED_CHANNELS,
      "shared channels",
    );

    if (subteamAliases.length > MAX_RELAY_SLACK_SUBTEAM_ALIASES) {
      return yield* new SlackOAuthValidationError({
        reason: `At most ${MAX_RELAY_SLACK_SUBTEAM_ALIASES} subteam aliases are allowed.`,
      });
    }
    const dedupedAliases: Array<RelaySlackSubteamAlias> = [];
    const seenSubteams = new Set<string>();
    for (const alias of subteamAliases) {
      const subteamId = alias.subteamId.trim();
      if (!SLACK_SUBTEAM_ID_PATTERN.test(subteamId)) {
        return yield* new SlackOAuthValidationError({
          reason: `Invalid Slack user group ID: ${subteamId}`,
        });
      }
      if (!seenSubteams.has(subteamId)) {
        seenSubteams.add(subteamId);
        dedupedAliases.push({
          subteamId,
          ...(alias.projectId !== undefined ? { projectId: alias.projectId } : {}),
        });
      }
    }

    const rows = yield* db
      .select({
        installationId: relaySlackInstallations.installationId,
        teamId: relaySlackInstallations.teamId,
        slackUserId: relaySlackInstallations.slackUserId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        status: relaySlackInstallations.status,
        homeChannelsJson: relaySlackInstallations.homeChannelsJson,
        appId: relaySlackWorkspaces.appId,
        workspaceScopes: relaySlackWorkspaces.scopes,
        workspaceStatus: relaySlackWorkspaces.status,
        botTokenCiphertext: relaySlackWorkspaces.botTokenCiphertext,
        botTokenIv: relaySlackWorkspaces.botTokenIv,
      })
      .from(relaySlackInstallations)
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackInstallations.environmentId, caller.environmentId),
          eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

    const installation = rows[0];
    if (!installation) {
      return yield* new SlackOAuthNotFoundError({});
    }
    const ownerLinked = yield* hasActiveOwnerLink({
      ownerUserId: installation.ownerUserId,
      environmentId: caller.environmentId,
      environmentPublicKey: caller.environmentPublicKey,
    }).pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));
    if (!ownerLinked) {
      return yield* new SlackOAuthReauthRequiredError({ reason: "relay_unlinked" });
    }
    if (installation.status !== "active" || installation.workspaceStatus !== "active") {
      return yield* new SlackOAuthReauthRequiredError({ reason: "installation_reauth_required" });
    }

    const effectiveShared = hasEnabledHubs ? dedupedShared : [];
    const effectiveAliases = hasEnabledHubs ? dedupedAliases : [];
    const allRequestedChannels = [...new Set([...dedupedHome, ...effectiveShared])];
    yield* verifyInstallationChannels({
      installationId: installation.installationId,
      teamId: installation.teamId,
      slackUserId: installation.slackUserId,
      existingHomeChannelIds: installation.homeChannelsJson,
      workspaceAppId: installation.appId,
      workspaceScopes: installation.workspaceScopes,
      botTokenCiphertext: installation.botTokenCiphertext,
      botTokenIv: installation.botTokenIv,
      channelIds: allRequestedChannels,
      allowConversationsFallback: true,
    });

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const { appliedShared, appliedAliases, conflicts } = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          const lockedWorkspaces = yield* db
            .select({ status: relaySlackWorkspaces.status })
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, installation.teamId))
            .for("update");
          if (lockedWorkspaces[0]?.status !== "active") {
            return yield* new SlackOAuthReauthRequiredError({
              reason: "installation_reauth_required",
            });
          }

          const stillLinked = yield* hasActiveOwnerLink({
            ownerUserId: installation.ownerUserId,
            environmentId: caller.environmentId,
            environmentPublicKey: caller.environmentPublicKey,
          });
          if (!stillLinked) {
            return yield* new SlackOAuthReauthRequiredError({ reason: "relay_unlinked" });
          }

          const updated = yield* db
            .update(relaySlackInstallations)
            .set({
              hasEnabledHubs,
              homeChannelsJson: [...dedupedHome],
              updatedAt: nowIso,
            })
            .where(
              and(
                eq(relaySlackInstallations.installationId, installation.installationId),
                eq(relaySlackInstallations.teamId, installation.teamId),
                eq(relaySlackInstallations.slackUserId, installation.slackUserId),
                eq(relaySlackInstallations.ownerUserId, installation.ownerUserId),
                eq(relaySlackInstallations.environmentId, caller.environmentId),
                eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
                eq(relaySlackInstallations.status, "active"),
              ),
            )
            .returning({ installationId: relaySlackInstallations.installationId });
          if (updated.length === 0) {
            return yield* new SlackOAuthReauthRequiredError({
              reason: "installation_reauth_required",
            });
          }

          const nextConflicts: Array<RelaySlackRoutingConflict> = [];
          const nextShared: Array<string> = [];
          const nextAliases: Array<RelaySlackSubteamAlias> = [];

          // Remove stale shared channel claims owned by this installation (or all when hasEnabledHubs is false).
          if (effectiveShared.length === 0) {
            yield* db
              .delete(relaySlackChannelRoutes)
              .where(eq(relaySlackChannelRoutes.installationId, installation.installationId));
          } else {
            yield* db
              .delete(relaySlackChannelRoutes)
              .where(
                and(
                  eq(relaySlackChannelRoutes.installationId, installation.installationId),
                  notInArray(relaySlackChannelRoutes.channelId, [...effectiveShared]),
                ),
              );
            const existingChannelClaims = yield* db
              .select({
                channelId: relaySlackChannelRoutes.channelId,
                installationId: relaySlackChannelRoutes.installationId,
                ownerStatus: relaySlackInstallations.status,
              })
              .from(relaySlackChannelRoutes)
              .innerJoin(
                relaySlackInstallations,
                eq(relaySlackChannelRoutes.installationId, relaySlackInstallations.installationId),
              )
              .where(
                and(
                  eq(relaySlackChannelRoutes.teamId, installation.teamId),
                  inArray(relaySlackChannelRoutes.channelId, [...effectiveShared]),
                ),
              );
            const claimOwnerByChannel = new Map(
              existingChannelClaims.map((row) => [row.channelId, row]),
            );
            for (const channelId of effectiveShared) {
              const existingOwner = claimOwnerByChannel.get(channelId);
              if (
                existingOwner !== undefined &&
                existingOwner.installationId !== installation.installationId
              ) {
                if (existingOwner.ownerStatus === "active") {
                  nextConflicts.push({
                    kind: "shared_channel",
                    key: channelId,
                    reason:
                      "Channel is already claimed as a shared Hub channel by another installation.",
                  });
                  continue;
                }
                yield* db
                  .delete(relaySlackChannelRoutes)
                  .where(
                    and(
                      eq(relaySlackChannelRoutes.teamId, installation.teamId),
                      eq(relaySlackChannelRoutes.channelId, channelId),
                      eq(relaySlackChannelRoutes.installationId, existingOwner.installationId),
                    ),
                  );
              }
              yield* db
                .insert(relaySlackChannelRoutes)
                .values({
                  teamId: installation.teamId,
                  channelId,
                  installationId: installation.installationId,
                  environmentId: caller.environmentId,
                  updatedAt: nowIso,
                })
                .onConflictDoUpdate({
                  target: [relaySlackChannelRoutes.teamId, relaySlackChannelRoutes.channelId],
                  set: {
                    environmentId: caller.environmentId,
                    updatedAt: nowIso,
                  },
                  where: eq(relaySlackChannelRoutes.installationId, installation.installationId),
                });
              nextShared.push(channelId);
            }
          }

          // Remove stale subteam alias claims owned by this installation (or all when hasEnabledHubs is false).
          if (effectiveAliases.length === 0) {
            yield* db
              .delete(relaySlackAliasRoutes)
              .where(
                and(
                  eq(relaySlackAliasRoutes.installationId, installation.installationId),
                  eq(relaySlackAliasRoutes.aliasType, "subteam"),
                ),
              );
          } else {
            const requestedSubteamIds = effectiveAliases.map((entry) => entry.subteamId);
            yield* db
              .delete(relaySlackAliasRoutes)
              .where(
                and(
                  eq(relaySlackAliasRoutes.installationId, installation.installationId),
                  eq(relaySlackAliasRoutes.aliasType, "subteam"),
                  notInArray(relaySlackAliasRoutes.aliasKey, requestedSubteamIds),
                ),
              );
            const existingAliasClaims = yield* db
              .select({
                aliasKey: relaySlackAliasRoutes.aliasKey,
                installationId: relaySlackAliasRoutes.installationId,
                ownerStatus: relaySlackInstallations.status,
              })
              .from(relaySlackAliasRoutes)
              .innerJoin(
                relaySlackInstallations,
                eq(relaySlackAliasRoutes.installationId, relaySlackInstallations.installationId),
              )
              .where(
                and(
                  eq(relaySlackAliasRoutes.teamId, installation.teamId),
                  eq(relaySlackAliasRoutes.aliasType, "subteam"),
                  inArray(relaySlackAliasRoutes.aliasKey, requestedSubteamIds),
                ),
              );
            const claimOwnerByAlias = new Map(
              existingAliasClaims.map((row) => [row.aliasKey, row]),
            );
            for (const alias of effectiveAliases) {
              const existingOwner = claimOwnerByAlias.get(alias.subteamId);
              if (
                existingOwner !== undefined &&
                existingOwner.installationId !== installation.installationId
              ) {
                if (existingOwner.ownerStatus === "active") {
                  nextConflicts.push({
                    kind: "subteam_alias",
                    key: alias.subteamId,
                    reason: "User group alias is already claimed by another installation.",
                  });
                  continue;
                }
                yield* db
                  .delete(relaySlackAliasRoutes)
                  .where(
                    and(
                      eq(relaySlackAliasRoutes.teamId, installation.teamId),
                      eq(relaySlackAliasRoutes.aliasType, "subteam"),
                      eq(relaySlackAliasRoutes.aliasKey, alias.subteamId),
                      eq(relaySlackAliasRoutes.installationId, existingOwner.installationId),
                    ),
                  );
              }
              yield* db
                .insert(relaySlackAliasRoutes)
                .values({
                  teamId: installation.teamId,
                  aliasType: "subteam",
                  aliasKey: alias.subteamId,
                  installationId: installation.installationId,
                  environmentId: caller.environmentId,
                  projectId: alias.projectId ?? null,
                  updatedAt: nowIso,
                })
                .onConflictDoUpdate({
                  target: [
                    relaySlackAliasRoutes.teamId,
                    relaySlackAliasRoutes.aliasType,
                    relaySlackAliasRoutes.aliasKey,
                  ],
                  set: {
                    environmentId: caller.environmentId,
                    projectId: alias.projectId ?? null,
                    updatedAt: nowIso,
                  },
                  where: eq(relaySlackAliasRoutes.installationId, installation.installationId),
                });
              nextAliases.push(alias);
            }
          }

          return {
            appliedShared: nextShared,
            appliedAliases: nextAliases,
            conflicts: nextConflicts,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isSlackOAuthReauthRequiredError(cause)
            ? cause
            : new SlackOAuthPersistenceError({ cause }),
        ),
      );

    return {
      ok: true,
      hasEnabledHubs,
      homeChannelIds: [...dedupedHome],
      sharedChannelIds: appliedShared,
      subteamAliases: appliedAliases,
      conflicts,
    };
  });

  const pruneExpired: SlackOAuth["Service"]["pruneExpired"] = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const consumedBeforeIso = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));

    const [deletedStates, deletedRoutes] = yield* Effect.all([
      db
        .delete(relaySlackOAuthStates)
        .where(
          or(
            lte(relaySlackOAuthStates.expiresAt, nowIso),
            and(
              isNotNull(relaySlackOAuthStates.consumedAt),
              lte(relaySlackOAuthStates.createdAt, consumedBeforeIso),
            ),
          ),
        )
        .returning({ stateId: relaySlackOAuthStates.stateId }),
      db
        .delete(relaySlackThreadRoutes)
        .where(lte(relaySlackThreadRoutes.expiresAt, nowIso))
        .returning({ threadTs: relaySlackThreadRoutes.threadTs }),
      db
        .delete(relaySlackThreadGrants)
        .where(lte(relaySlackThreadGrants.expiresAt, nowIso))
        .returning({ threadTs: relaySlackThreadGrants.threadTs }),
    ]).pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

    return {
      deletedStates: deletedStates.length,
      deletedThreadRoutes: deletedRoutes.length,
    };
  }).pipe(Effect.withSpan("relay.slack.oauth.pruneExpired"));

  return SlackOAuth.of({
    startOAuth,
    inspectLaunchTicket,
    authorize,
    callback,
    getStatus,
    disconnect,
    syncHomeChannels,
    syncRouting,
    pruneExpired,
  });
});

export const layer = Layer.effect(SlackOAuth, make);

function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      return part.slice(eqIndex + 1).trim();
    }
  }
  return undefined;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderOAuthHtmlPage(input: {
  readonly title: string;
  readonly heading: string;
  readonly bodyHtml: string;
  readonly returnButton?: boolean;
}): string {
  const buttonHtml = input.returnButton
    ? `<p style="margin-top:20px"><a href="projecthub://app/settings/project-hub" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#111;color:#fff;text-decoration:none;font-weight:500">Return to B3 Project Hub</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(input.title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#fafafa;color:#111;margin:0;padding:48px 20px;display:flex;justify-content:center}main{max-width:460px;width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:28px}h1{font-size:20px;margin:0 0 12px}p{font-size:15px;line-height:1.5;margin:0;color:#444}</style>
</head>
<body><main><h1>${escapeHtml(input.heading)}</h1><p>${input.bodyHtml}</p>${buttonHtml}</main></body>
</html>`;
}

const SANDBOXED_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
} as const;

// Chromium enforces form-action across 302 redirects to slack.com and workspace subdomains.
// Referrer-Policy must be same-origin (not no-referrer): the Fetch spec sends Origin: null
// on form POSTs from no-referrer pages, which fails isSameOriginPost().
const CONFIRMATION_HTML_HEADERS = {
  ...SANDBOXED_HTML_HEADERS,
  "referrer-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://slack.com https://*.slack.com; frame-ancestors 'none'",
} as const;

const CLEAR_CSRF_COOKIE_HEADER = `${SLACK_OAUTH_CSRF_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

function buildSetCsrfCookieHeader(csrfNonce: string): string {
  return `${SLACK_OAUTH_CSRF_COOKIE}=${csrfNonce}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`;
}

function renderOAuthConfirmationPage(input: {
  readonly environmentId: string;
  readonly launchToken: string;
}): string {
  return renderOAuthHtmlPage({
    title: "Confirm Slack connection",
    heading: "Connect Slack to B3 Project Hub",
    bodyHtml: `You are about to connect your Slack account to B3 environment <code>${escapeHtml(input.environmentId)}</code>. Only continue if you started this connection from your own B3 Settings.<form method="POST" action="/v1/slack/oauth/authorize" style="margin-top:20px"><input type="hidden" name="t" value="${escapeHtml(input.launchToken)}" /><button type="submit" style="padding:10px 16px;border-radius:8px;border:0;background:#111;color:#fff;font-size:15px;font-weight:500;cursor:pointer">Continue to Slack</button></form>`,
  });
}

function isSameOriginPost(
  request: HttpServerRequest.HttpServerRequest,
  expectedOrigin: string,
): boolean {
  const origin = request.headers.origin?.trim();
  const secFetchSite = request.headers["sec-fetch-site"]?.trim().toLowerCase();
  if (origin !== undefined && origin !== expectedOrigin) return false;
  if (secFetchSite !== undefined && secFetchSite !== "same-origin") return false;
  return origin === expectedOrigin || secFetchSite === "same-origin";
}

const hasNoRequestBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.source instanceof Request && request.source.body === null;

const readCappedConfirmBody = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend(() => {
    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > SLACK_OAUTH_CONFIRM_MAX_BODY_BYTES) {
      return Effect.fail("too_large" as const);
    }
    if (hasNoRequestBody(request)) {
      return Effect.succeed(new Uint8Array(0));
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > SLACK_OAUTH_CONFIRM_MAX_BODY_BYTES) {
          return Effect.fail("too_large" as const);
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((err) =>
        err === "too_large" ? ("too_large" as const) : ("read_error" as const),
      ),
      Effect.map(() => {
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.length;
        }
        return out;
      }),
    );
  });

const verifyClerkBrowserSession = Effect.fn("relay.slack.oauth.verifyClerkBrowserSession")(
  function* (
    request: HttpServerRequest.HttpServerRequest,
    identityProvider: Option.Option<IdentityProvider.IdentityProvider["Service"]>,
  ) {
    if (Option.isNone(identityProvider)) {
      return null;
    }
    const authHeader = request.headers.authorization?.trim();
    const bearerToken =
      authHeader !== undefined && /^bearer\s+/i.test(authHeader)
        ? authHeader.replace(/^bearer\s+/i, "").trim()
        : undefined;
    const sessionToken =
      bearerToken && bearerToken.length > 0
        ? bearerToken
        : parseCookieHeader(request.headers.cookie, "__session");
    if (!sessionToken || sessionToken.length === 0) {
      return null;
    }
    return yield* identityProvider.value.verifySessionToken(sessionToken).pipe(
      Effect.map((verified) =>
        typeof verified.sub === "string" && verified.sub.length > 0 ? verified.sub : null,
      ),
      Effect.orElseSucceed(() => null),
    );
  },
);

export const layerPublicApi = HttpApiBuilder.group(
  RelayApi,
  "slackPublic",
  Effect.fnUntraced(function* (handlers) {
    const slackOAuth = yield* SlackOAuth;
    const config = yield* RelayConfiguration.RelayConfiguration;
    const rateLimiter = yield* SlackRateLimiter.SlackRateLimiter;
    const identityProvider = yield* Effect.serviceOption(IdentityProvider.IdentityProvider);
    const customSessionVerifier = yield* Effect.serviceOption(SlackOAuthSessionVerifier);
    const expectedOrigin = new URL(normalizeRelayIssuer(config.relayIssuer)).origin;

    const mapAuthorizeErrors = <A>(
      effect: Effect.Effect<
        A,
        SlackOAuthNotConfiguredError | SlackOAuthValidationError | SlackOAuthPersistenceError
      >,
      onSuccess: (value: A) => HttpServerResponse.HttpServerResponse,
    ) =>
      effect.pipe(
        Effect.map(onSuccess),
        Effect.catchTags({
          SlackOAuthNotConfiguredError: () =>
            Effect.succeed(
              HttpServerResponse.text(
                renderOAuthHtmlPage({
                  title: "Slack not configured",
                  heading: "Slack integration unavailable",
                  bodyHtml: "Slack OAuth is not configured on this relay.",
                }),
                { status: 503, headers: SANDBOXED_HTML_HEADERS },
              ),
            ),
          SlackOAuthValidationError: (error) =>
            Effect.succeed(
              HttpServerResponse.text(
                renderOAuthHtmlPage({
                  title: "Link expired",
                  heading: "Could not start Slack connection",
                  bodyHtml: escapeHtml(error.reason),
                }),
                { status: 400, headers: SANDBOXED_HTML_HEADERS },
              ),
            ),
          SlackOAuthPersistenceError: () =>
            Effect.succeed(
              HttpServerResponse.text(
                renderOAuthHtmlPage({
                  title: "Error",
                  heading: "Something went wrong",
                  bodyHtml: "Please try again from B3 Settings.",
                }),
                { status: 500, headers: SANDBOXED_HTML_HEADERS },
              ),
            ),
        }),
      );

    const redirectToSlack = ({
      redirectUrl,
      csrfNonce,
    }: {
      readonly redirectUrl: string;
      readonly csrfNonce: string;
    }) =>
      HttpServerResponse.empty({
        status: 302,
        headers: {
          location: redirectUrl,
          "set-cookie": buildSetCsrfCookieHeader(csrfNonce),
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });

    return handlers
      .handleRaw(
        "authorizeSlackOAuth",
        Effect.fn("relay.api.slack.authorize")(function* ({ request }) {
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          if (!(yield* rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`))) {
            return HttpServerResponse.text("Too many requests", {
              status: 429,
              headers: {
                "retry-after": String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
                "cache-control": "no-store",
              },
            });
          }
          const urlOpt = HttpServerRequest.toURL(request);
          const launchToken =
            urlOpt._tag === "Some" ? (urlOpt.value.searchParams.get("t") ?? "") : "";

          return yield* mapAuthorizeErrors(
            Effect.gen(function* () {
              const ticket = yield* slackOAuth.inspectLaunchTicket({ launchToken });
              const authenticatedUserId = Option.isSome(customSessionVerifier)
                ? yield* customSessionVerifier.value.verifyClerkSession(request)
                : yield* verifyClerkBrowserSession(request, identityProvider);
              if (authenticatedUserId === ticket.ownerUserId) {
                const redeemed = yield* slackOAuth.authorize({ launchToken });
                return { kind: "redirect" as const, ...redeemed };
              }
              return {
                kind: "confirm" as const,
                environmentId: ticket.environmentId,
                launchToken: launchToken.trim(),
              };
            }),
            (outcome) =>
              outcome.kind === "redirect"
                ? redirectToSlack(outcome)
                : HttpServerResponse.text(
                    renderOAuthConfirmationPage({
                      environmentId: outcome.environmentId,
                      launchToken: outcome.launchToken,
                    }),
                    { status: 200, headers: CONFIRMATION_HTML_HEADERS },
                  ),
          );
        }),
      )
      .handleRaw(
        "confirmAuthorizeSlackOAuth",
        Effect.fn("relay.api.slack.confirmAuthorize")(function* ({ request }) {
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          if (!(yield* rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`))) {
            return HttpServerResponse.text("Too many requests", {
              status: 429,
              headers: {
                "retry-after": String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
                "cache-control": "no-store",
              },
            });
          }
          if (!isSameOriginPost(request, expectedOrigin)) {
            return HttpServerResponse.text(
              renderOAuthHtmlPage({
                title: "Forbidden",
                heading: "Invalid confirmation origin",
                bodyHtml: "Please confirm the Slack connection directly on this page.",
              }),
              { status: 403, headers: SANDBOXED_HTML_HEADERS },
            );
          }
          const rawBody = yield* readCappedConfirmBody(request).pipe(Effect.result);
          if (Result.isFailure(rawBody)) {
            return HttpServerResponse.text(
              renderOAuthHtmlPage({
                title: "Invalid request",
                heading: "Could not start Slack connection",
                bodyHtml: "Malformed confirmation request.",
              }),
              {
                status: rawBody.failure === "too_large" ? 413 : 400,
                headers: SANDBOXED_HTML_HEADERS,
              },
            );
          }
          const bodyText = new TextDecoder().decode(rawBody.success);
          const launchToken = new URLSearchParams(bodyText).get("t") ?? "";
          return yield* mapAuthorizeErrors(slackOAuth.authorize({ launchToken }), redirectToSlack);
        }),
      )
      .handleRaw(
        "callbackSlackOAuth",
        Effect.fn("relay.api.slack.callback")(function* ({ request }) {
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          if (!(yield* rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`))) {
            return HttpServerResponse.text("Too many requests", {
              status: 429,
              headers: {
                "retry-after": String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
                "cache-control": "no-store",
                "set-cookie": CLEAR_CSRF_COOKIE_HEADER,
              },
            });
          }
          const urlOpt = HttpServerRequest.toURL(request);
          const searchParams = urlOpt._tag === "Some" ? urlOpt.value.searchParams : null;
          const code = searchParams?.get("code") ?? undefined;
          const state = searchParams?.get("state") ?? undefined;
          const errorParam = searchParams?.get("error") ?? undefined;
          const csrfNonce = parseCookieHeader(request.headers.cookie, SLACK_OAUTH_CSRF_COOKIE);

          const htmlResponse = (status: number, page: Parameters<typeof renderOAuthHtmlPage>[0]) =>
            HttpServerResponse.text(renderOAuthHtmlPage(page), {
              status,
              headers: {
                ...SANDBOXED_HTML_HEADERS,
                "set-cookie": CLEAR_CSRF_COOKIE_HEADER,
              },
            });

          return yield* slackOAuth.callback({ code, state, csrfNonce, error: errorParam }).pipe(
            Effect.map((result) => {
              if (result.outcome === "cancelled") {
                return htmlResponse(200, {
                  title: "Slack connection cancelled",
                  heading: "Slack connection cancelled",
                  bodyHtml: "No changes were made. You can close this tab.",
                  returnButton:
                    result.returnSurface === "desktop" || result.returnSurface === "mobile",
                });
              }
              return htmlResponse(200, {
                title: "Connected to Slack",
                heading: "Slack connected",
                bodyHtml: `Connected <strong>${escapeHtml(result.teamName)}</strong> to B3 Project Hub — you can close this tab.`,
                returnButton:
                  result.returnSurface === "desktop" || result.returnSurface === "mobile",
              });
            }),
            Effect.catchTags({
              SlackOAuthNotConfiguredError: () =>
                Effect.succeed(
                  htmlResponse(503, {
                    title: "Slack not configured",
                    heading: "Slack integration unavailable",
                    bodyHtml: "Slack OAuth is not configured on this relay.",
                  }),
                ),
              SlackOAuthValidationError: (error) =>
                Effect.succeed(
                  htmlResponse(400, {
                    title: "Connection failed",
                    heading: "Could not complete Slack connection",
                    bodyHtml: escapeHtml(error.reason),
                  }),
                ),
              SlackOAuthConflictError: (error) =>
                Effect.succeed(
                  htmlResponse(409, {
                    title: "Already connected",
                    heading: "Slack account already connected",
                    bodyHtml: escapeHtml(error.reason),
                  }),
                ),
              SlackOAuthUnauthorizedError: (error) =>
                Effect.succeed(
                  htmlResponse(403, {
                    title: "Unauthorized",
                    heading: "Environment not linked",
                    bodyHtml: escapeHtml(error.reason),
                  }),
                ),
              SlackOAuthUserNotAllowedError: () =>
                Effect.succeed(
                  htmlResponse(403, {
                    title: "Access denied",
                    heading: "Account not permitted",
                    bodyHtml: "Your account is not permitted to use this relay.",
                  }),
                ),
              SlackOAuthAdmissionUnavailableError: () =>
                Effect.succeed(
                  htmlResponse(503, {
                    title: "Temporarily unavailable",
                    heading: "Could not verify account",
                    bodyHtml: "Please try again in a moment.",
                  }),
                ),
              SlackOAuthUpstreamError: () =>
                Effect.succeed(
                  htmlResponse(502, {
                    title: "Slack error",
                    heading: "Slack authorization failed",
                    bodyHtml:
                      "Slack rejected the authorization exchange. Please try again from B3 Settings.",
                  }),
                ),
              SlackOAuthPersistenceError: () =>
                Effect.succeed(
                  htmlResponse(500, {
                    title: "Error",
                    heading: "Could not save connection",
                    bodyHtml: "An unexpected error occurred. Please try again from B3 Settings.",
                  }),
                ),
            }),
          );
        }),
      );
  }),
);
