import {
  isProjectHubMaintainerReviewOutboxMessage,
  type ProjectOutboxAnswerActor,
  type ProjectOutboxOption,
} from "@t3tools/contracts/projectHub";

import { scrubInlineSecrets, truncateWithMarker } from "../projectHubUtils.ts";
import { isValidSlackUserId, type PinnedSlackWorkspaceIdentity } from "./SlackRouting.ts";

const SLACK_OUTBOX_OPTION_ACTION_PREFIX = "b3_outbox_opt:";
export const SLACK_ARTIFACT_LINK_ACTION_ID = "b3_artifact_link";
export const MAX_LINKED_TASK_IDS = 50;

export const MAX_SLACK_FALLBACK_CHARS = 3_900;
export const MAX_SLACK_SECTION_MRKDWN_CHARS = 2_900;
export const MAX_SLACK_BODY_SECTION_BLOCKS = 4;
export const MAX_SLACK_TOTAL_BODY_MRKDWN_CHARS = 11_000;
const MAX_SLACK_BUTTON_TEXT_CHARS = 75;
const SLACK_CODE_FENCE = "```";
const SLACK_CODE_FENCE_CLOSE_SUFFIX = `\n${SLACK_CODE_FENCE}`;
const MAX_FENCE_REOPEN_INFO_CHARS = 40;
const FENCE_REOPEN_RESERVE_CHARS = 32;

const FENCED_CODE_BLOCK_PATTERN = /```[^\n]*\n[\s\S]*?```|```[\s\S]*?```/g;
const INLINE_CODE_SPAN_PATTERN = /``[^\n]+?``|`[^`\n]+`/g;
const SLACK_TOKEN_PATTERN =
  /<(?:@[UW][A-Z0-9]+|#[CDG][A-Z0-9]+|![^>\n]+|https?:\/\/[^>\s]+|mailto:[^>\s]+)(?:\|[^>\n]+)?>/gi;
const MARKDOWN_LINK_PATTERN =
  /\[((?:[^[\]\n]|\[[^[\]\n]*\])+)\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const ATX_HEADING_PATTERN = /^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm;
const BOLD_ASTERISK_PATTERN = /(?<!\*)\*\*(?=\S)([^\n]*?\S)\*\*(?!\*)/g;
const BOLD_UNDERSCORE_PATTERN = /(^|[^\w])__(?=\S)([^\n]*?\S)__(?!\w)/g;
const STRIKETHROUGH_PATTERN = /(?<!~)~~(?=\S)([^\n]*?\S)~~(?!~)/g;

const formatInlineMarkdownToMrkdwn = (segment: string): string =>
  segment
    .replace(BOLD_ASTERISK_PATTERN, "*$1*")
    .replace(BOLD_UNDERSCORE_PATTERN, "$1*$2*")
    .replace(STRIKETHROUGH_PATTERN, "~$1~");

/** Converts common Markdown constructs to Slack mrkdwn while preserving code spans and Slack tokens. */
export function markdownToSlackMrkdwn(
  text: string,
  options?: { readonly stripPlainAsterisks?: boolean | undefined },
): string {
  if (text.length === 0) return text;

  let sentinel = "\uE000";
  while (text.includes(sentinel)) {
    sentinel += "\uE000";
  }
  const placeholders: Array<string> = [];
  const stash = (raw: string): string => {
    const id = placeholders.length;
    placeholders.push(raw);
    return `${sentinel}${id}${sentinel}`;
  };
  const stripPlainAsterisks = options?.stripPlainAsterisks === true;
  const formatInline = (segment: string): string => {
    const formatted = formatInlineMarkdownToMrkdwn(segment);
    return stripPlainAsterisks ? formatted.replace(/\*([^*\n]+)\*/g, "$1") : formatted;
  };

  let out = text.replace(FENCED_CODE_BLOCK_PATTERN, (match) => stash(match));
  out = out.replace(INLINE_CODE_SPAN_PATTERN, (match) => stash(match));
  out = out.replace(SLACK_TOKEN_PATTERN, (match) => stash(match));
  out = out.replace(MARKDOWN_LINK_PATTERN, (_match, label: string, url: string) =>
    stash(`<${url}|${formatInline(label)}>`),
  );
  out = formatInline(out);
  out = out.replace(ATX_HEADING_PATTERN, (_match, heading: string) => {
    const flattened = heading.replace(/\*([^*\n]+)\*/g, "$1").trim();
    return flattened.length > 0 ? (stripPlainAsterisks ? flattened : `*${flattened}*`) : "";
  });

  for (let i = placeholders.length - 1; i >= 0; i -= 1) {
    out = out.replaceAll(`${sentinel}${i}${sentinel}`, () => placeholders[i]!);
  }
  return out;
}

const SENSITIVE_OUTBOX_KEY_PATTERN =
  /(?:^|[:_-])(maintainer-review|provider-approval|execution-approval|request_secret|request-secret)(?:$|[:_-])/i;

export interface SlackPlainTextObject {
  readonly type: "plain_text";
  readonly text: string;
  readonly emoji?: boolean | undefined;
}

export interface SlackMrkdwnTextObject {
  readonly type: "mrkdwn";
  readonly text: string;
}

export interface SlackButtonElement {
  readonly type: "button";
  readonly text: SlackPlainTextObject;
  readonly action_id: string;
  readonly value?: string | undefined;
  readonly url?: string | undefined;
  readonly style?: "primary" | "danger" | undefined;
}

export interface SlackSectionBlock {
  readonly type: "section";
  readonly block_id?: string | undefined;
  readonly text: SlackMrkdwnTextObject;
}

export interface SlackContextBlock {
  readonly type: "context";
  readonly block_id?: string | undefined;
  readonly elements: ReadonlyArray<SlackMrkdwnTextObject | SlackPlainTextObject>;
}

export interface SlackActionsBlock {
  readonly type: "actions";
  readonly block_id?: string | undefined;
  readonly elements: ReadonlyArray<SlackButtonElement>;
}

export type SlackBlock = SlackSectionBlock | SlackContextBlock | SlackActionsBlock;

export interface SlackInteractiveEnvelope {
  readonly type?: string | undefined;
  readonly api_app_id?: string | undefined;
  readonly is_enterprise_install?: boolean | undefined;
  readonly team?: { readonly id?: string | undefined } | undefined;
  readonly user?:
    | {
        readonly id?: string | undefined;
        readonly username?: string | undefined;
        readonly name?: string | undefined;
        readonly team_id?: string | undefined;
      }
    | undefined;
  readonly channel?: { readonly id?: string | undefined } | undefined;
  readonly container?:
    | {
        readonly channel_id?: string | undefined;
        readonly message_ts?: string | undefined;
        readonly thread_ts?: string | undefined;
        readonly is_ephemeral?: boolean | undefined;
      }
    | undefined;
  readonly message?:
    | {
        readonly ts?: string | undefined;
        readonly thread_ts?: string | undefined;
      }
    | undefined;
  readonly actions?:
    | ReadonlyArray<{
        readonly action_id?: string | undefined;
        readonly block_id?: string | undefined;
        readonly type?: string | undefined;
        readonly value?: string | undefined;
      }>
    | undefined;
}

export type ValidatedSlackBlockAction =
  | { readonly kind: "artifact_link" }
  | {
      readonly kind: "outbox_option";
      readonly teamId: string;
      readonly channelId: string;
      readonly messageTs: string;
      readonly userId: string;
      readonly actionId: string;
      readonly opaqueHandle: string;
    };

export type SlackInteractiveValidationResult =
  | { readonly ok: true; readonly action: ValidatedSlackBlockAction }
  | { readonly ok: false; readonly reason: string };

export function validateInteractiveBlockAction(
  envelope: SlackInteractiveEnvelope,
  workspace: PinnedSlackWorkspaceIdentity,
): SlackInteractiveValidationResult {
  if (envelope.type !== "block_actions") {
    return { ok: false, reason: "unsupported_interaction_type" };
  }
  if (envelope.is_enterprise_install === true) {
    return { ok: false, reason: "enterprise_install_unsupported" };
  }
  if (envelope.team?.id !== workspace.teamId) {
    return { ok: false, reason: "team_mismatch" };
  }
  if (workspace.appId.length > 0 && envelope.api_app_id !== workspace.appId) {
    return { ok: false, reason: "app_mismatch" };
  }
  const userId = envelope.user?.id;
  if (typeof userId !== "string" || userId.length === 0) {
    return { ok: false, reason: "missing_user" };
  }
  if (userId === workspace.botUserId) {
    return { ok: false, reason: "self_echo" };
  }
  if (envelope.user?.team_id !== undefined && envelope.user.team_id !== workspace.teamId) {
    return { ok: false, reason: "external_user_team" };
  }
  if (envelope.container?.is_ephemeral === true) {
    return { ok: false, reason: "ephemeral_message" };
  }

  const channelFromEnvelope = envelope.channel?.id;
  const channelFromContainer = envelope.container?.channel_id;
  if (
    typeof channelFromEnvelope === "string" &&
    channelFromEnvelope.length > 0 &&
    typeof channelFromContainer === "string" &&
    channelFromContainer.length > 0 &&
    channelFromEnvelope !== channelFromContainer
  ) {
    return { ok: false, reason: "mismatched_channel" };
  }
  const channelId =
    typeof channelFromEnvelope === "string" && channelFromEnvelope.length > 0
      ? channelFromEnvelope
      : typeof channelFromContainer === "string" && channelFromContainer.length > 0
        ? channelFromContainer
        : null;
  if (channelId === null) {
    return { ok: false, reason: "missing_channel" };
  }

  const tsFromMessage = envelope.message?.ts;
  const tsFromContainer = envelope.container?.message_ts;
  if (
    typeof tsFromMessage === "string" &&
    tsFromMessage.length > 0 &&
    typeof tsFromContainer === "string" &&
    tsFromContainer.length > 0 &&
    tsFromMessage !== tsFromContainer
  ) {
    return { ok: false, reason: "mismatched_message_ts" };
  }
  const messageTs =
    typeof tsFromMessage === "string" && tsFromMessage.length > 0
      ? tsFromMessage
      : typeof tsFromContainer === "string" && tsFromContainer.length > 0
        ? tsFromContainer
        : null;
  if (messageTs === null) {
    return { ok: false, reason: "missing_message_ts" };
  }

  const action = envelope.actions?.[0];
  if (action === undefined || typeof action.action_id !== "string") {
    return { ok: false, reason: "missing_action" };
  }
  if (action.action_id === SLACK_ARTIFACT_LINK_ACTION_ID) {
    return { ok: true, action: { kind: "artifact_link" } };
  }
  if (!action.action_id.startsWith(SLACK_OUTBOX_OPTION_ACTION_PREFIX)) {
    return { ok: false, reason: "unsupported_action" };
  }
  if (typeof action.value !== "string" || action.value.trim().length === 0) {
    return { ok: false, reason: "missing_action_value" };
  }

  return {
    ok: true,
    action: {
      kind: "outbox_option",
      teamId: workspace.teamId,
      channelId,
      messageTs,
      userId,
      actionId: action.action_id,
      opaqueHandle: action.value.trim(),
    },
  };
}

/** Scrubs inline secrets across every Block Kit text field at the outbound Slack boundary. */
export function scrubSlackBlocks(blocks: ReadonlyArray<SlackBlock>): ReadonlyArray<SlackBlock> {
  return blocks.map((block): SlackBlock => {
    switch (block.type) {
      case "section":
        return {
          ...block,
          text: {
            ...block.text,
            text: scrubInlineSecrets(block.text.text),
          },
        };
      case "context":
        return {
          ...block,
          elements: block.elements.map((element) => ({
            ...element,
            text: scrubInlineSecrets(element.text),
          })),
        };
      case "actions":
        return {
          ...block,
          elements: block.elements.map((element) => ({
            ...element,
            text: {
              ...element.text,
              text: scrubInlineSecrets(element.text.text),
            },
          })),
        };
    }
  });
}

/**
 * Hard security fence: Maintainer-review cards, provider execution approvals, and `request_secret`
 * prompts NEVER render interactive Slack approve buttons and are rejected server-side if forged.
 */
export function isSlackInteractiveOutboxFenced(message: {
  readonly id: string;
  readonly dedupeKey?: string | null | undefined;
  readonly options?: ReadonlyArray<{ readonly id: string }> | undefined;
}): boolean {
  if (isProjectHubMaintainerReviewOutboxMessage(message)) return true;
  if (SENSITIVE_OUTBOX_KEY_PATTERN.test(message.id)) return true;
  if (message.dedupeKey != null && SENSITIVE_OUTBOX_KEY_PATTERN.test(message.dedupeKey)) {
    return true;
  }
  return message.options?.some((option) => SENSITIVE_OUTBOX_KEY_PATTERN.test(option.id)) === true;
}

export interface StoredSlackActionHandles {
  readonly revision: number;
  readonly handles: Readonly<Record<string, string>>;
}

export function parseStoredActionHandles(
  raw: string | null | undefined,
): StoredSlackActionHandles | null {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed as { readonly revision?: unknown; readonly handles?: unknown };
    if (
      typeof candidate.revision !== "number" ||
      !Number.isSafeInteger(candidate.revision) ||
      candidate.revision < 0
    ) {
      return null;
    }
    if (
      candidate.handles === null ||
      typeof candidate.handles !== "object" ||
      Array.isArray(candidate.handles)
    ) {
      return null;
    }
    const handles: Record<string, string> = {};
    for (const [key, value] of Object.entries(candidate.handles as Record<string, unknown>)) {
      if (key.length > 0 && typeof value === "string" && value.length > 0) {
        handles[key] = value;
      }
    }
    if (Object.keys(handles).length === 0) return null;
    return { revision: candidate.revision, handles };
  } catch {
    return null;
  }
}

export function resolveOpaqueActionHandle(
  stored: StoredSlackActionHandles,
  opaqueHandle: string,
): { readonly optionId: string; readonly expectedRevision: number } | null {
  if (!Object.hasOwn(stored.handles, opaqueHandle)) return null;
  const optionId = stored.handles[opaqueHandle];
  if (typeof optionId !== "string" || optionId.length === 0) return null;
  return { optionId, expectedRevision: stored.revision };
}

export type SlackOutboxCardState =
  | { readonly kind: "plain" }
  | { readonly kind: "fenced_review" }
  | {
      readonly kind: "open_options";
      readonly options: ReadonlyArray<ProjectOutboxOption>;
      readonly optionHandles: ReadonlyMap<string, string>;
    }
  | {
      readonly kind: "answered";
      readonly chosenLabel: string;
      readonly actorLabel: string;
    }
  | { readonly kind: "dismissed" };

export type SlackArtifactLinkInfo =
  | { readonly kind: "shared"; readonly title: string; readonly shareUrl: string }
  | { readonly kind: "unshared"; readonly title: string };

export interface RenderedSlackOutboxMessage {
  readonly text: string;
  readonly blocks: ReadonlyArray<SlackBlock>;
}

const truncateButtonText = (label: string): string => {
  const cleaned = label.replaceAll(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_SLACK_BUTTON_TEXT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SLACK_BUTTON_TEXT_CHARS - 1).trimEnd()}…`;
};

export function formatSlackOutboxAnswerActorLabel(
  actor: ProjectOutboxAnswerActor | null | undefined,
): string {
  if (actor?.method === "slack" && actor.subject.startsWith("slack:")) {
    const userId = actor.subject.slice("slack:".length).trim();
    if (isValidSlackUserId(userId)) {
      return `<@${userId}>`;
    }
  }
  return "B3 user";
}

interface OpenCodeFence {
  readonly reopenHeader: string;
  readonly openStart: number;
  readonly openLineEnd: number;
  readonly startsOwnLine: boolean;
}

const safeUtf16CutIndex = (text: string, limit: number): number => {
  if (limit <= 0) return 0;
  if (limit >= text.length) return text.length;
  const prev = text.charCodeAt(limit - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? limit - 1 : limit;
};

/** Tracks triple-backtick fence parity across any column or indent to match `FENCED_CODE_BLOCK_PATTERN`. */
const scanOpenCodeFence = (text: string): OpenCodeFence | null => {
  let open: OpenCodeFence | null = null;
  let idx = text.indexOf(SLACK_CODE_FENCE);
  while (idx !== -1) {
    if (open === null) {
      const lineStart = text.lastIndexOf("\n", idx - 1) + 1;
      const lineEndRaw = text.indexOf("\n", idx + SLACK_CODE_FENCE.length);
      const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
      const startsOwnLine = text.slice(lineStart, idx).trim().length === 0;
      const info = text.slice(idx + SLACK_CODE_FENCE.length, lineEnd).trim();
      const isSimpleLangTag =
        info.length > 0 &&
        info.length <= MAX_FENCE_REOPEN_INFO_CHARS &&
        /^[A-Za-z0-9_+.#-]+$/.test(info);
      open = {
        reopenHeader: isSimpleLangTag ? `${SLACK_CODE_FENCE}${info}` : SLACK_CODE_FENCE,
        openStart: lineStart,
        openLineEnd: lineEnd,
        startsOwnLine,
      };
    } else {
      open = null;
    }
    idx = text.indexOf(SLACK_CODE_FENCE, idx + SLACK_CODE_FENCE.length);
  }
  return open;
};

const findSplitPoint = (
  text: string,
  limit: number,
  minUsefulPos: number,
): { readonly cut: number; readonly skip: number } => {
  const minPos = Math.min(limit, Math.max(1, minUsefulPos));
  for (const [sep, skip] of [
    ["\n\n", 2],
    ["\n", 1],
    [" ", 1],
  ] as const) {
    const idx = text.lastIndexOf(sep, limit);
    if (idx >= minPos && text.slice(0, idx).trim().length > 0) {
      return { cut: idx, skip };
    }
  }
  return { cut: Math.max(1, safeUtf16CutIndex(text, limit)), skip: 0 };
};

const stripLeadingClosingFence = (tail: string): string | null => {
  const newlineIdx = tail.indexOf("\n");
  const firstLine = newlineIdx === -1 ? tail : tail.slice(0, newlineIdx);
  if (!/^[ \t]*```[ \t]*$/.test(firstLine)) return null;
  return newlineIdx === -1 ? "" : tail.slice(newlineIdx + 1).replace(/^\n+/, "");
};

const truncateFinalSlackChunk = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const initial = truncateWithMarker(text, maxChars, { trim: false });
  if (scanOpenCodeFence(initial.text) === null) return initial.text;
  const reducedBudget = maxChars - SLACK_CODE_FENCE_CLOSE_SUFFIX.length;
  if (reducedBudget <= 0) return initial.text;

  const reduced = truncateWithMarker(text, reducedBudget, {
    trim: false,
    newlineBeforeMarker: true,
  });
  const markerIndex = reduced.text.lastIndexOf("\n...[truncated]");
  if (markerIndex < 0) return initial.text;

  const kept = reduced.text.slice(0, markerIndex);
  const markerPart = reduced.text.slice(markerIndex);
  const keptOpenFence = scanOpenCodeFence(kept);
  if (keptOpenFence === null) return reduced.text;
  if (
    keptOpenFence.startsOwnLine &&
    keptOpenFence.openStart > 0 &&
    kept.slice(keptOpenFence.openLineEnd).trim().length === 0
  ) {
    return `${kept.slice(0, keptOpenFence.openStart).trimEnd()}${markerPart}`;
  }
  if (kept.length + SLACK_CODE_FENCE_CLOSE_SUFFIX.length + markerPart.length <= maxChars) {
    return `${kept}${SLACK_CODE_FENCE_CLOSE_SUFFIX}${markerPart}`;
  }
  return initial.text;
};

/**
 * Splits Slack mrkdwn across up to `maxBlocks` section blocks while respecting Slack's per-section
 * character cap, preferring paragraph/line breaks, and cleanly closing/reopening fenced code blocks.
 */
export function splitSlackMrkdwnSections(
  text: string,
  options?: {
    readonly maxSectionChars?: number | undefined;
    readonly maxBlocks?: number | undefined;
    readonly maxTotalChars?: number | undefined;
  },
): ReadonlyArray<string> {
  const maxSectionChars = options?.maxSectionChars ?? MAX_SLACK_SECTION_MRKDWN_CHARS;
  const maxBlocks = Math.max(1, options?.maxBlocks ?? MAX_SLACK_BODY_SECTION_BLOCKS);
  const maxTotalChars = options?.maxTotalChars ?? MAX_SLACK_TOTAL_BODY_MRKDWN_CHARS;

  if (text.length <= Math.min(maxSectionChars, maxTotalChars)) {
    return [text];
  }

  const chunks: Array<string> = [];
  let remaining = text;
  let remainingTotalBudget = maxTotalChars;

  for (let blockIndex = 0; blockIndex < maxBlocks && remaining.trim().length > 0; blockIndex += 1) {
    const maxChunk = Math.min(maxSectionChars, remainingTotalBudget);
    if (remaining.length <= maxChunk) {
      chunks.push(remaining);
      break;
    }

    const chunksLeft = maxBlocks - 1 - blockIndex;
    if (chunksLeft === 0 || remainingTotalBudget <= maxSectionChars) {
      const finalChunk = truncateFinalSlackChunk(remaining, maxChunk);
      if (finalChunk.trim().length > 0) chunks.push(finalChunk);
      break;
    }

    const pickCandidate = (limit: number) => {
      const minPos =
        remaining.length > remainingTotalBudget
          ? Math.floor(limit * 0.5)
          : Math.max(
              1,
              remaining.length -
                Math.min(
                  chunksLeft,
                  Math.max(1, Math.ceil(remaining.length / maxSectionChars) - 1),
                ) *
                  Math.max(1, maxSectionChars - FENCE_REOPEN_RESERVE_CHARS),
            );
      let split = findSplitPoint(remaining, limit, minPos < limit ? minPos : 1);
      let candidate = remaining.slice(0, split.cut);
      let openFence = scanOpenCodeFence(candidate);
      if (
        openFence !== null &&
        openFence.startsOwnLine &&
        openFence.openStart > 0 &&
        candidate.slice(openFence.openLineEnd).trim().length === 0
      ) {
        const before =
          remaining[openFence.openStart - 1] === "\n"
            ? { cut: openFence.openStart - 1, skip: 1 }
            : { cut: openFence.openStart, skip: 0 };
        if (before.cut > 0 && remaining.slice(0, before.cut).trim().length > 0) {
          split = before;
          candidate = remaining.slice(0, split.cut);
          openFence = null;
        }
      }
      return { split, candidate, openFence };
    };

    let chosen = pickCandidate(maxChunk);
    if (
      chosen.openFence !== null &&
      chosen.candidate.length + SLACK_CODE_FENCE_CLOSE_SUFFIX.length > maxChunk &&
      maxChunk > SLACK_CODE_FENCE_CLOSE_SUFFIX.length
    ) {
      chosen = pickCandidate(maxChunk - SLACK_CODE_FENCE_CLOSE_SUFFIX.length);
    }

    const canCloseFence =
      chosen.openFence !== null &&
      chosen.candidate.length + SLACK_CODE_FENCE_CLOSE_SUFFIX.length <= maxChunk;
    const chunkText = canCloseFence
      ? `${chosen.candidate}${SLACK_CODE_FENCE_CLOSE_SUFFIX}`
      : chosen.candidate;
    if (chunkText.trim().length > 0) {
      chunks.push(chunkText);
      remainingTotalBudget -= chunkText.length;
    }

    const tail = remaining.slice(chosen.split.cut + chosen.split.skip);
    if (canCloseFence && chosen.openFence !== null && tail.trim().length > 0) {
      const afterClosingFence = stripLeadingClosingFence(tail);
      remaining =
        afterClosingFence !== null
          ? afterClosingFence
          : `${chosen.openFence.reopenHeader}\n${tail}`;
    } else {
      remaining = tail;
    }
  }

  return chunks.length > 0 ? chunks : [""];
}

export function renderSlackOutboxCard(input: {
  readonly title: string;
  readonly body: string;
  readonly cardState: SlackOutboxCardState;
  readonly artifactLink?: SlackArtifactLinkInfo | null | undefined;
}): RenderedSlackOutboxMessage {
  const safeTitle = scrubInlineSecrets(
    markdownToSlackMrkdwn(scrubInlineSecrets(input.title.trim()), { stripPlainAsterisks: true }),
  ).trim();
  const formattedTitle = safeTitle.length > 0 ? `*${safeTitle}*` : "";
  const safeBody = scrubInlineSecrets(markdownToSlackMrkdwn(scrubInlineSecrets(input.body.trim())));
  const combinedBody =
    formattedTitle.length > 0 && safeBody.length > 0
      ? `${formattedTitle}\n${safeBody}`
      : formattedTitle.length > 0
        ? formattedTitle
        : safeBody;

  const bodySections = splitSlackMrkdwnSections(combinedBody);
  const blocks: Array<SlackBlock> = bodySections.map((sectionText) => ({
    type: "section",
    text: { type: "mrkdwn", text: sectionText },
  }));

  let statusLine = "";
  switch (input.cardState.kind) {
    case "plain":
      break;
    case "fenced_review": {
      statusLine = "Open in B3 to review";
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: "🔒 *Open in B3 to review*" }],
      });
      break;
    }
    case "open_options": {
      const elements: Array<SlackButtonElement> = [];
      input.cardState.options.forEach((option, index) => {
        const handle =
          input.cardState.kind === "open_options"
            ? input.cardState.optionHandles.get(option.id)
            : undefined;
        if (handle === undefined) return;
        elements.push({
          type: "button",
          action_id: `${SLACK_OUTBOX_OPTION_ACTION_PREFIX}${index}`,
          text: {
            type: "plain_text",
            text: truncateButtonText(scrubInlineSecrets(option.label)),
            emoji: true,
          },
          value: handle,
          ...(option.recommended === true ? { style: "primary" as const } : {}),
        });
      });
      if (elements.length > 0) {
        blocks.push({
          type: "actions",
          block_id: "b3_outbox_options",
          elements,
        });
      }
      break;
    }
    case "answered": {
      const safeLabel = scrubInlineSecrets(input.cardState.chosenLabel);
      statusLine = `✅ ${input.cardState.actorLabel} chose: ${safeLabel}`;
      blocks.push({
        type: "context",
        elements: [
          { type: "mrkdwn", text: `✅ ${input.cardState.actorLabel} chose: *${safeLabel}*` },
        ],
      });
      break;
    }
    case "dismissed": {
      statusLine = "Dismissed in B3";
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: "Dismissed in B3" }],
      });
      break;
    }
  }

  if (input.artifactLink?.kind === "shared") {
    const safeArtifactTitle = scrubInlineSecrets(input.artifactLink.title.trim()) || "artifact";
    blocks.push({
      type: "actions",
      block_id: "b3_artifact_link_actions",
      elements: [
        {
          type: "button",
          action_id: SLACK_ARTIFACT_LINK_ACTION_ID,
          text: {
            type: "plain_text",
            text: truncateButtonText(`Open artifact: ${safeArtifactTitle}`),
            emoji: true,
          },
          url: input.artifactLink.shareUrl,
        },
      ],
    });
  } else if (input.artifactLink?.kind === "unshared") {
    const safeArtifactTitle = scrubInlineSecrets(input.artifactLink.title.trim()) || "artifact";
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `Artifact: *${safeArtifactTitle}* (open in B3)` }],
    });
  }

  const fallbackText = statusLine.length > 0 ? `${combinedBody}\n${statusLine}` : combinedBody;
  return {
    text: truncateWithMarker(fallbackText, MAX_SLACK_FALLBACK_CHARS).text,
    blocks: scrubSlackBlocks(blocks),
  };
}

export function parseLinkedTaskIds(raw: string | null | undefined): Array<string> {
  if (raw === null || raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ids: Array<string> = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim().length > 0) {
        ids.push(item.trim());
      }
    }
    return ids.slice(-MAX_LINKED_TASK_IDS);
  } catch {
    return [];
  }
}

export function appendLinkedTaskId(
  existing: ReadonlyArray<string>,
  taskId: string,
  maxItems: number = MAX_LINKED_TASK_IDS,
): Array<string> {
  const trimmed = taskId.trim();
  if (trimmed.length === 0) return [...existing].slice(-maxItems);
  const filtered = existing.filter((id) => id !== trimmed);
  filtered.push(trimmed);
  return filtered.slice(-maxItems);
}
