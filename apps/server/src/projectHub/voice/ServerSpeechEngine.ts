import {
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceCapabilities,
  type ProjectHubVoiceSpeechConfig,
  type ProjectHubVoiceSttConfig,
  type ProjectHubVoiceTtsConfig,
} from "@t3tools/contracts/projectHub";
import type { SpeechSynthesisRequest } from "@t3tools/contracts/readAloud";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../../speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import { redactSecretsFromErrorText } from "../ProjectDreamService.ts";
import { openRealtime, type Connect } from "./OpenAIRealtime.ts";
import { realtimeCapabilities } from "./RealtimeBudget.ts";
import { encodeMp3 } from "../../speech/synthesisAudio.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const SAMPLE_RATE = 16_000;
const MAX_UTTERANCE_SECONDS = 45;
const MAX_UTTERANCE_FLOAT32_BYTES =
  SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_UTTERANCE_SECONDS;
const MAX_CLAUSE_CHARS = 220;
const MAX_UNACKED_CLAUSES = 2;

const CASCADE_CAPABILITIES: ProjectHubVoiceCapabilities = {
  nativeTurnDetection: false,
  nativeBargeIn: false,
  voices: "per-speaker",
};

const DEFAULT_STT_CONFIG: ProjectHubVoiceSttConfig = { kind: "local" };
const DEFAULT_TTS_CONFIG: ProjectHubVoiceTtsConfig = {
  kind: "local",
  model: "",
  voice: "",
  speed: 1,
  language: "auto",
};

// Strips reasoning, tool payloads, fenced code, private keys, credentials, and raw URLs before TTS.
const STRIP_BLOCK_TAG_RE =
  /<(thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>[\s\S]*?<\/\1>/gi;
const STRIP_UNTERMINATED_BLOCK_TAG_RE =
  /<(thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>[\s\S]*$/gi;
const STRIP_FENCED_CODE_RE = /```[\s\S]*?```/g;
const STRIP_UNTERMINATED_FENCED_CODE_RE = /```[\s\S]*$/g;
const STRIP_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*KEY[A-Z0-9 ]*-----/g;
const STRIP_UNTERMINATED_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*KEY[A-Z0-9 ]*-----[\s\S]*$/g;
const OPEN_PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*KEY[A-Z0-9 ]*-----/;
const CLOSE_PEM_KEY_RE = /-----END [A-Z0-9 ]*KEY[A-Z0-9 ]*-----/;
const TRAILING_PARTIAL_PEM_HEADER_RE = /-{3,}(?:B(?:E(?:G(?:I(?:N(?:\s+[A-Z0-9 ]*)?)?)?)?)?)?$/;
const STRIP_INLINE_CODE_RE = /`([^`]{0,120})`/g;
const RAW_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:\([^\s<>()]*\)|[^\s<>()"])+/gi;
const KNOWN_URI_SCHEMES =
  "(?:https?|wss?|file|ftp|t3-thread|t3-artifact|t3-context|t3code|projecthub|conversation)";
const TRAILING_PARTIAL_URL_RE = new RegExp(
  `\\b(?:${KNOWN_URI_SCHEMES}:|[a-z][a-z0-9+.-]*:\\/(?:\\/(?:\\([^\\s<>()]*\\)|[^\\s<>()"])*(?:\\([^\\s<>()]*)?)?)$`,
  "i",
);
const POSIX_ABSOLUTE_PATH_RE =
  /(?<=^|[\s"'`([{<:,=])\/(?:(?:(?:\([^\s<>()/]*\)|[A-Za-z0-9._~@+'-])+\/)+(?:\([^\s<>()]*\)|[^\s<>()"])+|(?:[A-Za-z0-9_~@+'-]*\.+[A-Za-z0-9]+|[A-Za-z0-9._~@+'-]+(?:\([^\s<>()]*\)|\?[^\s<>")]+))(?:\([^\s<>()]*\)|[^\s<>()"])*)/g;
const WINDOWS_ABSOLUTE_PATH_RE = /\b[A-Za-z]:\\(?:\([^\s<>()]*\)|[^\s<>()"])+/g;
const TRAILING_PARTIAL_POSIX_PATH_RE =
  /(?<=^|[\s"'`([{<:,=])\/(?:\([^\s<>()]*\)|[^\s<>()"])*(?:\([^\s<>()]*)?$/;
const TRAILING_PARTIAL_WINDOWS_PATH_RE =
  /\b[A-Za-z]:(?:\\(?:\([^\s<>()]*\)|[^\s<>()"])*(?:\([^\s<>()]*)?)?$/;
const AUTH_SCHEME_HEADER_RE =
  /["']?\bauthorization\b["']?\s*[:=]\s*(?:["']\s*)?(?:Bearer|Basic)(?:[ \t]+|[ \t]*(?:\r\n|\r|\n)[ \t]*)\S+/gi;
const SECRET_KEY_NAMES =
  "(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|token|secret|password|passwd|authorization)";
const SECRET_PAIR_RE = new RegExp(
  `(?:["']?\\b${SECRET_KEY_NAMES}\\b["']?)\\s*[:=]\\s*(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;]+)`,
  "gi",
);
const TRAILING_INCOMPLETE_SECRET_RE = new RegExp(
  `(?:["']?\\bauthorization\\b["']?\\s*[:=]\\s*(?:["']\\s*)?(?:Bearer|Basic)(?:(?:[ \\t]+|[ \\t]*(?:\\r\\n|\\r|\\n)[ \\t]*)[^\\s,;]*)?|(?:["']?\\b${SECRET_KEY_NAMES}\\b["']?)(?:\\s*[:=]\\s*(?:"[^"\\r\\n]*|'[^'\\r\\n]*|[^\\s,;]*)?)?|\\b(?:Bearer|Basic)(?:(?:[ \\t]+|[ \\t]*(?:\\r\\n|\\r|\\n)[ \\t]*)[A-Za-z0-9._~+/=-]*)?|\\b(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|(?:xox[baprs]|xapp)-[A-Za-z0-9-]*|AIza[A-Za-z0-9_-]*|AKIA[A-Z0-9]*|eyJ[A-Za-z0-9._-]*))$`,
  "i",
);
const SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:xox[baprs]|xapp)-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|(?:Bearer|Basic)(?:[ \t]+|[ \t]*(?:\r\n|\r|\n)[ \t]*)[A-Za-z0-9._~+/=-]{6,})/gi;
const REDACTED_MARKER_RE = /\b(?:Bearer|Basic)\s+\[REDACTED\]|\[REDACTED\]/gi;
const MARKDOWN_HORIZONTAL_RULE_RE = /(?:^|\r?\n)[ \t]*(?:[-*_][ \t]*){3,}(?=\r?\n|$)/g;
const MARKDOWN_LIST_BULLET_RE = /(^|\r?\n)[ \t]*(?:>[ \t]+)*(?:[-*+•][ \t]+)+(?:\[[ xX]\][ \t]+)?/g;
const TRAILING_INCOMPLETE_LIST_MARKER_RE =
  /(?:^|\r?\n)[ \t]*(?:>[ \t]*)*(?:[-*+•]+(?:[ \t]+\[(?:[ xX]\]?)?)?|>)[ \t]*$/;
const MARKDOWN_FORMATTING_RE = /(?:^|\s)[#>*_~]+(?=\s|$)|[*_~]{1,3}/g;
const WORD_CHAR_RE = /^[A-Za-z0-9_]$/;
const SENSITIVE_SPAN_PATTERNS = [
  AUTH_SCHEME_HEADER_RE,
  SECRET_PAIR_RE,
  SECRET_TOKEN_RE,
  RAW_URL_RE,
  POSIX_ABSOLUTE_PATH_RE,
  WINDOWS_ABSOLUTE_PATH_RE,
] as const;
const MAX_HELD_SECRET_TAIL_CHARS = 4_096;
const MAX_HELD_MARKDOWN_LINK_CHARS = 512;
const SHORT_COLON_HEADING_MAX_CHARS = 60;

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

type MarkdownLabelScanResult =
  | { readonly kind: "closed"; readonly closeBracketIndex: number }
  | { readonly kind: "incomplete" }
  | { readonly kind: "invalid" };

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

function unescapeMarkdownLabel(label: string): string {
  return label.replaceAll(/\\([[\]()*_~`])/g, "$1");
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && text[k] === "\\"; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findSensitiveSpans(text: string): ReadonlyArray<TextSpan> {
  const raw: Array<TextSpan> = [];
  for (const pattern of SENSITIVE_SPAN_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (match.index !== undefined && match[0].length > 0) {
        raw.push({ start: match.index, end: match.index + match[0].length });
      }
    }
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<TextSpan> = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const next = raw[i]!;
    const last = merged[merged.length - 1]!;
    if (next.start <= last.end) {
      if (next.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: next.end };
      }
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function scanMarkdownLinkLabel(text: string, openBracketIndex: number): MarkdownLabelScanResult {
  let pos = openBracketIndex + 1;
  let bracketDepth = 1;
  while (pos < text.length && bracketDepth > 0) {
    const ch = text[pos]!;
    if (ch === "\r" || ch === "\n") {
      return { kind: "invalid" };
    }
    if (ch === "\\") {
      if (pos + 1 >= text.length) {
        return { kind: "incomplete" };
      }
      if (text[pos + 1] === "\r" || text[pos + 1] === "\n") {
        return { kind: "invalid" };
      }
      pos += 2;
      continue;
    }
    if (ch === "[") {
      if (bracketDepth === 1) {
        bracketDepth = 2;
      } else {
        return { kind: "invalid" };
      }
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        return { kind: "closed", closeBracketIndex: pos };
      }
      // Links cannot nest inside link labels; an inner `](` means the outer `[` was stray prose.
      if (bracketDepth === 1 && text[pos + 1] === "(") {
        return { kind: "invalid" };
      }
    }
    pos += 1;
  }
  return { kind: "incomplete" };
}

function scanMarkdownLinkTarget(text: string, start: number): number | "incomplete" | "invalid" {
  let pos = start;
  if (pos >= text.length) return "incomplete";

  if (text[pos] === "<") {
    pos += 1;
    let sawAngleChar = false;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === "\r" || ch === "\n" || ch === "<") return "invalid";
      if (ch === ">") {
        if (!sawAngleChar) return "invalid";
        pos += 1;
        break;
      }
      sawAngleChar = true;
      pos += 1;
    }
    if (pos > text.length || text[pos - 1] !== ">") return "incomplete";
  } else {
    let parenDepth = 1;
    let sawTargetChar = false;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === "\r" || ch === "\n" || ch === "<" || ch === ">" || ch === '"') {
        return "invalid";
      }
      if (ch === " " || ch === "\t") {
        if (!sawTargetChar || parenDepth > 1) return "invalid";
        break;
      }
      if (ch === "(") {
        parenDepth += 1;
        sawTargetChar = true;
      } else if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          return sawTargetChar ? pos + 1 : "invalid";
        }
        sawTargetChar = true;
      } else {
        sawTargetChar = true;
      }
      pos += 1;
    }
    if (pos >= text.length) return "incomplete";
    if (parenDepth > 1) return "invalid";
  }

  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
    pos += 1;
  }
  if (pos >= text.length) return "incomplete";
  if (text[pos] === ")") return pos + 1;
  if (text[pos] === '"' || text[pos] === "'") {
    const quote = text[pos]!;
    pos += 1;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === "\r" || ch === "\n") return "invalid";
      if (ch === quote) {
        pos += 1;
        break;
      }
      pos += 1;
    }
    if (pos >= text.length) return "incomplete";
    if (text[pos] === ")") return pos + 1;
    return "invalid";
  }
  return "invalid";
}

function stripMarkdownLinksAndImages(text: string): string {
  if (!text.includes("](")) {
    return text;
  }
  const sensitiveSpans = findSensitiveSpans(text);
  let out = "";
  let i = 0;
  let spanIdx = 0;
  while (i < text.length) {
    while (spanIdx < sensitiveSpans.length && sensitiveSpans[spanIdx]!.end <= i) {
      spanIdx += 1;
    }
    const activeSpan = sensitiveSpans[spanIdx];
    if (activeSpan !== undefined && activeSpan.start <= i && i < activeSpan.end) {
      out += text.slice(i, activeSpan.end);
      i = activeSpan.end;
      continue;
    }

    const ch = text[i]!;
    const isImage = ch === "!" && text[i + 1] === "[" && !isEscapedAt(text, i);
    const isLink = ch === "[" && !isEscapedAt(text, i);

    if (isImage || isLink) {
      const openBracketIndex = isImage ? i + 1 : i;
      const labelResult = scanMarkdownLinkLabel(text, openBracketIndex);
      if (labelResult.kind === "closed" && text[labelResult.closeBracketIndex + 1] === "(") {
        const targetEnd = scanMarkdownLinkTarget(text, labelResult.closeBracketIndex + 2);
        if (typeof targetEnd === "number") {
          const rawLabel = text.slice(openBracketIndex + 1, labelResult.closeBracketIndex);
          const cleanedLabel = unescapeMarkdownLabel(rawLabel).trim();
          if (cleanedLabel.length === 0) {
            out += " ";
          } else {
            const prevChar = out.length > 0 ? out[out.length - 1] : undefined;
            const nextChar = targetEnd < text.length ? text[targetEnd] : undefined;
            if (isWordChar(prevChar)) {
              out += " ";
            }
            out += cleanedLabel;
            if (isWordChar(nextChar)) {
              out += " ";
            }
          }
          i = targetEnd;
          continue;
        }
      }
    } else if (ch === "]" && text[i + 1] === "(") {
      const targetEnd = scanMarkdownLinkTarget(text, i + 2);
      if (typeof targetEnd === "number") {
        out += " ";
        i = targetEnd;
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

function scanStreamingMarkdownLinks(
  text: string,
  sensitiveSpans: ReadonlyArray<TextSpan>,
  initialHoldIndex: number,
): { readonly openHoldIndex: number; readonly closedLinkSpans: ReadonlyArray<TextSpan> } {
  const scanStart = Math.max(0, initialHoldIndex - MAX_HELD_MARKDOWN_LINK_CHARS);
  const closedLinkSpans: Array<TextSpan> = [];
  let openHoldIndex = text.length;
  const considerOpen = (index: number) => {
    if (index >= 0 && index < openHoldIndex) {
      openHoldIndex = index;
    }
  };

  let i = scanStart;
  let spanIdx = 0;
  while (i < initialHoldIndex) {
    while (spanIdx < sensitiveSpans.length && sensitiveSpans[spanIdx]!.end <= i) {
      spanIdx += 1;
    }
    const activeSpan = sensitiveSpans[spanIdx];
    if (activeSpan !== undefined && activeSpan.start <= i && i < activeSpan.end) {
      i = activeSpan.end;
      continue;
    }

    const ch = text[i]!;

    if (ch === "]") {
      if (i + 1 >= text.length) {
        considerOpen(i);
        break;
      }
      if (text[i + 1] === "(") {
        const targetResult = scanMarkdownLinkTarget(text, i + 2);
        if (targetResult === "incomplete") {
          considerOpen(i);
          break;
        }
        if (typeof targetResult === "number") {
          closedLinkSpans.push({ start: i, end: targetResult });
          if (targetResult === text.length) {
            considerOpen(i);
          }
          i = targetResult;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (ch === "[" && !isEscapedAt(text, i)) {
      const linkStart = i > 0 && text[i - 1] === "!" && !isEscapedAt(text, i - 1) ? i - 1 : i;
      const labelResult = scanMarkdownLinkLabel(text, i);
      if (labelResult.kind === "invalid") {
        i += 1;
        continue;
      }
      if (labelResult.kind === "incomplete") {
        considerOpen(linkStart);
        break;
      }
      const afterClose = labelResult.closeBracketIndex + 1;
      if (afterClose >= text.length) {
        considerOpen(linkStart);
        break;
      }
      if (text[afterClose] === "(") {
        const targetResult = scanMarkdownLinkTarget(text, afterClose + 1);
        if (targetResult === "incomplete") {
          considerOpen(linkStart);
          break;
        }
        if (typeof targetResult === "number") {
          closedLinkSpans.push({ start: linkStart, end: targetResult });
          if (targetResult === text.length) {
            considerOpen(linkStart);
          }
          i = targetResult;
          continue;
        }
      }
      i = afterClose;
      continue;
    }

    i += 1;
  }
  return { openHoldIndex, closedLinkSpans };
}

/** Converts 16 kHz mono Int16LE PCM bytes to Float32LE bytes for `SpeechService` / `CloudSpeech`. */
function pcm16ToFloat32Bytes(pcm16: Uint8Array): Uint8Array {
  if (pcm16.byteLength === 0) return new Uint8Array(0);
  if (pcm16.byteLength % 2 !== 0) {
    throw new RangeError("PCM16 buffer must have an even byte length.");
  }
  const sampleCount = pcm16.byteLength / 2;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const floats = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    floats[i] = Math.max(-1, Math.min(1, sample < 0 ? sample / 32_768 : sample / 32_767));
  }
  return new Uint8Array(floats.buffer);
}

/**
 * Redacts complete secrets, private keys, and raw URLs on an accumulated buffer while preserving
 * sentence boundaries for downstream clause splitting.
 */
function redactBufferBeforeSplitting(raw: string): string {
  if (raw.length === 0) return "";
  let cleaned = stripMarkdownLinksAndImages(
    raw
      .replaceAll(STRIP_BLOCK_TAG_RE, "\n")
      .replaceAll(STRIP_FENCED_CODE_RE, "\n")
      .replaceAll(STRIP_PRIVATE_KEY_RE, "\n"),
  )
    .replaceAll(RAW_URL_RE, " ")
    .replaceAll(AUTH_SCHEME_HEADER_RE, " ")
    .replaceAll(SECRET_PAIR_RE, " ")
    .replaceAll(SECRET_TOKEN_RE, " ")
    .replaceAll(POSIX_ABSOLUTE_PATH_RE, " ")
    .replaceAll(WINDOWS_ABSOLUTE_PATH_RE, " ")
    .replaceAll(MARKDOWN_HORIZONTAL_RULE_RE, "\n")
    .replaceAll(MARKDOWN_LIST_BULLET_RE, "$1");
  cleaned = redactSecretsFromErrorText(cleaned).replaceAll(REDACTED_MARKER_RE, " ");
  return cleaned;
}

/**
 * Sanitizes text before speech synthesis: removes reasoning/tool tags, fenced code blocks,
 * credentials/secrets, raw URLs, and markdown noise so sensitive or unpronounceable payloads
 * are never spoken aloud.
 */
export function sanitizeSpokenText(raw: string): string {
  if (raw.length === 0) return "";
  let cleaned = redactBufferBeforeSplitting(raw)
    .replaceAll(STRIP_UNTERMINATED_BLOCK_TAG_RE, " ")
    .replaceAll(STRIP_UNTERMINATED_FENCED_CODE_RE, " ")
    .replaceAll(STRIP_UNTERMINATED_PRIVATE_KEY_RE, " ")
    .replaceAll(STRIP_INLINE_CODE_RE, (_match, code: string) => {
      // Omit multi-token or path/symbol-heavy code spans; keep short plain identifiers.
      const trimmed = code.trim();
      if (trimmed.length === 0 || trimmed.length > 36 || /[/{}()[\];=<>\\|]/.test(trimmed)) {
        return " ";
      }
      return trimmed;
    })
    .replaceAll(MARKDOWN_FORMATTING_RE, " ");
  // Strip any stray closing reasoning or tool tag remnants.
  cleaned = cleaned.replaceAll(
    /<\/?(?:thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>/gi,
    " ",
  );
  return cleaned.replaceAll(/\s+/g, " ").trim();
}

function findStreamingHoldbackIndex(text: string): number {
  let holdIndex = text.length;
  const consider = (index: number) => {
    if (index >= 0 && index < holdIndex) {
      holdIndex = index;
    }
  };

  const openFence = text.indexOf("```");
  if (openFence !== -1 && text.indexOf("```", openFence + 3) === -1) {
    consider(openFence);
  }

  const openTag =
    /<(thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>/i.exec(
      text,
    );
  if (openTag !== null) {
    const closeRe = new RegExp(`</${openTag[1]!}\\s*>`, "i");
    if (!closeRe.test(text.slice(openTag.index + openTag[0].length))) {
      consider(openTag.index);
    }
  }

  const openPem = OPEN_PEM_KEY_RE.exec(text);
  if (openPem !== null) {
    if (!CLOSE_PEM_KEY_RE.test(text.slice(openPem.index + openPem[0].length))) {
      consider(openPem.index);
    }
  }

  const partialPem = TRAILING_PARTIAL_PEM_HEADER_RE.exec(text);
  if (partialPem !== null) {
    consider(partialPem.index);
  }

  const trailingSecret = TRAILING_INCOMPLETE_SECRET_RE.exec(text);
  if (trailingSecret !== null) {
    consider(trailingSecret.index);
  }

  const trailingUrl = TRAILING_PARTIAL_URL_RE.exec(text);
  if (trailingUrl !== null) {
    consider(trailingUrl.index);
  }

  const trailingPosixPath = TRAILING_PARTIAL_POSIX_PATH_RE.exec(text);
  if (trailingPosixPath !== null) {
    consider(trailingPosixPath.index);
  }

  const trailingWindowsPath = TRAILING_PARTIAL_WINDOWS_PATH_RE.exec(text);
  if (trailingWindowsPath !== null) {
    consider(trailingWindowsPath.index);
  }

  const trailingListMarker = TRAILING_INCOMPLETE_LIST_MARKER_RE.exec(text);
  if (trailingListMarker !== null) {
    consider(trailingListMarker.index);
  }

  const sensitiveSpans = findSensitiveSpans(text);
  if (holdIndex < text.length) {
    for (const span of sensitiveSpans) {
      if (span.start < holdIndex && holdIndex < span.end) {
        holdIndex = span.start;
        break;
      }
    }
  }

  const { openHoldIndex, closedLinkSpans } = scanStreamingMarkdownLinks(
    text,
    sensitiveSpans,
    holdIndex,
  );
  consider(openHoldIndex);

  if (holdIndex < text.length) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const span of sensitiveSpans) {
        if (span.start < holdIndex && holdIndex < span.end) {
          holdIndex = span.start;
          changed = true;
        }
      }
      for (const link of closedLinkSpans) {
        if (
          (link.start < holdIndex && holdIndex < link.end) ||
          (holdIndex === link.end && isWordChar(text[holdIndex]))
        ) {
          holdIndex = link.start;
          changed = true;
        }
      }
    }
  }

  return holdIndex;
}

function compactOversizedHeldTail(tail: string): string {
  if (tail.length <= MAX_HELD_SECRET_TAIL_CHARS) return tail;
  const openPem = OPEN_PEM_KEY_RE.exec(tail);
  if (openPem !== null) {
    // Keep the opening PEM header and trailing bytes so a future END marker still closes cleanly.
    const keepSuffix = tail.slice(-128);
    return `${openPem[0]}\n${keepSuffix}`;
  }
  const openFence = tail.indexOf("```");
  if (openFence !== -1) {
    return `${tail.slice(openFence, openFence + 3)}\n${tail.slice(-16)}`;
  }
  const openTag =
    /<(thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>/i.exec(
      tail,
    );
  if (openTag !== null) {
    return `${openTag[0]}${tail.slice(-32)}`;
  }
  // Unterminated single-token secret value: keep a tiny marker so trailing non-whitespace bytes are still eaten.
  return "secret=x";
}

/**
 * Splits streaming or final-only text into stable spoken clauses.
 * Redacts the accumulated rolling buffer BEFORE splitting clauses, and holds incomplete
 * multiline secret/PEM/code/tag blocks and trailing secret label/value pairs until closed or flushed.
 */
export function extractStableClauses(
  buffer: string,
  flush: boolean,
): { readonly clauses: ReadonlyArray<string>; readonly remainder: string } {
  const clauses: Array<string> = [];

  const pushClause = (raw: string) => {
    const sanitized = sanitizeSpokenText(raw);
    if (sanitized.length > 0) {
      clauses.push(sanitized);
    }
  };

  // First collapse any complete multi-line fenced/tag/PEM blocks across the rolling buffer.
  let working = buffer
    .replaceAll(STRIP_BLOCK_TAG_RE, "\n")
    .replaceAll(STRIP_FENCED_CODE_RE, "\n")
    .replaceAll(STRIP_PRIVATE_KEY_RE, "\n");

  let safePart: string;
  let heldTail: string;
  if (flush) {
    safePart = working
      .replaceAll(STRIP_UNTERMINATED_BLOCK_TAG_RE, " ")
      .replaceAll(STRIP_UNTERMINATED_FENCED_CODE_RE, " ")
      .replaceAll(STRIP_UNTERMINATED_PRIVATE_KEY_RE, " ");
    heldTail = "";
  } else {
    const holdIndex = findStreamingHoldbackIndex(working);
    safePart = working.slice(0, holdIndex);
    heldTail = compactOversizedHeldTail(working.slice(holdIndex));
  }

  // Redact complete secrets/URLs on the accumulated safe prefix BEFORE splitting on punctuation or newlines.
  let rest = redactBufferBeforeSplitting(safePart);

  while (rest.length > 0) {
    const boundaryMatch = /([.!?…;]["'”’)\]]*(?:\s+|$)|\n+)/.exec(rest);
    if (boundaryMatch !== null) {
      const cut = boundaryMatch.index + boundaryMatch[0].length;
      const candidate = rest.slice(0, cut);
      // Only hold back a trailing period after a digit (e.g. "3." -> "3.14"); flush sentence punctuation immediately.
      if (
        !flush &&
        heldTail.length === 0 &&
        cut === rest.length &&
        !/\s$/.test(boundaryMatch[0]) &&
        /\d\.$/.test(candidate)
      ) {
        break;
      }
      if (/\n/.test(boundaryMatch[0])) {
        const heading = sanitizeSpokenText(candidate);
        if (heading.endsWith(":") && heading.length <= SHORT_COLON_HEADING_MAX_CHARS) {
          const following = rest.slice(cut);
          if (following.trim().length > 0) {
            rest = `${heading} ${following.trimStart()}`;
            continue;
          }
          if (!flush) {
            break;
          }
        }
      }
      pushClause(candidate);
      rest = rest.slice(cut);
      continue;
    }

    if (rest.length >= MAX_CLAUSE_CHARS) {
      let cut = rest.lastIndexOf(" ", MAX_CLAUSE_CHARS);
      if (cut < Math.floor(MAX_CLAUSE_CHARS / 2)) {
        cut = MAX_CLAUSE_CHARS;
      }
      pushClause(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
      continue;
    }

    if (flush) {
      pushClause(rest);
      rest = "";
    }
    break;
  }

  return { clauses, remainder: `${rest}${heldTail}` };
}

function findMp3FrameSplit(bytes: Uint8Array, start: number, maxEnd: number): number {
  const minSplit = start + Math.floor((maxEnd - start) / 2);
  for (let i = maxEnd - 2; i >= minSplit; i -= 1) {
    if (bytes[i] === 0xff && (bytes[i + 1]! & 0xe0) === 0xe0) {
      return i;
    }
  }
  return maxEnd;
}

/** Slices downlink audio buffers into bounded chunks (`<= 32 KiB`), aligning on MP3 sync headers when present. */
function sliceDownlinkAudio(bytes: Uint8Array): ReadonlyArray<Uint8Array> {
  if (bytes.byteLength === 0) return [];
  if (bytes.byteLength <= PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES) {
    return [bytes];
  }
  const chunks: Array<Uint8Array> = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const remaining = bytes.byteLength - offset;
    if (remaining <= PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES) {
      chunks.push(bytes.subarray(offset));
      break;
    }
    const end = findMp3FrameSplit(
      bytes,
      offset,
      offset + PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
    );
    chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

export interface ServerSpeechEngineDeps {
  readonly speechService?: SpeechService.SpeechService["Service"] | undefined;
  readonly localSynthesis?: LocalSpeechSynthesis.LocalSpeechSynthesis["Service"] | undefined;
  readonly cloudSpeech?: CloudSpeech.CloudSpeech["Service"] | undefined;
}

export interface ServerSpeechEngineOptions {
  readonly connectRealtime?: Connect | undefined;
  readonly capabilities?: ProjectHubVoiceCapabilities | undefined;
  readonly defaultSpeech?: ProjectHubVoiceSpeechConfig | undefined;
  readonly transcriptionOptions?: Partial<SpeechTranscriptionOptions> | undefined;
  readonly onFeed?:
    | ((frame: VoiceSessionEngine.VoiceUplinkAudioFrame) => Effect.Effect<void>)
    | undefined;
  readonly onDispose?:
    | ((grant: VoiceSessionEngine.VoiceSessionGrant) => Effect.Effect<void>)
    | undefined;
}

type CascadeCaptureState =
  | { readonly kind: "muted" }
  | { readonly kind: "listening" }
  | {
      readonly kind: "speaking_local";
      readonly utteranceId: number;
      readonly utteranceScope: Scope.Closeable;
      readonly stream: SpeechService.SpeechStream;
      totalFloat32Bytes: number;
    }
  | {
      readonly kind: "speaking_cloud";
      readonly utteranceId: number;
      readonly chunks: Array<Uint8Array>;
      totalFloat32Bytes: number;
    };

type CascadeSpeakingState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "speaking";
      readonly turnId: string;
      readonly generation: number;
      readonly fiber: Fiber.Fiber<void, never>;
      readonly clientPlayoutGate: Semaphore.Semaphore;
      playoutDrained: Deferred.Deferred<void>;
      emittedClauseSeq: number;
      consumedClauseSeq: number;
      ackedClauseSeq: number;
      terminalEmitted: boolean;
    };

interface QueuedAudioEntry {
  readonly chunk: VoiceSessionEngine.VoiceDownlinkAudioChunk;
  readonly onConsumed?: Effect.Effect<void> | undefined;
}

function concatBytes(chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array {
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function buildSynthesisRequest(
  text: string,
  tts: ProjectHubVoiceTtsConfig,
): SpeechSynthesisRequest {
  return {
    text,
    model: tts.model ?? "",
    voice: tts.voice ?? "",
    speed: tts.speed ?? 1,
    language: tts.language ?? "auto",
  };
}

export function makeServerSpeechEngine(
  deps: ServerSpeechEngineDeps,
  options: ServerSpeechEngineOptions = {},
): VoiceSessionEngine.VoiceSessionEngine["Service"] {
  const capabilities = options.capabilities ?? CASCADE_CAPABILITIES;
  const sttOptions: SpeechTranscriptionOptions = {
    ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    ...options.transcriptionOptions,
  };

  const validateSpeechConfig = Effect.fn("ServerSpeechEngine.validateSpeechConfig")(function* (
    speech?: ProjectHubVoiceSpeechConfig | undefined,
  ) {
    const sttConfig: ProjectHubVoiceSttConfig =
      speech?.stt ?? options.defaultSpeech?.stt ?? DEFAULT_STT_CONFIG;
    const ttsConfig: ProjectHubVoiceTtsConfig =
      speech?.tts ?? options.defaultSpeech?.tts ?? DEFAULT_TTS_CONFIG;

    if (sttConfig.kind === "local") {
      if (deps.speechService === undefined) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "open",
          reason:
            "Local speech transcription is unavailable on this environment. Configure local or cloud speech in Settings → Voice.",
        });
      }
      if (deps.speechService.status !== undefined) {
        const status = yield* deps.speechService.status.pipe(
          Effect.mapError(
            (cause) =>
              new VoiceSessionEngine.VoiceSessionEngineError({
                operation: "open",
                reason: "Could not verify local speech transcription readiness.",
                cause,
              }),
          ),
        );
        if (!status.supported) {
          return yield* new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "open",
            reason:
              "Local speech transcription is not supported on this environment. Configure cloud speech in Settings → Voice.",
          });
        }
        if (status.state === "missing-model") {
          return yield* new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "open",
            reason:
              "No local speech transcription model is installed. Download a model or configure cloud speech in Settings → Voice.",
          });
        }
      }
    } else {
      if (deps.cloudSpeech === undefined) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "open",
          reason: `Cloud speech transcription (${CLOUD_SPEECH_PROVIDER_NAMES[sttConfig.provider]}) is unavailable on this environment.`,
        });
      }
      if (deps.cloudSpeech.configured !== undefined) {
        const keys = yield* deps.cloudSpeech.configured().pipe(
          Effect.mapError(
            (cause) =>
              new VoiceSessionEngine.VoiceSessionEngineError({
                operation: "open",
                reason: "Could not verify cloud speech API keys.",
                cause,
              }),
          ),
        );
        if (!keys[sttConfig.provider]) {
          return yield* new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "open",
            reason: `Add your ${CLOUD_SPEECH_PROVIDER_NAMES[sttConfig.provider]} API key in Settings → Voice before starting a call.`,
          });
        }
      }
      if (sttConfig.provider === "openrouter" && !sttConfig.model) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "open",
          reason: "Select an OpenRouter transcription model in Settings → Voice.",
        });
      }
    }

    if (ttsConfig.kind === "local") {
      if (deps.localSynthesis === undefined) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "open",
          reason:
            "Local speech synthesis is unavailable on this environment. Configure local or cloud speech in Settings → Voice.",
        });
      }
      if (deps.localSynthesis.catalog !== undefined) {
        const catalog = yield* deps.localSynthesis.catalog;
        if (catalog.error) {
          return yield* new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "open",
            reason:
              "Local speech synthesis is unavailable on this environment. Configure cloud speech in Settings → Voice.",
          });
        }
        const targetModelId = ttsConfig.model || catalog.defaultModel;
        const matched = catalog.models.find((model) => model.id === targetModelId);
        if (matched?.install?.state !== "installed") {
          return yield* new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "open",
            reason:
              "No local speech synthesis model is installed. Download a voice model or configure cloud speech in Settings → Voice.",
          });
        }
      }
    } else {
      if (deps.cloudSpeech === undefined) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "open",
          reason: `Cloud speech synthesis (${CLOUD_SPEECH_PROVIDER_NAMES[ttsConfig.provider]}) is unavailable on this environment.`,
        });
      }
      if (deps.cloudSpeech.configured !== undefined) {
        const keys = yield* deps.cloudSpeech.configured().pipe(
          Effect.mapError(
            (cause) =>
              new VoiceSessionEngine.VoiceSessionEngineError({
                operation: "open",
                reason: "Could not verify cloud speech API keys.",
                cause,
              }),
          ),
        );
        if (!keys[ttsConfig.provider]) {
          return yield* new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "open",
            reason: `Add your ${CLOUD_SPEECH_PROVIDER_NAMES[ttsConfig.provider]} API key in Settings → Voice before starting a call.`,
          });
        }
      }
      if (ttsConfig.provider === "openrouter" && !ttsConfig.model) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "open",
          reason: "Select an OpenRouter speech synthesis model in Settings → Voice.",
        });
      }
    }
  });

  const open = Effect.fn("ServerSpeechEngine.open")(function* (
    grant: VoiceSessionEngine.VoiceSessionGrant,
  ) {
    yield* validateSpeechConfig(grant.speech);

    const scope = yield* Scope.Scope;
    const eventQueue = yield* Queue.unbounded<ProjectHubVoiceCallEventBody, Cause.Done>();
    const audioQueue = yield* Queue.unbounded<QueuedAudioEntry, Cause.Done>();
    const captureLock = yield* Semaphore.make(1);

    // Pin the explicitly consented STT & TTS providers for this epoch; never silently switch.
    const sttConfig: ProjectHubVoiceSttConfig =
      grant.speech?.stt ?? options.defaultSpeech?.stt ?? DEFAULT_STT_CONFIG;
    const ttsConfig: ProjectHubVoiceTtsConfig =
      grant.speech?.tts ?? options.defaultSpeech?.tts ?? DEFAULT_TTS_CONFIG;

    let disposed = false;
    let capture: CascadeCaptureState = { kind: "listening" };
    let captureEpoch = 0;
    let activeLocalScope: Scope.Closeable | null = null;
    let activeLocalWorkFiber: Fiber.Fiber<unknown, unknown> | null = null;
    let speaking: CascadeSpeakingState = { kind: "idle" };
    let highestCancelledGeneration = 0;
    let highestStartedGeneration = 0;
    let audioSeq = 0;
    const finalizedUtterances = new Set<number>();

    const emitEvent = (event: ProjectHubVoiceCallEventBody) =>
      disposed ? Effect.void : Queue.offer(eventQueue, event).pipe(Effect.asVoid);

    const emitAudio = (entry: QueuedAudioEntry) =>
      disposed ? Effect.void : Queue.offer(audioQueue, entry).pipe(Effect.asVoid);

    // Always interrupt in-flight STT work and close the streaming scope so SpeechService's single busy slot is never leaked.
    const closeActiveLocalStream = Effect.fnUntraced(function* () {
      const workFiber = activeLocalWorkFiber;
      activeLocalWorkFiber = null;
      const localScope = activeLocalScope;
      activeLocalScope = null;
      if (capture.kind === "speaking_local" || capture.kind === "speaking_cloud") {
        capture = { kind: "listening" };
      }
      if (workFiber !== null) {
        yield* Fiber.interrupt(workFiber).pipe(Effect.ignore);
      }
      if (localScope !== null) {
        yield* Scope.close(localScope, Exit.void).pipe(Effect.ignore);
      }
    });

    const runTrackedLocalWork = Effect.fnUntraced(function* <A, E>(work: Effect.Effect<A, E>) {
      const fiber = yield* Effect.forkIn(work, scope);
      activeLocalWorkFiber = fiber;
      const exit = yield* Fiber.await(fiber);
      if (activeLocalWorkFiber === fiber) {
        activeLocalWorkFiber = null;
      }
      return exit;
    });

    const finishSpeakingTurn = Effect.fnUntraced(function* (
      turn: Extract<CascadeSpeakingState, { readonly kind: "speaking" }>,
      reason: "done" | "interrupted" | "failed",
    ) {
      if (turn.terminalEmitted) return;
      turn.terminalEmitted = true;
      if (speaking.kind === "speaking" && speaking.generation === turn.generation) {
        speaking = { kind: "idle" };
      }
      yield* emitEvent({
        type: "turn.ended",
        turnId: turn.turnId,
        generation: turn.generation,
        reason,
      });
    });

    const interruptActiveTurn = Effect.fnUntraced(function* (
      generationCeiling: number,
      playedMs?: number,
      seq?: number,
    ) {
      if (speaking.kind !== "speaking" || speaking.generation > generationCeiling) {
        if (playedMs !== undefined) realtime?.truncate(generationCeiling, playedMs, seq);
        return;
      }
      const active = speaking;
      realtime?.cancel(active.generation, playedMs, seq);
      speaking = { kind: "idle" };
      yield* Queue.clear(audioQueue).pipe(Effect.ignore);
      yield* finishSpeakingTurn(active, "interrupted");
      yield* Fiber.interrupt(active.fiber);
    });

    const realtime = grant.realtime
      ? yield* openRealtime(
          grant.realtime,
          deps.cloudSpeech?.realtimeKey ?? Effect.succeed(null),
          (event) => {
            if (event.type === "capture" && event.interruptedUtteranceId !== undefined)
              finalizedUtterances.add(event.interruptedUtteranceId);
            return emitEvent(event);
          },
          () => {
            const generation = speaking.kind === "speaking" ? speaking.generation : 0;
            return Effect.suspend(() =>
              generation ? interruptActiveTurn(generation) : Effect.void,
            );
          },
          options.connectRealtime,
        )
      : undefined;
    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        disposed = true;
        captureEpoch += 1;
        yield* closeActiveLocalStream();
        if (speaking.kind === "speaking") {
          const active = speaking;
          speaking = { kind: "idle" };
          yield* Fiber.interrupt(active.fiber);
        }
        yield* Queue.end(eventQueue);
        yield* Queue.end(audioQueue);
        if (options.onDispose !== undefined) {
          yield* options.onDispose(grant).pipe(Effect.ignore);
        }
      }),
    );

    const synthesizeClauseStream = (
      clause: string,
      voice: string | undefined,
    ): Stream.Stream<
      CloudSpeech.SpeechSynthesisPart,
      VoiceSessionEngine.VoiceSessionEngineError
    > => {
      const request = buildSynthesisRequest(clause, voice ? { ...ttsConfig, voice } : ttsConfig);
      if (ttsConfig.kind === "cloud") {
        if (deps.cloudSpeech === undefined) {
          return Stream.fail(
            new VoiceSessionEngine.VoiceSessionEngineError({
              operation: "say",
              reason: `Cloud speech synthesis provider '${ttsConfig.provider}' is unavailable.`,
            }),
          );
        }
        return deps.cloudSpeech.stream(ttsConfig.provider, request).pipe(
          Stream.mapError(
            (cause) =>
              new VoiceSessionEngine.VoiceSessionEngineError({
                operation: "say",
                reason: `Cloud synthesis (${ttsConfig.provider}) failed.`,
                cause,
              }),
          ),
        );
      }
      if (deps.localSynthesis === undefined) {
        return Stream.fail(
          new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "say",
            reason: "Local speech synthesis is unavailable.",
          }),
        );
      }
      return deps.localSynthesis.stream(request).pipe(
        Stream.mapError(
          (cause) =>
            new VoiceSessionEngine.VoiceSessionEngineError({
              operation: "say",
              reason: "Local speech synthesis failed.",
              cause,
            }),
        ),
      );
    };

    // Per-frame hot path stays untraced; open/cancel/mute/abort/playoutDrained carry spans.
    const feed = Effect.fnUntraced(function* (frame: VoiceSessionEngine.VoiceUplinkAudioFrame) {
      if (disposed) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "feed",
          reason: "Voice session is disposed.",
        });
      }
      if (frame.epoch !== grant.epoch) return;
      if (capture.kind === "muted") return;
      if (finalizedUtterances.has(frame.utteranceId)) return;

      const feedCaptureEpoch = captureEpoch;
      const isFeedStale = () =>
        disposed ||
        capture.kind === "muted" ||
        captureEpoch !== feedCaptureEpoch ||
        finalizedUtterances.has(frame.utteranceId);

      if (options.onFeed !== undefined) {
        yield* options.onFeed(frame);
      }
      if (isFeedStale()) return;

      yield* captureLock.withPermits(1)(
        Effect.gen(function* () {
          if (isFeedStale()) return;

          if (realtime?.active) {
            yield* realtime.feed(frame, isFeedStale);
            if (frame.endOfUtterance || !realtime.active)
              finalizedUtterances.add(frame.utteranceId);
            return;
          }
          if (frame.pcm16.byteLength > 0) {
            if (capabilities.nativeBargeIn && speaking.kind === "speaking") {
              highestCancelledGeneration = Math.max(
                highestCancelledGeneration,
                speaking.generation,
              );
              yield* interruptActiveTurn(speaking.generation, 0);
              if (isFeedStale()) return;
            }

            const float32Bytes = yield* Effect.try({
              try: () => pcm16ToFloat32Bytes(frame.pcm16),
              catch: (cause) =>
                new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Invalid PCM16 uplink audio frame.",
                  cause,
                }),
            });

            if (sttConfig.kind === "local") {
              if (deps.speechService === undefined) {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Local speech transcription service is unavailable.",
                });
              }

              // If a different utterance arrives without an explicit end, close the prior slot first.
              if (capture.kind === "speaking_local" && capture.utteranceId !== frame.utteranceId) {
                yield* closeActiveLocalStream();
                if (isFeedStale()) return;
              }

              if (capture.kind === "listening") {
                const utteranceScope = yield* Scope.make();
                activeLocalScope = utteranceScope;
                const streamExit = yield* runTrackedLocalWork(
                  deps.speechService.startStream(sttOptions).pipe(Scope.provide(utteranceScope)),
                );
                if (Exit.isFailure(streamExit)) {
                  if (activeLocalScope === utteranceScope) {
                    activeLocalScope = null;
                  }
                  yield* Scope.close(utteranceScope, Exit.void).pipe(Effect.ignore);
                  if (isFeedStale()) return;
                  return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                    operation: "feed",
                    reason: "Failed to start local speech transcription stream.",
                    cause: streamExit.cause,
                  });
                }
                if (isFeedStale() || activeLocalScope !== utteranceScope) {
                  if (activeLocalScope === utteranceScope) {
                    activeLocalScope = null;
                  }
                  yield* Scope.close(utteranceScope, Exit.void).pipe(Effect.ignore);
                  return;
                }
                capture = {
                  kind: "speaking_local",
                  utteranceId: frame.utteranceId,
                  utteranceScope,
                  stream: streamExit.value,
                  totalFloat32Bytes: 0,
                };
                yield* emitEvent({ type: "capture", state: "speaking" });
              }

              if (capture.kind !== "speaking_local" || capture.utteranceId !== frame.utteranceId) {
                return;
              }
              if (
                capture.totalFloat32Bytes + float32Bytes.byteLength >
                MAX_UTTERANCE_FLOAT32_BYTES
              ) {
                yield* closeActiveLocalStream();
                finalizedUtterances.add(frame.utteranceId);
                yield* emitEvent({ type: "capture", state: "listening" });
                return;
              }

              capture.totalFloat32Bytes += float32Bytes.byteLength;
              const feedExit = yield* runTrackedLocalWork(capture.stream.feed(float32Bytes));
              if (Exit.isFailure(feedExit)) {
                yield* closeActiveLocalStream();
                if (isFeedStale()) return;
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Local speech stream feed failed.",
                  cause: feedExit.cause,
                });
              }
              if (isFeedStale()) return;

              if (!frame.endOfUtterance && feedExit.value.text !== null) {
                const combined = [feedExit.value.text.committed, feedExit.value.text.tentative]
                  .filter((part) => part.trim().length > 0)
                  .join(" ")
                  .trim();
                if (combined.length > 0) {
                  yield* emitEvent({
                    type: "heard",
                    utteranceId: String(frame.utteranceId),
                    text: combined,
                    final: false,
                  });
                }
              }
            } else {
              // Explicitly configured cloud batch STT (does not stream).
              if (deps.cloudSpeech === undefined) {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: `Cloud speech transcription provider '${sttConfig.provider}' is unavailable.`,
                });
              }
              if (capture.kind === "speaking_cloud" && capture.utteranceId !== frame.utteranceId) {
                capture = { kind: "listening" };
              }
              if (capture.kind === "listening") {
                capture = {
                  kind: "speaking_cloud",
                  utteranceId: frame.utteranceId,
                  chunks: [],
                  totalFloat32Bytes: 0,
                };
                yield* emitEvent({ type: "capture", state: "speaking" });
              }
              if (capture.kind !== "speaking_cloud" || capture.utteranceId !== frame.utteranceId) {
                return;
              }
              if (
                capture.totalFloat32Bytes + float32Bytes.byteLength >
                MAX_UTTERANCE_FLOAT32_BYTES
              ) {
                capture = { kind: "listening" };
                finalizedUtterances.add(frame.utteranceId);
                yield* emitEvent({ type: "capture", state: "listening" });
                return;
              }
              capture.chunks.push(float32Bytes);
              capture.totalFloat32Bytes += float32Bytes.byteLength;
            }
          }

          if (frame.endOfUtterance) {
            if (capture.kind === "speaking_local" && capture.utteranceId === frame.utteranceId) {
              const activeStream = capture.stream;
              const activeScope = capture.utteranceScope;
              // Retain activeLocalScope & fiber ownership until finish settles so mute/abort/cancel/dispose free the STT slot immediately.
              const finishExit = yield* runTrackedLocalWork(activeStream.finish);
              if (capture.kind === "speaking_local" && capture.utteranceScope === activeScope) {
                capture = { kind: "listening" };
              }
              if (activeLocalScope === activeScope) {
                activeLocalScope = null;
                yield* Scope.close(activeScope, Exit.void).pipe(Effect.ignore);
              }
              if (Exit.isFailure(finishExit)) {
                if (isFeedStale()) return;
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Local speech stream finish failed.",
                  cause: finishExit.cause,
                });
              }
              if (isFeedStale()) return;
              finalizedUtterances.add(frame.utteranceId);
              const text = finishExit.value.trim();
              if (text.length > 0) {
                yield* emitEvent({
                  type: "heard",
                  utteranceId: String(frame.utteranceId),
                  text,
                  final: true,
                });
              }
              yield* emitEvent({ type: "capture", state: "listening" });
            } else if (
              capture.kind === "speaking_cloud" &&
              capture.utteranceId === frame.utteranceId &&
              sttConfig.kind === "cloud" &&
              deps.cloudSpeech !== undefined
            ) {
              const chunks = capture.chunks;
              const totalBytes = capture.totalFloat32Bytes;
              capture = { kind: "listening" };
              if (totalBytes === 0) {
                finalizedUtterances.add(frame.utteranceId);
                yield* emitEvent({ type: "capture", state: "listening" });
                return;
              }
              const combined = concatBytes(chunks, totalBytes);
              const transcribeResult = yield* deps.cloudSpeech
                .transcribe(sttConfig.provider, combined, sttOptions, sttConfig.model)
                .pipe(Effect.result);
              if (transcribeResult._tag === "Failure") {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: `Cloud speech transcription (${sttConfig.provider}) failed.`,
                  cause: transcribeResult.failure,
                });
              }
              if (isFeedStale()) return;
              finalizedUtterances.add(frame.utteranceId);
              const text = transcribeResult.success.trim();
              if (text.length > 0) {
                yield* emitEvent({
                  type: "heard",
                  utteranceId: String(frame.utteranceId),
                  text,
                  final: true,
                });
              }
              yield* emitEvent({ type: "capture", state: "listening" });
            }
          }
        }),
      );
    });

    const abortUtterance = Effect.fn("ServerSpeechEngine.abortUtterance")(function* (
      utteranceId?: number,
    ) {
      if (disposed) return;
      captureEpoch += 1;
      realtime?.abort(utteranceId);
      if (utteranceId !== undefined) {
        finalizedUtterances.add(utteranceId);
      }
      const matchesCapture =
        (capture.kind === "speaking_local" || capture.kind === "speaking_cloud") &&
        (utteranceId === undefined || capture.utteranceId === utteranceId);
      if (matchesCapture || activeLocalScope !== null) {
        yield* closeActiveLocalStream();
        if (capture.kind !== "muted") {
          yield* emitEvent({ type: "capture", state: "listening" });
        }
      }
    });

    type Say = VoiceSessionEngine.VoiceSession["say"];
    const say: Say = Effect.fn("ServerSpeechEngine.say")(function* (
      request: VoiceSessionEngine.VoiceSayRequest,
    ) {
      if (disposed) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
          operation: "say",
          reason: "Voice session is disposed.",
        });
      }
      if (
        request.generation <= highestCancelledGeneration ||
        request.generation <= highestStartedGeneration
      ) {
        return;
      }

      // A new turn retires any vendor interruption still awaiting a playout report.
      realtime?.truncate(request.generation - 1, 0);
      if (speaking.kind === "speaking") {
        highestCancelledGeneration = Math.max(highestCancelledGeneration, speaking.generation);
        yield* interruptActiveTurn(speaking.generation, 0);
      }

      highestStartedGeneration = request.generation;
      const playoutDrainedDeferred = yield* Deferred.make<void>();
      // Consumer-pull gate (1 clause until pulled) + client-ack gate (max 1 clause ahead of client playout ack).
      const turnClauseSlot = yield* Semaphore.make(1);
      const clientPlayoutGate = yield* Semaphore.make(MAX_UNACKED_CLAUSES);
      let nextClauseSeq = 0;

      const turnState: Extract<CascadeSpeakingState, { readonly kind: "speaking" }> = {
        kind: "speaking",
        turnId: request.turnId,
        generation: request.generation,
        fiber: undefined as unknown as Fiber.Fiber<void, never>,
        clientPlayoutGate,
        playoutDrained: playoutDrainedDeferred,
        emittedClauseSeq: 0,
        consumedClauseSeq: 0,
        ackedClauseSeq: 0,
        terminalEmitted: false,
      };

      const isGenerationCurrent = () =>
        !disposed &&
        !turnState.terminalEmitted &&
        request.generation > highestCancelledGeneration &&
        speaking.kind === "speaking" &&
        speaking.generation === request.generation;

      yield* emitEvent({
        type: "turn.started",
        turnId: request.turnId,
        generation: request.generation,
        speaker: request.speaker,
      });

      const speakClause = Effect.fnUntraced(function* (clause: string, statusPcm?: Uint8Array) {
        if (!isGenerationCurrent()) return;
        const trimmed = clause.trim();
        if (trimmed.length === 0) return;

        yield* clientPlayoutGate.take(1);
        let clientGateReleased = false;
        const releaseClientGate = Effect.suspend(() => {
          if (clientGateReleased) return Effect.void;
          clientGateReleased = true;
          return clientPlayoutGate.release(1).pipe(Effect.asVoid);
        });

        if (!isGenerationCurrent()) {
          yield* releaseClientGate;
          return;
        }

        yield* turnClauseSlot.take(1);
        let slotReleased = false;
        const releaseSlot = Effect.suspend(() => {
          if (slotReleased) return Effect.void;
          slotReleased = true;
          return turnClauseSlot.release(1).pipe(Effect.asVoid);
        });

        if (!isGenerationCurrent()) {
          yield* releaseSlot;
          yield* releaseClientGate;
          return;
        }

        nextClauseSeq += 1;
        const clauseSeq = nextClauseSeq;

        if (!statusPcm || clauseSeq === 1)
          yield* emitEvent({
            type: "turn.text",
            turnId: request.turnId,
            generation: request.generation,
            text: trimmed,
            clauseSeq,
          });

        // Stream audio chunks as synthesis produces them, deferring consumer-slot release until
        // the last chunk is pulled and client-gate release until playoutDrained acks this clauseSeq.
        let clauseEmittedAny = false;
        let pendingChunk: Uint8Array | null = null;

        // Per-chunk enqueue shares the enclosing say span without per-chunk tracing overhead.
        const enqueueAudioChunk = Effect.fnUntraced(function* (
          bytes: Uint8Array,
          isLastChunkOfClause: boolean,
        ) {
          if (!isGenerationCurrent()) return;
          audioSeq += 1;
          const chunkSeq = audioSeq;
          clauseEmittedAny = true;
          if (isLastChunkOfClause) {
            turnState.emittedClauseSeq = clauseSeq;
            turnState.playoutDrained = yield* Deferred.make<void>();
          }
          const markConsumed = isLastChunkOfClause
            ? Effect.sync(() => {
                turnState.consumedClauseSeq = Math.max(turnState.consumedClauseSeq, clauseSeq);
              }).pipe(Effect.andThen(releaseSlot))
            : undefined;
          yield* emitAudio({
            chunk: {
              epoch: grant.epoch,
              turnId: request.turnId,
              generation: request.generation,
              seq: chunkSeq,
              audio: bytes,
              clauseSeq,
              isClauseEnd: isLastChunkOfClause,
            },
            onConsumed: markConsumed,
          });
        });

        const pcm =
          statusPcm ??
          (realtime?.active && !request.trusted
            ? yield* realtime.speak(trimmed, request.generation, clauseSeq)
            : undefined);
        const synthesis = pcm
          ? encodeMp3(pcm, 24000).pipe(
              Stream.mapError(
                () =>
                  new VoiceSessionEngine.VoiceSessionEngineError({
                    operation: "say",
                    reason: "Audio encoding failed.",
                  }),
              ),
            )
          : synthesizeClauseStream(
              trimmed,
              grant.speech?.speakerVoices?.find((v) => v.projectId === request.speaker.projectId)
                ?.voice,
            );
        const synthResult = yield* synthesis.pipe(
          Stream.runForEach((part) =>
            Effect.gen(function* () {
              if (!isGenerationCurrent()) return;
              if (!(part instanceof Uint8Array) || part.byteLength === 0) return;
              const slices = sliceDownlinkAudio(part);
              for (const slice of slices) {
                if (!isGenerationCurrent()) return;
                if (pendingChunk !== null) {
                  yield* enqueueAudioChunk(pendingChunk, false);
                }
                pendingChunk = slice;
              }
            }),
          ),
          Effect.andThen(
            Effect.suspend(() => {
              if (!isGenerationCurrent() || pendingChunk === null) {
                return Effect.void;
              }
              const last = pendingChunk;
              pendingChunk = null;
              return enqueueAudioChunk(last, true);
            }),
          ),
          Effect.result,
        );

        if (synthResult._tag === "Failure") {
          yield* releaseSlot;
          yield* releaseClientGate;
          return yield* synthResult.failure;
        }
        if (!clauseEmittedAny || !isGenerationCurrent()) {
          yield* releaseSlot;
          yield* releaseClientGate;
        }
      });

      let textBuffer = "";
      // Only the compact, title-free status may go to realtime. On rejection the full
      // local reply follows the usual clause, cancellation and playout path.
      const replyStream = Stream.unwrap(
        Effect.gen(function* () {
          if (request.realtimeStatus && realtime?.active && isGenerationCurrent()) {
            const status = request.realtimeStatus;
            const accepted = yield* realtime.streamStatus(status, request.generation, (pcm) =>
              speakClause(status, pcm),
            );
            if (!isGenerationCurrent()) return Stream.empty;
            if (accepted) {
              // The final segment can drain before response.done retains the vendor item.
              realtime.drain(turnState.ackedClauseSeq);
              return Stream.empty;
            }
            if (nextClauseSeq > 0) {
              // Interrupted generations are permanently fenced by every client. Keep the
              // floor and turn ID, but restart playout with a fresh generation.
              const generation = request.advanceStatusGeneration();
              if (generation === undefined) return Stream.empty;
              highestCancelledGeneration = Math.max(highestCancelledGeneration, request.generation);
              yield* Queue.clear(audioQueue);
              yield* finishSpeakingTurn(turnState, "interrupted");
              yield* say({
                turnId: request.turnId,
                speaker: request.speaker,
                generation,
                trusted: true,
                textStream: request.textStream,
              });
              return Stream.empty;
            }
          }
          return request.textStream;
        }),
      );
      const runTurn = replyStream.pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            if (!isGenerationCurrent()) return;
            textBuffer += chunk;
            const extracted = extractStableClauses(textBuffer, false);
            textBuffer = extracted.remainder;
            for (const clause of extracted.clauses) {
              if (!isGenerationCurrent()) return;
              yield* speakClause(clause);
            }
          }),
        ),
        Effect.andThen(
          Effect.gen(function* () {
            if (!isGenerationCurrent()) return;
            if (textBuffer.length > 0) {
              const extracted = extractStableClauses(textBuffer, true);
              textBuffer = "";
              for (const clause of extracted.clauses) {
                if (!isGenerationCurrent()) return;
                yield* speakClause(clause);
              }
            }
            if (!isGenerationCurrent()) return;
            if (turnState.emittedClauseSeq > 0) {
              yield* turnClauseSlot.take(1);
              yield* turnClauseSlot.release(1);
              while (
                isGenerationCurrent() &&
                turnState.ackedClauseSeq < turnState.emittedClauseSeq
              ) {
                yield* Deferred.await(turnState.playoutDrained);
              }
            }
            if (isGenerationCurrent()) {
              yield* finishSpeakingTurn(turnState, "done");
            }
          }),
        ),
        Effect.catch(() =>
          Effect.suspend(() =>
            isGenerationCurrent() ? finishSpeakingTurn(turnState, "failed") : Effect.void,
          ),
        ),
      );

      const fiber = yield* Effect.forkIn(runTurn, scope);
      (turnState as { fiber: Fiber.Fiber<void, never> }).fiber = fiber;
      speaking = turnState;
    });

    const cancel = Effect.fn("ServerSpeechEngine.cancel")(function* (
      generation: number,
      playedMs?: number,
      seq?: number,
    ) {
      if (disposed) return;
      highestCancelledGeneration = Math.max(highestCancelledGeneration, generation);
      if (activeLocalScope !== null || activeLocalWorkFiber !== null) {
        captureEpoch += 1;
        yield* closeActiveLocalStream();
      }
      yield* interruptActiveTurn(generation, playedMs, seq);
    });

    const playoutDrained = Effect.fn("ServerSpeechEngine.playoutDrained")(function* (
      turnId: string,
      generation: number,
      clauseSeq?: number,
    ) {
      if (disposed) return;
      if (
        speaking.kind === "speaking" &&
        speaking.turnId === turnId &&
        speaking.generation === generation &&
        generation > highestCancelledGeneration
      ) {
        const targetAcked =
          clauseSeq !== undefined
            ? Math.min(clauseSeq, speaking.emittedClauseSeq)
            : speaking.consumedClauseSeq;
        if (targetAcked > speaking.ackedClauseSeq) {
          for (let i = speaking.ackedClauseSeq + 1; i <= targetAcked; i++) realtime?.drain(i);
          const delta = targetAcked - speaking.ackedClauseSeq;
          speaking.ackedClauseSeq = targetAcked;
          yield* speaking.clientPlayoutGate.release(delta).pipe(Effect.asVoid);
        }
        if (speaking.emittedClauseSeq > 0 && speaking.ackedClauseSeq >= speaking.emittedClauseSeq) {
          yield* Deferred.succeed(speaking.playoutDrained, undefined).pipe(Effect.ignore);
        }
      }
    });

    const mute = Effect.fn("ServerSpeechEngine.mute")(function* (on: boolean) {
      if (disposed) return;
      if (on) {
        realtime?.abort();
        captureEpoch += 1;
        yield* closeActiveLocalStream();
        capture = { kind: "muted" };
        yield* emitEvent({ type: "capture", state: "muted" });
      } else if (capture.kind === "muted") {
        capture = { kind: "listening" };
        yield* emitEvent({ type: "capture", state: "listening" });
      }
    });

    const audioStream: Stream.Stream<
      VoiceSessionEngine.VoiceDownlinkAudioChunk,
      VoiceSessionEngine.VoiceSessionEngineError
    > = Stream.unfold(undefined, () =>
      Effect.gen(function* () {
        while (true) {
          const entryOpt = yield* Queue.take(audioQueue).pipe(
            Effect.asSome,
            Effect.catchTags({ Done: () => Effect.succeedNone }),
          );
          if (Option.isNone(entryOpt)) return undefined;
          const entry = entryOpt.value;
          if (entry.onConsumed !== undefined) {
            yield* entry.onConsumed;
          }
          if (entry.chunk.generation <= highestCancelledGeneration) {
            continue;
          }
          return [entry.chunk, undefined] as const;
        }
      }),
    );

    return {
      get capabilities() {
        return realtime?.active ? realtimeCapabilities : capabilities;
      },
      ...(realtime ? { approveProposal: realtime.approveProposal } : {}),
      events: Stream.fromQueue(eventQueue),
      audio: audioStream,
      feed,
      abortUtterance,
      say,
      cancel,
      playoutDrained,
      mute,
    } satisfies VoiceSessionEngine.VoiceSession;
  });

  return VoiceSessionEngine.VoiceSessionEngine.of({
    capabilities,
    realtimeAvailable: deps.cloudSpeech?.realtimeKey?.pipe(
      Effect.map((key) => (key === undefined ? undefined : Boolean(key))),
    ),
    validateSpeechConfig,
    open,
  });
}

/**
 * Installs `ServerSpeechEngine` ONLY when real speech services are present in the layer context.
 * Without at least one STT service (`SpeechService` or `CloudSpeech`) AND at least one TTS service
 * (`LocalSpeechSynthesis` or `CloudSpeech`), produces `Layer.empty` so `projectHubVoiceV1` stays unadvertised.
 */
export const layerIfAvailable = Layer.unwrap(
  Effect.gen(function* () {
    const [speechServiceOpt, localSynthesisOpt, cloudSpeechOpt] = yield* Effect.all([
      Effect.serviceOption(SpeechService.SpeechService),
      Effect.serviceOption(LocalSpeechSynthesis.LocalSpeechSynthesis),
      Effect.serviceOption(CloudSpeech.CloudSpeech),
    ]);
    const hasStt = Option.isSome(speechServiceOpt) || Option.isSome(cloudSpeechOpt);
    const hasTts = Option.isSome(localSynthesisOpt) || Option.isSome(cloudSpeechOpt);
    if (!hasStt || !hasTts) {
      return Layer.empty;
    }
    return Layer.succeed(
      VoiceSessionEngine.VoiceSessionEngine,
      makeServerSpeechEngine({
        speechService: Option.getOrUndefined(speechServiceOpt),
        localSynthesis: Option.getOrUndefined(localSynthesisOpt),
        cloudSpeech: Option.getOrUndefined(cloudSpeechOpt),
      }),
    );
  }),
);
