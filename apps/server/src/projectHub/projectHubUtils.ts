import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";

const JsonStringUnknown = Schema.fromJsonString(Schema.Unknown);
const encodeJsonSync = Schema.encodeSync(JsonStringUnknown);
const decodeJsonSync = Schema.decodeUnknownSync(JsonStringUnknown);

export const encodeJson = (value: unknown): string => encodeJsonSync(value);

export const decodeJson = <A>(raw: string): A => decodeJsonSync(raw) as A;

export const nowIso: Effect.Effect<string> = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const nowEpochMs: Effect.Effect<number> = DateTime.now.pipe(
  Effect.map(DateTime.toEpochMillis),
);

export const isoFromEpochMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

export const parseIsoEpochMs = (iso: string): number | null => {
  const trimmed = iso.trim();
  const match = ISO_DATETIME_PATTERN.exec(trimmed);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[7] === undefined ? 0 : Number(match[7]);
  const tzMinute = match[8] === undefined ? 0 : Number(match[8]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return null;
  }
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2
      ? isLeapYear
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  if (day > maxDay) {
    return null;
  }
  const parsed = DateTime.make(trimmed);
  if (parsed._tag !== "Some") return null;
  const epochMs = DateTime.toEpochMillis(parsed.value);
  return Number.isFinite(epochMs) ? epochMs : null;
};

export const normalizeIsoTimestamp = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return parseIsoEpochMs(trimmed) !== null ? trimmed : null;
};

export const makeUuidGenerator: Effect.Effect<
  () => Effect.Effect<string>,
  never,
  SecureRandom.SecureRandom
> = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return () => random.uuidV4();
});

export const makeSha256Hasher: Effect.Effect<
  (text: string) => Effect.Effect<string>,
  never,
  Digest.Digest
> = Effect.gen(function* () {
  const digester = yield* Digest.Digest;
  return (text: string) =>
    digester.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
});

// Shared by rotation and Memory request guards. Only pinned labels count, so a "(Completed)" archive cannot shadow the live list.
const OPEN_USER_REQUESTS_HEADING_PATTERN =
  /^open\s+user\s+requests(?:\s*\(\s*pinned(?:\s+across\s+rotations)?\s*\))?$/i;

export const isOpenUserRequestsHeading = (headingText: string): boolean =>
  OPEN_USER_REQUESTS_HEADING_PATTERN.test(headingText.trim());

interface MarkdownH2Section {
  readonly rawTitle: string;
  readonly headingLine: string;
  readonly startOffset: number;
  readonly lineEndOffset: number;
  readonly sectionEndOffset: number;
  readonly isPromotedLaws: boolean;
}

const PROMOTED_LAWS_TITLE_PATTERN = /^Promoted Laws$/i;

/** Scans level-2 (`##`) Markdown sections outside fenced code blocks with exact character offsets. */
const scanMarkdownH2Sections = (normalizedMarkdown: string): ReadonlyArray<MarkdownH2Section> => {
  const lines = normalizedMarkdown.split("\n");
  const sections: Array<{
    readonly rawTitle: string;
    readonly headingLine: string;
    readonly startOffset: number;
    readonly lineEndOffset: number;
    sectionEndOffset: number;
    readonly isPromotedLaws: boolean;
  }> = [];

  let inFence = false;
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    offset = lineEnd + 1;

    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (!inFence) {
        if (char !== "`" || !rest.includes("`")) {
          inFence = true;
          fenceChar = char;
          fenceLength = marker.length;
        }
      } else if (fenceChar === char && marker.length >= fenceLength && rest.trim().length === 0) {
        inFence = false;
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }

    if (inFence) continue;

    const headingMatch = /^ {0,3}(#{1,2})(?!#)\s+(.+)$/.exec(line);
    if (headingMatch === null) continue;

    const level = headingMatch[1]!.length;
    const prev = sections[sections.length - 1];
    if (prev !== undefined && prev.sectionEndOffset === normalizedMarkdown.length) {
      prev.sectionEndOffset = lineStart;
    }

    if (level === 2) {
      const rawTitle = headingMatch[2]!.replace(/\s+#+\s*$/, "").trim();
      sections.push({
        rawTitle,
        headingLine: line,
        startOffset: lineStart,
        lineEndOffset: lineEnd,
        sectionEndOffset: normalizedMarkdown.length,
        isPromotedLaws: PROMOTED_LAWS_TITLE_PATTERN.test(rawTitle),
      });
    }
  }

  return sections;
};

const extractPromotedLawsBodyLines = (
  markdown: string,
): { readonly hasHeading: boolean; readonly lines: ReadonlyArray<string> } => {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const promotedSections = scanMarkdownH2Sections(normalized).filter((s) => s.isPromotedLaws);
  if (promotedSections.length === 0) {
    return { hasHeading: false, lines: [] };
  }
  const bodyLines: Array<string> = [];
  for (const section of promotedSections) {
    const body = normalized.slice(section.lineEndOffset, section.sectionEndOffset);
    for (const line of body.split("\n")) {
      const trimmedEnd = line.trimEnd();
      if (trimmedEnd.trim().length > 0) {
        bodyLines.push(trimmedEnd);
      }
    }
  }
  return { hasHeading: true, lines: bodyLines };
};

export const promotedLawsPreservedVerbatim = (
  existingContent: string,
  nextContent: string,
): boolean => {
  const before = extractPromotedLawsBodyLines(existingContent);
  const after = extractPromotedLawsBodyLines(nextContent);
  if (before.hasHeading !== after.hasHeading) return false;
  if (before.lines.length !== after.lines.length) return false;
  for (let i = 0; i < before.lines.length; i += 1) {
    if (before.lines[i] !== after.lines[i]) return false;
  }
  return true;
};

export interface TruncatedTextResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalChars: number;
  readonly omittedChars: number;
}

const BARE_TRUNCATION_MARKER = "...[truncated]";

const safeSliceUtf16 = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const lastCodeUnit = text.charCodeAt(maxChars - 1);
  const safeCut = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, safeCut);
};

const formatTruncationMarker = (
  omittedChars: number,
  options: {
    readonly sourceHint?: string | null | undefined;
    readonly withCount: boolean;
    readonly withSource: boolean;
    readonly leadingSeparator: string;
  },
): string => {
  if (options.withCount && options.withSource && options.sourceHint) {
    return `${options.leadingSeparator}${BARE_TRUNCATION_MARKER} (${omittedChars} chars omitted; ${options.sourceHint})`;
  }
  if (options.withCount) {
    return `${options.leadingSeparator}${BARE_TRUNCATION_MARKER} (${omittedChars} chars omitted)`;
  }
  return `${options.leadingSeparator}${BARE_TRUNCATION_MARKER}`;
};

export const truncateWithMarker = (
  raw: string,
  maxChars: number,
  options?: {
    readonly sourceHint?: string | null | undefined;
    readonly newlineBeforeMarker?: boolean | undefined;
    readonly trim?: boolean | undefined;
  },
): TruncatedTextResult => {
  const text = options?.trim === false ? raw : raw.trim();
  const totalChars = text.length;
  if (maxChars <= 0) {
    return { text: "", truncated: totalChars > 0, totalChars, omittedChars: totalChars };
  }
  if (totalChars <= maxChars) {
    return { text, truncated: false, totalChars, omittedChars: 0 };
  }

  const trimmedSourceHint = options?.sourceHint?.trim();
  const sourceHint =
    trimmedSourceHint !== undefined && trimmedSourceHint.length > 0 ? trimmedSourceHint : undefined;
  const sep = options?.newlineBeforeMarker === true ? "\n" : " ";

  const tiers: ReadonlyArray<{ readonly withCount: boolean; readonly withSource: boolean }> =
    sourceHint !== undefined
      ? [
          { withCount: true, withSource: true },
          { withCount: true, withSource: false },
          { withCount: false, withSource: false },
        ]
      : [
          { withCount: true, withSource: false },
          { withCount: false, withSource: false },
        ];

  for (const tier of tiers) {
    const worstWithPreview = formatTruncationMarker(totalChars, {
      sourceHint,
      withCount: tier.withCount,
      withSource: tier.withSource,
      leadingSeparator: sep,
    });
    if (worstWithPreview.length < maxChars) {
      const cut = maxChars - worstWithPreview.length;
      const kept = safeSliceUtf16(text, cut).trimEnd();
      const omittedChars = totalChars - kept.length;
      const marker = formatTruncationMarker(omittedChars, {
        sourceHint,
        withCount: tier.withCount,
        withSource: tier.withSource,
        leadingSeparator: kept.length > 0 ? sep : "",
      });
      return {
        text: `${kept}${marker}`,
        truncated: true,
        totalChars,
        omittedChars,
      };
    }

    const markerOnly = formatTruncationMarker(totalChars, {
      sourceHint,
      withCount: tier.withCount,
      withSource: tier.withSource,
      leadingSeparator: "",
    });
    if (markerOnly.length <= maxChars) {
      return {
        text: markerOnly,
        truncated: true,
        totalChars,
        omittedChars: totalChars,
      };
    }
  }

  const kept = safeSliceUtf16(text, maxChars - 1).trimEnd();
  return {
    text: `${kept}…`,
    truncated: true,
    totalChars,
    omittedChars: totalChars - kept.length,
  };
};

const MAX_HUB_CURSOR_LENGTH = 1024;

const encodeBase64UrlJson = (payload: unknown): string =>
  Buffer.from(encodeJson(payload), "utf8").toString("base64url");

const decodeBase64UrlJson = (cursor: string): unknown | null => {
  const trimmed = cursor.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_HUB_CURSOR_LENGTH) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) return null;
  try {
    const raw = Buffer.from(trimmed, "base64url").toString("utf8");
    return decodeJson<unknown>(raw);
  } catch {
    return null;
  }
};

const FNV64_MASK = 0xffffffffffffffffn;
const FNV64_PRIME = 0x100000001b3n;

const fnv1a64Hex = (bytes: Uint8Array, seed: bigint): string => {
  let hash = seed;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV64_PRIME) & FNV64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
};

const serializeCursorScope = (parts: ReadonlyArray<unknown>): string => {
  const encoded = new TextEncoder().encode(encodeJson(parts));
  const hi = fnv1a64Hex(encoded, 0xcbf29ce484222325n);
  const lo = fnv1a64Hex(encoded, 0x84222325cbf29ce4n ^ BigInt(encoded.length));
  return `${hi}${lo}`;
};

export interface TimestampIdCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface BoardPostCursorScope {
  readonly projectId: string;
  readonly channelId: string | null;
  readonly taskId: string | null;
  readonly postId?: string | null;
}

export interface OutboxCursorScope {
  readonly projectId: string;
  readonly messageId: string | null;
  readonly status: string | null;
  readonly level: string | null;
  readonly unreadOnly: boolean;
  readonly urgentOnly: boolean;
}

export interface BoardTaskCursorScope {
  readonly projectId: string;
  readonly status: string | null;
  readonly label: string | null;
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly channelId: string | null;
}

const boardPostScopeKey = (scope: BoardPostCursorScope): string =>
  serializeCursorScope([
    "post",
    scope.projectId,
    scope.channelId,
    scope.taskId,
    scope.postId ?? null,
  ]);

const outboxScopeKey = (scope: OutboxCursorScope): string =>
  serializeCursorScope([
    "outbox",
    scope.projectId,
    scope.messageId,
    scope.status,
    scope.level,
    scope.unreadOnly,
    scope.urgentOnly,
  ]);

const boardTaskScopeKey = (scope: BoardTaskCursorScope): string =>
  serializeCursorScope([
    "task",
    scope.projectId,
    scope.status,
    scope.label,
    scope.channelId,
    ...(scope.labels !== undefined && scope.labels.length > 1
      ? [JSON.stringify(scope.labels)]
      : []),
  ]);

const encodeTimestampIdCursor = (
  kind: "post" | "outbox",
  createdAt: string,
  id: string,
  scopeKey: string,
) => encodeBase64UrlJson({ v: 2, k: kind, t: createdAt, i: id, sc: scopeKey });

const decodeTimestampIdCursor = (
  kind: "post" | "outbox",
  cursor: string,
  expectedScopeKey: string,
): TimestampIdCursor | null => {
  const decoded = decodeBase64UrlJson(cursor);
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return null;
  const candidate = decoded as {
    readonly v?: unknown;
    readonly k?: unknown;
    readonly t?: unknown;
    readonly i?: unknown;
    readonly sc?: unknown;
  };
  if (candidate.v !== 2 || candidate.k !== kind) return null;
  if (candidate.sc !== expectedScopeKey) return null;
  if (typeof candidate.t !== "string" || candidate.t.trim().length === 0) return null;
  if (typeof candidate.i !== "string" || candidate.i.trim().length === 0) return null;
  return { createdAt: candidate.t, id: candidate.i };
};

export const encodeBoardPostCursor = (
  createdAt: string,
  id: string,
  scope: BoardPostCursorScope,
): string => encodeTimestampIdCursor("post", createdAt, id, boardPostScopeKey(scope));

export const decodeBoardPostCursor = (
  cursor: string,
  expectedScope: BoardPostCursorScope,
): TimestampIdCursor | null =>
  decodeTimestampIdCursor("post", cursor, boardPostScopeKey(expectedScope));

export const encodeOutboxCursor = (
  createdAt: string,
  id: string,
  scope: OutboxCursorScope,
): string => encodeTimestampIdCursor("outbox", createdAt, id, outboxScopeKey(scope));

export const decodeOutboxCursor = (
  cursor: string,
  expectedScope: OutboxCursorScope,
): TimestampIdCursor | null =>
  decodeTimestampIdCursor("outbox", cursor, outboxScopeKey(expectedScope));

export interface BoardTaskCursor {
  readonly priority: number;
  readonly seq: number;
}

export const encodeBoardTaskCursor = (
  priority: number,
  seq: number,
  scope: BoardTaskCursorScope,
): string =>
  encodeBase64UrlJson({ v: 2, k: "task", p: priority, s: seq, sc: boardTaskScopeKey(scope) });

export const decodeBoardTaskCursor = (
  cursor: string,
  expectedScope: BoardTaskCursorScope,
): BoardTaskCursor | null => {
  const decoded = decodeBase64UrlJson(cursor);
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return null;
  const candidate = decoded as {
    readonly v?: unknown;
    readonly k?: unknown;
    readonly p?: unknown;
    readonly s?: unknown;
    readonly sc?: unknown;
  };
  if (candidate.v !== 2 || candidate.k !== "task") return null;
  if (candidate.sc !== boardTaskScopeKey(expectedScope)) return null;
  if (typeof candidate.p !== "number" || !Number.isSafeInteger(candidate.p) || candidate.p < 0) {
    return null;
  }
  if (typeof candidate.s !== "number" || !Number.isSafeInteger(candidate.s) || candidate.s < 1) {
    return null;
  }
  return { priority: candidate.p, seq: candidate.s };
};

export const scrubInlineSecrets = (value: string): string =>
  value
    .replaceAll(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
      "[redacted-private-key]",
    )
    .replaceAll(/\bBearer\s+["'`]?[A-Za-z0-9._~+/=-]{8,}["'`]?/gi, "Bearer [redacted]")
    .replaceAll(
      /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      "[redacted]",
    )
    .replaceAll(
      /\b(token|secret|password|passwd|api_?key|authorization)=(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|[^\s&"'`]+)/gi,
      "$1=[redacted]",
    );
