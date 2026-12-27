import { RelayApi } from "@t3tools/contracts/relay";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import {
  relaySlackAliasRoutes,
  relaySlackChannelRoutes,
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { verifySlackWebhookSignature } from "./SlackCrypto.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import { appendAuthorizedMessageTsSql, appendGrantAuthorizedMessageTsSql } from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";

export const SLACK_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES = 110 * 1024;
export const MAX_SLACK_FANOUT_TARGETS = 5;
const MAX_COMPACT_SLACK_EVENT_FILES = 8;
const SLACK_THREAD_ROUTE_TTL = Duration.days(30);
export const SLACK_PROVISIONAL_TAKEOVER_WINDOW = Duration.seconds(60);

const SLACK_SUBTEAM_TOKEN_PATTERN = /<!subteam\^(S[A-Z0-9]+)(?:\|[^>]*)?>/g;
const SLACK_LEADING_MENTION_PATTERN =
  /^(?:(?:<@[UW][A-Z0-9_]+(?:\|[^>]*)?>|<!subteam\^S[A-Z0-9]+(?:\|[^>]*)?>)[\s,:;-]*)+/;
const SLACK_LEADING_CHANNEL_TAG_PATTERN = /^<#([CG][A-Z0-9]+)(?:\|[^>]*)?>/;

/** Extracts deduplicated Slack User Group (`S...`) IDs from message text in order of appearance. */
export function extractSubteamIds(text: string | null): ReadonlyArray<string> {
  if (text === null || !text.includes("<!subteam^")) return [];
  const seen = new Set<string>();
  const ids: Array<string> = [];
  for (const match of text.matchAll(SLACK_SUBTEAM_TOKEN_PATTERN)) {
    const id = match[1];
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Extracts a leading `<#C...>` / `<#G...>` channel-tag ID from an `app_mention` after stripping
 * leading `<@BOT_ID>` tokens. Supports labeled (`<#C...|name>`), empty-label (`<#C...|>`), and
 * bare (`<#C...>`) encodings.
 */
export function extractLeadingChannelTagId(text: string | null): string | null {
  if (text === null) return null;
  const trimmed = text.trim();
  const afterMentions = trimmed.replace(SLACK_LEADING_MENTION_PATTERN, "").trimStart();
  const match = SLACK_LEADING_CHANNEL_TAG_PATTERN.exec(afterMentions);
  return match?.[1] ?? null;
}

/** Checks whether Slack message text explicitly mentions `<@USER_ID>` (or `<@USER_ID|label>`). */
export function mentionsUserId(text: string | null, userId: string): boolean {
  if (text === null || userId.length === 0) return false;
  const prefix = `<@${userId}`;
  let index = text.indexOf(prefix);
  while (index !== -1) {
    const nextChar = text[index + prefix.length];
    if (nextChar === ">" || nextChar === "|") {
      return true;
    }
    index = text.indexOf(prefix, index + prefix.length);
  }
  return false;
}

const SLACK_EXPLICIT_HUB_PREFIX_PATTERN =
  /^(?:[#@][a-zA-Z0-9][a-zA-Z0-9_-]{0,31}(?:[:\s]|$)|[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}(?::(?:\s|$)|\s*(?:\u2014|\u2013)\s*|\s+-(?:\s|$))|[a-zA-Z0-9]+[-_][a-zA-Z0-9_-]{0,30}\s+\S)/;

function botMentionDirectlyPrecedesAnySubteam(
  text: string | null,
  botUserId: string,
  matchedSubteamIds: ReadonlySet<string>,
): boolean {
  if (text === null || botUserId.length === 0 || matchedSubteamIds.size === 0) return false;
  const escapedBot = botUserId.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<@${escapedBot}(?:\\|[^>]*)?>[\\s,:;-]*<!subteam\\^(S[A-Z0-9]+)(?:\\|[^>]*)?>`,
    "g",
  );
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined && matchedSubteamIds.has(match[1])) {
      return true;
    }
  }
  return false;
}

function shouldResolveSecondaryBotTarget(
  text: string | null,
  botUserId: string,
  matchedSubteamIds: ReadonlySet<string>,
): boolean {
  if (!botMentionDirectlyPrecedesAnySubteam(text, botUserId, matchedSubteamIds)) {
    return true;
  }
  if (text === null) return false;
  const afterMentions = text.trim().replace(SLACK_LEADING_MENTION_PATTERN, "").trimStart();
  return SLACK_EXPLICIT_HUB_PREFIX_PATTERN.test(afterMentions);
}

function compareSlackTs(a: string, b: string): number {
  const [aSec = "0", aSub = "0"] = a.split(".");
  const [bSec = "0", bSub = "0"] = b.split(".");
  const aSecNum = Number(aSec);
  const bSecNum = Number(bSec);
  if (Number.isFinite(aSecNum) && Number.isFinite(bSecNum) && aSecNum !== bSecNum) {
    return aSecNum - bSecNum;
  }
  const aSubNum = Number(aSub);
  const bSubNum = Number(bSub);
  if (Number.isFinite(aSubNum) && Number.isFinite(bSubNum) && aSubNum !== bSubNum) {
    return aSubNum - bSubNum;
  }
  return a.localeCompare(b);
}

function isRouteCreatedByCurrentMessage(
  route: ActiveThreadRouteTarget,
  currentTs: string,
  explicitThreadTs: string | null,
): boolean {
  if (explicitThreadTs === null) return true;
  const authorized = Array.isArray(route.authorizedMessageTsJson)
    ? route.authorizedMessageTsJson
    : [];
  return authorized.every((entry) => compareSlackTs(entry, currentTs) >= 0);
}

export function isSlackWebhookPath(url: string): boolean {
  const queryIndex = url.search(/[?#]/);
  const withoutQuery = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const schemeIndex = withoutQuery.indexOf("://");
  let pathname = withoutQuery;
  if (schemeIndex !== -1) {
    const pathStart = withoutQuery.indexOf("/", schemeIndex + 3);
    pathname = pathStart === -1 ? "/" : withoutQuery.slice(pathStart);
  }
  const normalized = pathname.replace(/\/+/g, "/");
  return normalized === "/v1/slack/events" || normalized === "/v1/slack/interactions";
}

class SlackWebhookBodyTooLarge extends Schema.TaggedError<SlackWebhookBodyTooLarge>()(
  "SlackWebhookBodyTooLarge",
  {},
) {}

class SlackWebhookBodyReadError extends Schema.TaggedError<SlackWebhookBodyReadError>()(
  "SlackWebhookBodyReadError",
  { cause: Schema.Defect() },
) {}

const isSlackWebhookBodyTooLarge = Schema.is(SlackWebhookBodyTooLarge);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const hasNoBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.source instanceof Request && request.source.body === null;

const readCappedWebhookBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, SlackWebhookBodyTooLarge | SlackWebhookBodyReadError> =>
  Effect.suspend(() => {
    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > SLACK_WEBHOOK_MAX_BODY_BYTES) {
      return Effect.fail(new SlackWebhookBodyTooLarge({}));
    }
    if (hasNoBody(request)) {
      return Effect.succeed(new Uint8Array(0));
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > SLACK_WEBHOOK_MAX_BODY_BYTES) {
          return Effect.fail(new SlackWebhookBodyTooLarge({}));
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((error) =>
        isSlackWebhookBodyTooLarge(error) ? error : new SlackWebhookBodyReadError({ cause: error }),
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isEnterpriseInstallEnvelope(record: Readonly<Record<string, unknown>>): boolean {
  if (record.is_enterprise_install === true) return true;
  if (Array.isArray(record.authorizations)) {
    for (const auth of record.authorizations) {
      if (asRecord(auth)?.is_enterprise_install === true) return true;
    }
  }
  return false;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function hasEventFiles(rawFiles: unknown): boolean {
  return Array.isArray(rawFiles) && rawFiles.some((entry) => asRecord(entry) !== null);
}

function compactSlackEventFiles(
  rawFiles: unknown,
): ReadonlyArray<Record<string, unknown>> | undefined {
  if (!Array.isArray(rawFiles)) return undefined;
  const stubs: Array<Record<string, unknown>> = [];
  for (const entry of rawFiles) {
    if (stubs.length >= MAX_COMPACT_SLACK_EVENT_FILES) break;
    const rec = asRecord(entry);
    if (rec === null) continue;
    const stub: Record<string, unknown> = {};
    if (typeof rec.id === "string") stub.id = rec.id;
    if (typeof rec.name === "string") stub.name = rec.name;
    if (typeof rec.mimetype === "string") stub.mimetype = rec.mimetype;
    if (typeof rec.filetype === "string") stub.filetype = rec.filetype;
    if (typeof rec.size === "number" && Number.isFinite(rec.size)) stub.size = rec.size;
    if (typeof rec.mode === "string") stub.mode = rec.mode;
    if (Object.keys(stub).length > 0) {
      stubs.push(stub);
    }
  }
  return stubs.length > 0 ? stubs : undefined;
}

/** Ensures queued delivery jobs fit well inside Cloudflare Queues' 128 KiB limit. */
function fitDeliveryJobToQueueLimit(job: SlackDeliveryJob): SlackDeliveryJob | null {
  if (utf8ByteLength(JSON.stringify(job)) <= SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES) {
    return job;
  }
  let trimmed: SlackDeliveryJob = job;
  if (job.envelope.kind === "events_api") {
    const envRec = asRecord(job.envelope.envelope);
    const eventRec = asRecord(envRec?.event);
    if (envRec !== null && eventRec !== null) {
      const { blocks: _b, attachments: _a, files: rawFiles, ...compactEvent } = eventRec;
      const { authorizations: _auth, ...compactEnvelope } = envRec;
      const compactFiles = compactSlackEventFiles(rawFiles);
      if (compactFiles !== undefined) {
        const withCompactFiles: SlackDeliveryJob = {
          ...job,
          envelope: {
            ...job.envelope,
            envelope: {
              ...compactEnvelope,
              event: { ...compactEvent, files: compactFiles },
            },
          },
        };
        if (
          utf8ByteLength(JSON.stringify(withCompactFiles)) <= SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES
        ) {
          return withCompactFiles;
        }
      }
      trimmed = {
        ...job,
        envelope: {
          ...job.envelope,
          envelope: { ...compactEnvelope, event: compactEvent },
        },
      };
    }
  } else if (job.envelope.kind === "interactive") {
    const payloadRec = asRecord(job.envelope.payload);
    if (payloadRec !== null) {
      const messageRec = asRecord(payloadRec.message);
      const compactMessage =
        messageRec !== null
          ? (() => {
              const { blocks: _b, attachments: _a, ...rest } = messageRec;
              return rest;
            })()
          : payloadRec.message;
      const { view: _v, state: _s, container: _c, ...compactPayload } = payloadRec;
      trimmed = {
        ...job,
        envelope: {
          ...job.envelope,
          payload: {
            ...compactPayload,
            ...(compactMessage !== undefined ? { message: compactMessage } : {}),
          },
        },
      };
    }
  }
  return utf8ByteLength(JSON.stringify(trimmed)) <= SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES
    ? trimmed
    : null;
}

interface ActiveInstallationTarget {
  readonly installationId: string;
  readonly ownerUserId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly dmChannelId: string | null;
  readonly botUserId: string;
  readonly hasEnabledHubs: boolean | null;
}

interface ActiveThreadRouteTarget extends ActiveInstallationTarget {
  readonly confirmedAt: string | null;
  readonly lastInboundAt: string | null;
  readonly authorizedMessageTsJson: ReadonlyArray<string>;
}

export class SlackWebhookIngest extends Context.Service<
  SlackWebhookIngest,
  {
    readonly handleEvents: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly handleInteractions: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("t3code-relay/slack/SlackWebhookIngest") {}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const rateLimiter = yield* SlackRateLimiter.SlackRateLimiter;
  const queueSender = yield* SlackDeliveryQueueSender;
  const deliveryService = yield* SlackDeliveryQueueConsumer.SlackDeliveryService;

  const verifyIncomingWebhook = Effect.fn("relay.slack.webhooks.verify")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const slackConfig = config.slack;
    if (slackConfig === undefined) {
      return { ok: false as const, response: HttpServerResponse.empty({ status: 404 }) };
    }
    const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
    if (!(yield* rateLimiter.allowWebhookIp(`slack-webhook-ip:${clientIp}`))) {
      return {
        ok: false as const,
        response: HttpServerResponse.jsonUnsafe(
          { error: "rate_limited" },
          {
            status: 429,
            headers: {
              "retry-after": String(SlackRateLimiter.SLACK_WEBHOOK_IP_RATE_LIMIT.periodSeconds),
            },
          },
        ),
      };
    }

    const rawBytes = yield* readCappedWebhookBody(request).pipe(Effect.result);
    if (Result.isFailure(rawBytes)) {
      return {
        ok: false as const,
        response: HttpServerResponse.empty({
          status: isSlackWebhookBodyTooLarge(rawBytes.failure) ? 413 : 400,
        }),
      };
    }

    const valid = yield* verifySlackWebhookSignature({
      signingSecret: slackConfig.signingSecret,
      timestampHeader: request.headers["x-slack-request-timestamp"],
      signatureHeader: request.headers["x-slack-signature"],
      rawBody: rawBytes.success,
    }).pipe(Effect.provideService(Mac.Mac, mac));

    if (!valid) {
      yield* Effect.annotateCurrentSpan({ "relay.slack_webhook.rejected": true });
      return { ok: false as const, response: HttpServerResponse.empty({ status: 401 }) };
    }

    const rawBody = new TextDecoder().decode(rawBytes.success);
    return { ok: true as const, slackConfig, rawBody };
  });

  const lookupActiveByTeamAndUser = (teamId: string, slackUserId: string) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
        hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
      })
      .from(relaySlackInstallations)
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackInstallations.teamId, teamId),
          eq(relaySlackInstallations.slackUserId, slackUserId),
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveInstallationTarget | null => rows[0] ?? null));

  const lookupActiveByThreadRoute = (
    teamId: string,
    channelId: string,
    threadTs: string,
    nowIso: string,
  ) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
        hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
        confirmedAt: relaySlackThreadRoutes.confirmedAt,
        lastInboundAt: relaySlackThreadRoutes.lastInboundAt,
        authorizedMessageTsJson: relaySlackThreadRoutes.authorizedMessageTsJson,
      })
      .from(relaySlackThreadRoutes)
      .innerJoin(
        relaySlackInstallations,
        eq(relaySlackThreadRoutes.installationId, relaySlackInstallations.installationId),
      )
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackThreadRoutes.teamId, teamId),
          eq(relaySlackThreadRoutes.channelId, channelId),
          eq(relaySlackThreadRoutes.threadTs, threadTs),
          gt(relaySlackThreadRoutes.expiresAt, nowIso),
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveThreadRouteTarget | null => rows[0] ?? null));

  const lookupActiveByThreadRouteMessage = (
    teamId: string,
    channelId: string,
    threadTs: string,
    messageTs: string,
    nowIso: string,
  ) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
        hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
        confirmedAt: relaySlackThreadRoutes.confirmedAt,
        lastInboundAt: relaySlackThreadRoutes.lastInboundAt,
        authorizedMessageTsJson: relaySlackThreadRoutes.authorizedMessageTsJson,
      })
      .from(relaySlackThreadRoutes)
      .innerJoin(
        relaySlackInstallations,
        eq(relaySlackThreadRoutes.installationId, relaySlackInstallations.installationId),
      )
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackThreadRoutes.teamId, teamId),
          eq(relaySlackThreadRoutes.channelId, channelId),
          eq(relaySlackThreadRoutes.threadTs, threadTs),
          gt(relaySlackThreadRoutes.expiresAt, nowIso),
          sql`${relaySlackThreadRoutes.authorizedMessageTsJson} @> jsonb_build_array(${messageTs}::text)`,
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveThreadRouteTarget | null => rows[0] ?? null));

  const lookupActiveByChannelRoute = (teamId: string, channelId: string) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
        hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
      })
      .from(relaySlackChannelRoutes)
      .innerJoin(
        relaySlackInstallations,
        eq(relaySlackChannelRoutes.installationId, relaySlackInstallations.installationId),
      )
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackChannelRoutes.teamId, teamId),
          eq(relaySlackChannelRoutes.channelId, channelId),
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
          or(
            isNull(relaySlackInstallations.hasEnabledHubs),
            eq(relaySlackInstallations.hasEnabledHubs, true),
          ),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveInstallationTarget | null => rows[0] ?? null));

  const lookupActiveBySubteamAliases = (teamId: string, subteamIds: ReadonlyArray<string>) =>
    subteamIds.length === 0
      ? Effect.succeed({
          targets: [] as ReadonlyArray<ActiveInstallationTarget>,
          matchedSubteamIds: new Set<string>() as ReadonlySet<string>,
        })
      : db
          .select({
            aliasKey: relaySlackAliasRoutes.aliasKey,
            installationId: relaySlackInstallations.installationId,
            ownerUserId: relaySlackInstallations.ownerUserId,
            environmentId: relaySlackInstallations.environmentId,
            environmentPublicKey: relaySlackInstallations.environmentPublicKey,
            dmChannelId: relaySlackInstallations.dmChannelId,
            botUserId: relaySlackWorkspaces.botUserId,
            hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
          })
          .from(relaySlackAliasRoutes)
          .innerJoin(
            relaySlackInstallations,
            eq(relaySlackAliasRoutes.installationId, relaySlackInstallations.installationId),
          )
          .innerJoin(
            relaySlackWorkspaces,
            eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
          )
          .where(
            and(
              eq(relaySlackAliasRoutes.teamId, teamId),
              eq(relaySlackAliasRoutes.aliasType, "subteam"),
              inArray(relaySlackAliasRoutes.aliasKey, [...subteamIds]),
              eq(relaySlackInstallations.status, "active"),
              eq(relaySlackWorkspaces.status, "active"),
              or(
                isNull(relaySlackInstallations.hasEnabledHubs),
                eq(relaySlackInstallations.hasEnabledHubs, true),
              ),
            ),
          )
          .pipe(
            Effect.map(
              (
                rows,
              ): {
                readonly targets: ReadonlyArray<ActiveInstallationTarget>;
                readonly matchedSubteamIds: ReadonlySet<string>;
              } => {
                const byKey = new Map(rows.map((row) => [row.aliasKey, row]));
                const seenInstallations = new Set<string>();
                const matchedSubteamIds = new Set<string>();
                const targets: Array<ActiveInstallationTarget> = [];
                for (const subteamId of subteamIds) {
                  const hit = byKey.get(subteamId);
                  if (hit === undefined) continue;
                  matchedSubteamIds.add(subteamId);
                  if (
                    !seenInstallations.has(hit.installationId) &&
                    targets.length < MAX_SLACK_FANOUT_TARGETS
                  ) {
                    seenInstallations.add(hit.installationId);
                    targets.push(hit);
                  }
                }
                return { targets, matchedSubteamIds };
              },
            ),
          );

  const lookupActiveByThreadGrantMessage = (
    teamId: string,
    channelId: string,
    threadTs: string,
    messageTs: string,
    nowIso: string,
  ) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
        hasEnabledHubs: relaySlackInstallations.hasEnabledHubs,
      })
      .from(relaySlackThreadGrants)
      .innerJoin(
        relaySlackInstallations,
        eq(relaySlackThreadGrants.installationId, relaySlackInstallations.installationId),
      )
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackThreadGrants.teamId, teamId),
          eq(relaySlackThreadGrants.channelId, channelId),
          eq(relaySlackThreadGrants.threadTs, threadTs),
          gt(relaySlackThreadGrants.expiresAt, nowIso),
          sql`${relaySlackThreadGrants.authorizedMessageTsJson} @> jsonb_build_array(${messageTs}::text)`,
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveInstallationTarget | null => rows[0] ?? null));

  const claimThreadRoute = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly installationId: string;
    readonly environmentId: string;
    readonly nowIso: string;
    readonly expiresAt: string;
  }) =>
    db
      .insert(relaySlackThreadRoutes)
      .values({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        installationId: input.installationId,
        environmentId: input.environmentId,
        authorizedMessageTsJson: [input.messageTs],
        confirmedAt: null,
        lastInboundAt: input.nowIso,
        lastOfflineNoticeAt: null,
        expiresAt: input.expiresAt,
      })
      .onConflictDoNothing({
        target: [
          relaySlackThreadRoutes.teamId,
          relaySlackThreadRoutes.channelId,
          relaySlackThreadRoutes.threadTs,
        ],
      })
      .returning({ installationId: relaySlackThreadRoutes.installationId });

  const touchThreadRoute = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly installationId: string;
    readonly environmentId: string;
    readonly nowIso: string;
    readonly expiresAt: string;
  }) =>
    db
      .insert(relaySlackThreadRoutes)
      .values({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        installationId: input.installationId,
        environmentId: input.environmentId,
        authorizedMessageTsJson: [input.messageTs],
        confirmedAt: null,
        lastInboundAt: input.nowIso,
        lastOfflineNoticeAt: null,
        expiresAt: input.expiresAt,
      })
      .onConflictDoUpdate({
        target: [
          relaySlackThreadRoutes.teamId,
          relaySlackThreadRoutes.channelId,
          relaySlackThreadRoutes.threadTs,
        ],
        set: {
          lastInboundAt: input.nowIso,
          expiresAt: input.expiresAt,
          authorizedMessageTsJson: appendAuthorizedMessageTsSql(input.messageTs),
        },
        where: eq(relaySlackThreadRoutes.installationId, input.installationId),
      });

  const takeOverStaleProvisionalRoute = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly installationId: string;
    readonly environmentId: string;
    readonly nowIso: string;
    readonly staleCutoffIso: string;
    readonly expiresAt: string;
  }) =>
    db
      .update(relaySlackThreadRoutes)
      .set({
        installationId: input.installationId,
        environmentId: input.environmentId,
        authorizedMessageTsJson: [input.messageTs],
        confirmedAt: null,
        lastInboundAt: input.nowIso,
        lastOfflineNoticeAt: null,
        expiresAt: input.expiresAt,
      })
      .where(
        and(
          eq(relaySlackThreadRoutes.teamId, input.teamId),
          eq(relaySlackThreadRoutes.channelId, input.channelId),
          eq(relaySlackThreadRoutes.threadTs, input.threadTs),
          or(
            lte(relaySlackThreadRoutes.expiresAt, input.nowIso),
            and(
              isNull(relaySlackThreadRoutes.confirmedAt),
              or(
                isNull(relaySlackThreadRoutes.lastInboundAt),
                lte(relaySlackThreadRoutes.lastInboundAt, input.staleCutoffIso),
              ),
            ),
          ),
        ),
      )
      .returning({ installationId: relaySlackThreadRoutes.installationId });

  const upsertThreadGrant = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly installationId: string;
    readonly nowIso: string;
    readonly expiresAt: string;
  }) =>
    db
      .insert(relaySlackThreadGrants)
      .values({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        installationId: input.installationId,
        authorizedMessageTsJson: [input.messageTs],
        lastInboundAt: input.nowIso,
        expiresAt: input.expiresAt,
      })
      .onConflictDoUpdate({
        target: [
          relaySlackThreadGrants.teamId,
          relaySlackThreadGrants.channelId,
          relaySlackThreadGrants.threadTs,
          relaySlackThreadGrants.installationId,
        ],
        set: {
          lastInboundAt: input.nowIso,
          expiresAt: input.expiresAt,
          authorizedMessageTsJson: appendGrantAuthorizedMessageTsSql(input.messageTs),
        },
      });

  const isStaleProvisionalRoute = (
    route: ActiveThreadRouteTarget,
    staleCutoffIso: string,
  ): boolean =>
    route.confirmedAt === null &&
    (route.lastInboundAt === null || route.lastInboundAt <= staleCutoffIso);

  const recordExplicitTagRouteOrGrant = Effect.fn(
    "relay.slack.webhooks.recordExplicitTagRouteOrGrant",
  )(function* (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly target: ActiveInstallationTarget;
    readonly nowIso: string;
    readonly staleCutoffIso: string;
    readonly expiresAt: string;
  }) {
    const existing = yield* lookupActiveByThreadRoute(
      input.teamId,
      input.channelId,
      input.threadTs,
      input.nowIso,
    );
    if (existing === null) {
      const claimed = yield* claimThreadRoute({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.target.installationId,
        environmentId: input.target.environmentId,
        nowIso: input.nowIso,
        expiresAt: input.expiresAt,
      });
      if (claimed.length === 1) return;
      const tookOverExpired = yield* takeOverStaleProvisionalRoute({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.target.installationId,
        environmentId: input.target.environmentId,
        nowIso: input.nowIso,
        staleCutoffIso: input.staleCutoffIso,
        expiresAt: input.expiresAt,
      });
      if (tookOverExpired.length === 1) return;
      yield* upsertThreadGrant({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.target.installationId,
        nowIso: input.nowIso,
        expiresAt: input.expiresAt,
      });
      return;
    }

    if (existing.installationId === input.target.installationId) {
      yield* touchThreadRoute({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.target.installationId,
        environmentId: input.target.environmentId,
        nowIso: input.nowIso,
        expiresAt: input.expiresAt,
      });
      return;
    }

    if (isStaleProvisionalRoute(existing, input.staleCutoffIso)) {
      const taken = yield* takeOverStaleProvisionalRoute({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.target.installationId,
        environmentId: input.target.environmentId,
        nowIso: input.nowIso,
        staleCutoffIso: input.staleCutoffIso,
        expiresAt: input.expiresAt,
      });
      if (taken.length === 1) return;
    }

    // Preserve another installation's confirmed or in-flight thread route while granting this
    // explicitly tagged installation full-thread read (`conversations.replies`) & reply access.
    yield* upsertThreadGrant({
      teamId: input.teamId,
      channelId: input.channelId,
      threadTs: input.threadTs,
      messageTs: input.messageTs,
      installationId: input.target.installationId,
      nowIso: input.nowIso,
      expiresAt: input.expiresAt,
    });
  });

  const claimOrTakeOverForMention = Effect.fn("relay.slack.webhooks.claimOrTakeOverForMention")(
    function* (input: {
      readonly teamId: string;
      readonly channelId: string;
      readonly threadTs: string;
      readonly messageTs: string;
      readonly candidate: ActiveInstallationTarget;
      readonly existingRoute: ActiveThreadRouteTarget | null;
      readonly nowIso: string;
      readonly staleCutoffIso: string;
      readonly expiresAt: string;
      readonly senderUserId: string;
    }) {
      if (input.existingRoute !== null) {
        if (input.existingRoute.installationId === input.candidate.installationId) {
          yield* touchThreadRoute({
            teamId: input.teamId,
            channelId: input.channelId,
            threadTs: input.threadTs,
            messageTs: input.messageTs,
            installationId: input.candidate.installationId,
            environmentId: input.candidate.environmentId,
            nowIso: input.nowIso,
            expiresAt: input.expiresAt,
          });
          return input.candidate;
        }
        const taken = yield* takeOverStaleProvisionalRoute({
          teamId: input.teamId,
          channelId: input.channelId,
          threadTs: input.threadTs,
          messageTs: input.messageTs,
          installationId: input.candidate.installationId,
          environmentId: input.candidate.environmentId,
          nowIso: input.nowIso,
          staleCutoffIso: input.staleCutoffIso,
          expiresAt: input.expiresAt,
        });
        if (taken.length === 1) {
          return input.candidate;
        }
        const winner = yield* lookupActiveByThreadRoute(
          input.teamId,
          input.channelId,
          input.threadTs,
          input.nowIso,
        );
        if (winner !== null && winner.botUserId !== input.senderUserId) {
          yield* touchThreadRoute({
            teamId: input.teamId,
            channelId: input.channelId,
            threadTs: input.threadTs,
            messageTs: input.messageTs,
            installationId: winner.installationId,
            environmentId: winner.environmentId,
            nowIso: input.nowIso,
            expiresAt: input.expiresAt,
          });
          return winner;
        }
        return null;
      }

      const claimed = yield* claimThreadRoute({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.candidate.installationId,
        environmentId: input.candidate.environmentId,
        nowIso: input.nowIso,
        expiresAt: input.expiresAt,
      });
      if (claimed.length === 1) {
        return input.candidate;
      }
      const winner = yield* lookupActiveByThreadRoute(
        input.teamId,
        input.channelId,
        input.threadTs,
        input.nowIso,
      );
      if (winner !== null && winner.botUserId !== input.senderUserId) {
        yield* touchThreadRoute({
          teamId: input.teamId,
          channelId: input.channelId,
          threadTs: input.threadTs,
          messageTs: input.messageTs,
          installationId: winner.installationId,
          environmentId: winner.environmentId,
          nowIso: input.nowIso,
          expiresAt: input.expiresAt,
        });
        return winner;
      }
      const tookOverExpired = yield* takeOverStaleProvisionalRoute({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        installationId: input.candidate.installationId,
        environmentId: input.candidate.environmentId,
        nowIso: input.nowIso,
        staleCutoffIso: input.staleCutoffIso,
        expiresAt: input.expiresAt,
      });
      return tookOverExpired.length === 1 ? input.candidate : null;
    },
  );

  const handleEvents: SlackWebhookIngest["Service"]["handleEvents"] = Effect.fn(
    "relay.slack.webhooks.events",
  )(function* (request) {
    const verified = yield* verifyIncomingWebhook(request);
    if (!verified.ok) return verified.response;
    const { slackConfig, rawBody } = verified;

    const parsed = yield* decodeUnknownJson(rawBody).pipe(Effect.result);
    if (Result.isFailure(parsed)) {
      return HttpServerResponse.empty({ status: 400 });
    }
    const envelope = asRecord(parsed.success);
    if (envelope === null) {
      return HttpServerResponse.empty({ status: 400 });
    }

    // URL verification handshake (strictly after signature check above).
    if (envelope.type === "url_verification") {
      const challenge = readNonEmptyString(envelope.challenge);
      if (challenge === null) {
        return HttpServerResponse.empty({ status: 400 });
      }
      return HttpServerResponse.jsonUnsafe({ challenge }, { status: 200 });
    }

    if (envelope.type !== "event_callback") {
      return HttpServerResponse.empty({ status: 200 });
    }

    const apiAppId = readNonEmptyString(envelope.api_app_id);
    if (apiAppId !== null && apiAppId !== slackConfig.appId) {
      return HttpServerResponse.empty({ status: 200 });
    }

    // Reject Enterprise Grid installs before any DB access (including lifecycle events).
    if (isEnterpriseInstallEnvelope(envelope)) {
      return HttpServerResponse.empty({ status: 200 });
    }

    const teamId = readNonEmptyString(envelope.team_id);
    if (teamId === null) {
      return HttpServerResponse.empty({ status: 200 });
    }

    if (!(yield* rateLimiter.allowWebhookTeam(`slack-team:${teamId}`))) {
      return HttpServerResponse.jsonUnsafe(
        { error: "rate_limited" },
        {
          status: 429,
          headers: {
            "retry-after": String(SlackRateLimiter.SLACK_WEBHOOK_RATE_LIMIT.periodSeconds),
          },
        },
      );
    }

    const event = asRecord(envelope.event);
    if (event === null) {
      return HttpServerResponse.empty({ status: 200 });
    }
    const eventType = readNonEmptyString(event.type);
    if (eventType === null) {
      return HttpServerResponse.empty({ status: 200 });
    }

    return yield* Effect.gen(function* () {
      // Workspace lifecycle events: app_uninstalled and tokens_revoked.
      if (eventType === "app_uninstalled") {
        yield* deliveryService.revokeWorkspace({
          teamId,
          reason: "app_uninstalled",
          enqueueNotifications: true,
        });
        return HttpServerResponse.empty({ status: 200 });
      }
      if (eventType === "tokens_revoked") {
        const tokens = asRecord(event.tokens);
        const revokedBots = Array.isArray(tokens?.bot)
          ? tokens.bot.filter((entry): entry is string => typeof entry === "string")
          : [];
        if (revokedBots.length > 0) {
          const workspaces = yield* db
            .select({ botUserId: relaySlackWorkspaces.botUserId })
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, teamId))
            .limit(1);
          const workspace = workspaces[0];
          if (workspace && revokedBots.includes(workspace.botUserId)) {
            yield* deliveryService.revokeWorkspace({
              teamId,
              reason: "tokens_revoked",
              enqueueNotifications: true,
            });
          }
        }
        return HttpServerResponse.empty({ status: 200 });
      }

      // Edge fast-drop (zero Postgres queries).
      if (envelope.is_ext_shared_channel === true || event.is_ext_shared_channel === true) {
        return HttpServerResponse.empty({ status: 200 });
      }
      if (eventType !== "app_mention" && eventType !== "message") {
        return HttpServerResponse.empty({ status: 200 });
      }
      const subtype = readNonEmptyString(event.subtype);
      if (subtype !== null && subtype !== "file_share") {
        return HttpServerResponse.empty({ status: 200 });
      }
      if (readNonEmptyString(event.bot_id) !== null || event.bot_profile !== undefined) {
        return HttpServerResponse.empty({ status: 200 });
      }
      const userId = readNonEmptyString(event.user);
      const channelId = readNonEmptyString(event.channel);
      const ts = readNonEmptyString(event.ts);
      if (userId === null || channelId === null || ts === null) {
        return HttpServerResponse.empty({ status: 200 });
      }
      const eventTeam = readNonEmptyString(event.team);
      const userTeam = readNonEmptyString(event.user_team);
      const sourceTeam = readNonEmptyString(event.source_team);
      if (
        (eventTeam !== null && eventTeam !== teamId) ||
        (userTeam !== null && userTeam !== teamId) ||
        (sourceTeam !== null && sourceTeam !== teamId)
      ) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const channelType =
        readNonEmptyString(event.channel_type) ?? (channelId.startsWith("D") ? "im" : "channel");
      const isDm = channelType === "im" || channelId.startsWith("D");
      const explicitThreadTs = readNonEmptyString(event.thread_ts);
      const eventText = readNonEmptyString(event.text);
      const hasFiles = hasEventFiles(event.files);
      if (eventText === null && !hasFiles) {
        return HttpServerResponse.empty({ status: 200 });
      }
      const subteamIds = isDm ? [] : extractSubteamIds(eventText);

      // Zero-DB edge fast-drop: top-level non-DM message with no <!subteam^S...> token.
      if (
        eventType === "message" &&
        !isDm &&
        explicitThreadTs === null &&
        subteamIds.length === 0
      ) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const staleCutoffIso = DateTime.formatIso(
        DateTime.subtractDuration(now, SLACK_PROVISIONAL_TAKEOVER_WINDOW),
      );
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
      const threadTs = explicitThreadTs ?? ts;

      const targets: Array<ActiveInstallationTarget> = [];
      const seenInstallationIds = new Set<string>();
      const addTarget = (candidate: ActiveInstallationTarget | null): boolean => {
        if (
          candidate === null ||
          candidate.botUserId === userId ||
          seenInstallationIds.has(candidate.installationId) ||
          targets.length >= MAX_SLACK_FANOUT_TARGETS
        ) {
          return false;
        }
        seenInstallationIds.add(candidate.installationId);
        targets.push(candidate);
        return true;
      };
      let shouldNotifyOffline = isDm || eventType === "app_mention";

      if (isDm) {
        // 1. DM (D...) -> (team_id, event.user) active installation.
        const dmTarget = yield* lookupActiveByTeamAndUser(teamId, userId);
        if (dmTarget !== null && dmTarget.botUserId === userId) {
          return HttpServerResponse.empty({ status: 200 });
        }
        if (dmTarget !== null && dmTarget.dmChannelId !== channelId) {
          yield* db
            .update(relaySlackInstallations)
            .set({ dmChannelId: channelId, updatedAt: nowIso })
            .where(eq(relaySlackInstallations.installationId, dmTarget.installationId));
        }
        addTarget(dmTarget);
      } else {
        // Defer bot-addressed channel `message` events to Slack's paired `app_mention` event
        // so cross-owner tags (e.g. `@B3 Hub #growth` inside A's confirmed thread) and bot
        // mentions never dual-deliver to both A and B.
        if (eventType === "message" && eventText !== null && eventText.includes("<@")) {
          const workspaces = yield* db
            .select({ botUserId: relaySlackWorkspaces.botUserId })
            .from(relaySlackWorkspaces)
            .where(
              and(
                eq(relaySlackWorkspaces.teamId, teamId),
                eq(relaySlackWorkspaces.status, "active"),
              ),
            )
            .limit(1);
          const workspaceBotUserId = workspaces[0]?.botUserId;
          if (workspaceBotUserId !== undefined && mentionsUserId(eventText, workspaceBotUserId)) {
            return HttpServerResponse.empty({ status: 200 });
          }
        }

        let matchedSubteamIds: ReadonlySet<string> = new Set();
        let resolvedChannelTagTarget = false;

        // 2. Explicit <!subteam^S...> alias mention(s) (in message or app_mention), bounded fan-out.
        if (subteamIds.length > 0) {
          const aliasLookup = yield* lookupActiveBySubteamAliases(teamId, subteamIds);
          matchedSubteamIds = aliasLookup.matchedSubteamIds;
          for (const aliasTarget of aliasLookup.targets) {
            addTarget(aliasTarget);
          }
          if (targets.length === 0 && eventType === "message" && explicitThreadTs === null) {
            // 3. Top-level non-DM message with only unknown human subteam(s): drop silently with zero logging.
            return HttpServerResponse.empty({ status: 200 });
          }
        }

        // 4. app_mention with leading <#C...> / <#G...> channel tag -> Shared Hub Channel owner.
        if (eventType === "app_mention") {
          const leadingChannelTagId = extractLeadingChannelTagId(eventText);
          if (leadingChannelTagId !== null) {
            const channelTagTarget = yield* lookupActiveByChannelRoute(teamId, leadingChannelTagId);
            if (channelTagTarget !== null && channelTagTarget.botUserId !== userId) {
              resolvedChannelTagTarget = true;
              addTarget(channelTagTarget);
            }
          }
        }

        // 4b. Combined `@B3 Hub <hub>` + another installation's `<!subteam^S...>`: resolve the
        // secondary `@B3 Hub` target (confirmed thread / shared channel / owner) when `@B3 Hub`
        // does not solely prefix a matched subteam without an explicit Hub prefix after it.
        if (
          targets.length > 0 &&
          eventType === "app_mention" &&
          !resolvedChannelTagTarget &&
          targets.length < MAX_SLACK_FANOUT_TARGETS &&
          shouldResolveSecondaryBotTarget(eventText, targets[0]!.botUserId, matchedSubteamIds)
        ) {
          const existingRoute = yield* lookupActiveByThreadRoute(
            teamId,
            channelId,
            threadTs,
            nowIso,
          );
          const routeShadowedByCurrentFanout =
            existingRoute !== null &&
            seenInstallationIds.has(existingRoute.installationId) &&
            isRouteCreatedByCurrentMessage(existingRoute, ts, explicitThreadTs);
          if (
            existingRoute !== null &&
            existingRoute.confirmedAt !== null &&
            !routeShadowedByCurrentFanout
          ) {
            addTarget(existingRoute);
          } else {
            const sharedChannelTarget = yield* lookupActiveByChannelRoute(teamId, channelId);
            if (sharedChannelTarget !== null) {
              addTarget(sharedChannelTarget);
            } else if (
              existingRoute !== null &&
              !isStaleProvisionalRoute(existingRoute, staleCutoffIso) &&
              !seenInstallationIds.has(existingRoute.installationId)
            ) {
              addTarget(existingRoute);
            } else {
              const owner = yield* lookupActiveByTeamAndUser(teamId, userId);
              if (owner !== null && owner.hasEnabledHubs !== false) {
                addTarget(owner);
              }
            }
          }
        }

        if (targets.length > 0) {
          for (const explicitTarget of targets) {
            yield* recordExplicitTagRouteOrGrant({
              teamId,
              channelId,
              threadTs,
              messageTs: ts,
              target: explicitTarget,
              nowIso,
              staleCutoffIso,
              expiresAt,
            });
          }
          shouldNotifyOffline = true;
        } else {
          // 5. Confirmed thread route (confirmed_at IS NOT NULL) — single target only, never fan out.
          const existingRoute = yield* lookupActiveByThreadRoute(
            teamId,
            channelId,
            threadTs,
            nowIso,
          );
          if (existingRoute !== null && existingRoute.confirmedAt !== null) {
            if (addTarget(existingRoute)) {
              yield* touchThreadRoute({
                teamId,
                channelId,
                threadTs,
                messageTs: ts,
                installationId: existingRoute.installationId,
                environmentId: existingRoute.environmentId,
                nowIso,
                expiresAt,
              });
            }
          } else if (eventType === "app_mention") {
            // 6. app_mention in a Shared Hub Channel -> channel route owner.
            const sharedChannelTarget = yield* lookupActiveByChannelRoute(teamId, channelId);
            if (sharedChannelTarget !== null && sharedChannelTarget.botUserId !== userId) {
              addTarget(
                yield* claimOrTakeOverForMention({
                  teamId,
                  channelId,
                  threadTs,
                  messageTs: ts,
                  candidate: sharedChannelTarget,
                  existingRoute,
                  nowIso,
                  staleCutoffIso,
                  expiresAt,
                  senderUserId: userId,
                }),
              );
            } else if (
              existingRoute !== null &&
              !isStaleProvisionalRoute(existingRoute, staleCutoffIso)
            ) {
              // In-flight provisional route within 60s grace window: deliver to provisional owner.
              if (addTarget(existingRoute)) {
                yield* touchThreadRoute({
                  teamId,
                  channelId,
                  threadTs,
                  messageTs: ts,
                  installationId: existingRoute.installationId,
                  environmentId: existingRoute.environmentId,
                  nowIso,
                  expiresAt,
                });
              }
            } else {
              // 7. app_mention from an active installation owner unless explicitly 0-Hub (has_enabled_hubs = false).
              const owner = yield* lookupActiveByTeamAndUser(teamId, userId);
              if (owner !== null && owner.hasEnabledHubs !== false && owner.botUserId !== userId) {
                addTarget(
                  yield* claimOrTakeOverForMention({
                    teamId,
                    channelId,
                    threadTs,
                    messageTs: ts,
                    candidate: owner,
                    existingRoute,
                    nowIso,
                    staleCutoffIso,
                    expiresAt,
                    senderUserId: userId,
                  }),
                );
              }
            }
          }
          // 8. Otherwise (including 0-Hub installations): drop cleanly without touching thread routes.
        }
      }

      if (targets.length === 0) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const boundedJobs: Array<SlackDeliveryJob> = [];
      for (const target of targets) {
        const deliveryId = yield* random.uuidV4();
        const boundedJob = fitDeliveryJobToQueueLimit({
          deliveryId,
          ownerUserId: target.ownerUserId,
          environmentId: target.environmentId,
          environmentPublicKey: target.environmentPublicKey,
          envelope: {
            kind: "events_api",
            deliveryId,
            teamId,
            installationId: target.installationId,
            envelope,
          },
          ...(shouldNotifyOffline
            ? {
                offlineReply: {
                  kind: "events_api_notice" as const,
                  teamId,
                  installationId: target.installationId,
                  channelId,
                  threadTs,
                  isDm,
                },
              }
            : {}),
        });
        if (boundedJob !== null) {
          boundedJobs.push(boundedJob);
        }
      }
      if (boundedJobs.length === 0) {
        return HttpServerResponse.empty({ status: 413 });
      }

      for (const job of boundedJobs) {
        yield* queueSender.send(job);
      }
      return HttpServerResponse.empty({ status: 200 });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Failed to process Slack events_api webhook", {
          teamId,
          eventType,
          cause,
        }).pipe(Effect.as(HttpServerResponse.empty({ status: 500 }))),
      ),
    );
  });

  const handleInteractions: SlackWebhookIngest["Service"]["handleInteractions"] = Effect.fn(
    "relay.slack.webhooks.interactions",
  )(function* (request) {
    const verified = yield* verifyIncomingWebhook(request);
    if (!verified.ok) return verified.response;
    const { slackConfig, rawBody } = verified;

    const formParams = new URLSearchParams(rawBody);
    const rawPayload = formParams.get("payload");
    if (!rawPayload) {
      return HttpServerResponse.empty({ status: 400 });
    }
    const parsed = yield* decodeUnknownJson(rawPayload).pipe(Effect.result);
    if (Result.isFailure(parsed)) {
      return HttpServerResponse.empty({ status: 400 });
    }
    const payload = asRecord(parsed.success);
    if (payload === null) {
      return HttpServerResponse.empty({ status: 400 });
    }

    const apiAppId = readNonEmptyString(payload.api_app_id);
    if (apiAppId !== null && apiAppId !== slackConfig.appId) {
      return HttpServerResponse.empty({ status: 200 });
    }

    // Edge fast-drop (zero Postgres queries).
    if (
      isEnterpriseInstallEnvelope(payload) ||
      payload.is_ext_shared_channel === true ||
      payload.type !== "block_actions"
    ) {
      return HttpServerResponse.empty({ status: 200 });
    }

    const team = asRecord(payload.team);
    const channel = asRecord(payload.channel);
    const user = asRecord(payload.user);
    const message = asRecord(payload.message);
    if (channel?.is_ext_shared === true) {
      return HttpServerResponse.empty({ status: 200 });
    }

    const teamId = readNonEmptyString(team?.id);
    const channelId = readNonEmptyString(channel?.id);
    const userId = readNonEmptyString(user?.id);
    const messageTs = readNonEmptyString(message?.ts);
    if (teamId === null || channelId === null || userId === null || messageTs === null) {
      return HttpServerResponse.empty({ status: 200 });
    }
    const userTeamId = readNonEmptyString(user?.team_id);
    if (
      (userTeamId !== null && userTeamId !== teamId) ||
      user?.is_stranger === true ||
      user?.is_bot === true ||
      user?.deleted === true
    ) {
      return HttpServerResponse.empty({ status: 200 });
    }

    if (!(yield* rateLimiter.allowWebhookTeam(`slack-team:${teamId}`))) {
      return HttpServerResponse.jsonUnsafe(
        { error: "rate_limited" },
        {
          status: 429,
          headers: {
            "retry-after": String(SlackRateLimiter.SLACK_WEBHOOK_RATE_LIMIT.periodSeconds),
          },
        },
      );
    }

    return yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
      const explicitThreadTs = readNonEmptyString(message?.thread_ts);
      const primaryThreadTs = explicitThreadTs ?? messageTs;
      const isDm = channelId.startsWith("D");

      let target: ActiveInstallationTarget | null = null;
      let matchedThreadTs = primaryThreadTs;
      if (isDm) {
        const dmTarget = yield* lookupActiveByTeamAndUser(teamId, userId);
        if (
          dmTarget !== null &&
          dmTarget.dmChannelId === channelId &&
          dmTarget.botUserId !== userId
        ) {
          target = dmTarget;
        }
      } else {
        // Channel interactive callbacks require positive messageTs ownership in either an active
        // thread grant or an active thread route (never fall back to the thread owner or authorize
        // an unowned messageTs).
        const grantTarget = yield* lookupActiveByThreadGrantMessage(
          teamId,
          channelId,
          primaryThreadTs,
          messageTs,
          nowIso,
        );
        if (grantTarget !== null) {
          if (grantTarget.botUserId !== userId) {
            target = grantTarget;
            yield* upsertThreadGrant({
              teamId,
              channelId,
              threadTs: primaryThreadTs,
              messageTs,
              installationId: grantTarget.installationId,
              nowIso,
              expiresAt,
            });
          }
        } else {
          let routeTarget = yield* lookupActiveByThreadRouteMessage(
            teamId,
            channelId,
            primaryThreadTs,
            messageTs,
            nowIso,
          );
          if (routeTarget === null && explicitThreadTs !== null && explicitThreadTs !== messageTs) {
            routeTarget = yield* lookupActiveByThreadRouteMessage(
              teamId,
              channelId,
              messageTs,
              messageTs,
              nowIso,
            );
            if (routeTarget !== null) {
              matchedThreadTs = messageTs;
            }
          }
          if (routeTarget !== null && routeTarget.botUserId !== userId) {
            target = routeTarget;
            yield* touchThreadRoute({
              teamId,
              channelId,
              threadTs: matchedThreadTs,
              messageTs,
              installationId: routeTarget.installationId,
              environmentId: routeTarget.environmentId,
              nowIso,
              expiresAt,
            });
          }
        }
      }

      if (target === null) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const rawResponseUrl = readNonEmptyString(payload.response_url);
      const safeResponseUrl =
        rawResponseUrl !== null &&
        SlackDeliveryQueueConsumer.isAllowedSlackResponseUrl(rawResponseUrl)
          ? rawResponseUrl
          : undefined;

      // Never forward bearer response_url to the B3 environment; keep it strictly relay-side.
      const { response_url: _strippedResponseUrl, ...forwardedPayload } = payload;

      const deliveryId = yield* random.uuidV4();
      const boundedJob = fitDeliveryJobToQueueLimit({
        deliveryId,
        ownerUserId: target.ownerUserId,
        environmentId: target.environmentId,
        environmentPublicKey: target.environmentPublicKey,
        envelope: {
          kind: "interactive",
          deliveryId,
          teamId,
          installationId: target.installationId,
          payload: forwardedPayload,
        },
        offlineReply: {
          kind: "interactive_ephemeral",
          teamId,
          installationId: target.installationId,
          channelId,
          threadTs: matchedThreadTs,
          isDm,
          ...(safeResponseUrl !== undefined ? { responseUrl: safeResponseUrl } : {}),
        },
      });
      if (boundedJob === null) {
        return HttpServerResponse.empty({ status: 413 });
      }

      yield* queueSender.send(boundedJob);
      return HttpServerResponse.empty({ status: 200 });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Failed to process Slack interactive webhook", {
          teamId,
          cause,
        }).pipe(Effect.as(HttpServerResponse.empty({ status: 500 }))),
      ),
    );
  });

  return SlackWebhookIngest.of({ handleEvents, handleInteractions });
});

export const layer = Layer.effect(SlackWebhookIngest, make);

export const layerApi = HttpApiBuilder.group(
  RelayApi,
  "slackWebhooks",
  Effect.fnUntraced(function* (handlers) {
    const ingest = yield* SlackWebhookIngest;
    return handlers
      .handleRaw("events", ({ request }) => ingest.handleEvents(request))
      .handleRaw("interactions", ({ request }) => ingest.handleInteractions(request));
  }),
);
