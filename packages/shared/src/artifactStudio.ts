import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactMeta,
  ProjectBoardTask,
  ProjectBoardTaskStatus,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE,
  ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE,
} from "./artifactFrame.ts";

export const PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX = "/api/project-hub/artifacts/preview";
const PREVIEW_TICKET_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Validates that an RPC-returned preview path is a strict relative path under
 * `/api/project-hub/artifacts/preview/<ticket>` and resolves it strictly against
 * the active environment's HTTP origin, failing closed on scheme, traversal, or origin mismatch.
 */
export function resolveArtifactBrowserPreviewUrl(
  httpBaseUrl: string,
  previewPath: string,
): string | null {
  const prefixWithSlash = `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`;
  if (!previewPath.startsWith(prefixWithSlash)) {
    return null;
  }
  const remainder = previewPath.slice(prefixWithSlash.length);
  if (!PREVIEW_TICKET_SEGMENT_PATTERN.test(remainder)) {
    return null;
  }
  try {
    const base = new URL(httpBaseUrl);
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      return null;
    }
    const resolved = new URL(previewPath, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    if (resolved.origin !== base.origin) {
      return null;
    }
    if (!resolved.pathname.startsWith(prefixWithSlash)) {
      return null;
    }
    if (resolved.search !== "" || resolved.hash !== "") {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

const ARTIFACT_STUDIO_SCHEMA_VERSION = 1 as const;
export const ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE = "t3:artifact-handshake" as const;
export const ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE = "t3:artifact-sever" as const;
export const ARTIFACT_STUDIO_CSP_VIOLATION_MESSAGE_TYPE = "t3:artifact-csp-violation" as const;
export const ARTIFACT_STUDIO_DATA_MESSAGE_TYPE = "t3:artifact-data" as const;
export const ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE = "t3:artifact-intent" as const;
export const ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE = "t3:artifact-intent-result" as const;
export const ARTIFACT_STUDIO_THEME_MESSAGE_TYPE = "t3:artifact-theme" as const;

export const ARTIFACT_STUDIO_HOST_CSP =
  "default-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

export const ARTIFACT_STUDIO_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; webrtc 'block'";

export const PLAIN_ARTIFACT_PREVIEW_OUTER_CSP = "frame-ancestors 'none'; object-src 'none'";
export const STUDIO_ARTIFACT_PREVIEW_OUTER_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; object-src 'none'; frame-src 'self' about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'none'; webrtc 'block'";

const PLAIN_HTML_PREVIEW_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups allow-downloads";
const STUDIO_HTML_PREVIEW_IFRAME_SANDBOX = "allow-scripts";

const ARTIFACT_STUDIO_LOCKDOWN_CSP = "script-src 'none'; webrtc 'block'";

export const MAX_STUDIO_JSON_SOURCES = 8;
export const MAX_STUDIO_JSON_ARTIFACT_BYTES = 128 * 1024;
export const MAX_STUDIO_TOTAL_JSON_BYTES = 256 * 1024;
export const MAX_STUDIO_BOARD_BYTES = 64 * 1024;
const MAX_STUDIO_TASKS = 200;
const MAX_STUDIO_GOAL_CHARS = 500;
const MAX_STUDIO_TASK_TITLE_CHARS = 200;
const MAX_STUDIO_TASK_DESCRIPTION_CHARS = 500;
const MAX_STUDIO_TASK_LABELS = 16;
const MAX_STUDIO_TASK_LABEL_CHARS = 64;
const MAX_STUDIO_TASK_DEPENDS_ON = 32;
const MAX_STUDIO_TASK_LINK_CHARS = 256;
export const STUDIO_REFRESH_COOLDOWN_MS = 1_500;
const MAX_JSON_CACHE_ENTRIES = 64;

export const ARTIFACT_STUDIO_INTENT_ERRORS = {
  threadOutsideProject: "Thread does not belong to this project",
  navigationUnavailable: "Thread navigation is unavailable in this view",
  permissionDenied: "Permission denied",
  refreshRateLimited: "Refresh rate limited",
  canceledByUser: "Canceled by user",
  createTaskPending: "Task creation confirmation already pending",
} as const;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const BridgeToken = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export function createArtifactStudioBridgeToken(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const ArtifactStudioHandshakeMessage = Schema.Struct({
  type: Schema.Literal(ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE),
  bridgeToken: BridgeToken,
});
export type ArtifactStudioHandshakeMessage = typeof ArtifactStudioHandshakeMessage.Type;

const decodeArtifactStudioHandshake = Schema.decodeUnknownOption(ArtifactStudioHandshakeMessage);

export function parseArtifactStudioHandshake(raw: unknown): ArtifactStudioHandshakeMessage | null {
  const decoded = decodeArtifactStudioHandshake(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

export const ArtifactStudioSeverMessage = Schema.Struct({
  type: Schema.Literal(ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE),
  bridgeToken: BridgeToken,
});
export type ArtifactStudioSeverMessage = typeof ArtifactStudioSeverMessage.Type;

const decodeArtifactStudioSever = Schema.decodeUnknownOption(ArtifactStudioSeverMessage);

export function parseArtifactStudioSever(raw: unknown): ArtifactStudioSeverMessage | null {
  const decoded = decodeArtifactStudioSever(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

export const ArtifactStudioOpenThreadPayload = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
});
export type ArtifactStudioOpenThreadPayload = typeof ArtifactStudioOpenThreadPayload.Type;

export const ArtifactStudioCreateTaskPayload = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  labels: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(16)),
  ),
  priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))),
  channelName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});
export type ArtifactStudioCreateTaskPayload = typeof ArtifactStudioCreateTaskPayload.Type;

export const ArtifactStudioTriggerRefreshPayload = Schema.Struct({
  slugs: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(16),
    ),
  ),
});
export type ArtifactStudioTriggerRefreshPayload = typeof ArtifactStudioTriggerRefreshPayload.Type;

export const ArtifactStudioIntentMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE),
    bridgeToken: BridgeToken,
    requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    action: Schema.Literal("open_thread"),
    payload: ArtifactStudioOpenThreadPayload,
  }),
  Schema.Struct({
    type: Schema.Literal(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE),
    bridgeToken: BridgeToken,
    requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    action: Schema.Literal("create_task"),
    payload: ArtifactStudioCreateTaskPayload,
  }),
  Schema.Struct({
    type: Schema.Literal(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE),
    bridgeToken: BridgeToken,
    requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    action: Schema.Literal("trigger_refresh"),
    payload: Schema.optional(ArtifactStudioTriggerRefreshPayload),
  }),
]);
export type ArtifactStudioIntentMessage = typeof ArtifactStudioIntentMessage.Type;

const decodeArtifactStudioIntent = Schema.decodeUnknownOption(ArtifactStudioIntentMessage);

export function parseArtifactStudioIntent(raw: unknown): ArtifactStudioIntentMessage | null {
  const decoded = decodeArtifactStudioIntent(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

export interface ArtifactStudioTheme {
  readonly appearance: "dark" | "light";
  readonly variables: Readonly<Record<string, string>>;
}

export interface ArtifactStudioTaskSummary {
  readonly id: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: ProjectBoardTaskStatus;
  readonly priority: number;
  readonly labels: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
  readonly claimedByThreadId: string | null;
  readonly linkedBranch: string | null;
  readonly linkedPrUrl: string | null;
  readonly updatedAt: string;
}

export interface ArtifactStudioBoardSummary {
  readonly total: number;
  readonly waiting: number;
  readonly ready: number;
  readonly claimed: number;
  readonly blocked: number;
  readonly completed: number;
  readonly failed: number;
  readonly canceled: number;
}

export interface ArtifactStudioCachedJsonEntry {
  readonly byteSize: number;
  readonly data: unknown;
  readonly parseError: string | null;
  readonly truncated: boolean;
}

export interface ArtifactStudioJsonDatasetEntry {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly version: number;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly byteSize: number;
  readonly data: unknown;
  readonly truncated: boolean;
  readonly parseError: string | null;
}

export interface ArtifactStudioDataPayload {
  readonly schemaVersion: typeof ARTIFACT_STUDIO_SCHEMA_VERSION;
  readonly revision: number;
  readonly updatedAt: string;
  readonly project: {
    readonly projectId: string;
    readonly goal: string;
    readonly coordinatorThreadId: string | null;
    readonly revision: number;
  };
  readonly artifact: {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly version: number;
  };
  readonly board: {
    readonly summary: ArtifactStudioBoardSummary;
    readonly tasks: ReadonlyArray<ArtifactStudioTaskSummary>;
    readonly truncated: boolean;
  };
  readonly datasets: Readonly<Record<string, unknown>>;
  readonly sources: {
    readonly declared: ReadonlyArray<string>;
    readonly bound: ReadonlyArray<ArtifactStudioJsonDatasetEntry>;
    readonly missing: ReadonlyArray<string>;
  };
}

export interface ArtifactStudioDataMessage {
  readonly type: typeof ARTIFACT_STUDIO_DATA_MESSAGE_TYPE;
  readonly bridgeToken: string;
  readonly revision: number;
  readonly data: ArtifactStudioDataPayload;
}

export interface ArtifactStudioThemeMessage {
  readonly type: typeof ARTIFACT_STUDIO_THEME_MESSAGE_TYPE;
  readonly bridgeToken: string;
  readonly theme: ArtifactStudioTheme;
}

export interface ArtifactStudioIntentResultMessage {
  readonly type: typeof ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE;
  readonly bridgeToken?: string;
  readonly requestId?: string;
  readonly action: ArtifactStudioIntentMessage["action"];
  readonly ok: boolean;
  readonly error?: string;
  readonly task?: {
    readonly id: string;
    readonly seq: number;
    readonly title: string;
  };
}

function appendNormalizedSlugs(rawList: string, out: string[], seen: Set<string>): void {
  for (const token of rawList.split(",")) {
    if (out.length >= MAX_STUDIO_JSON_SOURCES) break;
    const normalized = token.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    if (!SLUG_PATTERN.test(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
}

// Blank inert markup without shifting offsets so comments or script strings do not confuse head or meta matching.
function blankNonMarkup(html: string): string {
  const scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
}

/**
 * Extracts declared JSON artifact slugs from either:
 * - `<!-- t3-studio-sources: slug1, slug2 -->`
 * - `<meta name="t3-studio-sources" content="slug1, slug2">`
 */
export function parseDeclaredStudioJsonSources(html: string): ReadonlyArray<string> {
  const slugs: string[] = [];
  const seen = new Set<string>();

  for (const match of html.matchAll(/<!--\s*t3-studio-sources\s*:\s*([^<>]*?)-->/gi)) {
    if (match[1]) appendNormalizedSlugs(match[1], slugs, seen);
    if (slugs.length >= MAX_STUDIO_JSON_SOURCES) return slugs;
  }

  const scan = blankNonMarkup(html);
  for (const match of scan.matchAll(/<meta\b((?:[^"'<>]|"[^"]*"|'[^']*')*)\/?>/gi)) {
    const attrs = match[1] ?? "";
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const nameValue = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "")
      .trim()
      .toLowerCase();
    if (nameValue !== "t3-studio-sources") continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const contentValue = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? "";
    appendNormalizedSlugs(contentValue, slugs, seen);
    if (slugs.length >= MAX_STUDIO_JSON_SOURCES) break;
  }

  return slugs;
}

export function selectStudioJsonArtifacts(
  artifacts: ReadonlyArray<ProjectArtifactMeta>,
  declaredSlugs: ReadonlyArray<string>,
): {
  readonly selected: ReadonlyArray<ProjectArtifactMeta>;
  readonly missing: ReadonlyArray<string>;
} {
  const activeJson = artifacts.filter(
    (artifact) => artifact.archivedAt === null && artifact.kind === "json",
  );

  if (declaredSlugs.length > 0) {
    const bySlug = new Map(activeJson.map((artifact) => [artifact.slug.toLowerCase(), artifact]));
    const selected: ProjectArtifactMeta[] = [];
    const missing: string[] = [];
    for (const slug of declaredSlugs.slice(0, MAX_STUDIO_JSON_SOURCES)) {
      const match = bySlug.get(slug.toLowerCase());
      if (match) {
        selected.push(match);
      } else {
        missing.push(slug);
      }
    }
    return { selected, missing };
  }

  const sorted = [...activeJson].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
  return {
    selected: sorted.slice(0, MAX_STUDIO_JSON_SOURCES),
    missing: [],
  };
}

export function summarizeStudioBoardTasks(
  tasks: ReadonlyArray<ProjectBoardTask>,
): ArtifactStudioBoardSummary {
  let waiting = 0;
  let ready = 0;
  let claimed = 0;
  let blocked = 0;
  let completed = 0;
  let failed = 0;
  let canceled = 0;

  for (const task of tasks) {
    switch (task.status) {
      case "waiting":
        waiting += 1;
        break;
      case "ready":
        ready += 1;
        break;
      case "claimed":
        claimed += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "completed":
        completed += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "canceled":
        canceled += 1;
        break;
    }
  }

  return {
    total: tasks.length,
    waiting,
    ready,
    claimed,
    blocked,
    completed,
    failed,
    canceled,
  };
}

export function artifactStudioJsonCacheKey(
  environmentId: string,
  projectId: string,
  artifactId: string,
  version: number,
): string {
  return `${environmentId}:${projectId}:${artifactId}:v${version}`;
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function createOverBudgetStudioJsonEntry(
  byteSize: number,
  maxBytes: number = MAX_STUDIO_JSON_ARTIFACT_BYTES,
): ArtifactStudioCachedJsonEntry {
  return {
    byteSize,
    data: null,
    parseError: `JSON artifact exceeds ${Math.round(maxBytes / 1024)} KB live-binding limit`,
    truncated: true,
  };
}

export function createCumulativeBudgetExcludedStudioJsonEntry(
  byteSize: number,
  maxTotalBytes: number = MAX_STUDIO_TOTAL_JSON_BYTES,
): ArtifactStudioCachedJsonEntry {
  return {
    byteSize,
    data: null,
    parseError: `Cumulative live JSON payload exceeds ${Math.round(maxTotalBytes / 1024)} KB budget`,
    truncated: true,
  };
}

export const STUDIO_JSON_PARSE_ERROR_MESSAGE = "Dataset JSON could not be parsed.";

export function parseBoundedStudioJsonContent(
  rawContent: string,
  maxBytes: number = MAX_STUDIO_JSON_ARTIFACT_BYTES,
): ArtifactStudioCachedJsonEntry {
  const byteSize = utf8ByteLength(rawContent);
  if (byteSize > maxBytes) {
    return createOverBudgetStudioJsonEntry(byteSize, maxBytes);
  }
  try {
    return {
      byteSize,
      data: JSON.parse(rawContent) as unknown,
      parseError: null,
      truncated: false,
    };
  } catch {
    // Never forward raw JSON.parse messages, which may quote private input bytes.
    return {
      byteSize,
      data: null,
      parseError: STUDIO_JSON_PARSE_ERROR_MESSAGE,
      truncated: false,
    };
  }
}

export class ArtifactStudioJsonCache {
  private readonly entries = new Map<string, ArtifactStudioCachedJsonEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = MAX_JSON_CACHE_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  peek(key: string): ArtifactStudioCachedJsonEntry | undefined {
    return this.entries.get(key);
  }

  get(key: string): ArtifactStudioCachedJsonEntry | undefined {
    const existing = this.entries.get(key);
    if (existing === undefined) return undefined;
    // Refresh insertion order for simple LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(key: string, entry: ArtifactStudioCachedJsonEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, entry);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  invalidateArtifact(environmentId: string, projectId: string, artifactId: string): void {
    const prefix = `${environmentId}:${projectId}:${artifactId}:v`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

function capString(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function capNullableString(value: string | null, maxChars: number): string | null {
  if (value === null) return null;
  return capString(value, maxChars);
}

export function buildArtifactStudioPayload(input: {
  readonly environmentId: string;
  readonly snapshot: ProjectHubSnapshot;
  readonly artifact: {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly version: number;
  };
  readonly declaredSlugs: ReadonlyArray<string>;
  readonly selectedJsonArtifacts: ReadonlyArray<ProjectArtifactMeta>;
  readonly missingSlugs: ReadonlyArray<string>;
  readonly jsonEntriesByKey: ReadonlyMap<string, ArtifactStudioCachedJsonEntry>;
  readonly nowIso?: string;
  readonly maxBoardBytes?: number;
}): ArtifactStudioDataPayload {
  const { environmentId, snapshot, artifact, declaredSlugs, selectedJsonArtifacts, missingSlugs } =
    input;
  const maxBoardBytes = input.maxBoardBytes ?? MAX_STUDIO_BOARD_BYTES;
  const boardSummary = summarizeStudioBoardTasks(snapshot.tasks);
  let tasksTruncated = snapshot.tasks.length > MAX_STUDIO_TASKS;
  const tasks: ArtifactStudioTaskSummary[] = [];
  let boardBytes = utf8ByteLength(
    JSON.stringify({
      summary: boardSummary,
      tasks: [],
      truncated: true,
    }),
  );

  for (const task of snapshot.tasks.slice(0, MAX_STUDIO_TASKS)) {
    const summaryTask: ArtifactStudioTaskSummary = {
      id: task.id,
      seq: task.seq,
      title: capString(task.title, MAX_STUDIO_TASK_TITLE_CHARS),
      description: capString(task.description, MAX_STUDIO_TASK_DESCRIPTION_CHARS),
      status: task.status,
      priority: task.priority,
      labels: task.labels
        .slice(0, MAX_STUDIO_TASK_LABELS)
        .map((label) => capString(label, MAX_STUDIO_TASK_LABEL_CHARS)),
      dependsOn: task.dependsOn.slice(0, MAX_STUDIO_TASK_DEPENDS_ON),
      claimedByThreadId: task.claimedByThreadId,
      linkedBranch: capNullableString(task.linkedBranch, MAX_STUDIO_TASK_LINK_CHARS),
      linkedPrUrl: capNullableString(task.linkedPrUrl, MAX_STUDIO_TASK_LINK_CHARS),
      updatedAt: task.updatedAt,
    };
    const taskBytes = utf8ByteLength(JSON.stringify(summaryTask)) + (tasks.length > 0 ? 1 : 0);
    if (boardBytes + taskBytes > maxBoardBytes) {
      tasksTruncated = true;
      break;
    }
    boardBytes += taskBytes;
    tasks.push(summaryTask);
  }

  const datasets: Record<string, unknown> = {};
  const bound: ArtifactStudioJsonDatasetEntry[] = [];
  let cumulativeJsonBytes = 0;

  for (const meta of selectedJsonArtifacts) {
    const key = artifactStudioJsonCacheKey(
      environmentId,
      snapshot.projectId,
      meta.id,
      meta.currentVersion,
    );
    const cached = input.jsonEntriesByKey.get(key);
    if (cached === undefined) {
      bound.push({
        id: meta.id,
        slug: meta.slug,
        title: meta.title,
        version: meta.currentVersion,
        updatedAt: meta.updatedAt,
        pinned: meta.pinned,
        byteSize: 0,
        data: null,
        truncated: false,
        parseError: null,
      });
      continue;
    }

    const exceedsTotalBudget =
      !cached.truncated &&
      cached.parseError === null &&
      cumulativeJsonBytes + cached.byteSize > MAX_STUDIO_TOTAL_JSON_BYTES;

    if (exceedsTotalBudget) {
      const excluded = createCumulativeBudgetExcludedStudioJsonEntry(cached.byteSize);
      bound.push({
        id: meta.id,
        slug: meta.slug,
        title: meta.title,
        version: meta.currentVersion,
        updatedAt: meta.updatedAt,
        pinned: meta.pinned,
        byteSize: excluded.byteSize,
        data: excluded.data,
        truncated: excluded.truncated,
        parseError: excluded.parseError,
      });
      continue;
    }

    if (!cached.truncated && cached.parseError === null) {
      cumulativeJsonBytes += cached.byteSize;
      datasets[meta.slug] = cached.data;
    }

    bound.push({
      id: meta.id,
      slug: meta.slug,
      title: meta.title,
      version: meta.currentVersion,
      updatedAt: meta.updatedAt,
      pinned: meta.pinned,
      byteSize: cached.byteSize,
      data: cached.truncated || cached.parseError !== null ? null : cached.data,
      truncated: cached.truncated,
      parseError: cached.parseError,
    });
  }

  return {
    schemaVersion: ARTIFACT_STUDIO_SCHEMA_VERSION,
    revision: snapshot.revision,
    updatedAt: input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
    project: {
      projectId: snapshot.projectId,
      goal: capString(snapshot.config?.goal ?? "", MAX_STUDIO_GOAL_CHARS),
      coordinatorThreadId: snapshot.config?.coordinatorThreadId ?? null,
      revision: snapshot.revision,
    },
    artifact,
    board: {
      summary: boardSummary,
      tasks,
      truncated: tasksTruncated,
    },
    datasets,
    sources: {
      declared: declaredSlugs,
      bound,
      missing: missingSlugs,
    },
  };
}

/**
 * Safely serializes a JSON value for embedding inside an inline `<script>` tag.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 to prevent `</script>` breakouts and JS line-terminator syntax errors.
 */
export function escapeJsonForInlineScript(value: unknown): string {
  const serialized = JSON.stringify(value) ?? "null";
  return serialized
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function buildArtifactStudioThemeCss(theme: ArtifactStudioTheme): string {
  const declarations: string[] = [
    `color-scheme:${theme.appearance === "light" ? "light" : "dark"};`,
  ];
  for (const [key, value] of Object.entries(theme.variables)) {
    if (!/^--[a-z0-9-]+$/.test(key)) continue;
    const sanitized = String(value).replace(/[;{}<>]/g, "");
    declarations.push(`${key}:${sanitized};`);
  }
  return `:root:root{${declarations.join("")}}`;
}

// Defense in depth only: the host decides whether to send data from a trusted frame probe
// (artifactFrame.ts), because this realm is the artifact's. Before the handshake, lockDown deletes
// RTC globals, sets `script-src 'none'` for new children and re-attaches the root to reload earlier
// children under it. The bridge token is hidden from the artifact.
function buildStudioBootstrapScript(bridgeToken: string): string {
  const tokenJson = escapeJsonForInlineScript(bridgeToken);
  const handshakeType = escapeJsonForInlineScript(ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE);
  const dataType = escapeJsonForInlineScript(ARTIFACT_STUDIO_DATA_MESSAGE_TYPE);
  const themeType = escapeJsonForInlineScript(ARTIFACT_STUDIO_THEME_MESSAGE_TYPE);
  const intentType = escapeJsonForInlineScript(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE);
  const intentResultType = escapeJsonForInlineScript(ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE);
  const escapeType = escapeJsonForInlineScript(ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE);
  const lockCsp = escapeJsonForInlineScript(ARTIFACT_STUDIO_LOCKDOWN_CSP);

  return `(function(){var T=${tokenJson};var D=null;var L=[];var port=null;var doc=document;var me=doc.currentScript;if(me&&me.parentNode)me.parentNode.removeChild(me);Object.getOwnPropertyNames(window).forEach(function(n){if(/^(webkit|moz)?RTC/.test(n)){try{delete window[n];}catch(err){}}});var P=window.parent;var post=P&&P!==window?P.postMessage.bind(P):null;var MC=window.MessageChannel;var create=Document.prototype.createElement;var append=Node.prototype.appendChild;var insertBefore=Node.prototype.insertBefore;var removeChild=Node.prototype.removeChild;var setAttr=Element.prototype.setAttribute;var setText=Object.getOwnPropertyDescriptor(Node.prototype,"textContent").set;var getRoot=Object.getOwnPropertyDescriptor(Document.prototype,"documentElement").get;var rand=new Uint32Array(2);crypto.getRandomValues(rand);var probeKey="__t3_lock_"+rand[0].toString(36)+rand[1].toString(36);function lockDown(){try{var root=getRoot.call(doc);if(!root)return false;var head=create.call(doc,"head");var meta=create.call(doc,"meta");setAttr.call(meta,"http-equiv","Content-Security-Policy");setAttr.call(meta,"content",${lockCsp});append.call(head,meta);insertBefore.call(root,head,root.firstChild);removeChild.call(doc,root);append.call(doc,root);var probe=create.call(doc,"script");setText.call(probe,"window."+probeKey+"=1");append.call(head,probe);removeChild.call(head,probe);if(window[probeKey]===1)return false;return !Object.getOwnPropertyNames(window).some(function(n){return /^(webkit|moz)?RTC/.test(n);});}catch(err){return false;}}function applyTheme(t){var s=doc.getElementById("t3-studio-theme");if(!s||!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;var c=":root:root{color-scheme:"+(t.appearance==="light"?"light":"dark")+";";for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(t.variables[k]).replace(/[;{}<>]/g,"")+";";}s.textContent=c+"}";}function handleHostMessage(m){if(!m||typeof m!=="object"||m.bridgeToken!==T)return;if(m.type===${dataType}&&m.data&&typeof m.data==="object"){D=m.data;window.__T3_ARTIFACT_DATA__=D;for(var i=0;i<L.length;i++){try{L[i](D,m.revision);}catch(err){}}}else if(m.type===${themeType}&&m.theme){applyTheme(m.theme);}else if(m.type===${intentResultType}){var r={type:m.type,action:m.action,ok:m.ok};if(m.requestId!==undefined)r.requestId=m.requestId;if(m.error!==undefined)r.error=m.error;if(m.task!==undefined)r.task=m.task;window.postMessage(r,"*");}}window.addEventListener("keydown",function(e){if(!e.isTrusted||e.key!=="Escape"||e.defaultPrevented||e.metaKey||e.ctrlKey||e.altKey)return;var t=e.target;if(t&&t.nodeType===1){var tag=t.tagName;if(tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"||t.isContentEditable)return;}if(post)post({type:${escapeType},token:T},"*");});doc.addEventListener("DOMContentLoaded",function(){if(!post||typeof MC!=="function")return;lockDown();var ch=new MC();port=ch.port1;port.onmessage=function(e){handleHostMessage(e.data);};post({type:${handshakeType},bridgeToken:T},"*",[ch.port2]);},{once:true});var api=Object.freeze({getData:function(){return D;},onData:function(fn){if(typeof fn!=="function")return function(){};L.push(fn);return function(){var i=L.indexOf(fn);if(i>=0)L.splice(i,1);};},sendIntent:function(action,payload,requestId){if(!port)return;var msg={type:${intentType},bridgeToken:T,action:action};if(payload!==undefined)msg.payload=payload;if(requestId!==undefined)msg.requestId=requestId;port.postMessage(msg);}});try{Object.defineProperty(window,"__T3_ARTIFACT_STUDIO__",{value:api,writable:false,configurable:false});}catch(err){window.__T3_ARTIFACT_STUDIO__=api;}})();`;
}

export function isArtifactStudioHtml(html: string): boolean {
  if (parseDeclaredStudioJsonSources(html).length > 0) {
    return true;
  }
  return (
    html.includes("__T3_ARTIFACT_STUDIO__") ||
    html.includes("__T3_ARTIFACT_DATA__") ||
    html.includes(ARTIFACT_STUDIO_DATA_MESSAGE_TYPE) ||
    html.includes(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE)
  );
}

function buildStandaloneStudioBootstrapScript(payload: ArtifactStudioDataPayload | null): string {
  const payloadInit =
    payload === null ? "null" : `JSON.parse(${escapeJsonForInlineScript(JSON.stringify(payload))})`;
  const dataType = escapeJsonForInlineScript(ARTIFACT_STUDIO_DATA_MESSAGE_TYPE);
  const intentResultType = escapeJsonForInlineScript(ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE);
  const readOnlyError = escapeJsonForInlineScript("Standalone browser preview is read-only");

  return `(function(){var D=${payloadInit};var L=[];var doc=document;var me=doc.currentScript;if(me&&me.parentNode)me.parentNode.removeChild(me);Object.getOwnPropertyNames(window).forEach(function(n){if(/^(webkit|moz)?RTC/.test(n)){try{delete window[n];}catch(err){}}});window.__T3_ARTIFACT_DATA__=D;function subscribe(fn){if(typeof fn!=="function")return function(){};L.push(fn);if(D){try{fn(D,D.revision);}catch(err){}}return function(){var i=L.indexOf(fn);if(i>=0)L.splice(i,1);};}var api=Object.freeze({readOnly:true,getData:function(){return D;},getSnapshot:function(){return D;},onData:subscribe,onSnapshot:subscribe,requestRefresh:function(){return Promise.resolve({ok:false,readOnly:true});},openThread:function(){return Promise.resolve({ok:false,error:${readOnlyError}});},createTask:function(){return Promise.resolve({ok:false,error:${readOnlyError}});},sendIntent:function(action,_payload,requestId){var r={type:${intentResultType},action:action,ok:false,error:${readOnlyError}};if(requestId!==undefined)r.requestId=requestId;window.postMessage(r,"*");}});try{Object.defineProperty(window,"__T3_ARTIFACT_STUDIO__",{value:api,writable:false,configurable:false});}catch(err){window.__T3_ARTIFACT_STUDIO__=api;}if(D){doc.addEventListener("DOMContentLoaded",function(){window.postMessage({type:${dataType},revision:D.revision,data:D},"*");},{once:true});}})();`;
}

/**
 * Wraps a Studio HTML artifact for standalone browser preview with byte-0 egress-blocking CSP
 * and a script-safe, read-only `window.__T3_ARTIFACT_STUDIO__` / `window.__T3_ARTIFACT_DATA__`
 * runtime initialized from a bounded snapshot (or `null` when live data is disabled).
 */
export function buildStandaloneArtifactStudioSrcDoc(input: {
  readonly html: string;
  readonly payload: ArtifactStudioDataPayload | null;
}): string {
  const trustedPrefix = [
    "<!DOCTYPE html><html><head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    `<script>${buildStandaloneStudioBootstrapScript(input.payload)}</script>`,
  ].join("");

  return `${trustedPrefix}${stripLeadingDocumentPreamble(input.html)}`;
}

function parseLeadingDocumentPreamble(html: string): {
  readonly doctype: string;
  readonly htmlOpen: string;
  readonly headOpen: string;
  readonly rest: string;
} {
  let rest = html.replace(/^\uFEFF/, "");
  const leadingIgnorable = /^(?:\s|<!--[\s\S]*?-->)*/;
  rest = rest.replace(leadingIgnorable, "");
  let doctype = "<!DOCTYPE html>";
  const doctypeMatch = /^<!doctype\b[^>]*>/i.exec(rest);
  if (doctypeMatch) {
    doctype = doctypeMatch[0];
    rest = rest.slice(doctypeMatch[0].length).replace(leadingIgnorable, "");
  }
  let htmlOpen = "<html>";
  const htmlOpenMatch = /^<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(rest);
  if (htmlOpenMatch) {
    htmlOpen = htmlOpenMatch[0];
    rest = rest.slice(htmlOpenMatch[0].length).replace(leadingIgnorable, "");
  }
  let headOpen = "<head>";
  const headOpenMatch = /^<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/i.exec(rest);
  if (headOpenMatch) {
    if (!headOpenMatch[0].endsWith("/>")) {
      headOpen = headOpenMatch[0];
    }
    rest = rest.slice(headOpenMatch[0].length);
  }
  return { doctype, htmlOpen, headOpen, rest };
}

// Only strip standard opening document tags at byte 0 so untrusted markup can never precede CSP.
function stripLeadingDocumentPreamble(html: string): string {
  return parseLeadingDocumentPreamble(html).rest;
}

function buildCommentBootstrapTag(commentBootstrap: string, bridgeToken: string): string {
  return `<script>(function(handshake){${commentBootstrap}})(${escapeJsonForInlineScript({ type: ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE, bridgeToken })})</script>`;
}

/**
 * Wraps a shared HTML artifact document with ONLY the isolated element-comment picker bootstrap
 * (never the Studio live-data or intent bridge) before untrusted markup runs inside the opaque
 * cross-eTLD+1 sandbox frame, while preserving root `<html>` / `<head>` attributes (dir/lang/class/style).
 */
export function buildSharedArtifactCommentHtml(input: {
  readonly html: string;
  readonly commentBootstrap: string;
  readonly bridgeToken: string;
}): string {
  const preamble = parseLeadingDocumentPreamble(input.html);
  const trustedPrefix = [
    preamble.doctype,
    preamble.htmlOpen,
    preamble.headOpen,
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    buildCommentBootstrapTag(input.commentBootstrap, input.bridgeToken),
  ].join("");

  return `${trustedPrefix}${preamble.rest}`;
}

/**
 * Wraps an HTML artifact document with a strict Content-Security-Policy meta tag at byte 0,
 * live theme variables, and the lockdown + MessageChannel bootstrap script. Live data is never
 * embedded in the document; it arrives over the port after the bootstrap's handshake.
 */
export function buildArtifactStudioSrcDoc(input: {
  readonly html: string;
  readonly theme?: ArtifactStudioTheme;
  readonly bridgeToken?: string;
  readonly commentBootstrap?: string;
}): string {
  const { html, theme } = input;
  const bridgeToken = input.bridgeToken ?? createArtifactStudioBridgeToken();
  const themeCss = theme ? buildArtifactStudioThemeCss(theme) : "";

  const trustedPrefix = [
    "<!DOCTYPE html><html><head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    `<style id="t3-studio-theme">${themeCss}</style>`,
    `<script>${buildStudioBootstrapScript(bridgeToken)}</script>`,
    input.commentBootstrap ? buildCommentBootstrapTag(input.commentBootstrap, bridgeToken) : "",
  ].join("");

  return `${trustedPrefix}${stripLeadingDocumentPreamble(html)}`;
}

/**
 * Builds the trusted wrapper document the frame shell mounts in place of itself. Its byte-0 CSP
 * enforces `frame-src 'none'` at the embedding boundary before it creates the inner untrusted Studio
 * iframe and relays that iframe's one-time MessageChannel port to the parent host.
 */
export function buildArtifactStudioHostSrcDoc(input: {
  readonly innerSrcDoc: string;
  readonly bridgeToken: string;
  readonly title?: string;
}): string {
  const tokenJson = escapeJsonForInlineScript(input.bridgeToken);
  const innerSrcDocJson = escapeJsonForInlineScript(input.innerSrcDoc);
  const titleJson = escapeJsonForInlineScript(input.title ?? "");
  const handshakeType = escapeJsonForInlineScript(ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE);
  const severType = escapeJsonForInlineScript(ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE);
  const cspViolationType = escapeJsonForInlineScript(ARTIFACT_STUDIO_CSP_VIOLATION_MESSAGE_TYPE);
  const escapeType = escapeJsonForInlineScript(ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE);

  const script = `(function(){var T=${tokenJson};var P=window.parent;var post=P&&P!==window?P.postMessage.bind(P):null;var inner=document.createElement("iframe");var relayed=false;var loadCount=0;var severed=false;function sever(){if(severed)return;severed=true;if(post){post({type:${severType},bridgeToken:T},"*");}}window.addEventListener("keydown",function(e){if(!e.isTrusted||e.key!=="Escape"||e.defaultPrevented||e.metaKey||e.ctrlKey||e.altKey)return;var t=e.target;if(t&&t.nodeType===1){var tag=t.tagName;if(tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"||t.isContentEditable)return;}if(post)post({type:${escapeType},token:T},"*");});window.addEventListener("securitypolicyviolation",function(e){if(!post)return;post({type:${cspViolationType},bridgeToken:T,effectiveDirective:String(e.effectiveDirective||""),violatedDirective:String(e.violatedDirective||""),blockedURI:String(e.blockedURI||"")},"*");});window.addEventListener("message",function(e){if(severed)return;if(e.source!==inner.contentWindow||e.origin!=="null")return;var m=e.data;if(!m||typeof m!=="object")return;if(m.type===${escapeType}&&m.token===T){if(post)post({type:${escapeType},token:T},"*");return;}if(m.type===${escapeJsonForInlineScript(ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE)}&&m.bridgeToken===T&&post&&e.ports.length===1){post({type:m.type,bridgeToken:T},"*",[e.ports[0]]);return;}if(relayed)return;if(m.type!==${handshakeType}||m.bridgeToken!==T)return;var port=e.ports&&e.ports[0];if(!port||!post)return;relayed=true;post({type:${handshakeType},bridgeToken:T},"*",[port]);});inner.addEventListener("load",function(){loadCount+=1;if(loadCount>1){sever();}});inner.setAttribute("sandbox","allow-scripts");inner.setAttribute("referrerpolicy","no-referrer");var title=${titleJson};if(title)inner.setAttribute("title",title);inner.srcdoc=${innerSrcDocJson};document.body.appendChild(inner);})();`;

  return [
    "<!DOCTYPE html><html><head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_HOST_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}iframe{display:block;border:0;width:100%;height:100%;background:transparent;}</style>",
    "</head><body>",
    `<script>${script}</script>`,
    "</body></html>",
  ].join("");
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Plain HTML renders in an opaque data: iframe (never server origin) so #anchor links and <base>
// tags work while top-level navigation stays isolated from the server origin.
export function buildArtifactBrowserPreviewViewerHtml(input: {
  readonly title: string;
  readonly html: string;
  readonly mode: "plain" | "studio";
}): string {
  const escapedTitle = escapeHtmlAttribute(input.title);
  const scrubPath = escapeJsonForInlineScript(PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX);
  const head = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapedTitle}</title>`,
    "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}iframe{position:fixed;inset:0;width:100vw;height:100vh;border:0;margin:0;display:block;}</style>",
    `<script>try{history.replaceState(null,"",${scrubPath});}catch(err){}</script>`,
    "</head>",
  ];

  if (input.mode === "studio") {
    const escapedSrcdoc = escapeHtmlAttribute(input.html);
    return [
      ...head,
      "<body>",
      `<iframe sandbox="${STUDIO_HTML_PREVIEW_IFRAME_SANDBOX}" referrerpolicy="no-referrer" title="${escapedTitle}" srcdoc="${escapedSrcdoc}"></iframe>`,
      "</body>",
      "</html>",
    ].join("");
  }

  const safeHtml = input.html.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD",
  );
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(safeHtml)}`;
  return [
    ...head,
    "<body>",
    `<iframe id="t3-artifact-frame" sandbox="${PLAIN_HTML_PREVIEW_IFRAME_SANDBOX}" referrerpolicy="no-referrer" title="${escapedTitle}" src="${dataUrl}"></iframe>`,
    "</body>",
    "</html>",
  ].join("");
}
