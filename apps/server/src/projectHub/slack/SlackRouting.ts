import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { deriveSlackHandleFromProjectTitle } from "@t3tools/contracts/projectHub";

import { scrubInlineSecrets, truncateWithMarker } from "../projectHubUtils.ts";

export const MAX_SLACK_INBOUND_CHARS = 4000;
export const MAX_SLACK_FANOUT_TARGETS = 5;

export const SLACK_APP_MANIFEST_YAML = `display_information:
  name: B3 Project Hub
  description: Bridge Slack mentions and DMs to B3 Project Hub Coordinators
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: B3 Hub
    always_online: true
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - chat:write.customize
      - im:history
      - reactions:write
      - channels:history
      - channels:read
      - groups:history
      - groups:read
      - users:read
      - usergroups:read
      - usergroups:write
      - files:read
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
      - message.channels
      - message.groups
  interactivity:
    is_enabled: true
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
`;

export function buildSlackCreateAppUrl(manifestYaml: string = SLACK_APP_MANIFEST_YAML): string {
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(manifestYaml)}`;
}

const SLACK_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SLACK_USER_ID_PATTERN = /^U[A-Z0-9]{6,24}$/;
const SLACK_CHANNEL_ID_PATTERN = /^[CDG][A-Z0-9]{6,24}$/;
const SLACK_SUBTEAM_ID_PATTERN = /^S[A-Z0-9]{6,24}$/;
const SLACK_PERSONA_EMOJI_PATTERN = /^:[a-z0-9_+-]{1,100}:$/;
const SLACK_PERSONA_NAME_MAX_LENGTH = 80;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]/g;
const SLACK_SUBTEAM_MENTION_GLOBAL = /<!subteam\^(S[A-Z0-9]+)(?:\|[^>]*)?>/g;
const SLACK_LEADING_CHANNEL_LINK = /^<#([CG][A-Z0-9]+)(?:\|([^>]*))?>(?:\s*:?\s*([\s\S]*)|$)/;
const SLACK_LABELED_CHANNEL_SOURCE = "<#[CDG][A-Z0-9]+\\|([^>]+)>";
const SLACK_LABELED_CHANNEL_GLOBAL = new RegExp(SLACK_LABELED_CHANNEL_SOURCE, "g");
const SLACK_LABELED_CHANNEL_LEADING = new RegExp(`^${SLACK_LABELED_CHANNEL_SOURCE}`);

const RESERVED_SLACK_HANDLES: ReadonlySet<string> = new Set(["help", "hubs", "home", "link"]);

const CONVERSATIONAL_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "also",
  "an",
  "are",
  "btw",
  "can",
  "check",
  "context",
  "could",
  "did",
  "do",
  "does",
  "fix",
  "fyi",
  "get",
  "hello",
  "hey",
  "hi",
  "how",
  "i",
  "info",
  "is",
  "it",
  "just",
  "let",
  "list",
  "make",
  "no",
  "note",
  "ok",
  "okay",
  "ping",
  "please",
  "pls",
  "ps",
  "question",
  "re",
  "reminder",
  "run",
  "show",
  "status",
  "summary",
  "sure",
  "test",
  "thank",
  "thanks",
  "that",
  "the",
  "this",
  "tldr",
  "todo",
  "update",
  "wait",
  "warning",
  "we",
  "what",
  "when",
  "where",
  "who",
  "why",
  "would",
  "yes",
  "yo",
  "you",
]);

export function normalizeSlackHandle(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (!SLACK_HANDLE_PATTERN.test(normalized)) return null;
  if (RESERVED_SLACK_HANDLES.has(normalized)) return null;
  return normalized;
}

export function isValidSlackUserId(raw: string): boolean {
  return SLACK_USER_ID_PATTERN.test(raw.trim());
}

export function isValidSlackChannelId(raw: string): boolean {
  return SLACK_CHANNEL_ID_PATTERN.test(raw.trim());
}

export function isValidSlackSubteamId(raw: string): boolean {
  return SLACK_SUBTEAM_ID_PATTERN.test(raw.trim());
}

export function isValidSlackPersonaEmoji(raw: string): boolean {
  return SLACK_PERSONA_EMOJI_PATTERN.test(raw.trim());
}

export function sanitizeSlackPersonaName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw.replace(CONTROL_CHARS_PATTERN, "").trim();
  if (cleaned.length === 0) return null;
  const truncated = cleaned.slice(0, SLACK_PERSONA_NAME_MAX_LENGTH).trimEnd();
  return truncated.length > 0 ? truncated : null;
}

export function sanitizeSlackPersonaEmoji(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  return SLACK_PERSONA_EMOJI_PATTERN.test(trimmed) ? trimmed : null;
}

export function extractSubteamIds(rawText: string): ReadonlyArray<string> {
  const found: Array<string> = [];
  const seen = new Set<string>();
  for (const match of rawText.matchAll(SLACK_SUBTEAM_MENTION_GLOBAL)) {
    const id = match[1];
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}

const SLACK_SUBTEAM_STRIP_GLOBAL = /([ \t]*)<!subteam\^(S[A-Z0-9]+)(?:\|[^>]*)?>([ \t]*)/g;

function stripMatchedSubteamMentions(rawText: string, subteamIds: ReadonlySet<string>): string {
  const withoutSubteams = rawText.replace(
    SLACK_SUBTEAM_STRIP_GLOBAL,
    (full, before: string, id: string, after: string) => {
      if (!subteamIds.has(id)) return full;
      return before.length > 0 && after.length > 0 ? " " : "";
    },
  );
  return withoutSubteams.replace(/^[ \t]*[:,]?[ \t]*/, "").trim();
}

function stripBotMentionTokens(rawText: string, botUserId: string): string {
  if (botUserId.length === 0) return rawText.trim();
  const escapedId = escapeRegExp(botUserId);
  return rawText
    .replace(
      new RegExp(`([ \\t]*)<@${escapedId}(?:\\|[^>]*)?>([ \\t]*[:,]?[ \\t]*)`, "gu"),
      (_full, before: string, after: string) =>
        before.length > 0 && after.length > 0 && !after.includes(":") && !after.includes(",")
          ? " "
          : "",
    )
    .replace(/^[ \t]*[:,]?[ \t]*/, "")
    .trim();
}

export function extractAppIdFromAppToken(appToken: string): string | null {
  const match = /^xapp-\d+-([A-Z0-9]+)-/i.exec(appToken.trim());
  return match?.[1] ? match[1].toUpperCase() : null;
}

export function maskTokenLast4(token: string | null | undefined): string | null {
  if (token === null || token === undefined) return null;
  const trimmed = token.trim();
  if (trimmed.length < 4) return null;
  return trimmed.slice(-4);
}

export function unwrapSlackMrkdwn(raw: string, maxChars: number = MAX_SLACK_INBOUND_CHARS): string {
  // Unwrap Slack's <url|label>, <url>, and <mailto:addr|label> link tokens before decoding entities.
  const unwrapped = raw
    .replaceAll(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, "[$2]($1)")
    .replaceAll(/<(https?:\/\/[^|>\s]+)>/g, "$1")
    .replaceAll(/<mailto:([^|>\s]+)\|([^>]+)>/gi, "$2")
    .replaceAll(/<mailto:([^|>\s]+)>/gi, "$1")
    .replaceAll(SLACK_LABELED_CHANNEL_GLOBAL, "#$1")
    .replaceAll(/<#([CDG][A-Z0-9]+)(?:\|)?>/g, "#$1")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
  // Scrub before clipping so multi-line secrets (e.g. PEM keys) cannot lose their footer first.
  return truncateWithMarker(scrubInlineSecrets(unwrapped), maxChars).text;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface BotMentionContext {
  readonly stripped: string;
  readonly leadingOtherMentions: string;
  readonly mentionedBot: boolean;
  readonly botInLeadingCluster: boolean;
}

function extractBotMentionContext(rawText: string, botUserId: string): BotMentionContext {
  const escapedId = escapeRegExp(botUserId);
  const mentionAnywhere = new RegExp(`<@${escapedId}(?:\\|[^>]*)?>`, "u");
  const mentionedBot = mentionAnywhere.test(rawText);
  if (!mentionedBot) {
    return {
      stripped: rawText.trim(),
      leadingOtherMentions: "",
      mentionedBot: false,
      botInLeadingCluster: false,
    };
  }
  const leadingCluster = new RegExp(
    `^\\s*((?:(?:<@[UW][A-Z0-9_]+(?:\\|[^>]*)?>|<!subteam\\^S[A-Z0-9]+(?:\\|[^>]*)?>)[\\s,:;-]*)*?)<@${escapedId}(?:\\|[^>]*)?>\\s*[:,]?\\s*((?:(?:<@[UW][A-Z0-9_]+(?:\\|[^>]*)?>|<!subteam\\^S[A-Z0-9]+(?:\\|[^>]*)?>)[\\s,:;-]*)*)([\\s\\S]*)$`,
    "u",
  ).exec(rawText);
  if (leadingCluster !== null) {
    const beforeBot = (leadingCluster[1] ?? "").replace(/[\s,:;-]+$/, "").trim();
    const afterBotMentions = stripBotMentionTokens(
      (leadingCluster[2] ?? "").replace(/[\s,:;-]+$/, "").trim(),
      botUserId,
    );
    const leadingOtherMentions = [beforeBot, afterBotMentions]
      .filter((part) => part.length > 0)
      .join(" ");
    return {
      stripped: (leadingCluster[3] ?? "").trim(),
      leadingOtherMentions,
      mentionedBot: true,
      botInLeadingCluster: true,
    };
  }
  return {
    stripped: rawText.trim(),
    leadingOtherMentions: "",
    mentionedBot: true,
    botInLeadingCluster: false,
  };
}

function composeRoutedBody(leadingOtherMentions: string, bodyPart: string): string {
  const trimmedBody = bodyPart.trim();
  if (trimmedBody.length === 0) return "";
  if (leadingOtherMentions.length === 0) {
    return unwrapSlackMrkdwn(trimmedBody);
  }
  return unwrapSlackMrkdwn(`${leadingOtherMentions} ${trimmedBody}`);
}

export function mentionsSlackBot(rawText: string, botUserId: string): boolean {
  return extractBotMentionContext(rawText, botUserId).mentionedBot;
}

/**
 * Inside a bound channel thread, a message directed at another human (`<@U_OTHER> ...`) that does
 * not mention the bot is treated as human-to-human side-chatter and ignored.
 */
export function isHumanSideChatterInBoundThread(
  rawText: string,
  botUserId: string,
  matchedSubteamIds?: ReadonlySet<string>,
): boolean {
  const trimmed = rawText.trimStart();
  const leadingUser = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/u.exec(trimmed);
  if (leadingUser === null) return false;
  const targetUserId = leadingUser[1];
  if (targetUserId === undefined || targetUserId === botUserId) return false;
  const { mentionedBot } = extractBotMentionContext(rawText, botUserId);
  if (mentionedBot) return false;
  if (matchedSubteamIds !== undefined && matchedSubteamIds.size > 0) {
    if (extractSubteamIds(rawText).some((id) => matchedSubteamIds.has(id))) {
      return false;
    }
  }
  return true;
}

export function parseLinkCommand(rawText: string, botUserId: string): string | null {
  const { stripped, leadingOtherMentions } = extractBotMentionContext(rawText, botUserId);
  if (leadingOtherMentions.length > 0) return null;
  const match = /^link\s+([A-Za-z0-9-]+)$/i.exec(stripped);
  return match?.[1] ? match[1].toUpperCase() : null;
}

export interface SlackFileMetadata {
  readonly id: string;
  readonly name: string;
  readonly mimetype: string | null;
  readonly filetype: string | null;
  readonly size: number | null;
  readonly mode: string | null;
  readonly urlPrivateDownload: string | null;
  readonly urlPrivate: string | null;
}

const MAX_PARSED_SLACK_FILES_PER_MESSAGE = 20;

function readOptionalTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseSlackFiles(rawFiles: unknown): ReadonlyArray<SlackFileMetadata> {
  if (!Array.isArray(rawFiles)) return [];
  const files: Array<SlackFileMetadata> = [];
  for (const entry of rawFiles) {
    if (files.length >= MAX_PARSED_SLACK_FILES_PER_MESSAGE) break;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const id = readOptionalTrimmedString(rec.id) ?? "";
    const name =
      readOptionalTrimmedString(rec.name) ?? readOptionalTrimmedString(rec.title) ?? "attachment";
    const mimetype = readOptionalTrimmedString(rec.mimetype);
    const filetype = readOptionalTrimmedString(rec.filetype);
    const size =
      typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0
        ? Math.trunc(rec.size)
        : null;
    const mode = readOptionalTrimmedString(rec.mode);
    const urlPrivateDownload = readOptionalTrimmedString(rec.url_private_download);
    const urlPrivate = readOptionalTrimmedString(rec.url_private);
    if (
      id.length === 0 &&
      mimetype === null &&
      filetype === null &&
      urlPrivateDownload === null &&
      urlPrivate === null &&
      readOptionalTrimmedString(rec.name) === null &&
      readOptionalTrimmedString(rec.title) === null
    ) {
      continue;
    }
    files.push({
      id,
      name,
      mimetype,
      filetype,
      size,
      mode,
      urlPrivateDownload,
      urlPrivate,
    });
  }
  return files;
}

export interface SlackEventsApiEnvelope {
  readonly team_id?: string | undefined;
  readonly api_app_id?: string | undefined;
  readonly event_id?: string | undefined;
  readonly is_ext_shared_channel?: boolean | undefined;
  readonly event?:
    | {
        readonly type?: string | undefined;
        readonly subtype?: string | undefined;
        readonly user?: string | undefined;
        readonly bot_id?: string | undefined;
        readonly bot_profile?: unknown;
        readonly text?: string | undefined;
        readonly files?: ReadonlyArray<unknown> | undefined;
        readonly channel?: string | undefined;
        readonly channel_type?: string | undefined;
        readonly ts?: string | undefined;
        readonly thread_ts?: string | undefined;
        readonly team?: string | undefined;
        readonly user_team?: string | undefined;
        readonly source_team?: string | undefined;
        readonly is_ext_shared_channel?: boolean | undefined;
      }
    | undefined;
}

export interface PinnedSlackWorkspaceIdentity {
  readonly teamId: string;
  readonly appId: string;
  readonly botUserId: string;
}

export interface ValidatedSlackInboundEvent {
  readonly eventType: "app_mention" | "message";
  readonly subtype: string | null;
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  readonly channelType: string;
  readonly isDm: boolean;
  readonly userId: string;
  readonly ts: string;
  readonly threadTs: string;
  readonly rawText: string;
  readonly files: ReadonlyArray<SlackFileMetadata>;
}

export type SlackInboundValidationResult =
  | { readonly ok: true; readonly event: ValidatedSlackInboundEvent }
  | { readonly ok: false; readonly reason: string };

export function validateInboundSlackEvent(
  envelope: SlackEventsApiEnvelope,
  workspace: PinnedSlackWorkspaceIdentity,
): SlackInboundValidationResult {
  if (envelope.team_id !== workspace.teamId) {
    return { ok: false, reason: "team_mismatch" };
  }
  if (
    workspace.appId.length > 0 &&
    envelope.api_app_id !== undefined &&
    envelope.api_app_id !== workspace.appId
  ) {
    return { ok: false, reason: "app_mismatch" };
  }
  if (envelope.is_ext_shared_channel === true) {
    return { ok: false, reason: "external_shared_channel" };
  }
  const event = envelope.event;
  if (event === undefined) {
    return { ok: false, reason: "missing_event" };
  }
  if (event.type !== "app_mention" && event.type !== "message") {
    return { ok: false, reason: "unsupported_event_type" };
  }
  if (event.subtype !== undefined && event.subtype !== "" && event.subtype !== "file_share") {
    return { ok: false, reason: "unsupported_subtype" };
  }
  if (
    (typeof event.bot_id === "string" && event.bot_id.length > 0) ||
    event.bot_profile !== undefined
  ) {
    return { ok: false, reason: "bot_message" };
  }
  if (typeof event.user !== "string" || event.user.length === 0) {
    return { ok: false, reason: "missing_user" };
  }
  if (event.user === workspace.botUserId) {
    return { ok: false, reason: "self_echo" };
  }
  if (event.is_ext_shared_channel === true) {
    return { ok: false, reason: "external_shared_channel" };
  }
  if (event.user_team !== undefined && event.user_team !== workspace.teamId) {
    return { ok: false, reason: "external_user_team" };
  }
  if (event.source_team !== undefined && event.source_team !== workspace.teamId) {
    return { ok: false, reason: "external_source_team" };
  }
  if (event.team !== undefined && event.team !== workspace.teamId) {
    return { ok: false, reason: "external_event_team" };
  }
  if (typeof event.channel !== "string" || event.channel.length === 0) {
    return { ok: false, reason: "missing_channel" };
  }
  if (typeof event.ts !== "string" || event.ts.length === 0) {
    return { ok: false, reason: "missing_ts" };
  }
  const channelType = event.channel_type ?? (event.channel.startsWith("D") ? "im" : "channel");
  const isDm = channelType === "im" || event.channel.startsWith("D");
  const threadTs =
    typeof event.thread_ts === "string" && event.thread_ts.length > 0 ? event.thread_ts : event.ts;

  const subtype =
    typeof event.subtype === "string" && event.subtype.length > 0 ? event.subtype : null;
  const files = parseSlackFiles(event.files);

  return {
    ok: true,
    event: {
      eventType: event.type,
      subtype,
      teamId: workspace.teamId,
      appId: workspace.appId,
      channelId: event.channel,
      channelType,
      isDm,
      userId: event.user,
      ts: event.ts,
      threadTs,
      rawText: typeof event.text === "string" ? event.text : "",
      files,
    },
  };
}

export interface SlackRoutableHub {
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly handle: string | null;
  readonly homeChannelId: string | null;
  readonly aliasSubteamId?: string | null | undefined;
}

export function getEffectiveSlackHubTag(
  hub: Pick<SlackRoutableHub, "handle" | "projectTitle">,
): string | null {
  return hub.handle ?? deriveSlackHandleFromProjectTitle(hub.projectTitle);
}

function normalizeProjectTitleForMatch(title: string): string {
  return title.trim().replaceAll(/\s+/g, " ").toLowerCase();
}

export function matchSlackHubsByTarget(
  enabledHubs: ReadonlyArray<SlackRoutableHub>,
  rawTarget: string,
): ReadonlyArray<SlackRoutableHub> {
  const trimmed = rawTarget.trim().replace(/^[#@]/, "").trim();
  if (trimmed.length === 0) return [];
  const normalizedToken = trimmed.toLowerCase();
  const normalizedTitle = normalizeProjectTitleForMatch(trimmed);

  return enabledHubs.filter((hub) => {
    if (hub.handle !== null) {
      return hub.handle === normalizedToken;
    }
    const derivedSlug = deriveSlackHandleFromProjectTitle(hub.projectTitle);
    const hubTitle = normalizeProjectTitleForMatch(hub.projectTitle);
    return (
      (derivedSlug !== null && derivedSlug === normalizedToken) ||
      (hubTitle.length > 0 && hubTitle === normalizedTitle)
    );
  });
}

type PrefixMatchDelimiter = "symbol" | "colon" | "dash" | "bare";

interface PrefixMatchCandidate {
  readonly hub: SlackRoutableHub;
  readonly matchedTextLength: number;
  readonly delimiter: PrefixMatchDelimiter;
  readonly rawTag: string;
  readonly body: string;
}

function matchPrefixPattern(input: {
  readonly text: string;
  readonly pattern: string;
  readonly allowSymbol: boolean;
  readonly allowExplicit: boolean;
  readonly allowBare: boolean;
}): { readonly delimiter: PrefixMatchDelimiter; readonly body: string } | null {
  if (input.allowSymbol) {
    const symbolMatch = new RegExp(`^[#@]${input.pattern}:?(?:\\s+([\\s\\S]*)|$)`, "i").exec(
      input.text,
    );
    if (symbolMatch !== null) {
      return { delimiter: "symbol", body: symbolMatch[1] ?? "" };
    }
  }
  if (!input.allowExplicit) {
    return null;
  }
  const colonMatch = new RegExp(`^${input.pattern}:(?:\\s+([\\s\\S]*)|$)`, "i").exec(input.text);
  if (colonMatch !== null) {
    return { delimiter: "colon", body: colonMatch[1] ?? "" };
  }
  const dashMatch = new RegExp(
    `^${input.pattern}(?:\\s*(?:\\u2014|\\u2013)\\s*([\\s\\S]*)|\\s+-(?:\\s+([\\s\\S]*)|$))`,
    "i",
  ).exec(input.text);
  if (dashMatch !== null) {
    return { delimiter: "dash", body: dashMatch[1] ?? dashMatch[2] ?? "" };
  }
  if (!input.allowBare) {
    return null;
  }
  const bareMatch = new RegExp(`^${input.pattern}(?:\\s+([\\s\\S]*)|$)`, "i").exec(input.text);
  return bareMatch !== null ? { delimiter: "bare", body: bareMatch[1] ?? "" } : null;
}

function findBestPrefixMatches(
  stripped: string,
  enabledHubs: ReadonlyArray<SlackRoutableHub>,
  options: { readonly explicitOnly: boolean },
): ReadonlyArray<PrefixMatchCandidate> {
  // Slack encodes typed `#name` as `<#C...|name>` when a same-named channel exists.
  const text = stripped.replace(SLACK_LABELED_CHANNEL_LEADING, "#$1");
  let bestLength = 0;
  let bestMatches: Array<PrefixMatchCandidate> = [];

  for (const hub of enabledHubs) {
    let hubBest: PrefixMatchCandidate | null = null;
    const consider = (candidate: PrefixMatchCandidate) => {
      if (hubBest === null || candidate.matchedTextLength > hubBest.matchedTextLength) {
        hubBest = candidate;
      }
    };

    if (hub.handle !== null) {
      if (!RESERVED_SLACK_HANDLES.has(hub.handle)) {
        const matched = matchPrefixPattern({
          text,
          pattern: escapeRegExp(hub.handle),
          allowSymbol: true,
          allowExplicit: true,
          allowBare: !options.explicitOnly && !CONVERSATIONAL_STOPWORDS.has(hub.handle),
        });
        if (matched !== null) {
          consider({
            hub,
            matchedTextLength: hub.handle.length,
            delimiter: matched.delimiter,
            rawTag: hub.handle,
            body: matched.body,
          });
        }
      }
    } else {
      const derivedSlug = deriveSlackHandleFromProjectTitle(hub.projectTitle);
      if (derivedSlug !== null && !RESERVED_SLACK_HANDLES.has(derivedSlug)) {
        const isStopword = CONVERSATIONAL_STOPWORDS.has(derivedSlug);
        const matched = matchPrefixPattern({
          text,
          pattern: escapeRegExp(derivedSlug),
          allowSymbol: true,
          allowExplicit: !isStopword,
          allowBare: !options.explicitOnly && !isStopword,
        });
        if (matched !== null) {
          consider({
            hub,
            matchedTextLength: derivedSlug.length,
            delimiter: matched.delimiter,
            rawTag: derivedSlug,
            body: matched.body,
          });
        }
      }

      const trimmedTitle = hub.projectTitle.trim();
      if (trimmedTitle.length > 0) {
        const words = trimmedTitle.split(/\s+/);
        const normalizedTitle = words.join(" ").toLowerCase();
        if (
          normalizedTitle !== derivedSlug &&
          !RESERVED_SLACK_HANDLES.has(normalizedTitle) &&
          !(words.length === 1 && CONVERSATIONAL_STOPWORDS.has(normalizedTitle))
        ) {
          const matched = matchPrefixPattern({
            text,
            pattern: words.map(escapeRegExp).join("\\s+"),
            allowSymbol: false,
            allowExplicit: true,
            allowBare: !options.explicitOnly,
          });
          if (matched !== null) {
            consider({
              hub,
              matchedTextLength: normalizedTitle.length,
              delimiter: matched.delimiter,
              rawTag: trimmedTitle,
              body: matched.body,
            });
          }
        }
      }
    }

    if (hubBest !== null) {
      const candidate: PrefixMatchCandidate = hubBest;
      if (candidate.matchedTextLength > bestLength) {
        bestLength = candidate.matchedTextLength;
        bestMatches = [candidate];
      } else if (candidate.matchedTextLength === bestLength) {
        bestMatches.push(candidate);
      }
    }
  }

  return bestMatches;
}

function findLeadingHomeChannelMatch(
  stripped: string,
  enabledHubs: ReadonlyArray<SlackRoutableHub>,
): { readonly hub: SlackRoutableHub; readonly rawTag: string; readonly body: string } | null {
  const match = SLACK_LEADING_CHANNEL_LINK.exec(stripped);
  if (match === null) return null;
  const channelId = match[1];
  if (channelId === undefined) return null;
  const matchedHub = enabledHubs.find((hub) => hub.homeChannelId === channelId);
  if (matchedHub === undefined) return null;
  const label = match[2]?.trim() ?? "";
  return {
    hub: matchedHub,
    rawTag: label.length > 0 ? `#${label}` : `<#${channelId}>`,
    body: match[3] ?? "",
  };
}

export type SlackExplicitRouteMatchKind =
  | "subteam_alias"
  | "channel_tag"
  | "explicit_colon"
  | "explicit_handle"
  | "explicit_tag";

export interface SlackRouteTarget {
  readonly projectId: ProjectId;
  readonly handle: string | null;
  readonly body: string;
  readonly matchedBy:
    | "bound_thread"
    | SlackExplicitRouteMatchKind
    | "channel_home"
    | "single_dm_hub"
    | "single_hub";
}

export type SlackRouteDecision =
  | { readonly kind: "command"; readonly command: "help" | "hubs" | "home_off" | "home_show" }
  | { readonly kind: "command"; readonly command: "home_set"; readonly handle: string }
  | { readonly kind: "command"; readonly command: "link"; readonly code: string }
  | ({ readonly kind: "route" } & SlackRouteTarget)
  | {
      readonly kind: "route_many";
      readonly targets: ReadonlyArray<{
        readonly projectId: ProjectId;
        readonly handle: string | null;
        readonly body: string;
        readonly matchedBy: SlackExplicitRouteMatchKind;
      }>;
    }
  | {
      readonly kind: "bound_thread_conflict";
      readonly boundProjectId: ProjectId;
      readonly boundHandle: string | null;
      readonly requestedHandle: string;
    }
  | {
      readonly kind: "bound_hub_disabled";
      readonly boundProjectId: ProjectId;
    }
  | {
      readonly kind: "unknown_handle";
      readonly requestedHandle: string;
      readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
    }
  | {
      readonly kind: "ambiguous_tag";
      readonly requestedTag: string;
      readonly matchingHubs: ReadonlyArray<SlackRoutableHub>;
    }
  | {
      readonly kind: "empty_message";
      readonly projectId: ProjectId;
      readonly handle: string | null;
    }
  | {
      readonly kind: "ambiguous";
      readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
    };

type SubteamHubResolution =
  | { readonly kind: "none" }
  | {
      readonly kind: "ambiguous";
      readonly subteamId: string;
      readonly matchingHubs: ReadonlyArray<SlackRoutableHub>;
    }
  | {
      readonly kind: "matched";
      readonly hubs: ReadonlyArray<{
        readonly hub: SlackRoutableHub;
        readonly subteamId: string;
      }>;
    };

function resolveMatchedSubteamHubs(
  mentionedSubteamIds: ReadonlyArray<string>,
  enabledHubs: ReadonlyArray<SlackRoutableHub>,
): SubteamHubResolution {
  if (mentionedSubteamIds.length === 0) return { kind: "none" };
  const seenProjectIds = new Set<ProjectId>();
  const matched: Array<{ readonly hub: SlackRoutableHub; readonly subteamId: string }> = [];
  for (const subteamId of mentionedSubteamIds) {
    const hubsForSubteam = enabledHubs.filter((hub) => hub.aliasSubteamId === subteamId);
    if (hubsForSubteam.length > 1) {
      return {
        kind: "ambiguous",
        subteamId,
        matchingHubs: hubsForSubteam,
      };
    }
    const singleHub = hubsForSubteam[0];
    if (
      singleHub !== undefined &&
      !seenProjectIds.has(singleHub.projectId) &&
      matched.length < MAX_SLACK_FANOUT_TARGETS
    ) {
      seenProjectIds.add(singleHub.projectId);
      matched.push({ hub: singleHub, subteamId });
    }
  }
  return matched.length === 0 ? { kind: "none" } : { kind: "matched", hubs: matched };
}

function findAdditionalBotTargetedHub(input: {
  readonly botContext: BotMentionContext;
  readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
  readonly channelHomeHub: SlackRoutableHub | undefined;
  readonly boundProjectId: ProjectId | null;
  readonly alreadyMatchedProjectIds: ReadonlySet<ProjectId>;
}): {
  readonly hub: SlackRoutableHub;
  readonly matchedBy: Exclude<SlackExplicitRouteMatchKind, "subteam_alias">;
  readonly bodyPart: string;
} | null {
  if (!input.botContext.botInLeadingCluster) return null;
  const leadingChannelTag = findLeadingHomeChannelMatch(
    input.botContext.stripped,
    input.enabledHubs,
  );
  if (leadingChannelTag !== null) {
    // Explicit channel-ID match is terminal: never fall through to #label prefix matching.
    return input.alreadyMatchedProjectIds.has(leadingChannelTag.hub.projectId)
      ? null
      : {
          hub: leadingChannelTag.hub,
          matchedBy: "channel_tag",
          bodyPart: leadingChannelTag.body,
        };
  }
  const explicitOnly = input.boundProjectId !== null ? false : input.channelHomeHub !== undefined;
  const prefixMatches = findBestPrefixMatches(input.botContext.stripped, input.enabledHubs, {
    explicitOnly,
  });
  if (prefixMatches.length === 1) {
    const matched = prefixMatches[0]!;
    if (!input.alreadyMatchedProjectIds.has(matched.hub.projectId)) {
      return {
        hub: matched.hub,
        matchedBy:
          matched.delimiter === "colon"
            ? "explicit_colon"
            : matched.delimiter === "bare"
              ? "explicit_handle"
              : "explicit_tag",
        bodyPart: matched.body,
      };
    }
  }
  return null;
}

// Precedence: (0) explicit subteam alias(es) (with multi-Hub fan-out), (1) bound thread,
// (2) leading channel tag or handle/project prefix (longest-match), (3) channel home default,
// (4) single enabled Hub default, (5) stateless disambiguation hint.
export function resolveSlackRoute(input: {
  readonly rawText: string;
  readonly botUserId: string;
  readonly channelId: string;
  readonly isDm: boolean;
  readonly boundProjectId: ProjectId | null;
  readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
  readonly hasFiles?: boolean | undefined;
}): SlackRouteDecision {
  const allowEmptyBody = input.hasFiles === true;
  const botContext = extractBotMentionContext(input.rawText, input.botUserId);
  const { stripped, leadingOtherMentions, mentionedBot } = botContext;

  if (leadingOtherMentions.length === 0) {
    if (/^help$/i.test(stripped)) {
      return { kind: "command", command: "help" };
    }
    if (/^hubs$/i.test(stripped)) {
      return { kind: "command", command: "hubs" };
    }
    if (/^home\s+off$/i.test(stripped)) {
      return { kind: "command", command: "home_off" };
    }
    const singleHomeSetMatch = /^home\s+[#@]?([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})$/i.exec(stripped);
    if (singleHomeSetMatch?.[1] !== undefined) {
      return { kind: "command", command: "home_set", handle: singleHomeSetMatch[1].toLowerCase() };
    }
    const multiWordHomeSetMatch = /^home\s+(.+)$/i.exec(stripped);
    if (
      multiWordHomeSetMatch?.[1] !== undefined &&
      matchSlackHubsByTarget(input.enabledHubs, multiWordHomeSetMatch[1]).length > 0
    ) {
      return { kind: "command", command: "home_set", handle: multiWordHomeSetMatch[1].trim() };
    }
    if (/^home$/i.test(stripped)) {
      return { kind: "command", command: "home_show" };
    }
    const linkMatch = /^link\s+([A-Za-z0-9-]+)$/i.exec(stripped);
    if (linkMatch?.[1] !== undefined) {
      return { kind: "command", command: "link", code: linkMatch[1].toUpperCase() };
    }
  }

  const channelHomeHub = input.enabledHubs.find((hub) => hub.homeChannelId === input.channelId);

  // Precedence (0): Explicit Slack User Group alias (`<!subteam^S...>`) works without `@B3 Hub`
  // and fans out across multiple distinct tagged Hubs up to MAX_SLACK_FANOUT_TARGETS.
  const mentionedSubteamIds = extractSubteamIds(input.rawText);
  const subteamResolution = resolveMatchedSubteamHubs(mentionedSubteamIds, input.enabledHubs);
  if (subteamResolution.kind === "ambiguous") {
    return {
      kind: "ambiguous_tag",
      requestedTag: `@${subteamResolution.subteamId}`,
      matchingHubs: subteamResolution.matchingHubs,
    };
  }
  if (subteamResolution.kind === "matched") {
    const matchedSubteamIds = new Set(subteamResolution.hubs.map((entry) => entry.subteamId));
    const matchedProjectIds = new Set(subteamResolution.hubs.map((entry) => entry.hub.projectId));
    const additionalBotTarget =
      subteamResolution.hubs.length < MAX_SLACK_FANOUT_TARGETS
        ? findAdditionalBotTargetedHub({
            botContext,
            enabledHubs: input.enabledHubs,
            channelHomeHub,
            boundProjectId: input.boundProjectId,
            alreadyMatchedProjectIds: matchedProjectIds,
          })
        : null;

    const textWithoutBot = stripBotMentionTokens(input.rawText, input.botUserId);
    const residualAfterAllMatchedSubteams = stripMatchedSubteamMentions(
      textWithoutBot,
      matchedSubteamIds,
    );
    const hasMessageBody =
      additionalBotTarget !== null
        ? additionalBotTarget.bodyPart.trim().length > 0
        : residualAfterAllMatchedSubteams.length > 0;
    if (!hasMessageBody && !allowEmptyBody) {
      const firstHub = subteamResolution.hubs[0]!.hub;
      return {
        kind: "empty_message",
        projectId: firstHub.projectId,
        handle: firstHub.handle,
      };
    }

    const targets: Array<{
      readonly projectId: ProjectId;
      readonly handle: string | null;
      readonly body: string;
      readonly matchedBy: SlackExplicitRouteMatchKind;
    }> = subteamResolution.hubs.map(({ hub, subteamId }) => ({
      projectId: hub.projectId,
      handle: hub.handle,
      body: hasMessageBody
        ? unwrapSlackMrkdwn(stripMatchedSubteamMentions(textWithoutBot, new Set([subteamId])))
        : "",
      matchedBy: "subteam_alias" as const,
    }));

    if (additionalBotTarget !== null) {
      targets.push({
        projectId: additionalBotTarget.hub.projectId,
        handle: additionalBotTarget.hub.handle,
        body: composeRoutedBody(leadingOtherMentions, additionalBotTarget.bodyPart),
        matchedBy: additionalBotTarget.matchedBy,
      });
    }

    if (targets.length === 1) {
      const only = targets[0]!;
      return {
        kind: "route",
        projectId: only.projectId,
        handle: only.handle,
        body: only.body,
        matchedBy: only.matchedBy,
      };
    }
    return {
      kind: "route_many",
      targets,
    };
  }

  // Precedence (1): Bound thread -> pinned project_id (with explicit @bot <other-hub> override).
  if (input.boundProjectId !== null) {
    const boundHub = input.enabledHubs.find((hub) => hub.projectId === input.boundProjectId);
    if (boundHub === undefined) {
      return { kind: "bound_hub_disabled", boundProjectId: input.boundProjectId };
    }
    const leadingChannelTag = findLeadingHomeChannelMatch(stripped, input.enabledHubs);
    if (mentionedBot) {
      if (leadingChannelTag !== null) {
        const body = composeRoutedBody(leadingOtherMentions, leadingChannelTag.body);
        if (body.length === 0 && !allowEmptyBody) {
          return {
            kind: "empty_message",
            projectId: leadingChannelTag.hub.projectId,
            handle: leadingChannelTag.hub.handle,
          };
        }
        return {
          kind: "route",
          projectId: leadingChannelTag.hub.projectId,
          handle: leadingChannelTag.hub.handle,
          body,
          matchedBy:
            leadingChannelTag.hub.projectId !== boundHub.projectId ? "channel_tag" : "bound_thread",
        };
      }
      const matches = findBestPrefixMatches(stripped, input.enabledHubs, {
        explicitOnly: false,
      });
      if (matches.length === 1) {
        const matched = matches[0]!;
        const body = composeRoutedBody(leadingOtherMentions, matched.body);
        if (body.length === 0 && !allowEmptyBody) {
          return {
            kind: "empty_message",
            projectId: matched.hub.projectId,
            handle: matched.hub.handle,
          };
        }
        if (matched.hub.projectId !== boundHub.projectId) {
          return {
            kind: "route",
            projectId: matched.hub.projectId,
            handle: matched.hub.handle,
            body,
            matchedBy:
              matched.delimiter === "colon"
                ? "explicit_colon"
                : matched.delimiter === "bare"
                  ? "explicit_handle"
                  : "explicit_tag",
          };
        }
        return {
          kind: "route",
          projectId: boundHub.projectId,
          handle: boundHub.handle,
          body,
          matchedBy: "bound_thread",
        };
      }
      if (matches.length > 1) {
        return {
          kind: "ambiguous_tag",
          requestedTag: matches[0]!.rawTag,
          matchingHubs: matches.map((candidate) => candidate.hub),
        };
      }
      const body = composeRoutedBody(leadingOtherMentions, stripped);
      if (body.length === 0 && !allowEmptyBody) {
        return { kind: "empty_message", projectId: boundHub.projectId, handle: boundHub.handle };
      }
      return {
        kind: "route",
        projectId: boundHub.projectId,
        handle: boundHub.handle,
        body,
        matchedBy: "bound_thread",
      };
    }

    if (leadingChannelTag !== null) {
      if (leadingChannelTag.hub.projectId === boundHub.projectId) {
        const body = composeRoutedBody(leadingOtherMentions, leadingChannelTag.body);
        if (body.length === 0 && !allowEmptyBody) {
          return { kind: "empty_message", projectId: boundHub.projectId, handle: boundHub.handle };
        }
        return {
          kind: "route",
          projectId: boundHub.projectId,
          handle: boundHub.handle,
          body,
          matchedBy: "bound_thread",
        };
      }
      return {
        kind: "bound_thread_conflict",
        boundProjectId: boundHub.projectId,
        boundHandle: boundHub.handle,
        requestedHandle: leadingChannelTag.rawTag,
      };
    }

    const explicitMatches = findBestPrefixMatches(stripped, input.enabledHubs, {
      explicitOnly: true,
    });
    if (explicitMatches.length > 0) {
      const boundMatch = explicitMatches.find(
        (candidate) => candidate.hub.projectId === boundHub.projectId,
      );
      if (boundMatch !== undefined) {
        const body = composeRoutedBody(leadingOtherMentions, boundMatch.body);
        if (body.length === 0 && !allowEmptyBody) {
          return { kind: "empty_message", projectId: boundHub.projectId, handle: boundHub.handle };
        }
        return {
          kind: "route",
          projectId: boundHub.projectId,
          handle: boundHub.handle,
          body,
          matchedBy: "bound_thread",
        };
      }
      // Only treat explicit addressing as a conflict in a bound thread if it matches another enabled Hub;
      // everyday prefixes like "Also: ...", "FYI: ...", "Note: ...", or "Status: ..." route normally.
      return {
        kind: "bound_thread_conflict",
        boundProjectId: boundHub.projectId,
        boundHandle: boundHub.handle,
        requestedHandle: explicitMatches[0]!.rawTag,
      };
    }
    const body = composeRoutedBody(leadingOtherMentions, stripped);
    if (body.length === 0 && !allowEmptyBody) {
      return { kind: "empty_message", projectId: boundHub.projectId, handle: boundHub.handle };
    }
    return {
      kind: "route",
      projectId: boundHub.projectId,
      handle: boundHub.handle,
      body,
      matchedBy: "bound_thread",
    };
  }

  // Precedence (2a): Leading `<#C...>` channel link matched by `homeChannelId` before `#label` fallback.
  const leadingChannelTag = findLeadingHomeChannelMatch(stripped, input.enabledHubs);
  if (leadingChannelTag !== null) {
    const body = composeRoutedBody(leadingOtherMentions, leadingChannelTag.body);
    if (body.length === 0 && !allowEmptyBody) {
      return {
        kind: "empty_message",
        projectId: leadingChannelTag.hub.projectId,
        handle: leadingChannelTag.hub.handle,
      };
    }
    return {
      kind: "route",
      projectId: leadingChannelTag.hub.projectId,
      handle: leadingChannelTag.hub.handle,
      body,
      matchedBy: "channel_tag",
    };
  }

  // Precedence (2b): Leading handle or project-name prefix; require an explicit delimiter in a home channel.
  const prefixMatches = findBestPrefixMatches(stripped, input.enabledHubs, {
    explicitOnly: channelHomeHub !== undefined,
  });
  if (prefixMatches.length === 1) {
    const matched = prefixMatches[0]!;
    const body = composeRoutedBody(leadingOtherMentions, matched.body);
    if (body.length === 0 && !allowEmptyBody) {
      return {
        kind: "empty_message",
        projectId: matched.hub.projectId,
        handle: matched.hub.handle,
      };
    }
    return {
      kind: "route",
      projectId: matched.hub.projectId,
      handle: matched.hub.handle,
      body,
      matchedBy:
        matched.delimiter === "colon"
          ? "explicit_colon"
          : matched.delimiter === "bare"
            ? "explicit_handle"
            : "explicit_tag",
    };
  }
  if (prefixMatches.length > 1) {
    return {
      kind: "ambiguous_tag",
      requestedTag: prefixMatches[0]!.rawTag,
      matchingHubs: prefixMatches.map((candidate) => candidate.hub),
    };
  }

  // Trailing colon after a non-stopword single token errors cleanly on typos instead of falling through;
  // requires whitespace or end-of-string after `:` so URLs like `https://...` don't match.
  const explicitColonMatch = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,31}):(?:\s+([\s\S]*)|$)/.exec(stripped);
  const explicitColonHandle = explicitColonMatch?.[1]?.toLowerCase() ?? null;
  if (
    explicitColonHandle !== null &&
    !CONVERSATIONAL_STOPWORDS.has(explicitColonHandle) &&
    !RESERVED_SLACK_HANDLES.has(explicitColonHandle)
  ) {
    return {
      kind: "unknown_handle",
      requestedHandle: explicitColonHandle,
      enabledHubs: input.enabledHubs,
    };
  }

  // Precedence (3): Channel default (`home`).
  if (channelHomeHub !== undefined) {
    const body = composeRoutedBody(leadingOtherMentions, stripped);
    if (body.length === 0 && !allowEmptyBody) {
      return {
        kind: "empty_message",
        projectId: channelHomeHub.projectId,
        handle: channelHomeHub.handle,
      };
    }
    return {
      kind: "route",
      projectId: channelHomeHub.projectId,
      handle: channelHomeHub.handle,
      body,
      matchedBy: "channel_home",
    };
  }

  // Precedence (4): Single-enabled-hub default (when only 1 Hub is enabled for Slack).
  if (input.enabledHubs.length === 1) {
    const onlyHub = input.enabledHubs[0]!;
    const body = composeRoutedBody(leadingOtherMentions, stripped);
    if (body.length === 0 && !allowEmptyBody) {
      return { kind: "empty_message", projectId: onlyHub.projectId, handle: onlyHub.handle };
    }
    return {
      kind: "route",
      projectId: onlyHub.projectId,
      handle: onlyHub.handle,
      body,
      matchedBy: input.isDm ? "single_dm_hub" : "single_hub",
    };
  }

  // Precedence (5): Stateless threaded hint listing enabled Hubs.
  return {
    kind: "ambiguous",
    enabledHubs: input.enabledHubs,
  };
}

export type ExplicitSlackHubTarget =
  | { readonly kind: "command" }
  | {
      readonly kind: "single";
      readonly projectId: ProjectId;
      readonly matchedBy: "subteam_alias" | "channel_tag" | "explicit_prefix";
    }
  | {
      readonly kind: "many";
      readonly projectIds: ReadonlyArray<ProjectId>;
    }
  | {
      readonly kind: "ambiguous";
      readonly projectIds: ReadonlyArray<ProjectId>;
    }
  | { readonly kind: "none" };

/**
 * Resolves any explicit Hub target (`<!subteam^S...>`, leading `<#C...>`, or explicit
 * handle/project-name prefix) against ALL enabled Hubs before per-sender authorization filtering,
 * so addressing an unauthorized Hub never silently falls back to another Hub.
 */
export function resolveExplicitSlackHubTarget(input: {
  readonly rawText: string;
  readonly botUserId: string;
  readonly channelId: string;
  readonly boundProjectId: ProjectId | null;
  readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
}): ExplicitSlackHubTarget {
  const botContext = extractBotMentionContext(input.rawText, input.botUserId);
  const { stripped, leadingOtherMentions, mentionedBot } = botContext;

  if (leadingOtherMentions.length === 0) {
    if (
      /^help$/i.test(stripped) ||
      /^hubs$/i.test(stripped) ||
      /^home\s+off$/i.test(stripped) ||
      /^home\s+[#@]?([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})$/i.test(stripped) ||
      /^home$/i.test(stripped) ||
      /^link\s+([A-Za-z0-9-]+)$/i.test(stripped)
    ) {
      return { kind: "command" };
    }
    const multiWordHomeSetMatch = /^home\s+(.+)$/i.exec(stripped);
    if (
      multiWordHomeSetMatch?.[1] !== undefined &&
      matchSlackHubsByTarget(input.enabledHubs, multiWordHomeSetMatch[1]).length > 0
    ) {
      return { kind: "command" };
    }
  }

  const channelHomeHub = input.enabledHubs.find((hub) => hub.homeChannelId === input.channelId);
  const mentionedSubteamIds = extractSubteamIds(input.rawText);
  const subteamResolution = resolveMatchedSubteamHubs(mentionedSubteamIds, input.enabledHubs);
  if (subteamResolution.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      projectIds: subteamResolution.matchingHubs.map((hub) => hub.projectId),
    };
  }
  if (subteamResolution.kind === "matched") {
    const projectIds = subteamResolution.hubs.map((entry) => entry.hub.projectId);
    const additionalBotTarget =
      projectIds.length < MAX_SLACK_FANOUT_TARGETS
        ? findAdditionalBotTargetedHub({
            botContext,
            enabledHubs: input.enabledHubs,
            channelHomeHub,
            boundProjectId: input.boundProjectId,
            alreadyMatchedProjectIds: new Set(projectIds),
          })
        : null;
    if (additionalBotTarget !== null) {
      projectIds.push(additionalBotTarget.hub.projectId);
    }
    if (projectIds.length === 1) {
      return {
        kind: "single",
        projectId: projectIds[0]!,
        matchedBy: "subteam_alias",
      };
    }
    return {
      kind: "many",
      projectIds,
    };
  }

  const leadingChannelTag = findLeadingHomeChannelMatch(stripped, input.enabledHubs);
  if (leadingChannelTag !== null) {
    return {
      kind: "single",
      projectId: leadingChannelTag.hub.projectId,
      matchedBy: "channel_tag",
    };
  }

  const explicitOnly = input.boundProjectId !== null ? !mentionedBot : channelHomeHub !== undefined;
  const prefixMatches = findBestPrefixMatches(stripped, input.enabledHubs, {
    explicitOnly,
  });
  if (prefixMatches.length === 1) {
    return {
      kind: "single",
      projectId: prefixMatches[0]!.hub.projectId,
      matchedBy: "explicit_prefix",
    };
  }
  if (prefixMatches.length > 1) {
    return {
      kind: "ambiguous",
      projectIds: prefixMatches.map((candidate) => candidate.hub.projectId),
    };
  }

  return { kind: "none" };
}
