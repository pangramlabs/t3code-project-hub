import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MAX_RELAY_SUMMARY_TEXT_LENGTH } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { scrubInlineSecrets } from "./projectHubUtils.ts";

const DEFAULT_MAX_THREAD_NOTIFICATION_SUMMARIES = 500;
const CHANGE_PUBSUB_CAPACITY = 64;
const MIN_STANDALONE_PARAGRAPH_LENGTH = 24;

const GENERIC_SECTION_HEADINGS = new Set([
  "summary",
  "result",
  "results",
  "done",
  "overview",
  "update",
  "updates",
  "changes",
  "status",
  "tl;dr",
  "tldr",
  "conclusion",
  "notes",
]);

const JWT_SECRET_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

const REDACTED_TOKEN_PATTERN =
  /(?:\b(?:Bearer\s+|(?:token|secret|password|passwd|api_?key|authorization)=))?\[redacted(?:-[a-z0-9-]+)?\]/gi;

function stripControlCharacters(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      result += value[index];
    }
  }
  return result;
}

function clipSingleLine(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return (
    text
      .slice(0, maxLength - 1)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() + "…"
  );
}

export function scrubNotificationSecrets(text: string): string {
  return scrubInlineSecrets(text).replaceAll(JWT_SECRET_PATTERN, "[redacted]");
}

function hasMeaningfulNonRedactedText(text: string): boolean {
  const withoutRedactions = text
    .replaceAll(REDACTED_TOKEN_PATTERN, "")
    .replace(/[\p{P}\p{S}\s]+/gu, "");
  return withoutRedactions.length > 0;
}

/** Normalizes an explicit notification summary to a single scrubbed, trimmed line within the relay cap. */
export function normalizeNotificationSummary(
  value: string,
  maxLength: number = MAX_RELAY_SUMMARY_TEXT_LENGTH,
): string | null {
  const collapsed = stripControlCharacters(value).replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return null;
  }
  const scrubbed = scrubNotificationSecrets(collapsed).replace(/\s+/g, " ").trim();
  if (scrubbed.length === 0 || !hasMeaningfulNonRedactedText(scrubbed)) {
    return null;
  }
  return clipSingleLine(scrubbed, maxLength);
}

function stripFencedCodeBlocks(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const kept: Array<string> = [];
  let activeFence: string | null = null;
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]![0]!;
      if (activeFence === null) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence === null) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1$2");
}

function cleanMarkdownLine(
  rawLine: string,
): { readonly text: string; readonly heading: boolean } | null {
  let line = rawLine.trim();
  if (line.length === 0) return null;
  if (/^([-*_])(\s*\1){2,}$/.test(line)) return null;
  if (/^\|?[\s:-]+\|[\s|:-]*$/.test(line)) return null;
  // Strip leading blockquote markers.
  line = line.replace(/^(?:>\s*)+/, "").trim();
  const headingMatch = /^#{1,6}\s+(.*)$/.exec(line);
  const heading = headingMatch !== null;
  if (headingMatch !== null) {
    line = headingMatch[1]!.replace(/\s+#+\s*$/, "").trim();
  } else {
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "").trim();
  }
  line = stripInlineMarkdown(line).replace(/\s+/g, " ").trim();
  if (line.length === 0) return null;
  if (/^[\p{P}\p{S}\s]+$/u.test(line)) return null;
  return { text: line, heading };
}

/**
 * Extracts a concise plain-text notification summary from Markdown assistant output or Outbox
 * bodies: strips code fences and Markdown formatting, skips generic heading-only labels, scrubs
 * obvious secret/token shapes, and returns null when no meaningful text remains.
 */
export function extractNotificationSummaryFromText(
  raw: string,
  maxLength: number = MAX_RELAY_SUMMARY_TEXT_LENGTH,
): string | null {
  const withoutFences = stripFencedCodeBlocks(stripControlCharacters(raw));
  const scrubbed = scrubNotificationSecrets(withoutFences);
  const paragraphs: Array<string> = [];
  let current: Array<string> = [];

  const flush = () => {
    if (current.length === 0) return;
    const joined = scrubNotificationSecrets(current.join(" ").replace(/\s+/g, " ").trim());
    current = [];
    if (joined.length > 0 && hasMeaningfulNonRedactedText(joined)) {
      paragraphs.push(joined);
    }
  };

  for (const rawLine of scrubbed.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      flush();
      continue;
    }
    const cleaned = cleanMarkdownLine(rawLine);
    if (cleaned === null) {
      flush();
      continue;
    }
    const normalizedHeading = cleaned.text.replace(/:+$/, "").trim().toLowerCase();
    if (
      GENERIC_SECTION_HEADINGS.has(normalizedHeading) &&
      (cleaned.heading || current.length === 0)
    ) {
      flush();
      continue;
    }
    if (cleaned.heading) {
      flush();
      const scrubbedHeading = scrubNotificationSecrets(cleaned.text);
      if (hasMeaningfulNonRedactedText(scrubbedHeading)) {
        paragraphs.push(scrubbedHeading);
      }
      continue;
    }
    current.push(cleaned.text);
  }
  flush();

  const first = paragraphs[0];
  if (first === undefined) {
    return null;
  }
  let candidate = first;
  if (candidate.length < MIN_STANDALONE_PARAGRAPH_LENGTH && paragraphs[1] !== undefined) {
    candidate = `${candidate}: ${paragraphs[1]}`;
  }
  return normalizeNotificationSummary(candidate, maxLength);
}

interface StoredSummaryEntry {
  readonly runId: RunId | null;
  readonly summary: string;
}

export class ThreadNotificationSummaryService extends Context.Service<
  ThreadNotificationSummaryService,
  {
    readonly setSummary: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly summary: string;
    }) => Effect.Effect<string | null>;
    readonly getSummary: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
    }) => Effect.Effect<string | null>;
    readonly clearThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly changes: Stream.Stream<ThreadId>;
  }
>()("t3/projectHub/ThreadNotificationSummaryService") {}

export const make = Effect.fn("ThreadNotificationSummaryService.make")(function* (options?: {
  readonly maxEntries?: number;
}) {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_THREAD_NOTIFICATION_SUMMARIES);
  const entries = new Map<ThreadId, StoredSummaryEntry>();
  const changePubSub = yield* PubSub.sliding<ThreadId>(CHANGE_PUBSUB_CAPACITY);

  const setSummary: ThreadNotificationSummaryService["Service"]["setSummary"] = Effect.fn(
    "ThreadNotificationSummaryService.setSummary",
  )(function* (input) {
    const normalized = normalizeNotificationSummary(input.summary);
    if (normalized === null) {
      return null;
    }
    entries.delete(input.threadId);
    entries.set(input.threadId, { runId: input.runId, summary: normalized });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    yield* PubSub.publish(changePubSub, input.threadId);
    return normalized;
  });

  const getSummary: ThreadNotificationSummaryService["Service"]["getSummary"] = Effect.fn(
    "ThreadNotificationSummaryService.getSummary",
  )(function* (input) {
    return yield* Effect.sync(() => {
      const entry = entries.get(input.threadId);
      if (entry === undefined || entry.runId !== input.runId) {
        return null;
      }
      entries.delete(input.threadId);
      entries.set(input.threadId, entry);
      return entry.summary;
    });
  });

  const clearThread: ThreadNotificationSummaryService["Service"]["clearThread"] = Effect.fn(
    "ThreadNotificationSummaryService.clearThread",
  )(function* (threadId) {
    yield* Effect.sync(() => {
      entries.delete(threadId);
    });
  });

  return ThreadNotificationSummaryService.of({
    setSummary,
    getSummary,
    clearThread,
    changes: Stream.fromPubSub(changePubSub),
  });
});

export const layer = Layer.effect(ThreadNotificationSummaryService, make());
