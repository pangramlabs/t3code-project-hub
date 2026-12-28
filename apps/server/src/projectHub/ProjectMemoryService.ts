// oxlint-disable effecttsgo/node-builtin-import -- uses Node fs/path for atomic staged memory file operations
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROVISIONAL_HABIT_STALE_DAYS,
  formatProvisionalHabitModelKey,
  MAX_PROVISIONAL_HABIT_RATIONALE_CHARS,
  MAX_PROVISIONAL_HABIT_RULE_CHARS,
  MAX_PROVISIONAL_HABIT_TITLE_CHARS,
  type ProjectHubProvisionalHabitPromoteResult,
  type ProjectHubProvisionalHabitPruneStaleResult,
  type ProjectMemoryActorKind,
  type ProjectMemoryFile,
  type ProjectMemoryFileMeta,
  type ProjectMemoryRevision,
  type ProjectMemorySearchHit,
  type ProjectProvisionalHabit,
  type ProjectProvisionalHabitSource,
  type ProjectProvisionalHabitStaleReason,
  type ProjectProvisionalHabitStatus,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectMemoryRequests from "./ProjectMemoryRequests.ts";
import {
  isoFromEpochMs,
  makeSha256Hasher,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
  promotedLawsPreservedVerbatim,
} from "./projectHubUtils.ts";

export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const DREAM_INSTRUCTIONS_BLOCK_REASON =
  "INSTRUCTIONS.md holds Human-Signed Laws. Dream workers may only compact an existing INSTRUCTIONS.md via `edit` (strictly shrinking it while preserving `## Promoted Laws` verbatim); `write`, `append`, and `revert` are blocked. Log dated observations in `facts/*.md` (without imperative NEVER/ALWAYS rules) or record a provisional habit via `propose_habit` / `dream_finish` for human review.";
export const defaultInstructionsContent = (goal?: string): string =>
  [
    "# Project Instructions",
    "",
    goal && goal.trim().length > 0
      ? `## Goal\n${goal.trim()}`
      : "## Goal\nDescribe the overarching project mission, invariants, and conventions here.",
    "",
    "## Operating Rules",
    "- Keep `MEMORY.md` a lean index. Put detail in `topics/*.md` and link to it.",
    "- Record decisions in `decisions.md` with the date and the reason.",
    "- Publish reusable specs, plans, and dashboards as Project Artifacts, not chat text.",
    "- Coordinate parallel work through Project Board tasks and claims.",
    '- Name Board tasks as "#N (name)". When asking for a decision, restate each option inline.',
    "- Ask the user before destructive or costly actions.",
    "",
    "## Engineering & Review Discipline",
    "- **Explicit state machines only:** Model non-trivial stateful logic (UI drafts, async lifecycles, retry/sync loops, handshakes) as small explicit state machines (discriminated unions / transition tables) with every state, transition, and invariant justified. Never pile extra booleans, parallel refs, shadow caches, second dedupe layers, or redundant status columns onto implicit state.",
    "- **Mandatory Coordinator P2 triage & anti-bloat:** Never forward all reviewer P2s blindly. Every accepted P2 fix must name its concrete invariant, prefer deleting or reusing code over adding new machinery, keep diffs minimal, and use small focused single-invariant tests instead of 100–300 line mega-harnesses.",
    "- **Realistic trigger paths & bounded rounds:** Every P1/P2 finding must cite a concrete trigger within the stated threat model. R1 fixes P0/P1 + high-value triaged P2s; R2+ is P0/P1 blockers/regressions only.",
    '- **Reviewer models:** Default to `claudeAgent/claude-opus-5-5` (`effort: "high"`) for balanced review; override to `codex/gpt-6.2-astra` (`reasoningEffort: "high"`) for security, auth, relay, or DB/persistence diffs.',
    "",
  ].join("\n");

export const defaultMemoryContent = (goal?: string): string =>
  [
    "# Project Memory Index",
    "",
    "Keep this file lean so it stays prompt-cache friendly across threads. Link to deeper topic files under `topics/`.",
    "",
    "## Key Files",
    "- `INSTRUCTIONS.md`: Project mission & standing rules",
    "- `decisions.md`: Recorded architectural & product decisions",
    "",
    "## Current Focus",
    goal && goal.trim().length > 0 ? `- ${goal.trim()}` : "- Project initialized.",
    "",
  ].join("\n");

export const DEFAULT_DECISIONS_CONTENT =
  "# Architectural & Product Decisions\n\nRecord durable decisions with date and rationale.\n";
const ALLOWED_EXTENSIONS = new Set([".md", ".txt", ".json"]);
const TEMP_FILE_OPEN_FLAGS =
  NodeFS.constants.O_CREAT |
  NodeFS.constants.O_EXCL |
  NodeFS.constants.O_WRONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0);
const HARD_LINK_UNSUPPORTED_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);

const getErrnoCode = (error: unknown): string | null => {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
};

const isAlreadyExistsError = (error: unknown): boolean => getErrnoCode(error) === "EEXIST";

const isHardLinkUnsupportedError = (error: unknown): boolean => {
  const code = getErrnoCode(error);
  return code !== null && HARD_LINK_UNSUPPORTED_CODES.has(code);
};

const writeAllAndSync = async (
  handle: NodeFSP.FileHandle,
  bytes: Uint8Array,
  targetPath: string,
): Promise<void> => {
  if (bytes.byteLength > 0) {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
      if (bytesWritten <= 0) {
        throw new Error(`Short write while staging memory file '${targetPath}'`);
      }
      offset += bytesWritten;
    }
  }
  await handle.sync();
};

const openClaimedFallbackTarget = async (
  absPath: string,
): Promise<{ readonly handle: NodeFSP.FileHandle; readonly fileIdentity: TempFileIdentity }> => {
  const handle = await NodeFS.promises.open(absPath, TEMP_FILE_OPEN_FLAGS, 0o600);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      throw new Error(
        `Refusing memory create claim: opened target '${absPath}' is not a regular file`,
      );
    }
    return {
      handle,
      fileIdentity: { dev: stat.dev, ino: stat.ino },
    };
  } catch (statError) {
    await handle.close().catch(() => undefined);
    // Without a verified (dev, ino), never unlink by path: a concurrent replacement could be hit.
    throw statError;
  }
};

interface ParentDirIdentity {
  readonly dev: bigint;
  readonly ino: bigint | null;
}

interface TempFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface StagedTempHandle {
  readonly handle: NodeFSP.FileHandle;
  readonly fileIdentity: TempFileIdentity;
  readonly parentIdentity: ParentDirIdentity | null;
  readonly isRenamed: () => boolean;
  readonly markRenamed: () => void;
}

interface ClaimedCreateHandle {
  readonly fileIdentity: TempFileIdentity;
  readonly parentIdentity: ParentDirIdentity | null;
  readonly fallbackHandle: NodeFSP.FileHandle | null;
  readonly isCommitted: () => boolean;
  readonly markCommitted: () => void;
}

const isTempMemoryFileName = (fileName: string): boolean => {
  const lower = fileName.toLowerCase();
  return (
    lower.includes(".tmp-") ||
    lower.endsWith(".tmp") ||
    (lower.startsWith(".") && (lower.includes(".tmp.") || lower.includes(".restore-")))
  );
};

const extractDirIdentity = (info: FileSystem.File.Info): ParentDirIdentity => ({
  dev: info.dev,
  ino: Option.getOrNull(info.ino),
});

const matchesDirIdentity = (actual: ParentDirIdentity, expected: ParentDirIdentity): boolean =>
  actual.dev === expected.dev && actual.ino === expected.ino;

const extractTempFileIdentity = (info: FileSystem.File.Info): TempFileIdentity | null => {
  const ino = Option.getOrNull(info.ino);
  return ino === null ? null : { dev: info.dev, ino };
};

const matchesTempFileIdentity = (
  actual: TempFileIdentity | null,
  expected: TempFileIdentity,
): boolean => actual !== null && actual.dev === expected.dev && actual.ino === expected.ino;

interface MemoryFileRow {
  readonly project_id: string;
  readonly rel_path: string;
  readonly revision: number;
  readonly sha256: string;
  readonly byte_size: number;
  readonly summary: string;
  readonly pinned: number;
  readonly updated_by_thread_id: string | null;
  readonly updated_by_actor: ProjectMemoryActorKind;
  readonly updated_at: string;
}

interface MemoryRevisionRow {
  readonly id: string;
  readonly project_id: string;
  readonly rel_path: string;
  readonly revision: number;
  readonly content: string;
  readonly summary: string | null;
  readonly pinned: number | null;
  readonly reason: string;
  readonly actor_thread_id: string | null;
  readonly actor_kind: ProjectMemoryActorKind;
  readonly dream_run_id?: string | null;
  readonly created_at: string;
}

export type ProjectMemoryWriteResult = ProjectMemoryFile & {
  readonly revisionId: string;
};

export interface ProjectMemoryRemoveResult {
  readonly relPath: string;
  readonly previousRevision: number | null;
  readonly removed: boolean;
}

export type ProjectMemoryRevertBatchOp =
  | {
      readonly kind: "revert";
      readonly relPath: string;
      readonly targetRevision: number;
      readonly expectedRevision: number;
      readonly expectedTargetRevisionId?: string | undefined;
      readonly expectedTargetSha256?: string | undefined;
      readonly expectedTargetSummary?: string | null | undefined;
      readonly expectedTargetPinned?: boolean | undefined;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
    }
  | {
      readonly kind: "remove";
      readonly relPath: string;
      readonly expectedRevision: number;
    };

export interface ProjectMemoryLockedAccess {
  readonly list: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ProjectMemoryFileMeta>, ProjectHubStorageError>;
  readonly read: (
    projectId: ProjectId,
    relPath: string,
  ) => Effect.Effect<
    ProjectMemoryFile,
    ProjectHubValidationError | ProjectHubNotFoundError | ProjectHubStorageError
  >;
  readonly write: (input: {
    readonly projectId: ProjectId;
    readonly relPath: string;
    readonly content: string;
    readonly summary?: string | undefined;
    readonly pinned?: boolean | undefined;
    readonly expectedRevision?: number | undefined;
    readonly reason?: string | undefined;
    readonly actorThreadId?: ThreadId | null | undefined;
    readonly actorKind: ProjectMemoryActorKind;
    readonly dreamRunId?: string | null | undefined;
    readonly onInTransaction?: (
      written: ProjectMemoryWriteResult,
      before: ProjectMemoryFileMeta | null,
    ) => Effect.Effect<void, ProjectHubStorageError>;
  }) => Effect.Effect<
    ProjectMemoryWriteResult,
    ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
  >;
  readonly revert: (input: {
    readonly projectId: ProjectId;
    readonly relPath: string;
    readonly targetRevision: number;
    readonly expectedRevision?: number | undefined;
    readonly expectedTargetRevisionId?: string | undefined;
    readonly expectedTargetSha256?: string | undefined;
    readonly expectedTargetSummary?: string | null | undefined;
    readonly expectedTargetPinned?: boolean | undefined;
    readonly reason?: string | undefined;
    readonly actorThreadId?: ThreadId | null | undefined;
    readonly actorKind: ProjectMemoryActorKind;
    readonly dreamRunId?: string | null | undefined;
  }) => Effect.Effect<
    ProjectMemoryWriteResult,
    | ProjectHubValidationError
    | ProjectHubNotFoundError
    | ProjectHubConflictError
    | ProjectHubStorageError
  >;
  readonly remove: (input: {
    readonly projectId: ProjectId;
    readonly relPath: string;
    readonly expectedRevision?: number | undefined;
  }) => Effect.Effect<
    ProjectMemoryRemoveResult,
    ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
  >;
  readonly applyRevertBatch: <A>(input: {
    readonly projectId: ProjectId;
    readonly operations: ReadonlyArray<ProjectMemoryRevertBatchOp>;
    readonly onInTransaction: () => Effect.Effect<
      A,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
  }) => Effect.Effect<
    A,
    | ProjectHubValidationError
    | ProjectHubNotFoundError
    | ProjectHubConflictError
    | ProjectHubStorageError
  >;
  readonly reconcileProjectDisk: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectHubStorageError>;
  /** Validates, deduplicates, and inserts a provisional habit inside the caller's active SQLite transaction. */
  readonly proposeProvisionalHabitInTx: (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly ruleText: string;
    readonly rationale?: string | undefined;
    readonly source: ProjectProvisionalHabitSource;
    readonly sourceModelKey?: string | null | undefined;
    readonly nowIso?: string | undefined;
  }) => Effect.Effect<
    { readonly habit: ProjectProvisionalHabit; readonly inserted: boolean },
    ProjectHubValidationError | ProjectHubStorageError
  >;
}

interface MemorySearchRow {
  readonly rel_path: string;
  readonly snippet: string;
  readonly revision: number;
  readonly updated_at: string;
}

interface ProvisionalHabitRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly rule_text: string;
  readonly rationale: string;
  readonly source: ProjectProvisionalHabitSource;
  readonly source_model_key: string | null;
  readonly status: ProjectProvisionalHabitStatus;
  readonly stale_reason: ProjectProvisionalHabitStaleReason | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_confirmed_at: string;
}

const decodeProvisionalHabit = (row: ProvisionalHabitRow): ProjectProvisionalHabit => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  title: row.title,
  ruleText: row.rule_text,
  rationale: row.rationale,
  source: row.source,
  sourceModelKey: row.source_model_key,
  status: row.status,
  staleReason: row.stale_reason,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastConfirmedAt: row.last_confirmed_at,
});

const assertDreamWriteTargetAllowed = (
  foldedTarget: string,
  actorKind: ProjectMemoryActorKind,
  options?: { readonly allowInstructionsCompaction?: boolean | undefined },
): Effect.Effect<void, ProjectHubValidationError> => {
  if (actorKind !== "dream") return Effect.void;
  if (foldedTarget === "instructions.md" && options?.allowInstructionsCompaction !== true) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "relPath",
        reason: DREAM_INSTRUCTIONS_BLOCK_REASON,
      }),
    );
  }
  if (foldedTarget.startsWith("episodic/weekly/")) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "relPath",
        reason: "the dream may not write episodic/weekly/",
      }),
    );
  }
  return Effect.void;
};

const validateDreamInstructionsCompaction = (
  existingContent: string,
  nextContent: string,
): Effect.Effect<void, ProjectHubValidationError> => {
  if (nextContent.trim().length === 0) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "newStr",
        reason: "Dream compaction of INSTRUCTIONS.md must not leave the file empty.",
      }),
    );
  }
  if (nextContent.length >= existingContent.length) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "newStr",
        reason:
          "Dream may only compact INSTRUCTIONS.md via `edit` (the edited content must be strictly shorter than before). Move long runbooks to `topics/*.md` with concise links, or propose new candidate rules via `propose_habit` / `dream_finish`.",
      }),
    );
  }
  if (!promotedLawsPreservedVerbatim(existingContent, nextContent)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "newStr",
        reason:
          "Dream edits to INSTRUCTIONS.md must preserve the `## Promoted Laws` section verbatim (human-promoted laws cannot be deleted, altered, or forged).",
      }),
    );
  }
  return Effect.void;
};

const formatPromotedHabitBullet = (
  habit: Pick<ProjectProvisionalHabit, "title" | "ruleText">,
): string => {
  const cleanTitle = habit.title.replace(/\s+/g, " ").trim();
  const cleanRule = habit.ruleText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");
  if (cleanTitle.length === 0) return `- ${cleanRule}`;
  if (cleanRule.toLowerCase().startsWith(cleanTitle.toLowerCase())) {
    return `- ${cleanRule}`;
  }
  return `- **${cleanTitle}:** ${cleanRule}`;
};

const appendPromotedHabitToInstructions = (
  existingContent: string | null,
  habit: Pick<ProjectProvisionalHabit, "title" | "ruleText">,
): string => {
  const bullet = formatPromotedHabitBullet(habit);
  if (existingContent === null || existingContent.trim().length === 0) {
    return `# Project Instructions\n\n## Promoted Laws\n${bullet}\n`;
  }
  const normalized = existingContent.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const headingIdx = lines.findIndex((line) => /^##\s+Promoted Laws\s*$/i.test(line));
  if (headingIdx === -1) {
    const base = normalized.trimEnd();
    return `${base}\n\n## Promoted Laws\n${bullet}\n`;
  }
  let insertIdx = headingIdx + 1;
  while (insertIdx < lines.length && !/^##\s+/.test(lines[insertIdx]!)) {
    insertIdx += 1;
  }
  // Insert right after the last non-empty line in the Promoted Laws section.
  let contentEnd = insertIdx;
  while (contentEnd > headingIdx + 1 && lines[contentEnd - 1]!.trim().length === 0) {
    contentEnd -= 1;
  }
  const nextLines = [...lines.slice(0, contentEnd), bullet, ...lines.slice(contentEnd)];
  return `${nextLines.join("\n").trimEnd()}\n`;
};

const decodeMeta = (row: MemoryFileRow): ProjectMemoryFileMeta => ({
  projectId: row.project_id as ProjectId,
  relPath: row.rel_path,
  revision: Number(row.revision),
  sha256: row.sha256,
  byteSize: Number(row.byte_size),
  summary: row.summary,
  pinned: row.pinned === 1,
  updatedByThreadId: row.updated_by_thread_id as ThreadId | null,
  updatedByActor: row.updated_by_actor,
  updatedAt: row.updated_at,
});

const decodeRevision = (row: MemoryRevisionRow): ProjectMemoryRevision => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  relPath: row.rel_path,
  revision: Number(row.revision),
  content: row.content,
  reason: row.reason,
  actorThreadId: row.actor_thread_id as ThreadId | null,
  actorKind: row.actor_kind,
  ...(row.dream_run_id ? { dreamRunId: row.dream_run_id } : {}),
  createdAt: row.created_at,
});

export const foldMemoryRelPath = (relPath: string): string =>
  relPath.normalize("NFC").toLowerCase();

export const normalizeMemoryRelPath = (
  raw: string,
): Effect.Effect<string, ProjectHubValidationError> => {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/")
  ) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "relPath",
        reason: "must be a clean relative path without leading slashes or backslashes",
      }),
    );
  }
  const segments = trimmed.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    return Effect.fail(
      new ProjectHubValidationError({ field: "relPath", reason: "must not be empty" }),
    );
  }
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "relPath",
          reason: "must not contain dot segments or hidden paths",
        }),
      );
    }
  }
  const normalized = segments.join("/");
  const dotIdx = normalized.lastIndexOf(".");
  const ext = dotIdx === -1 ? "" : normalized.slice(dotIdx).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "relPath",
        reason: "only .md, .txt, and .json memory files are allowed",
      }),
    );
  }
  return Effect.succeed(normalized);
};

// A file at most this long reads whole; past it, reads come back a page of lines at a time.
const WHOLE_READ_MAX_CHARS = 32_000;
const READ_PAGE_LINES = 400;

export interface MemoryReadPage {
  readonly offset: number;
  readonly limit: number;
  readonly totalLines: number;
  readonly nextOffset: number | null;
}

/** Cuts a file to the lines a read asked for: a heading's section, a line range, or a first page. */
export const pageMemoryContent = (
  content: string,
  request: {
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
    readonly section?: string | undefined;
  },
):
  | { readonly ok: true; readonly content: string; readonly page: MemoryReadPage | null }
  | { readonly ok: false; readonly reason: string } => {
  const lines = content.split("\n");
  let offset = Math.max(0, request.offset ?? 0);
  let limit = request.limit ?? READ_PAGE_LINES;
  if (request.section !== undefined) {
    const wanted = request.section
      .replace(/^#+\s*/, "")
      .trim()
      .toLowerCase();
    const start = lines.findIndex(
      (line) =>
        /^ {0,3}#{1,6}\s/.test(line) &&
        line
          .replace(/^ {0,3}#+\s*/, "")
          .trim()
          .toLowerCase() === wanted,
    );
    if (start === -1) {
      const headings: Array<string> = [];
      for (const line of lines) {
        if (!/^ {0,3}#{1,6}\s/.test(line)) continue;
        const heading = line.replace(/^ {0,3}#+\s*/, "").trim();
        if (heading.length > 0) headings.push(heading);
      }
      if (headings.length === 0) {
        return {
          ok: false,
          reason: `no heading '${request.section}' in this file (this file has no markdown headings; omit \`section\` to read by \`offset\`/\`limit\`)`,
        };
      }
      const preview = headings.slice(0, 15).join(", ");
      const more = headings.length > 15 ? ` (+${headings.length - 15} more)` : "";
      return {
        ok: false,
        reason: `no heading '${request.section}' in this file. Available headings: ${preview}${more}`,
      };
    }
    const depth = /^ {0,3}(#+)/.exec(lines[start]!)![1]!.length;
    let end = start + 1;
    while (end < lines.length && !new RegExp(`^ {0,3}#{1,${depth}}\\s`).test(lines[end]!)) end += 1;
    offset = start;
    limit = request.limit === undefined ? end - start : Math.min(request.limit, end - start);
  } else if (
    request.offset === undefined &&
    request.limit === undefined &&
    content.length <= WHOLE_READ_MAX_CHARS
  ) {
    return { ok: true, content, page: null };
  }
  let shown = lines.slice(offset, offset + limit);
  // Long lines still fit one page.
  while (shown.length > 1 && shown.join("\n").length > WHOLE_READ_MAX_CHARS)
    shown = shown.slice(0, -1);
  const next = offset + shown.length;
  return {
    ok: true,
    content: shown.join("\n"),
    page: {
      offset,
      limit: shown.length,
      totalLines: lines.length,
      nextOffset: next < lines.length ? next : null,
    },
  };
};

const deriveSummary = (content: string): string => {
  for (const line of content.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, "").trim();
    if (clean.length > 0) {
      return clean.slice(0, 160);
    }
  }
  return "";
};

const toFtsQuery = (raw: string): string | null => {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/["'*^()]/g, "").trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"`).join(" AND ");
};

export class ProjectMemoryService extends Context.Service<
  ProjectMemoryService,
  {
    readonly seedDefaults: (
      projectId: ProjectId,
      goal?: string,
    ) => Effect.Effect<
      void,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectMemoryFileMeta>, ProjectHubStorageError>;
    readonly read: (
      projectId: ProjectId,
      relPath: string,
    ) => Effect.Effect<
      ProjectMemoryFile,
      ProjectHubValidationError | ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly write: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly content: string;
      readonly summary?: string | undefined;
      readonly pinned?: boolean | undefined;
      readonly expectedRevision?: number | undefined;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
      readonly onInTransaction?: (
        written: ProjectMemoryWriteResult,
        before: ProjectMemoryFileMeta | null,
      ) => Effect.Effect<void, ProjectHubConflictError | ProjectHubStorageError>;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly append: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly text: string;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    /** Replaces `oldStr`, which must occur exactly once, at `expectedRevision`. */
    readonly edit: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly oldStr: string;
      readonly newStr: string;
      readonly expectedRevision: number;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    /** Marks an open request in MEMORY.md closed, citing why. */
    readonly closeRequest: (input: {
      readonly projectId: ProjectId;
      readonly requestId: string;
      readonly evidence: string;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    /** Moves a closed request, in MEMORY.md or the archive, back to the open list. */
    readonly reopenRequest: (input: {
      readonly projectId: ProjectId;
      readonly requestId: string;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    /** Gives untagged requests IDs and archives closed ones past the archive window. */
    readonly maintainRequests: (input: {
      readonly projectId: ProjectId;
      readonly dreamRunId?: string | null | undefined;
    }) => Effect.Effect<
      {
        readonly assigned: ReadonlyArray<string>;
        readonly archived: ReadonlyArray<string>;
        readonly stale: ReadonlyArray<string>;
      },
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly search: (
      projectId: ProjectId,
      query: string,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectMemorySearchHit>, ProjectHubStorageError>;
    readonly history: (
      projectId: ProjectId,
      relPath: string,
      limit?: number | undefined,
    ) => Effect.Effect<
      ReadonlyArray<ProjectMemoryRevision>,
      ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly revert: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly targetRevision: number;
      readonly expectedRevision?: number | undefined;
      readonly expectedTargetRevisionId?: string | undefined;
      readonly expectedTargetSha256?: string | undefined;
      readonly expectedTargetSummary?: string | null | undefined;
      readonly expectedTargetPinned?: boolean | undefined;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly remove: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly expectedRevision?: number | undefined;
    }) => Effect.Effect<
      ProjectMemoryRemoveResult,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly withWriteLock: <A, E, R>(
      fn: (memory: ProjectMemoryLockedAccess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly reconcileProjectDisk: (
      projectId: ProjectId,
    ) => Effect.Effect<void, ProjectHubStorageError>;
    readonly reconcileAllProjectsDisk: () => Effect.Effect<void, ProjectHubStorageError>;
    readonly listProvisionalHabits: (
      projectId: ProjectId,
      options?: {
        readonly includeClosed?: boolean | undefined;
        readonly nowIso?: string | undefined;
        readonly staleAfterDays?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectProvisionalHabit>, ProjectHubStorageError>;
    readonly proposeProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly ruleText: string;
      readonly rationale?: string | undefined;
      readonly source: ProjectProvisionalHabitSource;
      readonly sourceModelKey?: string | null | undefined;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<
      ProjectProvisionalHabit,
      ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly sweepInactiveProvisionalHabits: (input: {
      readonly projectId: ProjectId;
      readonly nowIso?: string | undefined;
      readonly staleAfterDays?: number | undefined;
      readonly notify?: boolean | undefined;
    }) => Effect.Effect<number, ProjectHubStorageError>;
    readonly markProvisionalHabitsStaleForModelChange: (input: {
      readonly projectId: ProjectId;
      readonly nextModelKey: string | null;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<number, ProjectHubStorageError>;
    readonly promoteProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
    }) => Effect.Effect<
      ProjectHubProvisionalHabitPromoteResult,
      | ProjectHubNotFoundError
      | ProjectHubValidationError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly keepProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<
      ProjectProvisionalHabit,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly dismissProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<
      ProjectProvisionalHabit,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly restoreProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<
      ProjectProvisionalHabit,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly pruneStaleProvisionalHabits: (input: {
      readonly projectId: ProjectId;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<ProjectHubProvisionalHabitPruneStaleResult, ProjectHubStorageError>;
  }
>()("t3/projectHub/ProjectMemoryService") {}

type WriteInput = Parameters<ProjectMemoryService["Service"]["write"]>[0] & {
  /** Request maintenance and user-initiated restores may change open request lines. */
  readonly allowRequestChanges?: boolean | undefined;
  /** Validated Dream compaction edits on INSTRUCTIONS.md (strictly shrinking, Promoted Laws verbatim). */
  readonly allowDreamInstructionsCompaction?: boolean | undefined;
};

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;
  const writeMutex = Semaphore.makeUnsafe(1);
  // Projects whose SQLite commit succeeded while a post-commit disk mirror rename failed;
  // reconciled immediately when possible and retried on subsequent writes or explicit reconcile.
  const pendingDiskReconcileProjects = new Set<ProjectId>();

  const list: ProjectMemoryService["Service"]["list"] = Effect.fn("ProjectMemoryService.list")(
    function* (projectId) {
      const rows = yield* db.sql<MemoryFileRow>`
        SELECT * FROM hub_memory_files
        WHERE project_id = ${projectId}
        ORDER BY pinned DESC, rel_path ASC
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.list", cause })),
      );
      return rows.map(decodeMeta);
    },
  );

  const lstatOptional = (targetPath: string, operation: string) =>
    fs.lstat(targetPath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError((cause) => new ProjectHubStorageError({ operation, cause })),
    );

  const isWithinRoot = (candidateRealPath: string, rootRealPath: string): boolean => {
    const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;
    return candidateRealPath.startsWith(prefix);
  };

  const resolveSafeMemoryRoot = Effect.fn("ProjectMemoryService.resolveSafeMemoryRoot")(function* (
    memoryRoot: string,
    options: { readonly createIfMissing: boolean; readonly operation: string },
  ) {
    let rootInfo = yield* lstatOptional(memoryRoot, options.operation);
    if (rootInfo === null) {
      if (!options.createIfMissing) {
        return null;
      }
      yield* Effect.uninterruptible(
        fs
          .makeDirectory(memoryRoot, { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
            ),
          ),
      );
      rootInfo = yield* lstatOptional(memoryRoot, options.operation);
    }
    if (rootInfo === null || rootInfo.type !== "Directory") {
      return yield* new ProjectHubStorageError({
        operation: options.operation,
        cause: new Error(
          `Refusing memory filesystem operation: root '${memoryRoot}' is ${rootInfo?.type ?? "missing"} instead of a real directory`,
        ),
      });
    }
    const memoryRootReal = yield* fs
      .realPath(memoryRoot)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
        ),
      );
    return { memoryRootReal, dirIdentity: extractDirIdentity(rootInfo) };
  });

  // Validates every ancestor segment and leaf target from memoryRoot downward via lstat + realPath
  // containment so symlinks can never redirect directory creation, temp staging, rename, or unlink
  // outside the project's memory/ directory.
  const ensureSafeMemoryTargetPath = Effect.fn("ProjectMemoryService.ensureSafeMemoryTargetPath")(
    function* (
      memoryRoot: string,
      rawRelPath: string,
      options: {
        readonly createDirs: boolean;
        readonly operation: string;
        readonly expectedParentIdentity?: ParentDirIdentity | null | undefined;
      },
    ) {
      const relPath = yield* normalizeMemoryRelPath(rawRelPath).pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
        ),
      );
      const safeRoot = yield* resolveSafeMemoryRoot(memoryRoot, {
        createIfMissing: options.createDirs,
        operation: options.operation,
      });
      if (safeRoot === null) {
        if (options.expectedParentIdentity != null) {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory filesystem operation: root '${memoryRoot}' is missing (expected verified parent directory)`,
            ),
          });
        }
        const absPath = path.join(memoryRoot, relPath);
        return {
          relPath,
          absPath,
          dirPath: path.dirname(absPath),
          memoryRootReal: null as string | null,
          parentIdentity: null as ParentDirIdentity | null,
          targetExists: false,
        };
      }

      const { memoryRootReal } = safeRoot;
      const segments = relPath.split("/");
      const parentSegments = segments.slice(0, -1);
      const fileName = segments[segments.length - 1]!;
      let currentDir = memoryRoot;
      let parentIdentity: ParentDirIdentity = safeRoot.dirIdentity;

      for (const segment of parentSegments) {
        currentDir = path.join(currentDir, segment);
        let info = yield* lstatOptional(currentDir, options.operation);
        if (info === null) {
          if (!options.createDirs) {
            if (options.expectedParentIdentity != null) {
              return yield* new ProjectHubStorageError({
                operation: options.operation,
                cause: new Error(
                  `Refusing memory filesystem operation: ancestor '${currentDir}' is missing (expected verified parent directory)`,
                ),
              });
            }
            const absPath = path.join(memoryRoot, ...segments);
            return {
              relPath,
              absPath,
              dirPath: path.dirname(absPath),
              memoryRootReal,
              parentIdentity: null as ParentDirIdentity | null,
              targetExists: false,
            };
          }
          yield* Effect.uninterruptible(
            fs.makeDirectory(currentDir, { recursive: false }).pipe(
              Effect.catchIf(
                (cause) => cause.reason._tag === "AlreadyExists",
                () => Effect.void,
              ),
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
              ),
            ),
          );
          info = yield* lstatOptional(currentDir, options.operation);
        }
        if (info === null || info.type !== "Directory") {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory filesystem operation: ancestor '${currentDir}' is ${info?.type ?? "missing"} instead of a real directory`,
            ),
          });
        }
        const realDir = yield* fs
          .realPath(currentDir)
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
            ),
          );
        if (!isWithinRoot(realDir, memoryRootReal)) {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory filesystem operation: ancestor '${currentDir}' resolves outside memory root`,
            ),
          });
        }
        parentIdentity = extractDirIdentity(info);
      }

      if (
        options.expectedParentIdentity != null &&
        !matchesDirIdentity(parentIdentity, options.expectedParentIdentity)
      ) {
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory filesystem operation: parent directory '${currentDir}' changed identity (dev/ino mismatch)`,
          ),
        });
      }

      const absPath = path.join(currentDir, fileName);
      const targetInfo = yield* lstatOptional(absPath, options.operation);
      if (targetInfo !== null) {
        if (targetInfo.type !== "File") {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory filesystem operation: target '${absPath}' is ${targetInfo.type} instead of a regular file`,
            ),
          });
        }
        const realTarget = yield* fs
          .realPath(absPath)
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
            ),
          );
        if (!isWithinRoot(realTarget, memoryRootReal)) {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory filesystem operation: target '${absPath}' resolves outside memory root`,
            ),
          });
        }
      } else if (parentSegments.length > 0) {
        const realParent = yield* fs
          .realPath(currentDir)
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
            ),
          );
        if (!isWithinRoot(realParent, memoryRootReal)) {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory filesystem operation: parent '${currentDir}' resolves outside memory root`,
            ),
          });
        }
      }

      return {
        relPath,
        absPath,
        dirPath: currentDir,
        memoryRootReal,
        parentIdentity: parentIdentity as ParentDirIdentity | null,
        targetExists: targetInfo !== null,
      };
    },
  );

  const readDirectoryOptional = (dirPath: string, operation: string) =>
    fs.readDirectory(dirPath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed([] as ReadonlyArray<string>),
      ),
      Effect.mapError((cause) => new ProjectHubStorageError({ operation, cause })),
    );

  const findDiskPathCollision = Effect.fn("ProjectMemoryService.findDiskPathCollision")(function* (
    memoryRoot: string,
    relPath: string,
    operation: string,
    options?: {
      readonly excludeFileIdentity?: TempFileIdentity | null | undefined;
    },
  ) {
    const safeRoot = yield* resolveSafeMemoryRoot(memoryRoot, {
      createIfMissing: false,
      operation,
    });
    if (safeRoot === null) {
      return null;
    }

    const segments = relPath.split("/");
    const parentSegments = segments.slice(0, -1);
    const fileName = segments[segments.length - 1]!;
    let currentDirs: Array<{ readonly absDir: string; readonly relPrefix: string }> = [
      { absDir: memoryRoot, relPrefix: "" },
    ];

    for (const segment of parentSegments) {
      const foldedSegment = foldMemoryRelPath(segment);
      const nextDirs: Array<{ readonly absDir: string; readonly relPrefix: string }> = [];
      for (const dir of currentDirs) {
        const entries = yield* readDirectoryOptional(dir.absDir, operation);
        for (const entry of entries) {
          if (foldMemoryRelPath(entry) !== foldedSegment) {
            continue;
          }
          const entryPath = path.join(dir.absDir, entry);
          const entryInfo = yield* lstatOptional(entryPath, operation);
          if (entryInfo === null || entryInfo.type !== "Directory") {
            continue;
          }
          const realEntry = yield* fs
            .realPath(entryPath)
            .pipe(Effect.mapError((cause) => new ProjectHubStorageError({ operation, cause })));
          if (!isWithinRoot(realEntry, safeRoot.memoryRootReal)) {
            continue;
          }
          nextDirs.push({
            absDir: entryPath,
            relPrefix: dir.relPrefix.length === 0 ? entry : `${dir.relPrefix}/${entry}`,
          });
        }
      }
      if (nextDirs.length === 0) {
        return null;
      }
      currentDirs = nextDirs;
    }

    const foldedLeaf = foldMemoryRelPath(fileName);
    for (const dir of currentDirs) {
      const entries = yield* readDirectoryOptional(dir.absDir, operation);
      for (const entry of entries) {
        if (foldMemoryRelPath(entry) !== foldedLeaf) {
          continue;
        }
        const entryPath = path.join(dir.absDir, entry);
        const entryInfo = yield* lstatOptional(entryPath, operation);
        if (entryInfo !== null) {
          const candidateRelPath = dir.relPrefix.length === 0 ? entry : `${dir.relPrefix}/${entry}`;
          if (options?.excludeFileIdentity != null) {
            const candidateIdentity = extractTempFileIdentity(entryInfo);
            if (
              candidateIdentity !== null
                ? matchesTempFileIdentity(candidateIdentity, options.excludeFileIdentity)
                : candidateRelPath === relPath
            ) {
              continue;
            }
          }
          return candidateRelPath;
        }
      }
    }

    return null;
  });

  const ensureSafeTempFilePath = Effect.fn("ProjectMemoryService.ensureSafeTempFilePath")(
    function* (
      memoryRoot: string,
      rawRelPath: string,
      tempPath: string,
      options: {
        readonly allowMissing: boolean;
        readonly operation: string;
        readonly expectedParentIdentity?: ParentDirIdentity | null | undefined;
        readonly expectedTempIdentity?: TempFileIdentity | null | undefined;
      },
    ) {
      const relPath = yield* normalizeMemoryRelPath(rawRelPath).pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
        ),
      );
      const safeRoot = yield* resolveSafeMemoryRoot(memoryRoot, {
        createIfMissing: false,
        operation: options.operation,
      });
      if (safeRoot === null) {
        if (options.allowMissing) {
          return { safeTempPath: null as string | null };
        }
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(`Refusing memory temp operation: root '${memoryRoot}' is missing`),
        });
      }

      const { memoryRootReal } = safeRoot;
      const segments = relPath.split("/");
      const parentSegments = segments.slice(0, -1);
      const tempFileName = path.basename(tempPath);
      const expectedTempPath = path.join(memoryRoot, ...parentSegments, tempFileName);
      if (
        tempPath !== expectedTempPath ||
        tempFileName.length === 0 ||
        tempFileName === "." ||
        tempFileName === ".." ||
        tempFileName.includes("/") ||
        tempFileName.includes("\\") ||
        tempFileName.includes("\0")
      ) {
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory temp operation: temp path '${tempPath}' does not match expected parent under memory root`,
          ),
        });
      }

      let currentDir = memoryRoot;
      let parentIdentity: ParentDirIdentity = safeRoot.dirIdentity;
      for (const segment of parentSegments) {
        currentDir = path.join(currentDir, segment);
        const info = yield* lstatOptional(currentDir, options.operation);
        if (info === null) {
          if (options.allowMissing) {
            return { safeTempPath: null as string | null };
          }
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(`Refusing memory temp operation: ancestor '${currentDir}' is missing`),
          });
        }
        if (info.type !== "Directory") {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory temp operation: ancestor '${currentDir}' is ${info.type} instead of a real directory`,
            ),
          });
        }
        const realDir = yield* fs
          .realPath(currentDir)
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
            ),
          );
        if (!isWithinRoot(realDir, memoryRootReal)) {
          return yield* new ProjectHubStorageError({
            operation: options.operation,
            cause: new Error(
              `Refusing memory temp operation: ancestor '${currentDir}' resolves outside memory root`,
            ),
          });
        }
        parentIdentity = extractDirIdentity(info);
      }

      if (
        options.expectedParentIdentity != null &&
        !matchesDirIdentity(parentIdentity, options.expectedParentIdentity)
      ) {
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory temp operation: parent directory '${currentDir}' changed identity (dev/ino mismatch)`,
          ),
        });
      }

      const candidateTempPath = path.join(currentDir, tempFileName);
      const tempInfo = yield* lstatOptional(candidateTempPath, options.operation);
      if (tempInfo === null) {
        if (options.allowMissing) {
          return { safeTempPath: null as string | null };
        }
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory temp operation: temp file '${candidateTempPath}' is missing`,
          ),
        });
      }
      if (tempInfo.type !== "File") {
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory temp operation: temp path '${candidateTempPath}' is ${tempInfo.type} instead of a regular file`,
          ),
        });
      }
      if (
        options.expectedTempIdentity != null &&
        !matchesTempFileIdentity(extractTempFileIdentity(tempInfo), options.expectedTempIdentity)
      ) {
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory temp operation: temp file '${candidateTempPath}' changed identity (dev/ino mismatch)`,
          ),
        });
      }
      const realTemp = yield* fs
        .realPath(candidateTempPath)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: options.operation, cause }),
          ),
        );
      if (!isWithinRoot(realTemp, memoryRootReal)) {
        return yield* new ProjectHubStorageError({
          operation: options.operation,
          cause: new Error(
            `Refusing memory temp operation: temp path '${candidateTempPath}' resolves outside memory root`,
          ),
        });
      }

      return { safeTempPath: candidateTempPath as string | null };
    },
  );

  const findMatchingRevisionBySha256 = Effect.fn(
    "ProjectMemoryService.findMatchingRevisionBySha256",
  )(function* <T extends { readonly content: string }>(
    candidates: ReadonlyArray<T>,
    expectedSha256: string,
  ) {
    for (const candidate of candidates) {
      const digest = yield* sha256Hex(candidate.content);
      if (digest === expectedSha256) {
        return candidate;
      }
    }
    return null;
  });

  const resolveVerifiedRevertTarget = Effect.fn("ProjectMemoryService.resolveVerifiedRevertTarget")(
    function* (input: {
      readonly relPath: string;
      readonly targetRevision: number;
      readonly candidates: ReadonlyArray<MemoryRevisionRow>;
      readonly current: Pick<MemoryFileRow, "revision" | "sha256"> | undefined;
      readonly expectedTargetRevisionId: string | undefined;
      readonly expectedTargetSha256: string | undefined;
    }) {
      if (input.candidates.length === 0) {
        return yield* new ProjectHubNotFoundError({
          entity: "MemoryRevision",
          id: `${input.relPath}@${input.targetRevision}`,
        });
      }

      const targetsCurrentRevision =
        input.current !== undefined && Number(input.current.revision) === input.targetRevision;
      if (
        targetsCurrentRevision &&
        input.expectedTargetSha256 !== undefined &&
        input.expectedTargetSha256 !== input.current!.sha256
      ) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryRevision",
          id: `${input.relPath}@${input.targetRevision}`,
          reason: `expected target SHA-256 ${input.expectedTargetSha256} does not match committed SHA-256 ${input.current!.sha256}`,
        });
      }

      const expectedSha256 =
        input.expectedTargetSha256 ?? (targetsCurrentRevision ? input.current!.sha256 : null);

      if (input.expectedTargetRevisionId !== undefined) {
        const exactRow = input.candidates.find((row) => row.id === input.expectedTargetRevisionId);
        if (exactRow === undefined) {
          return yield* new ProjectHubConflictError({
            entity: "MemoryRevision",
            id: `${input.relPath}@${input.targetRevision}`,
            reason: `expected revision row '${input.expectedTargetRevisionId}' for '${input.relPath}' at revision ${input.targetRevision} was not found`,
          });
        }
        if (expectedSha256 !== null) {
          const digest = yield* sha256Hex(exactRow.content);
          if (digest !== expectedSha256) {
            return yield* new ProjectHubConflictError({
              entity: "MemoryRevision",
              id: `${input.relPath}@${input.targetRevision}`,
              reason: `revision row '${exactRow.id}' for '${input.relPath}' at revision ${input.targetRevision} has SHA-256 ${digest}, expected ${expectedSha256}`,
            });
          }
        }
        return exactRow;
      }

      let remaining: ReadonlyArray<MemoryRevisionRow> = input.candidates;
      if (expectedSha256 !== null) {
        const matched: MemoryRevisionRow[] = [];
        for (const candidate of input.candidates) {
          const digest = yield* sha256Hex(candidate.content);
          if (digest === expectedSha256) {
            matched.push(candidate);
          }
        }
        if (matched.length === 0) {
          return yield* new ProjectHubConflictError({
            entity: "MemoryRevision",
            id: `${input.relPath}@${input.targetRevision}`,
            reason: `no revision row for '${input.relPath}' at revision ${input.targetRevision} matches expected SHA-256 ${expectedSha256}`,
          });
        }
        remaining = matched;
      }

      const first = remaining[0]!;
      const hasAmbiguousDuplicate = remaining.some(
        (candidate) =>
          candidate.content !== first.content ||
          candidate.summary !== first.summary ||
          candidate.pinned !== first.pinned,
      );
      if (hasAmbiguousDuplicate) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryRevision",
          id: `${input.relPath}@${input.targetRevision}`,
          reason: `ambiguous duplicate revision rows for '${input.relPath}' at revision ${input.targetRevision} disagree on content, summary, or pinned state`,
        });
      }

      return first;
    },
  );

  // Committed SQLite (hub_memory_files + hub_memory_revisions) is authoritative so post-commit
  // disk failures can never expose stale bytes or let append resurrect reverted content.
  const read: ProjectMemoryService["Service"]["read"] = Effect.fn("ProjectMemoryService.read")(
    function* (projectId, rawRelPath) {
      const relPath = yield* normalizeMemoryRelPath(rawRelPath);
      const rows = yield* db.sql<MemoryFileRow & { readonly rev_content: string | null }>`
        SELECT
          f.project_id,
          f.rel_path,
          f.revision,
          f.sha256,
          f.byte_size,
          f.summary,
          f.pinned,
          f.updated_by_thread_id,
          f.updated_by_actor,
          f.updated_at,
          r.content AS rev_content
        FROM hub_memory_files f
        LEFT JOIN hub_memory_revisions r
          ON r.project_id = f.project_id
          AND r.rel_path = f.rel_path
          AND r.revision = f.revision
        WHERE f.project_id = ${projectId} AND f.rel_path = ${relPath}
        ORDER BY r.created_at DESC, r.rowid DESC
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.read", cause })),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* new ProjectHubNotFoundError({ entity: "MemoryFile", id: relPath });
      }
      for (const candidate of rows) {
        if (candidate.rev_content === null) {
          continue;
        }
        const candidateHash = yield* sha256Hex(candidate.rev_content);
        if (candidateHash === row.sha256) {
          return {
            ...decodeMeta(row),
            content: candidate.rev_content,
          };
        }
      }

      const safeTarget = yield* ensureSafeMemoryTargetPath(db.memoryDir(projectId), relPath, {
        createDirs: false,
        operation: "memory.readFile",
      });
      const content = yield* fs
        .readFileString(safeTarget.absPath)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "memory.readFile", cause }),
          ),
        );
      const diskHash = yield* sha256Hex(content);
      if (diskHash !== row.sha256) {
        return yield* new ProjectHubStorageError({
          operation: "memory.readFile",
          cause: new Error(
            `Disk content SHA-256 mismatch for '${relPath}' at revision ${row.revision}`,
          ),
        });
      }
      return {
        ...decodeMeta(row),
        content,
      };
    },
  );

  // Re-validates parent (dev, ino), opened file (dev, ino), every ancestor segment, and
  // realPath containment before unlinking so a mid-operation swap never deletes foreign files.
  const safeRemoveVerifiedFile = Effect.fn("ProjectMemoryService.safeRemoveVerifiedFile")(
    function* (input: {
      readonly memoryRoot: string;
      readonly relPath: string;
      readonly filePath: string;
      readonly expectedParentIdentity: ParentDirIdentity | null;
      readonly expectedFileIdentity: TempFileIdentity;
      readonly operation: string;
      readonly label: string;
    }) {
      const validated = yield* ensureSafeTempFilePath(
        input.memoryRoot,
        input.relPath,
        input.filePath,
        {
          allowMissing: true,
          operation: input.operation,
          expectedParentIdentity: input.expectedParentIdentity,
          expectedTempIdentity: input.expectedFileIdentity,
        },
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            `ProjectMemoryService refusing to remove unsafe or replaced ${input.label}`,
            {
              relPath: input.relPath,
              filePath: input.filePath,
              error: cause.message,
            },
          ).pipe(Effect.as({ safeTempPath: null as string | null })),
        ),
      );
      if (validated.safeTempPath === null) {
        return;
      }
      yield* fs.remove(validated.safeTempPath, { force: true }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(`ProjectMemoryService failed to clean up ${input.label}`, {
            relPath: input.relPath,
            filePath: validated.safeTempPath,
            error: String(cause),
          }),
        ),
      );
    },
  );

  const safeRemoveTempFile = Effect.fn("ProjectMemoryService.safeRemoveTempFile")(function* (
    memoryRoot: string,
    relPath: string,
    tempPath: string,
    expectedParentIdentity: ParentDirIdentity | null,
    expectedTempIdentity: TempFileIdentity,
  ) {
    yield* safeRemoveVerifiedFile({
      memoryRoot,
      relPath,
      filePath: tempPath,
      expectedParentIdentity,
      expectedFileIdentity: expectedTempIdentity,
      operation: "memory.cleanupTemp",
      label: "staged temp file",
    });
  });

  // Keeps the exclusively-opened temp FD pinned through write, fsync, pre-rename validation,
  // rename, and (on error) guarded unlink so the kernel cannot recycle (dev, ino) mid-operation.
  // Pure Node node:fs has no openat/renameat/unlinkat; this + service-wide writeMutex is the tightest stdlib boundary.
  const acquireStagedTempFile = Effect.fn("ProjectMemoryService.acquireStagedTempFile")(
    function* (input: {
      readonly memoryRoot: string;
      readonly relPath: string;
      readonly tempPath: string;
      readonly bytes: Uint8Array;
      readonly expectedParentIdentity: ParentDirIdentity | null;
      readonly operation: string;
    }) {
      const staged = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const handle = await NodeFSP.open(input.tempPath, TEMP_FILE_OPEN_FLAGS, 0o600);
            try {
              const stat = await handle.stat({ bigint: true });
              if (!stat.isFile()) {
                throw new Error(
                  `Refusing memory temp operation: opened temp handle '${input.tempPath}' is not a regular file`,
                );
              }
              let renamed = false;
              return {
                handle,
                fileIdentity: { dev: stat.dev, ino: stat.ino } satisfies TempFileIdentity,
                parentIdentity: input.expectedParentIdentity,
                isRenamed: () => renamed,
                markRenamed: () => {
                  renamed = true;
                },
              } satisfies StagedTempHandle;
            } catch (error) {
              await handle.close().catch(() => undefined);
              throw error;
            }
          },
          catch: (cause) => new ProjectHubStorageError({ operation: input.operation, cause }),
        }),
        (resource) =>
          (resource.isRenamed()
            ? Effect.void
            : safeRemoveTempFile(
                input.memoryRoot,
                input.relPath,
                input.tempPath,
                resource.parentIdentity,
                resource.fileIdentity,
              )
          ).pipe(
            Effect.ensuring(Effect.promise(() => resource.handle.close()).pipe(Effect.ignore)),
          ),
      );

      yield* Effect.uninterruptible(
        Effect.tryPromise({
          try: () => writeAllAndSync(staged.handle, input.bytes, input.tempPath),
          catch: (cause) => new ProjectHubStorageError({ operation: input.operation, cause }),
        }),
      );

      return staged;
    },
  );

  // Atomically claims a brand-new destination path on disk before SQLite commit so expectedRevision 0
  // never overwrites an external file and never leaves a committed row if the target already exists.
  const acquireClaimedCreateTarget = Effect.fn("ProjectMemoryService.acquireClaimedCreateTarget")(
    function* (input: {
      readonly memoryRoot: string;
      readonly relPath: string;
      readonly absPath: string;
      readonly tempPath: string;
      readonly bytes: Uint8Array;
      readonly expectedParentIdentity: ParentDirIdentity | null;
      readonly stagedIdentity: TempFileIdentity;
      readonly operation: string;
    }) {
      const claimTarget = yield* ensureSafeMemoryTargetPath(input.memoryRoot, input.relPath, {
        createDirs: false,
        operation: input.operation,
        expectedParentIdentity: input.expectedParentIdentity,
      });
      if (claimTarget.targetExists) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: input.relPath,
          reason: `file '${input.relPath}' already exists on disk`,
        });
      }
      yield* ensureSafeTempFilePath(input.memoryRoot, input.relPath, input.tempPath, {
        allowMissing: false,
        operation: input.operation,
        expectedParentIdentity: input.expectedParentIdentity,
        expectedTempIdentity: input.stagedIdentity,
      });

      const claimed = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            let fallbackHandle: NodeFSP.FileHandle | null = null;
            let fileIdentity: TempFileIdentity = input.stagedIdentity;
            try {
              await NodeFS.promises.link(input.tempPath, input.absPath);
            } catch (linkError) {
              if (!isHardLinkUnsupportedError(linkError)) {
                throw linkError;
              }
              const opened = await openClaimedFallbackTarget(input.absPath);
              fallbackHandle = opened.handle;
              fileIdentity = opened.fileIdentity;
            }
            let committed = false;
            return {
              fileIdentity,
              parentIdentity: input.expectedParentIdentity,
              fallbackHandle,
              isCommitted: () => committed,
              markCommitted: () => {
                committed = true;
              },
            } satisfies ClaimedCreateHandle;
          },
          catch: (cause) =>
            isAlreadyExistsError(cause)
              ? new ProjectHubConflictError({
                  entity: "MemoryFile",
                  id: input.relPath,
                  reason: `file '${input.relPath}' already exists on disk`,
                })
              : new ProjectHubStorageError({ operation: input.operation, cause }),
        }),
        (resource) =>
          (resource.isCommitted()
            ? Effect.void
            : safeRemoveVerifiedFile({
                memoryRoot: input.memoryRoot,
                relPath: input.relPath,
                filePath: input.absPath,
                expectedParentIdentity: resource.parentIdentity,
                expectedFileIdentity: resource.fileIdentity,
                operation: "memory.rollbackCreate",
                label: "claimed create target",
              })
          ).pipe(
            Effect.ensuring(
              resource.fallbackHandle === null
                ? Effect.void
                : Effect.promise(() => resource.fallbackHandle!.close()).pipe(Effect.ignore),
            ),
          ),
      );

      if (claimed.fallbackHandle !== null) {
        yield* Effect.uninterruptible(
          Effect.tryPromise({
            try: () => writeAllAndSync(claimed.fallbackHandle!, input.bytes, input.absPath),
            catch: (cause) => new ProjectHubStorageError({ operation: input.operation, cause }),
          }),
        );
      }

      const postClaimCollision = yield* findDiskPathCollision(
        input.memoryRoot,
        input.relPath,
        input.operation,
        { excludeFileIdentity: claimed.fileIdentity },
      );
      if (postClaimCollision !== null) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: input.relPath,
          reason: `path '${input.relPath}' collides with existing file '${postClaimCollision}' on disk under case/Unicode normalization`,
        });
      }

      // Revalidate claimed destination (dev, ino) and parent after scanning so a claim lost
      // between publish and transaction start never commits SQLite metadata for a missing file.
      yield* ensureSafeTempFilePath(input.memoryRoot, input.relPath, input.absPath, {
        allowMissing: false,
        operation: input.operation,
        expectedParentIdentity: claimed.parentIdentity,
        expectedTempIdentity: claimed.fileIdentity,
      });

      return claimed;
    },
  );

  const reconcileProjectDiskUnlocked = Effect.fn(
    "ProjectMemoryService.reconcileProjectDiskUnlocked",
  )(function* (projectId: ProjectId) {
    const rows = yield* db.sql<MemoryFileRow>`
      SELECT * FROM hub_memory_files
      WHERE project_id = ${projectId}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.reconcile.list", cause }),
      ),
    );

    const authoritativeCanonicalPaths = new Set(rows.map((row) => row.rel_path.normalize("NFC")));
    const memoryRoot = db.memoryDir(projectId);
    const rootInfo = yield* lstatOptional(memoryRoot, "memory.reconcile.stat");

    if (rootInfo !== null) {
      if (rootInfo.type !== "Directory") {
        const error = new ProjectHubStorageError({
          operation: "memory.reconcile.stat",
          cause: new Error(
            `Refusing memory reconciliation: root '${memoryRoot}' is ${rootInfo.type} instead of a real directory`,
          ),
        });
        yield* Effect.logWarning(
          "ProjectMemoryService refusing to reconcile non-directory memory root",
          {
            projectId,
            memoryRoot,
            rootType: rootInfo.type,
          },
        );
        return yield* error;
      }

      const realMemoryRoot = yield* fs
        .realPath(memoryRoot)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "memory.reconcile.realPath", cause }),
          ),
        );
      const realRootPrefix = realMemoryRoot.endsWith(path.sep)
        ? realMemoryRoot
        : `${realMemoryRoot}${path.sep}`;

      const walkMemoryDir: (
        dirPath: string,
        relPrefix: string,
      ) => Effect.Effect<boolean, ProjectHubStorageError> = Effect.fn(
        "ProjectMemoryService.walkMemoryDir",
      )(function* (dirPath: string, relPrefix: string) {
        const entries = yield* fs
          .readDirectory(dirPath)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "memory.reconcile.readDir", cause }),
            ),
          );
        let hasProtectedEntry = false;
        for (const entry of entries) {
          // Never touch temp/staging names regardless of entry type (file, directory, or symlink);
          // only owned temp handles guarded by an open FD and verified (dev, ino) are unlinked.
          if (isTempMemoryFileName(entry)) {
            hasProtectedEntry = true;
            continue;
          }
          const fullPath = path.join(dirPath, entry);
          const info = yield* fs
            .lstat(fullPath)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "memory.reconcile.stat", cause }),
              ),
            );
          // Skip symlinks and any path resolving outside the project's memory directory.
          if (info.type === "SymbolicLink") {
            hasProtectedEntry = true;
            continue;
          }
          const realEntryPath = yield* fs
            .realPath(fullPath)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "memory.reconcile.realPath", cause }),
              ),
            );
          if (!realEntryPath.startsWith(realRootPrefix)) {
            hasProtectedEntry = true;
            continue;
          }

          if (info.type === "Directory") {
            const childRel = relPrefix.length === 0 ? entry : `${relPrefix}/${entry}`;
            const childHasProtected = yield* walkMemoryDir(fullPath, childRel);
            if (childHasProtected) {
              hasProtectedEntry = true;
              continue;
            }
            const remaining = yield* fs
              .readDirectory(fullPath)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.reconcile.readDir", cause }),
                ),
              );
            if (remaining.length === 0) {
              const dirInfo = yield* lstatOptional(fullPath, "memory.reconcile.removeEmptyDir");
              if (dirInfo !== null && dirInfo.type === "Directory") {
                const realDirPath = yield* fs.realPath(fullPath).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectHubStorageError({
                        operation: "memory.reconcile.removeEmptyDir",
                        cause,
                      }),
                  ),
                );
                if (realDirPath.startsWith(realRootPrefix)) {
                  const removed = yield* Effect.uninterruptible(
                    Effect.tryPromise({
                      try: async () => {
                        try {
                          await NodeFSP.rmdir(fullPath);
                          return true;
                        } catch (cause) {
                          const code =
                            typeof cause === "object" && cause !== null && "code" in cause
                              ? (cause as { readonly code?: unknown }).code
                              : undefined;
                          if (code === "ENOENT") {
                            return true;
                          }
                          if (code === "ENOTEMPTY" || code === "EEXIST") {
                            return false;
                          }
                          throw cause;
                        }
                      },
                      catch: (cause) =>
                        new ProjectHubStorageError({
                          operation: "memory.reconcile.removeEmptyDir",
                          cause,
                        }),
                    }),
                  );
                  if (!removed) {
                    hasProtectedEntry = true;
                  }
                } else {
                  hasProtectedEntry = true;
                }
              } else if (dirInfo !== null) {
                hasProtectedEntry = true;
              }
            } else {
              hasProtectedEntry = true;
            }
            continue;
          }

          if (info.type === "File") {
            const entryRelPath = relPrefix.length === 0 ? entry : `${relPrefix}/${entry}`;
            if (!authoritativeCanonicalPaths.has(entryRelPath.normalize("NFC"))) {
              yield* Effect.uninterruptible(
                fs.remove(fullPath, { force: true }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectHubStorageError({
                        operation: "memory.reconcile.removeOrphan",
                        cause,
                      }),
                  ),
                ),
              );
            } else {
              hasProtectedEntry = true;
            }
          } else {
            hasProtectedEntry = true;
          }
        }
        return hasProtectedEntry;
      });

      yield* walkMemoryDir(memoryRoot, "");
    }

    let firstRepairError: ProjectHubStorageError | null = null;
    for (const row of rows) {
      const repairError = yield* Effect.gen(function* () {
        const checked = yield* ensureSafeMemoryTargetPath(memoryRoot, row.rel_path, {
          createDirs: false,
          operation: "memory.reconcile.validate",
        });

        const revRows = yield* db.sql<{ readonly content: string }>`
          SELECT content FROM hub_memory_revisions
          WHERE project_id = ${projectId}
            AND rel_path = ${row.rel_path}
            AND revision = ${row.revision}
          ORDER BY created_at DESC, rowid DESC
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "memory.reconcile.revision", cause }),
          ),
        );
        if (revRows.length === 0) {
          return;
        }
        const rev = yield* findMatchingRevisionBySha256(revRows, row.sha256);
        if (rev === null) {
          return yield* new ProjectHubStorageError({
            operation: "memory.reconcile.revision",
            cause: new Error(
              `No revision content matching committed SHA-256 for '${row.rel_path}' at revision ${row.revision}`,
            ),
          });
        }

        const expectedBytes = Buffer.from(rev.content, "utf8");
        const diskBytes = checked.targetExists
          ? yield* fs.readFile(checked.absPath).pipe(Effect.orElseSucceed(() => null))
          : null;
        if (diskBytes !== null && Buffer.compare(diskBytes, expectedBytes) === 0) {
          return;
        }

        const prepared = yield* ensureSafeMemoryTargetPath(memoryRoot, row.rel_path, {
          createDirs: true,
          operation: "memory.reconcile.mkdir",
        });
        const expectedParentIdentity = prepared.parentIdentity;
        const tempPath = path.join(
          prepared.dirPath,
          `.${path.basename(prepared.absPath)}.tmp-${yield* nextUuid()}`,
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const staged = yield* acquireStagedTempFile({
              memoryRoot,
              relPath: row.rel_path,
              tempPath,
              bytes: expectedBytes,
              expectedParentIdentity,
              operation: "memory.reconcile.stage",
            });
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                yield* ensureSafeMemoryTargetPath(memoryRoot, row.rel_path, {
                  createDirs: false,
                  operation: "memory.reconcile.commit",
                  expectedParentIdentity,
                });
                yield* ensureSafeTempFilePath(memoryRoot, row.rel_path, tempPath, {
                  allowMissing: false,
                  operation: "memory.reconcile.commit",
                  expectedParentIdentity,
                  expectedTempIdentity: staged.fileIdentity,
                });
                yield* fs
                  .rename(tempPath, prepared.absPath)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({ operation: "memory.reconcile.commit", cause }),
                    ),
                  );
                staged.markRenamed();
              }),
            );
          }),
        );
      }).pipe(
        Effect.as(null),
        Effect.catch((error) =>
          Effect.logWarning(
            "ProjectMemoryService refusing or failed to repair tracked memory file",
            {
              projectId,
              relPath: row.rel_path,
              error: error.message,
            },
          ).pipe(Effect.as(error)),
        ),
      );
      if (repairError !== null && firstRepairError === null) {
        firstRepairError = repairError;
      }
    }

    if (firstRepairError !== null) {
      return yield* firstRepairError;
    }
    pendingDiskReconcileProjects.delete(projectId);
  });

  const reconcileAfterCommitUnlocked = Effect.fn(
    "ProjectMemoryService.reconcileAfterCommitUnlocked",
  )(function* (projectId: ProjectId) {
    yield* reconcileProjectDiskUnlocked(projectId).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          pendingDiskReconcileProjects.add(projectId);
        }).pipe(
          Effect.andThen(
            Effect.logWarning(
              "ProjectMemoryService deferred post-commit disk mirror reconciliation",
              { projectId, error: error.message },
            ),
          ),
        ),
      ),
    );
  });

  const readRequestArchives = Effect.fn("ProjectMemoryService.readRequestArchives")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* db.sql<{ readonly content: string }>`
      SELECT r.content
      FROM hub_memory_files f
      INNER JOIN hub_memory_revisions r
        ON r.project_id = f.project_id AND r.rel_path = f.rel_path AND r.revision = f.revision
      WHERE f.project_id = ${projectId}
        AND f.rel_path LIKE ${`${ProjectMemoryRequests.REQUEST_ARCHIVE_DIR}/requests-%`}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.readRequestArchives", cause }),
      ),
    );
    return rows.map((row) => row.content);
  });

  const assertActiveDreamTx = Effect.fn("ProjectMemoryService.assertActiveDreamTx")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly actorThreadId: ThreadId | null;
      readonly actorKind: ProjectMemoryActorKind;
      readonly dreamRunId?: string | null | undefined;
      readonly foldedTarget?: string | undefined;
      readonly allowDreamInstructionsCompaction?: boolean | undefined;
    }) {
      if (
        input.foldedTarget === "instructions.md" &&
        input.actorKind !== "system" &&
        input.dreamRunId &&
        input.allowDreamInstructionsCompaction !== true
      ) {
        return yield* new ProjectHubValidationError({
          field: "relPath",
          reason: DREAM_INSTRUCTIONS_BLOCK_REASON,
        });
      }
      if (input.dreamRunId) {
        const rows =
          input.actorKind === "dream" && input.actorThreadId !== null
            ? yield* db.sql<{ readonly id: string }>`
              SELECT id FROM hub_dream_runs
              WHERE project_id = ${input.projectId}
                AND id = ${input.dreamRunId}
                AND status = 'running'
                AND thread_id = ${input.actorThreadId}
              LIMIT 1
            `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.assertActiveDream", cause }),
                ),
              )
            : yield* db.sql<{ readonly id: string }>`
              SELECT id FROM hub_dream_runs
              WHERE project_id = ${input.projectId}
                AND id = ${input.dreamRunId}
                AND status = 'running'
              LIMIT 1
            `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.assertActiveDream", cause }),
                ),
              );
        if (rows.length === 0) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectDreamRun",
            id: input.dreamRunId,
            reason: "This dream run is no longer active; memory writes are closed.",
          });
        }
        return;
      }
      if (input.actorThreadId !== null) {
        const dreamThreadRows = yield* db.sql<{ readonly id: string }>`
        SELECT id FROM hub_dream_runs WHERE thread_id = ${input.actorThreadId} LIMIT 1
      `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "memory.assertNotDreamThread", cause }),
          ),
        );
        if (dreamThreadRows.length > 0) {
          if (
            input.foldedTarget === "instructions.md" &&
            input.allowDreamInstructionsCompaction !== true
          ) {
            return yield* new ProjectHubValidationError({
              field: "relPath",
              reason: DREAM_INSTRUCTIONS_BLOCK_REASON,
            });
          }
          return yield* new ProjectHubConflictError({
            entity: "ProjectDreamRun",
            id: input.actorThreadId,
            reason: "Dream worker threads may only write memory while their dream run is active.",
          });
        }
      }
    },
  );

  const writeUnlocked = Effect.fn("ProjectMemoryService.writeUnlocked")(function* (
    input: WriteInput,
  ) {
    const relPath = yield* normalizeMemoryRelPath(input.relPath);
    const foldedTarget = foldMemoryRelPath(relPath);
    yield* assertDreamWriteTargetAllowed(foldedTarget, input.actorKind, {
      allowInstructionsCompaction: input.allowDreamInstructionsCompaction === true,
    });

    const [projectFiles, projectMaxRevisions] = yield* Effect.all([
      db.sql<MemoryFileRow>`
        SELECT * FROM hub_memory_files
        WHERE project_id = ${input.projectId}
      `,
      db.sql<{ readonly rel_path: string; readonly max_revision: number | null }>`
        SELECT rel_path, MAX(revision) AS max_revision
        FROM hub_memory_revisions
        WHERE project_id = ${input.projectId}
        GROUP BY rel_path
      `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.write.lookup", cause }),
      ),
    );

    const matchingExisting = projectFiles.filter(
      (row) => foldMemoryRelPath(row.rel_path) === foldedTarget,
    );
    const caseCollision = matchingExisting.find((row) => row.rel_path !== relPath);
    if (caseCollision !== undefined) {
      return yield* new ProjectHubConflictError({
        entity: "MemoryFile",
        id: relPath,
        reason: `path '${relPath}' collides with existing file '${caseCollision.rel_path}' under case/Unicode normalization`,
      });
    }
    const existing = matchingExisting.find((row) => row.rel_path === relPath);

    if (input.expectedRevision !== undefined) {
      const currentRevision = existing === undefined ? 0 : Number(existing.revision);
      if (currentRevision !== input.expectedRevision) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `expected revision ${input.expectedRevision}, found ${currentRevision}`,
        });
      }
    }

    const agentWriter = input.actorKind !== "user" && input.actorKind !== "system";
    if (
      foldedTarget.startsWith(`${ProjectMemoryRequests.REQUEST_ARCHIVE_DIR}/`) &&
      input.actorKind !== "system" &&
      input.allowRequestChanges !== true
    ) {
      return yield* new ProjectHubValidationError({
        field: "relPath",
        reason: "archive/ is kept by the server; bring a request back with reopen_request",
      });
    }
    if (agentWriter && existing !== undefined && input.expectedRevision === undefined) {
      return yield* new ProjectHubValidationError({
        field: "expectedRevision",
        reason: `required to change existing file '${relPath}': read it and pass its revision (${existing.revision})`,
      });
    }

    const isIndex = foldedTarget === "memory.md";
    const previousContent =
      existing === undefined || !isIndex
        ? ""
        : yield* read(input.projectId, relPath).pipe(
            Effect.map((file) => file.content),
            Effect.catchTags({ ProjectHubNotFoundError: () => Effect.succeed("") }),
          );
    // Open requests live in MEMORY.md; a copy elsewhere is ordinary text.
    if (isIndex && agentWriter && input.allowRequestChanges !== true) {
      const dropped = ProjectMemoryRequests.droppedOpenRequests(previousContent, input.content);
      if (dropped.length > 0) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: `would remove or change open request ${dropped.join(", ")}. Keep each open request line exactly as it is; close one with close_request and its evidence.`,
        });
      }
    }
    let content = input.content;
    if (isIndex) {
      const archives = yield* readRequestArchives(input.projectId);
      content = ProjectMemoryRequests.assignRequestIds(content, {
        today: (yield* nowIso).slice(0, 10),
        lastNumber: ProjectMemoryRequests.maxRequestNumber(content, previousContent, ...archives),
      }).content;
    }
    const byteSize = Buffer.byteLength(content, "utf8");
    if (byteSize > MAX_MEMORY_FILE_BYTES) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: `exceeds maximum memory file size of ${MAX_MEMORY_FILE_BYTES} bytes`,
      });
    }

    // Revisions are strictly monotonic per (project_id, folded rel_path) even across delete + recreate.
    let highestPriorRevision = existing === undefined ? 0 : Number(existing.revision);
    for (const row of projectMaxRevisions) {
      if (foldMemoryRelPath(row.rel_path) === foldedTarget) {
        highestPriorRevision = Math.max(highestPriorRevision, Number(row.max_revision ?? 0));
      }
    }
    const nextRevision = highestPriorRevision + 1;
    const hash = yield* sha256Hex(content);
    const summary = input.summary ?? (existing?.summary || deriveSummary(content));
    const pinned = input.pinned ?? (existing === undefined ? false : existing.pinned === 1);
    const now = yield* nowIso;
    const revisionId = yield* nextUuid();
    const actorThreadId = input.actorThreadId ?? null;
    const reason = input.reason ?? "";

    const written: ProjectMemoryWriteResult = {
      projectId: input.projectId,
      relPath,
      revision: nextRevision,
      revisionId,
      sha256: hash,
      byteSize,
      summary,
      pinned,
      updatedByThreadId: actorThreadId,
      updatedByActor: input.actorKind,
      updatedAt: now,
      content,
    };

    const memoryRoot = db.memoryDir(input.projectId);
    if (input.expectedRevision === 0) {
      const existingDisk = yield* ensureSafeMemoryTargetPath(memoryRoot, relPath, {
        createDirs: false,
        operation: "memory.createCheck",
      });
      if (existingDisk.targetExists) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `file '${relPath}' already exists on disk`,
        });
      }
      const diskCollision = yield* findDiskPathCollision(memoryRoot, relPath, "memory.createCheck");
      if (diskCollision !== null) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `path '${relPath}' collides with existing file '${diskCollision}' on disk under case/Unicode normalization`,
        });
      }
    }

    const absPath = path.join(memoryRoot, relPath);
    const dirPath = path.dirname(absPath);
    const tempPath = path.join(dirPath, `.${path.basename(absPath)}.tmp-${revisionId}`);
    const contentBytes = Buffer.from(content, "utf8");

    const runWriteTransaction = () =>
      db.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertActiveDreamTx({
              projectId: input.projectId,
              actorThreadId,
              actorKind: input.actorKind,
              dreamRunId: input.dreamRunId,
              foldedTarget,
              allowDreamInstructionsCompaction: input.allowDreamInstructionsCompaction,
            });

            const preTxRows = yield* db.sql<MemoryFileRow>`
              SELECT * FROM hub_memory_files
              WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
              ),
            );
            const beforeMeta = preTxRows[0] === undefined ? null : decodeMeta(preTxRows[0]);

            yield* db.sql`
              INSERT INTO hub_memory_files (
                project_id,
                rel_path,
                revision,
                sha256,
                byte_size,
                summary,
                pinned,
                updated_by_thread_id,
                updated_by_actor,
                updated_at
              ) VALUES (
                ${input.projectId},
                ${relPath},
                ${nextRevision},
                ${hash},
                ${byteSize},
                ${summary},
                ${pinned ? 1 : 0},
                ${actorThreadId},
                ${input.actorKind},
                ${now}
              )
              ON CONFLICT(project_id, rel_path) DO UPDATE SET
                revision = excluded.revision,
                sha256 = excluded.sha256,
                byte_size = excluded.byte_size,
                summary = excluded.summary,
                pinned = excluded.pinned,
                updated_by_thread_id = excluded.updated_by_thread_id,
                updated_by_actor = excluded.updated_by_actor,
                updated_at = excluded.updated_at
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
              ),
            );

            yield* db.sql`
              INSERT INTO hub_memory_revisions (
                id,
                project_id,
                rel_path,
                revision,
                content,
                summary,
                pinned,
                reason,
                actor_thread_id,
                actor_kind,
                dream_run_id,
                created_at
              ) VALUES (
                ${revisionId},
                ${input.projectId},
                ${relPath},
                ${nextRevision},
                ${content},
                ${summary},
                ${pinned ? 1 : 0},
                ${reason},
                ${actorThreadId},
                ${input.actorKind},
                ${input.dreamRunId ?? null},
                ${now}
              )
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
              ),
            );

            yield* db.sql`
              DELETE FROM hub_memory_fts
              WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
              ),
            );
            yield* db.sql`
              INSERT INTO hub_memory_fts (project_id, rel_path, content)
              VALUES (${input.projectId}, ${relPath}, ${content})
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
              ),
            );

            // The committed state before a run's first change to this file, so reverting the
            // run restores exactly it (revision rows can repeat a number or lack metadata).
            if (input.dreamRunId) {
              yield* db.sql`
                INSERT OR IGNORE INTO hub_dream_run_files (
                  dream_run_id, rel_path, before_revision, before_sha256, before_summary,
                  before_pinned
                ) VALUES (
                  ${input.dreamRunId},
                  ${relPath},
                  ${beforeMeta?.revision ?? null},
                  ${beforeMeta?.sha256 ?? null},
                  ${beforeMeta?.summary ?? null},
                  ${beforeMeta === null ? null : beforeMeta.pinned ? 1 : 0}
                )
              `.pipe(
                Effect.mapError(
                  (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
                ),
              );
            }

            if (input.onInTransaction !== undefined) {
              yield* input.onInTransaction(written, beforeMeta);
            }
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new ProjectHubStorageError({ operation: "memory.writeTx", cause })),
          }),
        );

    let needsDiskReconcile = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const prepared = yield* ensureSafeMemoryTargetPath(memoryRoot, relPath, {
          createDirs: true,
          operation: "memory.mkdir",
        });
        if (input.expectedRevision === 0 && prepared.targetExists) {
          return yield* new ProjectHubConflictError({
            entity: "MemoryFile",
            id: relPath,
            reason: `file '${relPath}' already exists on disk`,
          });
        }
        const expectedParentIdentity = prepared.parentIdentity;
        const staged = yield* acquireStagedTempFile({
          memoryRoot,
          relPath,
          tempPath,
          bytes: contentBytes,
          expectedParentIdentity,
          operation: "memory.stageFile",
        });

        if (input.expectedRevision === 0) {
          const claimed = yield* acquireClaimedCreateTarget({
            memoryRoot,
            relPath,
            absPath,
            tempPath,
            bytes: contentBytes,
            expectedParentIdentity,
            stagedIdentity: staged.fileIdentity,
            operation: "memory.claimFile",
          });
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* runWriteTransaction();
              claimed.markCommitted();
            }),
          );
          return;
        }

        // Commit DB metadata/revisions (and any caller in-transaction progress hook) before atomically
        // renaming the staged file into place so a DB failure or interrupt never mutates live disk state.
        // Once SQLite commits, mirror rename is best-effort and failures trigger disk reconciliation.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* runWriteTransaction();

            const renameFailed = yield* ensureSafeMemoryTargetPath(memoryRoot, relPath, {
              createDirs: false,
              operation: "memory.commitFile",
              expectedParentIdentity,
            }).pipe(
              Effect.flatMap(() =>
                ensureSafeTempFilePath(memoryRoot, relPath, tempPath, {
                  allowMissing: false,
                  operation: "memory.commitFile",
                  expectedParentIdentity,
                  expectedTempIdentity: staged.fileIdentity,
                }),
              ),
              Effect.flatMap(() =>
                fs
                  .rename(tempPath, absPath)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({ operation: "memory.commitFile", cause }),
                    ),
                  ),
              ),
              Effect.tap(() =>
                Effect.sync(() => {
                  staged.markRenamed();
                }),
              ),
              Effect.as(false),
              Effect.catch((error) =>
                Effect.logWarning(
                  "ProjectMemoryService post-commit rename failed; scheduling disk reconciliation",
                  { projectId: input.projectId, relPath, error: error.message },
                ).pipe(Effect.as(true)),
              ),
            );
            if (renameFailed) {
              needsDiskReconcile = true;
            }
          }),
        );
      }),
    );

    if (needsDiskReconcile || pendingDiskReconcileProjects.has(input.projectId)) {
      yield* reconcileAfterCommitUnlocked(input.projectId);
    }
    yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });

    return written;
  });

  const write: ProjectMemoryService["Service"]["write"] = Effect.fn("ProjectMemoryService.write")(
    function* (input) {
      return yield* writeMutex.withPermits(1)(writeUnlocked(input));
    },
  );

  const append: ProjectMemoryService["Service"]["append"] = Effect.fn(
    "ProjectMemoryService.append",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const normalizedRelPath = yield* normalizeMemoryRelPath(input.relPath);
        yield* assertDreamWriteTargetAllowed(foldMemoryRelPath(normalizedRelPath), input.actorKind);
        const existing = yield* read(input.projectId, normalizedRelPath).pipe(
          Effect.catchTags({
            ProjectHubNotFoundError: () => Effect.succeed(null),
          }),
        );
        const separator =
          existing === null || existing.content.length === 0
            ? ""
            : existing.content.endsWith("\n")
              ? "\n"
              : "\n\n";
        const nextContent = `${existing?.content ?? ""}${separator}${input.text}`;
        return yield* writeUnlocked({
          projectId: input.projectId,
          relPath: input.relPath,
          content: nextContent,
          ...(existing === null ? {} : { expectedRevision: existing.revision }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
          actorKind: input.actorKind,
          dreamRunId: input.dreamRunId,
        });
      }),
    );
  });

  const search: ProjectMemoryService["Service"]["search"] = Effect.fn(
    "ProjectMemoryService.search",
  )(function* (projectId, query, limit = 20) {
    const ftsQuery = toFtsQuery(query);
    if (ftsQuery === null) return [];
    const safeLimit = Math.max(1, Math.min(limit, 50));

    const runLikeFallback = () =>
      db.sql<MemorySearchRow>`
        SELECT
          f.rel_path,
          substr(fts.content, 1, 240) AS snippet,
          f.revision,
          f.updated_at
        FROM hub_memory_fts fts
        INNER JOIN hub_memory_files f
          ON f.project_id = fts.project_id AND f.rel_path = fts.rel_path
        WHERE fts.project_id = ${projectId}
          AND lower(fts.content) LIKE ${`%${query.trim().toLowerCase()}%`}
        ORDER BY f.updated_at DESC
        LIMIT ${safeLimit}
      `;

    const rows = yield* db.sql<MemorySearchRow>`
      SELECT
        f.rel_path,
        snippet(hub_memory_fts, 2, '[', ']', '...', 24) AS snippet,
        f.revision,
        f.updated_at
      FROM hub_memory_fts
      INNER JOIN hub_memory_files f
        ON f.project_id = hub_memory_fts.project_id AND f.rel_path = hub_memory_fts.rel_path
      WHERE hub_memory_fts.project_id = ${projectId}
        AND hub_memory_fts MATCH ${ftsQuery}
      ORDER BY bm25(hub_memory_fts)
      LIMIT ${safeLimit}
    `.pipe(
      Effect.catch(() => runLikeFallback()),
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.search", cause })),
    );

    return rows.map((row): ProjectMemorySearchHit => ({
      relPath: row.rel_path,
      snippet: row.snippet,
      revision: Number(row.revision),
      updatedAt: row.updated_at,
    }));
  });

  const history: ProjectMemoryService["Service"]["history"] = Effect.fn(
    "ProjectMemoryService.history",
  )(function* (projectId, rawRelPath, limit = 25) {
    const relPath = yield* normalizeMemoryRelPath(rawRelPath);
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = yield* db.sql<MemoryRevisionRow>`
      SELECT * FROM hub_memory_revisions
      WHERE project_id = ${projectId} AND rel_path = ${relPath}
      ORDER BY revision DESC, created_at DESC, rowid DESC
      LIMIT ${safeLimit}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.history", cause }),
      ),
    );
    return rows.map(decodeRevision);
  });

  const revertUnlocked = Effect.fn("ProjectMemoryService.revertUnlocked")(function* (
    input: Parameters<ProjectMemoryService["Service"]["revert"]>[0],
  ) {
    const relPath = yield* normalizeMemoryRelPath(input.relPath);
    yield* assertDreamWriteTargetAllowed(foldMemoryRelPath(relPath), input.actorKind);
    const [rows, currentRows] = yield* Effect.all([
      db.sql<MemoryRevisionRow>`
        SELECT * FROM hub_memory_revisions
        WHERE project_id = ${input.projectId}
          AND rel_path = ${relPath}
          AND revision = ${input.targetRevision}
        ORDER BY created_at DESC, rowid DESC
      `,
      db.sql<Pick<MemoryFileRow, "revision" | "sha256">>`
        SELECT revision, sha256 FROM hub_memory_files
        WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
      `,
    ]).pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.revert", cause })),
    );
    const current = currentRows[0];
    const target = yield* resolveVerifiedRevertTarget({
      relPath,
      targetRevision: input.targetRevision,
      candidates: rows,
      current,
      expectedTargetRevisionId: input.expectedTargetRevisionId,
      expectedTargetSha256: input.expectedTargetSha256,
    });
    const restoredSummary =
      target.summary !== null
        ? target.summary
        : input.expectedTargetSummary !== undefined
          ? (input.expectedTargetSummary ?? "")
          : undefined;
    const restoredPinned =
      target.pinned !== null
        ? target.pinned === 1
        : input.expectedTargetPinned !== undefined
          ? input.expectedTargetPinned
          : undefined;
    return yield* writeUnlocked({
      projectId: input.projectId,
      relPath,
      content: target.content,
      ...(restoredSummary === undefined ? {} : { summary: restoredSummary }),
      ...(restoredPinned === undefined ? {} : { pinned: restoredPinned }),
      // A revert names its target, so it checks against the revision it just read.
      ...(input.expectedRevision !== undefined
        ? { expectedRevision: input.expectedRevision }
        : current !== undefined
          ? { expectedRevision: Number(current.revision) }
          : {}),
      reason: input.reason ?? `Reverted to revision ${input.targetRevision}`,
      ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
      actorKind: input.actorKind,
      dreamRunId: input.dreamRunId,
      allowRequestChanges: input.actorKind === "user" || input.actorKind === "system",
    });
  });

  const revert: ProjectMemoryService["Service"]["revert"] = Effect.fn(
    "ProjectMemoryService.revert",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(revertUnlocked(input));
  });

  const removeUnlocked = Effect.fn("ProjectMemoryService.removeUnlocked")(function* (
    input: Parameters<ProjectMemoryService["Service"]["remove"]>[0],
  ) {
    const relPath = yield* normalizeMemoryRelPath(input.relPath);
    const existingRows = yield* db.sql<MemoryFileRow>`
      SELECT * FROM hub_memory_files
      WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.remove.lookup", cause }),
      ),
    );
    const existing = existingRows[0];
    const currentRevision = existing === undefined ? 0 : Number(existing.revision);
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      return yield* new ProjectHubConflictError({
        entity: "MemoryFile",
        id: relPath,
        reason: `expected revision ${input.expectedRevision}, found ${currentRevision}`,
      });
    }
    if (existing === undefined) {
      return {
        relPath,
        previousRevision: null,
        removed: false,
      } satisfies ProjectMemoryRemoveResult;
    }

    const memoryRoot = db.memoryDir(input.projectId);
    yield* ensureSafeMemoryTargetPath(memoryRoot, relPath, {
      createDirs: false,
      operation: "memory.removeFile",
    });
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.sql`
                DELETE FROM hub_memory_files
                WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
              `;
              yield* db.sql`
                DELETE FROM hub_memory_fts
                WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
              `;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "memory.removeTx", cause }),
            ),
          );
        const safeTarget = yield* ensureSafeMemoryTargetPath(memoryRoot, relPath, {
          createDirs: false,
          operation: "memory.removeFile",
        });
        if (safeTarget.targetExists) {
          yield* fs
            .remove(safeTarget.absPath, { force: true })
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.removeFile", cause }),
              ),
            );
        }
      }),
    );
    yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
    return {
      relPath,
      previousRevision: Number(existing.revision),
      removed: true,
    } satisfies ProjectMemoryRemoveResult;
  });

  const remove: ProjectMemoryService["Service"]["remove"] = Effect.fn(
    "ProjectMemoryService.remove",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(removeUnlocked(input));
  });

  const applyRevertBatchUnlocked: ProjectMemoryLockedAccess["applyRevertBatch"] = Effect.fn(
    "ProjectMemoryService.applyRevertBatchUnlocked",
  )(function* <A>(input: {
    readonly projectId: ProjectId;
    readonly operations: ReadonlyArray<ProjectMemoryRevertBatchOp>;
    readonly onInTransaction: () => Effect.Effect<
      A,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
  }) {
    type PlannedBatchOp =
      | {
          readonly kind: "revert";
          readonly relPath: string;
          readonly absPath: string;
          readonly dirPath: string;
          readonly tempPath: string;
          readonly content: string;
          readonly nextRevision: number;
          readonly revisionId: string;
          readonly hash: string;
          readonly byteSize: number;
          readonly summary: string;
          readonly pinned: boolean;
          readonly reason: string;
          readonly actorThreadId: ThreadId | null;
          readonly actorKind: ProjectMemoryActorKind;
          readonly now: string;
        }
      | {
          readonly kind: "remove";
          readonly relPath: string;
          readonly absPath: string;
        };

    const [projectFiles, projectMaxRevisions] = yield* Effect.all([
      db.sql<MemoryFileRow>`
          SELECT * FROM hub_memory_files
          WHERE project_id = ${input.projectId}
        `,
      db.sql<{ readonly rel_path: string; readonly max_revision: number | null }>`
          SELECT rel_path, MAX(revision) AS max_revision
          FROM hub_memory_revisions
          WHERE project_id = ${input.projectId}
          GROUP BY rel_path
        `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.batch.lookup", cause }),
      ),
    );

    const seenFoldedPaths = new Set<string>();
    const plan: PlannedBatchOp[] = [];

    for (const op of input.operations) {
      const relPath = yield* normalizeMemoryRelPath(op.relPath);
      const foldedTarget = foldMemoryRelPath(relPath);
      if (seenFoldedPaths.has(foldedTarget)) {
        return yield* new ProjectHubValidationError({
          field: "relPath",
          reason: `duplicate path '${relPath}' in revert batch`,
        });
      }
      seenFoldedPaths.add(foldedTarget);

      const matchingExisting = projectFiles.filter(
        (row) => foldMemoryRelPath(row.rel_path) === foldedTarget,
      );
      const caseCollision = matchingExisting.find((row) => row.rel_path !== relPath);
      if (caseCollision !== undefined) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `path '${relPath}' collides with existing file '${caseCollision.rel_path}' under case/Unicode normalization`,
        });
      }
      const current = matchingExisting.find((row) => row.rel_path === relPath);
      if (current === undefined) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `file '${relPath}' was deleted after revision ${op.expectedRevision}`,
        });
      }
      if (Number(current.revision) !== op.expectedRevision) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `expected revision ${op.expectedRevision}, found ${Number(current.revision)}`,
        });
      }

      const absPath = path.join(db.memoryDir(input.projectId), relPath);

      if (op.kind === "remove") {
        plan.push({
          kind: "remove",
          relPath,
          absPath,
        });
        continue;
      }

      const targetRows = yield* db.sql<MemoryRevisionRow>`
          SELECT * FROM hub_memory_revisions
          WHERE project_id = ${input.projectId}
            AND rel_path = ${relPath}
            AND revision = ${op.targetRevision}
          ORDER BY created_at DESC, rowid DESC
        `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "memory.batch.lookupRevision", cause }),
        ),
      );
      const target = yield* resolveVerifiedRevertTarget({
        relPath,
        targetRevision: op.targetRevision,
        candidates: targetRows,
        current,
        expectedTargetRevisionId: op.expectedTargetRevisionId,
        expectedTargetSha256: op.expectedTargetSha256,
      });

      const byteSize = Buffer.byteLength(target.content, "utf8");
      if (byteSize > MAX_MEMORY_FILE_BYTES) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: `exceeds maximum memory file size of ${MAX_MEMORY_FILE_BYTES} bytes`,
        });
      }

      let highestPriorRevision = Number(current.revision);
      for (const row of projectMaxRevisions) {
        if (foldMemoryRelPath(row.rel_path) === foldedTarget) {
          highestPriorRevision = Math.max(highestPriorRevision, Number(row.max_revision ?? 0));
        }
      }
      const nextRevision = highestPriorRevision + 1;
      const revisionId = yield* nextUuid();
      const hash = yield* sha256Hex(target.content);
      const summary =
        target.summary !== null
          ? target.summary
          : op.expectedTargetSummary !== undefined
            ? (op.expectedTargetSummary ?? "")
            : current.summary || deriveSummary(target.content);
      const pinned =
        target.pinned !== null
          ? target.pinned === 1
          : op.expectedTargetPinned !== undefined
            ? op.expectedTargetPinned
            : current.pinned === 1;
      const now = yield* nowIso;
      const dirPath = path.dirname(absPath);
      const tempPath = path.join(dirPath, `.${path.basename(absPath)}.tmp-${revisionId}`);

      plan.push({
        kind: "revert",
        relPath,
        absPath,
        dirPath,
        tempPath,
        content: target.content,
        nextRevision,
        revisionId,
        hash,
        byteSize,
        summary,
        pinned,
        reason: op.reason ?? `Reverted to revision ${op.targetRevision}`,
        actorThreadId: op.actorThreadId ?? null,
        actorKind: op.actorKind,
        now,
      });
    }

    const memoryRoot = db.memoryDir(input.projectId);

    const txResult = yield* Effect.scoped(
      Effect.gen(function* () {
        const stagedTempFiles = new Map<string, StagedTempHandle>();
        // Stage and fsync all reverted files (and validate all remove targets) without touching any
        // live file or SQLite row; keep every temp FD pinned until after rename or guarded unlink.
        for (const item of plan) {
          if (item.kind === "remove") {
            yield* ensureSafeMemoryTargetPath(memoryRoot, item.relPath, {
              createDirs: false,
              operation: "memory.batch.validateRemove",
            });
            continue;
          }
          const prepared = yield* ensureSafeMemoryTargetPath(memoryRoot, item.relPath, {
            createDirs: true,
            operation: "memory.batch.mkdir",
          });
          const staged = yield* acquireStagedTempFile({
            memoryRoot,
            relPath: item.relPath,
            tempPath: item.tempPath,
            bytes: Buffer.from(item.content, "utf8"),
            expectedParentIdentity: prepared.parentIdentity,
            operation: "memory.batch.stageFile",
          });
          stagedTempFiles.set(item.tempPath, staged);
        }

        // SQLite is the single atomic commit point: commit ALL memory rows + caller transaction hook
        // FIRST (zero live disk swaps before commit), then apply live renames/unlinks afterwards.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const result = yield* db.sql
              .withTransaction(
                Effect.gen(function* () {
                  for (const item of plan) {
                    if (item.kind === "revert") {
                      yield* db.sql`
                        INSERT INTO hub_memory_files (
                          project_id,
                          rel_path,
                          revision,
                          sha256,
                          byte_size,
                          summary,
                          pinned,
                          updated_by_thread_id,
                          updated_by_actor,
                          updated_at
                        ) VALUES (
                          ${input.projectId},
                          ${item.relPath},
                          ${item.nextRevision},
                          ${item.hash},
                          ${item.byteSize},
                          ${item.summary},
                          ${item.pinned ? 1 : 0},
                          ${item.actorThreadId},
                          ${item.actorKind},
                          ${item.now}
                        )
                        ON CONFLICT(project_id, rel_path) DO UPDATE SET
                          revision = excluded.revision,
                          sha256 = excluded.sha256,
                          byte_size = excluded.byte_size,
                          summary = excluded.summary,
                          pinned = excluded.pinned,
                          updated_by_thread_id = excluded.updated_by_thread_id,
                          updated_by_actor = excluded.updated_by_actor,
                          updated_at = excluded.updated_at
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                        ),
                      );

                      yield* db.sql`
                        INSERT INTO hub_memory_revisions (
                          id,
                          project_id,
                          rel_path,
                          revision,
                          content,
                          summary,
                          pinned,
                          reason,
                          actor_thread_id,
                          actor_kind,
                          created_at
                        ) VALUES (
                          ${item.revisionId},
                          ${input.projectId},
                          ${item.relPath},
                          ${item.nextRevision},
                          ${item.content},
                          ${item.summary},
                          ${item.pinned ? 1 : 0},
                          ${item.reason},
                          ${item.actorThreadId},
                          ${item.actorKind},
                          ${item.now}
                        )
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                        ),
                      );

                      yield* db.sql`
                        DELETE FROM hub_memory_fts
                        WHERE project_id = ${input.projectId} AND rel_path = ${item.relPath}
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                        ),
                      );
                      yield* db.sql`
                        INSERT INTO hub_memory_fts (project_id, rel_path, content)
                        VALUES (${input.projectId}, ${item.relPath}, ${item.content})
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                        ),
                      );
                    } else {
                      yield* db.sql`
                        DELETE FROM hub_memory_files
                        WHERE project_id = ${input.projectId} AND rel_path = ${item.relPath}
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                        ),
                      );
                      yield* db.sql`
                        DELETE FROM hub_memory_fts
                        WHERE project_id = ${input.projectId} AND rel_path = ${item.relPath}
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                        ),
                      );
                    }
                  }

                  return yield* input.onInTransaction();
                }),
              )
              .pipe(
                Effect.catchTags({
                  SqlError: (cause) =>
                    Effect.fail(
                      new ProjectHubStorageError({ operation: "memory.batch.tx", cause }),
                    ),
                }),
              );

            let firstDiskError: ProjectHubStorageError | null = null;
            for (const item of plan) {
              if (item.kind === "revert") {
                const staged = stagedTempFiles.get(item.tempPath);
                const renameErr = yield* (
                  staged === undefined
                    ? Effect.fail(
                        new ProjectHubStorageError({
                          operation: "memory.batch.commitFile",
                          cause: new Error(
                            `Refusing memory temp operation: missing staged temp identity for '${item.tempPath}'`,
                          ),
                        }),
                      )
                    : ensureSafeMemoryTargetPath(memoryRoot, item.relPath, {
                        createDirs: false,
                        operation: "memory.batch.commitFile",
                        expectedParentIdentity: staged.parentIdentity,
                      }).pipe(
                        Effect.flatMap(() =>
                          ensureSafeTempFilePath(memoryRoot, item.relPath, item.tempPath, {
                            allowMissing: false,
                            operation: "memory.batch.commitFile",
                            expectedParentIdentity: staged.parentIdentity,
                            expectedTempIdentity: staged.fileIdentity,
                          }),
                        ),
                        Effect.flatMap(() =>
                          fs.rename(item.tempPath, item.absPath).pipe(
                            Effect.mapError(
                              (cause) =>
                                new ProjectHubStorageError({
                                  operation: "memory.batch.commitFile",
                                  cause,
                                }),
                            ),
                          ),
                        ),
                        Effect.tap(() =>
                          Effect.sync(() => {
                            staged.markRenamed();
                          }),
                        ),
                      )
                ).pipe(
                  Effect.as(null),
                  Effect.catch((error) =>
                    Effect.logWarning("ProjectMemoryService post-commit revert rename failed", {
                      projectId: input.projectId,
                      relPath: item.relPath,
                      error: error.message,
                    }).pipe(Effect.as(error)),
                  ),
                );
                if (renameErr !== null && firstDiskError === null) {
                  firstDiskError = renameErr;
                }
              } else {
                const removeErr = yield* ensureSafeMemoryTargetPath(memoryRoot, item.relPath, {
                  createDirs: false,
                  operation: "memory.batch.removeFile",
                }).pipe(
                  Effect.flatMap((safeTarget) =>
                    safeTarget.targetExists
                      ? fs.remove(safeTarget.absPath, { force: true }).pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProjectHubStorageError({
                                operation: "memory.batch.removeFile",
                                cause,
                              }),
                          ),
                        )
                      : Effect.void,
                  ),
                  Effect.as(null),
                  Effect.catch((error) =>
                    Effect.logWarning("ProjectMemoryService post-commit revert unlink failed", {
                      projectId: input.projectId,
                      relPath: item.relPath,
                      error: error.message,
                    }).pipe(Effect.as(error)),
                  ),
                );
                if (removeErr !== null && firstDiskError === null) {
                  firstDiskError = removeErr;
                }
              }
            }

            if (firstDiskError !== null) {
              return yield* firstDiskError;
            }

            return result;
          }),
        );
      }),
    );

    if (plan.length > 0) {
      yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
    }
    return txResult;
  });

  const reconcileProjectDisk: ProjectMemoryService["Service"]["reconcileProjectDisk"] = Effect.fn(
    "ProjectMemoryService.reconcileProjectDisk",
  )(function* (projectId) {
    yield* writeMutex.withPermits(1)(reconcileProjectDiskUnlocked(projectId));
  });

  const reconcileAllProjectsDisk: ProjectMemoryService["Service"]["reconcileAllProjectsDisk"] =
    Effect.fn("ProjectMemoryService.reconcileAllProjectsDisk")(function* () {
      const projects = yield* db.sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_projects
        ORDER BY project_id ASC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "memory.reconcileAll.listProjects", cause }),
        ),
      );
      let firstError: ProjectHubStorageError | null = null;
      for (const row of projects) {
        const projectId = row.project_id as ProjectId;
        const err = yield* reconcileProjectDisk(projectId).pipe(
          Effect.as(null),
          Effect.catch((error) =>
            Effect.logWarning("ProjectMemoryService failed to reconcile project disk", {
              projectId,
              error: error.message,
            }).pipe(Effect.as(error)),
          ),
        );
        if (err !== null && firstError === null) {
          firstError = err;
        }
      }
      if (firstError !== null) {
        return yield* firstError;
      }
    });

  const proposeProvisionalHabitInTx: ProjectMemoryLockedAccess["proposeProvisionalHabitInTx"] =
    Effect.fn("ProjectMemoryService.proposeProvisionalHabitInTx")(function* (input) {
      const title = input.title.trim();
      if (title.length === 0 || title.length > MAX_PROVISIONAL_HABIT_TITLE_CHARS) {
        return yield* new ProjectHubValidationError({
          field: "title",
          reason: `must be between 1 and ${MAX_PROVISIONAL_HABIT_TITLE_CHARS} characters`,
        });
      }
      const ruleText = input.ruleText.trim();
      if (ruleText.length === 0 || ruleText.length > MAX_PROVISIONAL_HABIT_RULE_CHARS) {
        return yield* new ProjectHubValidationError({
          field: "ruleText",
          reason: `must be between 1 and ${MAX_PROVISIONAL_HABIT_RULE_CHARS} characters`,
        });
      }
      const rationale = (input.rationale ?? "").trim();
      if (rationale.length > MAX_PROVISIONAL_HABIT_RATIONALE_CHARS) {
        return yield* new ProjectHubValidationError({
          field: "rationale",
          reason: `must be at most ${MAX_PROVISIONAL_HABIT_RATIONALE_CHARS} characters`,
        });
      }

      const existingRows = yield* db.sql<ProvisionalHabitRow>`
        SELECT * FROM hub_provisional_habits
        WHERE project_id = ${input.projectId}
          AND status IN ('active', 'stale')
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "memory.habits.proposeLookup", cause }),
        ),
      );
      const normalizedRule = ruleText.toLowerCase();
      const duplicate = existingRows.find(
        (row) => row.rule_text.trim().toLowerCase() === normalizedRule,
      );
      if (duplicate !== undefined) {
        return {
          habit: decodeProvisionalHabit(duplicate),
          inserted: false,
        };
      }

      let sourceModelKey: string | null;
      if (input.sourceModelKey !== undefined) {
        const trimmed = input.sourceModelKey?.trim() ?? "";
        sourceModelKey = trimmed.length > 0 ? trimmed : null;
      } else {
        const config = yield* configService.get(input.projectId);
        sourceModelKey =
          formatProvisionalHabitModelKey(config?.coordinatorModelSelection) ??
          (input.source === "dream"
            ? formatProvisionalHabitModelKey(config?.dreamConfig.modelSelection)
            : null);
      }

      const id = yield* nextUuid();
      const now = input.nowIso ?? (yield* nowIso);
      yield* db.sql`
        INSERT INTO hub_provisional_habits (
          id,
          project_id,
          title,
          rule_text,
          rationale,
          source,
          source_model_key,
          status,
          stale_reason,
          created_at,
          updated_at,
          last_confirmed_at
        ) VALUES (
          ${id},
          ${input.projectId},
          ${title},
          ${ruleText},
          ${rationale},
          ${input.source},
          ${sourceModelKey},
          'active',
          NULL,
          ${now},
          ${now},
          ${now}
        )
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "memory.habits.proposeInsert", cause }),
        ),
      );
      return {
        habit: {
          id,
          projectId: input.projectId,
          title,
          ruleText,
          rationale,
          source: input.source,
          sourceModelKey,
          status: "active",
          staleReason: null,
          createdAt: now,
          updatedAt: now,
          lastConfirmedAt: now,
        } satisfies ProjectProvisionalHabit,
        inserted: true,
      };
    });

  const lockedAccess: ProjectMemoryLockedAccess = {
    list,
    read,
    write: writeUnlocked,
    revert: revertUnlocked,
    remove: removeUnlocked,
    applyRevertBatch: applyRevertBatchUnlocked,
    reconcileProjectDisk: reconcileProjectDiskUnlocked,
    proposeProvisionalHabitInTx,
  };

  const edit: ProjectMemoryService["Service"]["edit"] = Effect.fn("ProjectMemoryService.edit")(
    function* (input) {
      return yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          const normalizedRelPath = yield* normalizeMemoryRelPath(input.relPath);
          const foldedTarget = foldMemoryRelPath(normalizedRelPath);
          const isDreamInstructionsEdit =
            foldedTarget === "instructions.md" &&
            (input.actorKind === "dream" || Boolean(input.dreamRunId));
          yield* assertDreamWriteTargetAllowed(foldedTarget, input.actorKind, {
            allowInstructionsCompaction: isDreamInstructionsEdit,
          });
          const current = yield* read(input.projectId, normalizedRelPath);
          if (current.revision !== input.expectedRevision) {
            return yield* new ProjectHubConflictError({
              entity: "MemoryFile",
              id: current.relPath,
              reason: `expected revision ${input.expectedRevision}, found ${current.revision}; read it again`,
            });
          }
          if (input.oldStr.length === 0) {
            return yield* new ProjectHubValidationError({
              field: "oldStr",
              reason: "must not be empty; use append to add text",
            });
          }
          const matches = current.content.split(input.oldStr).length - 1;
          if (matches !== 1) {
            return yield* new ProjectHubValidationError({
              field: "oldStr",
              reason:
                matches === 0
                  ? `not found in '${current.relPath}' at revision ${current.revision}`
                  : `found ${matches} times in '${current.relPath}'; include more surrounding text so it matches once`,
            });
          }
          const nextContent = current.content.replace(input.oldStr, () => input.newStr);
          if (isDreamInstructionsEdit) {
            yield* validateDreamInstructionsCompaction(current.content, nextContent);
          }
          return yield* writeUnlocked({
            projectId: input.projectId,
            relPath: current.relPath,
            content: nextContent,
            expectedRevision: current.revision,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
            actorKind: input.actorKind,
            dreamRunId: input.dreamRunId,
            allowDreamInstructionsCompaction: isDreamInstructionsEdit,
          });
        }),
      );
    },
  );

  const requestDay = nowIso.pipe(Effect.map((iso) => iso.slice(0, 10)));

  const closeRequest: ProjectMemoryService["Service"]["closeRequest"] = Effect.fn(
    "ProjectMemoryService.closeRequest",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const index = yield* read(input.projectId, "MEMORY.md");
        const closed = ProjectMemoryRequests.closeRequest(index.content, {
          id: input.requestId,
          evidence: input.evidence,
          today: yield* requestDay,
        });
        if (!closed.ok) {
          return yield* new ProjectHubValidationError({
            field: "requestId",
            reason: closed.reason,
          });
        }
        return yield* writeUnlocked({
          projectId: input.projectId,
          relPath: index.relPath,
          content: closed.content,
          expectedRevision: index.revision,
          reason: `Closed ${input.requestId}`,
          ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
          actorKind: input.actorKind,
          dreamRunId: input.dreamRunId,
          allowRequestChanges: true,
        });
      }),
    );
  });

  /** Commits multiple memory writes in a single SQLite transaction with staged atomic disk renames. */
  const writeBatchUnlocked = Effect.fn("ProjectMemoryService.writeBatchUnlocked")(function* (
    projectId: ProjectId,
    inputs: ReadonlyArray<WriteInput>,
  ) {
    if (inputs.length === 0) return [] as ReadonlyArray<ProjectMemoryWriteResult>;
    if (inputs.length === 1) {
      return [yield* writeUnlocked(inputs[0]!)] as ReadonlyArray<ProjectMemoryWriteResult>;
    }
    const [projectFiles, projectMaxRevisions] = yield* Effect.all([
      db.sql<MemoryFileRow>`
        SELECT * FROM hub_memory_files
        WHERE project_id = ${projectId}
      `,
      db.sql<{ readonly rel_path: string; readonly max_revision: number | null }>`
        SELECT rel_path, MAX(revision) AS max_revision
        FROM hub_memory_revisions
        WHERE project_id = ${projectId}
        GROUP BY rel_path
      `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.writeBatch.lookup", cause }),
      ),
    );

    const seenFolded = new Set<string>();
    const memoryRoot = db.memoryDir(projectId);
    const plan: Array<{
      readonly input: WriteInput;
      readonly relPath: string;
      readonly absPath: string;
      readonly tempPath: string;
      readonly written: ProjectMemoryWriteResult;
      readonly reason: string;
    }> = [];

    for (const item of inputs) {
      const relPath = yield* normalizeMemoryRelPath(item.relPath);
      const foldedTarget = foldMemoryRelPath(relPath);
      if (seenFolded.has(foldedTarget)) {
        return yield* new ProjectHubValidationError({
          field: "relPath",
          reason: `duplicate path '${relPath}' in memory write batch`,
        });
      }
      seenFolded.add(foldedTarget);
      const matchingExisting = projectFiles.filter(
        (row) => foldMemoryRelPath(row.rel_path) === foldedTarget,
      );
      const caseCollision = matchingExisting.find((row) => row.rel_path !== relPath);
      if (caseCollision !== undefined) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `path '${relPath}' collides with existing file '${caseCollision.rel_path}' under case/Unicode normalization`,
        });
      }
      const existing = matchingExisting.find((row) => row.rel_path === relPath);
      if (item.expectedRevision !== undefined) {
        const currentRevision = existing === undefined ? 0 : Number(existing.revision);
        if (currentRevision !== item.expectedRevision) {
          return yield* new ProjectHubConflictError({
            entity: "MemoryFile",
            id: relPath,
            reason: `expected revision ${item.expectedRevision}, found ${currentRevision}`,
          });
        }
      }
      const agentWriter = item.actorKind !== "user" && item.actorKind !== "system";
      if (
        foldedTarget.startsWith(`${ProjectMemoryRequests.REQUEST_ARCHIVE_DIR}/`) &&
        item.actorKind !== "system" &&
        item.allowRequestChanges !== true
      ) {
        return yield* new ProjectHubValidationError({
          field: "relPath",
          reason: "archive/ is kept by the server; bring a request back with reopen_request",
        });
      }
      yield* assertDreamWriteTargetAllowed(foldedTarget, item.actorKind);
      if (agentWriter && existing !== undefined && item.expectedRevision === undefined) {
        return yield* new ProjectHubValidationError({
          field: "expectedRevision",
          reason: `required to change existing file '${relPath}': read it and pass its revision (${existing.revision})`,
        });
      }

      const isIndex = foldedTarget === "memory.md";
      const previousContent =
        existing === undefined || !isIndex
          ? ""
          : yield* read(projectId, relPath).pipe(
              Effect.map((file) => file.content),
              Effect.catchTags({ ProjectHubNotFoundError: () => Effect.succeed("") }),
            );
      if (isIndex && agentWriter && item.allowRequestChanges !== true) {
        const dropped = ProjectMemoryRequests.droppedOpenRequests(previousContent, item.content);
        if (dropped.length > 0) {
          return yield* new ProjectHubValidationError({
            field: "content",
            reason: `would remove or change open request ${dropped.join(", ")}. Keep each open request line exactly as it is; close one with close_request and its evidence.`,
          });
        }
      }
      let content = item.content;
      if (isIndex) {
        const archives = yield* readRequestArchives(projectId);
        content = ProjectMemoryRequests.assignRequestIds(content, {
          today: (yield* nowIso).slice(0, 10),
          lastNumber: ProjectMemoryRequests.maxRequestNumber(content, previousContent, ...archives),
        }).content;
      }
      const byteSize = Buffer.byteLength(content, "utf8");
      if (byteSize > MAX_MEMORY_FILE_BYTES) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: `exceeds maximum memory file size of ${MAX_MEMORY_FILE_BYTES} bytes`,
        });
      }

      let highestPriorRevision = existing === undefined ? 0 : Number(existing.revision);
      for (const row of projectMaxRevisions) {
        if (foldMemoryRelPath(row.rel_path) === foldedTarget) {
          highestPriorRevision = Math.max(highestPriorRevision, Number(row.max_revision ?? 0));
        }
      }
      const nextRevision = highestPriorRevision + 1;
      const hash = yield* sha256Hex(content);
      const summary = item.summary ?? (existing?.summary || deriveSummary(content));
      const pinned = item.pinned ?? (existing === undefined ? false : existing.pinned === 1);
      const now = yield* nowIso;
      const revisionId = yield* nextUuid();
      const actorThreadId = item.actorThreadId ?? null;
      const reason = item.reason ?? "";
      const absPath = path.join(memoryRoot, relPath);
      const tempPath = path.join(
        path.dirname(absPath),
        `.${path.basename(absPath)}.tmp-${revisionId}`,
      );

      plan.push({
        input: item,
        relPath,
        absPath,
        tempPath,
        reason,
        written: {
          projectId,
          relPath,
          revision: nextRevision,
          revisionId,
          sha256: hash,
          byteSize,
          summary,
          pinned,
          updatedByThreadId: actorThreadId,
          updatedByActor: item.actorKind,
          updatedAt: now,
          content,
        },
      });
    }

    let needsDiskReconcile = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stagedEntries: Array<{
          readonly entry: (typeof plan)[number];
          readonly expectedParentIdentity: ParentDirIdentity | null;
          readonly staged: StagedTempHandle;
        }> = [];
        for (const entry of plan) {
          const prepared = yield* ensureSafeMemoryTargetPath(memoryRoot, entry.relPath, {
            createDirs: true,
            operation: "memory.writeBatch.mkdir",
          });
          const staged = yield* acquireStagedTempFile({
            memoryRoot,
            relPath: entry.relPath,
            tempPath: entry.tempPath,
            bytes: Buffer.from(entry.written.content, "utf8"),
            expectedParentIdentity: prepared.parentIdentity,
            operation: "memory.writeBatch.stageFile",
          });
          stagedEntries.push({
            entry,
            expectedParentIdentity: prepared.parentIdentity,
            staged,
          });
        }

        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* db.sql
              .withTransaction(
                Effect.gen(function* () {
                  for (const { entry } of stagedEntries) {
                    const { input: item, relPath, written, reason } = entry;
                    yield* assertActiveDreamTx({
                      projectId,
                      actorThreadId: written.updatedByThreadId,
                      actorKind: item.actorKind,
                      dreamRunId: item.dreamRunId,
                      foldedTarget: foldMemoryRelPath(relPath),
                    });
                    const preTxRows = yield* db.sql<MemoryFileRow>`
                      SELECT * FROM hub_memory_files
                      WHERE project_id = ${projectId} AND rel_path = ${relPath}
                      LIMIT 1
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                      ),
                    );
                    const beforeMeta = preTxRows[0] === undefined ? null : decodeMeta(preTxRows[0]);
                    yield* db.sql`
                      INSERT INTO hub_memory_files (
                        project_id,
                        rel_path,
                        revision,
                        sha256,
                        byte_size,
                        summary,
                        pinned,
                        updated_by_thread_id,
                        updated_by_actor,
                        updated_at
                      ) VALUES (
                        ${projectId},
                        ${relPath},
                        ${written.revision},
                        ${written.sha256},
                        ${written.byteSize},
                        ${written.summary},
                        ${written.pinned ? 1 : 0},
                        ${written.updatedByThreadId},
                        ${item.actorKind},
                        ${written.updatedAt}
                      )
                      ON CONFLICT(project_id, rel_path) DO UPDATE SET
                        revision = excluded.revision,
                        sha256 = excluded.sha256,
                        byte_size = excluded.byte_size,
                        summary = excluded.summary,
                        pinned = excluded.pinned,
                        updated_by_thread_id = excluded.updated_by_thread_id,
                        updated_by_actor = excluded.updated_by_actor,
                        updated_at = excluded.updated_at
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                      ),
                    );
                    yield* db.sql`
                      INSERT INTO hub_memory_revisions (
                        id,
                        project_id,
                        rel_path,
                        revision,
                        content,
                        summary,
                        pinned,
                        reason,
                        actor_thread_id,
                        actor_kind,
                        dream_run_id,
                        created_at
                      ) VALUES (
                        ${written.revisionId},
                        ${projectId},
                        ${relPath},
                        ${written.revision},
                        ${written.content},
                        ${written.summary},
                        ${written.pinned ? 1 : 0},
                        ${reason},
                        ${written.updatedByThreadId},
                        ${item.actorKind},
                        ${item.dreamRunId ?? null},
                        ${written.updatedAt}
                      )
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                      ),
                    );
                    yield* db.sql`
                      DELETE FROM hub_memory_fts
                      WHERE project_id = ${projectId} AND rel_path = ${relPath}
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                      ),
                    );
                    yield* db.sql`
                      INSERT INTO hub_memory_fts (project_id, rel_path, content)
                      VALUES (${projectId}, ${relPath}, ${written.content})
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                      ),
                    );
                    if (item.dreamRunId) {
                      yield* db.sql`
                        INSERT OR IGNORE INTO hub_dream_run_files (
                          dream_run_id, rel_path, before_revision, before_sha256, before_summary,
                          before_pinned
                        ) VALUES (
                          ${item.dreamRunId},
                          ${relPath},
                          ${beforeMeta?.revision ?? null},
                          ${beforeMeta?.sha256 ?? null},
                          ${beforeMeta?.summary ?? null},
                          ${beforeMeta === null ? null : beforeMeta.pinned ? 1 : 0}
                        )
                      `.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                        ),
                      );
                    }
                    if (item.onInTransaction !== undefined) {
                      yield* item.onInTransaction(written, beforeMeta);
                    }
                  }
                }),
              )
              .pipe(
                Effect.catchTags({
                  SqlError: (cause) =>
                    Effect.fail(
                      new ProjectHubStorageError({ operation: "memory.writeBatchTx", cause }),
                    ),
                }),
              );

            // SQLite has durably committed all writes in this batch; mirror renames are best-effort
            // and any failure triggers disk mirror reconciliation without failing the committed write.
            for (const { entry, expectedParentIdentity, staged } of stagedEntries) {
              const failed = yield* ensureSafeMemoryTargetPath(memoryRoot, entry.relPath, {
                createDirs: false,
                operation: "memory.writeBatch.commitFile",
                expectedParentIdentity,
              }).pipe(
                Effect.flatMap(() =>
                  ensureSafeTempFilePath(memoryRoot, entry.relPath, entry.tempPath, {
                    allowMissing: false,
                    operation: "memory.writeBatch.commitFile",
                    expectedParentIdentity,
                    expectedTempIdentity: staged.fileIdentity,
                  }),
                ),
                Effect.flatMap(() =>
                  fs.rename(entry.tempPath, entry.absPath).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({
                          operation: "memory.writeBatch.commitFile",
                          cause,
                        }),
                    ),
                  ),
                ),
                Effect.tap(() =>
                  Effect.sync(() => {
                    staged.markRenamed();
                  }),
                ),
                Effect.as(false),
                Effect.catch((error) =>
                  Effect.logWarning(
                    "ProjectMemoryService post-commit batch rename failed; scheduling disk reconciliation",
                    { projectId, relPath: entry.relPath, error: error.message },
                  ).pipe(Effect.as(true)),
                ),
              );
              if (failed) {
                needsDiskReconcile = true;
              }
            }
          }),
        );
      }),
    );

    if (needsDiskReconcile || pendingDiskReconcileProjects.has(projectId)) {
      yield* reconcileAfterCommitUnlocked(projectId);
    }

    yield* configService.notifyChange({ projectId, area: "memory" });
    return plan.map((entry) => entry.written);
  });

  const reopenRequest: ProjectMemoryService["Service"]["reopenRequest"] = Effect.fn(
    "ProjectMemoryService.reopenRequest",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const index = yield* read(input.projectId, "MEMORY.md");
        const inIndex = ProjectMemoryRequests.parseRequests(index.content, {
          sectionOnly: true,
        }).find((request) => request.id === input.requestId);
        if (inIndex?.open === true) {
          return yield* new ProjectHubValidationError({
            field: "requestId",
            reason: `request ${input.requestId} is already open`,
          });
        }
        let line: string | null = null;
        let indexContent = index.content;
        let archiveWrite: WriteInput | null = null;
        if (inIndex !== undefined) {
          const removed = ProjectMemoryRequests.removeRequestLine(indexContent, input.requestId, {
            sectionOnly: true,
          });
          indexContent = removed?.content ?? indexContent;
          line = removed?.line ?? null;
        } else {
          const archives = (yield* list(input.projectId)).filter((meta) =>
            meta.relPath.startsWith(`${ProjectMemoryRequests.REQUEST_ARCHIVE_DIR}/requests-`),
          );
          for (const meta of archives) {
            const archive = yield* read(input.projectId, meta.relPath);
            const removed = ProjectMemoryRequests.removeRequestLine(
              archive.content,
              input.requestId,
            );
            if (removed === null) continue;
            line = removed.line;
            archiveWrite = {
              projectId: input.projectId,
              relPath: archive.relPath,
              content: removed.content,
              expectedRevision: archive.revision,
              reason: `Reopened ${input.requestId}`,
              ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
              actorKind: input.actorKind,
              dreamRunId: input.dreamRunId,
              allowRequestChanges: true,
            };
            break;
          }
        }
        if (line === null) {
          return yield* new ProjectHubNotFoundError({ entity: "Request", id: input.requestId });
        }
        const indexWrite: WriteInput = {
          projectId: input.projectId,
          relPath: index.relPath,
          content: ProjectMemoryRequests.appendToRequestSection(
            indexContent,
            ProjectMemoryRequests.reopenedLine(line),
          ),
          expectedRevision: index.revision,
          reason: `Reopened ${input.requestId}`,
          ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
          actorKind: input.actorKind,
          dreamRunId: input.dreamRunId,
          allowRequestChanges: true,
        };
        const writes = archiveWrite === null ? [indexWrite] : [archiveWrite, indexWrite];
        const committed = yield* writeBatchUnlocked(input.projectId, writes);
        return committed[committed.length - 1]!;
      }),
    );
  });

  const maintainRequests: ProjectMemoryService["Service"]["maintainRequests"] = Effect.fn(
    "ProjectMemoryService.maintainRequests",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const today = yield* requestDay;
        const index = yield* read(input.projectId, "MEMORY.md").pipe(
          Effect.catchTags({ ProjectHubNotFoundError: () => Effect.succeed(null) }),
        );
        if (index === null) return { assigned: [], archived: [], stale: [] };
        const archives = yield* readRequestArchives(input.projectId);
        const tagged = ProjectMemoryRequests.assignRequestIds(index.content, {
          today,
          lastNumber: ProjectMemoryRequests.maxRequestNumber(index.content, ...archives),
        });
        const { content, archived } = ProjectMemoryRequests.takeArchivableRequests(
          tagged.content,
          today,
        );
        const batch: Array<WriteInput> = [];
        if (archived.length > 0) {
          const archivePath = ProjectMemoryRequests.requestArchivePath(today);
          const archive = yield* read(input.projectId, archivePath).pipe(
            Effect.catchTags({ ProjectHubNotFoundError: () => Effect.succeed(null) }),
          );
          const header = `# Archived requests (${today.slice(0, 4)})\n\nClosed Open User Requests, moved here ${ProjectMemoryRequests.CLOSED_REQUEST_ARCHIVE_DAYS} days after closing. Reopen one with project_memory reopen_request.\n`;
          batch.push({
            projectId: input.projectId,
            relPath: archivePath,
            content: `${(archive?.content ?? header).trimEnd()}\n${archived.join("\n")}\n`,
            ...(archive === null ? {} : { expectedRevision: archive.revision }),
            reason: `Archived ${archived.length} closed request(s)`,
            actorKind: "system",
            dreamRunId: input.dreamRunId,
            allowRequestChanges: true,
          });
        }
        if (content !== index.content) {
          batch.push({
            projectId: input.projectId,
            relPath: index.relPath,
            content,
            expectedRevision: index.revision,
            reason: "Request maintenance",
            actorKind: "system",
            dreamRunId: input.dreamRunId,
            allowRequestChanges: true,
          });
        }
        if (batch.length > 0) {
          yield* writeBatchUnlocked(input.projectId, batch);
        }
        return {
          assigned: tagged.assigned,
          archived: archived.flatMap((line) =>
            ProjectMemoryRequests.parseRequests(line).map((request) => request.id),
          ),
          stale: ProjectMemoryRequests.staleRequestIds(content, today),
        };
      }),
    );
  });

  const withWriteLock: ProjectMemoryService["Service"]["withWriteLock"] = (fn) =>
    writeMutex.withPermits(1)(fn(lockedAccess));

  const seedDefaults: ProjectMemoryService["Service"]["seedDefaults"] = Effect.fn(
    "ProjectMemoryService.seedDefaults",
  )(function* (projectId, goal) {
    const existing = yield* list(projectId);
    const names = new Set(existing.map((file) => foldMemoryRelPath(file.relPath)));

    const seedIfAbsent = (input: {
      readonly relPath: string;
      readonly content: string;
      readonly summary: string;
      readonly pinned: boolean;
    }) => {
      if (names.has(foldMemoryRelPath(input.relPath))) {
        return Effect.void;
      }
      return write({
        projectId,
        relPath: input.relPath,
        content: input.content,
        summary: input.summary,
        pinned: input.pinned,
        expectedRevision: 0,
        reason: "Initial Project Hub seed",
        actorKind: "system",
      }).pipe(
        Effect.asVoid,
        Effect.catchTags({
          ProjectHubConflictError: () => Effect.void,
        }),
      );
    };

    yield* seedIfAbsent({
      relPath: "INSTRUCTIONS.md",
      content: defaultInstructionsContent(goal),
      summary: "Static project mission and operating rules",
      pinned: true,
    });

    yield* seedIfAbsent({
      relPath: "MEMORY.md",
      content: defaultMemoryContent(goal),
      summary: "Compact pointer index to project knowledge",
      pinned: true,
    });

    yield* seedIfAbsent({
      relPath: "decisions.md",
      content: DEFAULT_DECISIONS_CONTENT,
      summary: "Chronological architectural decision log",
      pinned: false,
    });
  });

  const provisionalHabitSortRank = (status: ProjectProvisionalHabit["status"]): number => {
    switch (status) {
      case "stale":
        return 0;
      case "active":
        return 1;
      case "promoted":
        return 2;
      case "dismissed":
        return 3;
    }
  };

  const computeProvisionalHabitInactivityCutoff = Effect.fn(
    "ProjectMemoryService.computeProvisionalHabitInactivityCutoff",
  )(function* (nowIsoOverride?: string, staleAfterDaysOverride?: number) {
    const staleAfterDays = Math.max(
      1,
      Math.trunc(staleAfterDaysOverride ?? DEFAULT_PROVISIONAL_HABIT_STALE_DAYS),
    );
    const now = nowIsoOverride ?? (yield* nowIso);
    const nowMs = parseIsoEpochMs(now) ?? (yield* nowEpochMs);
    return {
      now,
      cutoffIso: isoFromEpochMs(nowMs - staleAfterDays * 86_400_000),
    };
  });

  const sweepInactiveProvisionalHabits: ProjectMemoryService["Service"]["sweepInactiveProvisionalHabits"] =
    Effect.fn("ProjectMemoryService.sweepInactiveProvisionalHabits")(function* (input) {
      const updatedCount = yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          const { now, cutoffIso } = yield* computeProvisionalHabitInactivityCutoff(
            input.nowIso,
            input.staleAfterDays,
          );
          const updated = yield* db.sql<{ readonly id: string }>`
            UPDATE hub_provisional_habits
            SET status = 'stale',
                stale_reason = 'inactive',
                updated_at = ${now}
            WHERE project_id = ${input.projectId}
              AND status = 'active'
              AND last_confirmed_at <= ${cutoffIso}
            RETURNING id
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "memory.habits.sweepInactive", cause }),
            ),
          );
          return updated.length;
        }),
      );
      if (updatedCount > 0 && input.notify !== false) {
        yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
      }
      return updatedCount;
    });

  const markProvisionalHabitsStaleForModelChange: ProjectMemoryService["Service"]["markProvisionalHabitsStaleForModelChange"] =
    Effect.fn("ProjectMemoryService.markProvisionalHabitsStaleForModelChange")(function* (input) {
      const updatedCount = yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          const now = input.nowIso ?? (yield* nowIso);
          const nextModelKey =
            input.nextModelKey !== null && input.nextModelKey.trim().length > 0
              ? input.nextModelKey.trim()
              : null;
          const updated = yield* db.sql<{ readonly id: string }>`
            UPDATE hub_provisional_habits
            SET status = 'stale',
                stale_reason = 'model_changed',
                updated_at = ${now}
            WHERE project_id = ${input.projectId}
              AND status = 'active'
              AND source_model_key IS NOT ${nextModelKey}
            RETURNING id
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({
                  operation: "memory.habits.markStaleModelChange",
                  cause,
                }),
            ),
          );
          return updated.length;
        }),
      );
      if (updatedCount > 0) {
        yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
      }
      return updatedCount;
    });

  // Read-only projection: computes inactivity staleness in memory without writing to SQLite.
  const listProvisionalHabits: ProjectMemoryService["Service"]["listProvisionalHabits"] = Effect.fn(
    "ProjectMemoryService.listProvisionalHabits",
  )(function* (projectId, options) {
    const { cutoffIso } = yield* computeProvisionalHabitInactivityCutoff(
      options?.nowIso,
      options?.staleAfterDays,
    );
    const includeClosed = options?.includeClosed ?? true;
    const rows = yield* (
      includeClosed
        ? db.sql<ProvisionalHabitRow>`
            SELECT * FROM hub_provisional_habits
            WHERE project_id = ${projectId}
          `
        : db.sql<ProvisionalHabitRow>`
            SELECT * FROM hub_provisional_habits
            WHERE project_id = ${projectId}
              AND status IN ('active', 'stale')
          `
    ).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.habits.list", cause }),
      ),
    );
    return rows
      .map((row): ProjectProvisionalHabit => {
        const decoded = decodeProvisionalHabit(row);
        if (decoded.status === "active" && decoded.lastConfirmedAt <= cutoffIso) {
          return {
            ...decoded,
            status: "stale",
            staleReason: "inactive",
          };
        }
        return decoded;
      })
      .toSorted((left, right) => {
        const rankDiff =
          provisionalHabitSortRank(left.status) - provisionalHabitSortRank(right.status);
        if (rankDiff !== 0) return rankDiff;
        return right.updatedAt.localeCompare(left.updatedAt);
      });
  });

  const proposeProvisionalHabit: ProjectMemoryService["Service"]["proposeProvisionalHabit"] =
    Effect.fn("ProjectMemoryService.proposeProvisionalHabit")(function* (input) {
      const result = yield* writeMutex.withPermits(1)(
        db.sql.withTransaction(proposeProvisionalHabitInTx(input)).pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(
                new ProjectHubStorageError({ operation: "memory.habits.proposeTx", cause }),
              ),
          }),
        ),
      );
      if (result.inserted) {
        yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
      }
      return result.habit;
    });

  const loadHabitRow = Effect.fn("ProjectMemoryService.loadHabitRow")(function* (
    projectId: ProjectId,
    habitId: string,
  ) {
    const rows = yield* db.sql<ProvisionalHabitRow>`
      SELECT * FROM hub_provisional_habits
      WHERE project_id = ${projectId} AND id = ${habitId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.habits.load", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "ProvisionalHabit", id: habitId });
    }
    return row;
  });

  const promoteProvisionalHabit: ProjectMemoryService["Service"]["promoteProvisionalHabit"] =
    Effect.fn("ProjectMemoryService.promoteProvisionalHabit")(function* (input) {
      return yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          const row = yield* loadHabitRow(input.projectId, input.habitId);
          if (row.status === "promoted") {
            return yield* new ProjectHubConflictError({
              entity: "ProvisionalHabit",
              id: input.habitId,
              reason: "Provisional habit is already promoted to INSTRUCTIONS.md.",
            });
          }
          if (row.status === "dismissed") {
            return yield* new ProjectHubConflictError({
              entity: "ProvisionalHabit",
              id: input.habitId,
              reason: "Dismissed provisional habits must be restored before promotion.",
            });
          }
          const habit = decodeProvisionalHabit(row);
          const existingInstructions = yield* read(input.projectId, "INSTRUCTIONS.md").pipe(
            Effect.catchTags({ ProjectHubNotFoundError: () => Effect.succeed(null) }),
          );
          const nextContent = appendPromotedHabitToInstructions(
            existingInstructions?.content ?? null,
            habit,
          );
          const promotedAt = yield* nowIso;
          const written = yield* writeUnlocked({
            projectId: input.projectId,
            relPath: existingInstructions?.relPath ?? "INSTRUCTIONS.md",
            content: nextContent,
            ...(existingInstructions === null
              ? {}
              : { expectedRevision: existingInstructions.revision }),
            pinned: existingInstructions?.pinned ?? true,
            reason: `Promoted provisional habit: ${habit.title}`,
            actorKind: "user",
            onInTransaction: () =>
              db.sql<{ readonly id: string }>`
                UPDATE hub_provisional_habits
                SET status = 'promoted',
                    stale_reason = NULL,
                    updated_at = ${promotedAt},
                    last_confirmed_at = ${promotedAt}
                WHERE project_id = ${input.projectId}
                  AND id = ${input.habitId}
                  AND status IN ('active', 'stale')
                RETURNING id
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.habits.promoteTx", cause }),
                ),
                Effect.flatMap((updated) =>
                  updated.length === 1
                    ? Effect.void
                    : Effect.fail(
                        new ProjectHubConflictError({
                          entity: "ProvisionalHabit",
                          id: input.habitId,
                          reason: "Provisional habit state changed before promotion completed.",
                        }),
                      ),
                ),
              ),
          });
          return {
            habit: {
              ...habit,
              status: "promoted",
              staleReason: null,
              updatedAt: promotedAt,
              lastConfirmedAt: promotedAt,
            },
            instructionsFile: written,
          } satisfies ProjectHubProvisionalHabitPromoteResult;
        }),
      );
    });

  const keepProvisionalHabit: ProjectMemoryService["Service"]["keepProvisionalHabit"] = Effect.fn(
    "ProjectMemoryService.keepProvisionalHabit",
  )(function* (input) {
    const updatedHabit = yield* writeMutex.withPermits(1)(
      db.sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* loadHabitRow(input.projectId, input.habitId);
            if (row.status === "promoted") {
              return yield* new ProjectHubConflictError({
                entity: "ProvisionalHabit",
                id: input.habitId,
                reason: "Promoted habits are already signed into INSTRUCTIONS.md.",
              });
            }
            if (row.status === "dismissed") {
              return yield* new ProjectHubConflictError({
                entity: "ProvisionalHabit",
                id: input.habitId,
                reason: "Dismissed provisional habits must be restored before keeping.",
              });
            }
            const config = yield* configService.get(input.projectId);
            const currentModelKey = formatProvisionalHabitModelKey(
              config?.coordinatorModelSelection,
            );
            const now = input.nowIso ?? (yield* nowIso);
            const updatedRows = yield* db.sql<ProvisionalHabitRow>`
              UPDATE hub_provisional_habits
              SET status = 'active',
                  stale_reason = NULL,
                  source_model_key = ${currentModelKey},
                  updated_at = ${now},
                  last_confirmed_at = ${now}
              WHERE project_id = ${input.projectId}
                AND id = ${input.habitId}
                AND status IN ('active', 'stale')
              RETURNING *
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.habits.keep", cause }),
              ),
            );
            const updatedRow = updatedRows[0];
            if (updatedRow === undefined) {
              return yield* new ProjectHubConflictError({
                entity: "ProvisionalHabit",
                id: input.habitId,
                reason: "Provisional habit state changed before keep completed.",
              });
            }
            return decodeProvisionalHabit(updatedRow);
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new ProjectHubStorageError({ operation: "memory.habits.keep", cause })),
          }),
        ),
    );
    yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
    return updatedHabit;
  });

  const dismissProvisionalHabit: ProjectMemoryService["Service"]["dismissProvisionalHabit"] =
    Effect.fn("ProjectMemoryService.dismissProvisionalHabit")(function* (input) {
      const updatedHabit = yield* writeMutex.withPermits(1)(
        db.sql
          .withTransaction(
            Effect.gen(function* () {
              const row = yield* loadHabitRow(input.projectId, input.habitId);
              if (row.status === "promoted") {
                return yield* new ProjectHubConflictError({
                  entity: "ProvisionalHabit",
                  id: input.habitId,
                  reason: "Promoted habits cannot be dismissed; edit INSTRUCTIONS.md directly.",
                });
              }
              if (row.status === "dismissed") {
                return yield* new ProjectHubConflictError({
                  entity: "ProvisionalHabit",
                  id: input.habitId,
                  reason: "Provisional habit is already dismissed.",
                });
              }
              const now = input.nowIso ?? (yield* nowIso);
              const updatedRows = yield* db.sql<ProvisionalHabitRow>`
                UPDATE hub_provisional_habits
                SET status = 'dismissed',
                    stale_reason = NULL,
                    updated_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND id = ${input.habitId}
                  AND status IN ('active', 'stale')
                RETURNING *
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.habits.dismiss", cause }),
                ),
              );
              const updatedRow = updatedRows[0];
              if (updatedRow === undefined) {
                return yield* new ProjectHubConflictError({
                  entity: "ProvisionalHabit",
                  id: input.habitId,
                  reason: "Provisional habit state changed before dismiss completed.",
                });
              }
              return decodeProvisionalHabit(updatedRow);
            }),
          )
          .pipe(
            Effect.catchTags({
              SqlError: (cause) =>
                Effect.fail(
                  new ProjectHubStorageError({ operation: "memory.habits.dismiss", cause }),
                ),
            }),
          ),
      );
      yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
      return updatedHabit;
    });

  const restoreProvisionalHabit: ProjectMemoryService["Service"]["restoreProvisionalHabit"] =
    Effect.fn("ProjectMemoryService.restoreProvisionalHabit")(function* (input) {
      const updatedHabit = yield* writeMutex.withPermits(1)(
        db.sql
          .withTransaction(
            Effect.gen(function* () {
              const row = yield* loadHabitRow(input.projectId, input.habitId);
              if (row.status !== "dismissed") {
                return yield* new ProjectHubConflictError({
                  entity: "ProvisionalHabit",
                  id: input.habitId,
                  reason: "Only dismissed provisional habits can be restored.",
                });
              }
              const config = yield* configService.get(input.projectId);
              const currentModelKey = formatProvisionalHabitModelKey(
                config?.coordinatorModelSelection,
              );
              const now = input.nowIso ?? (yield* nowIso);
              const updatedRows = yield* db.sql<ProvisionalHabitRow>`
                UPDATE hub_provisional_habits
                SET status = 'active',
                    stale_reason = NULL,
                    source_model_key = ${currentModelKey},
                    updated_at = ${now},
                    last_confirmed_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND id = ${input.habitId}
                  AND status = 'dismissed'
                RETURNING *
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.habits.restore", cause }),
                ),
              );
              const updatedRow = updatedRows[0];
              if (updatedRow === undefined) {
                return yield* new ProjectHubConflictError({
                  entity: "ProvisionalHabit",
                  id: input.habitId,
                  reason: "Provisional habit state changed before restore completed.",
                });
              }
              return decodeProvisionalHabit(updatedRow);
            }),
          )
          .pipe(
            Effect.catchTags({
              SqlError: (cause) =>
                Effect.fail(
                  new ProjectHubStorageError({ operation: "memory.habits.restore", cause }),
                ),
            }),
          ),
      );
      yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
      return updatedHabit;
    });

  const pruneStaleProvisionalHabits: ProjectMemoryService["Service"]["pruneStaleProvisionalHabits"] =
    Effect.fn("ProjectMemoryService.pruneStaleProvisionalHabits")(function* (input) {
      const prunedRows = yield* writeMutex.withPermits(1)(
        db.sql
          .withTransaction(
            Effect.gen(function* () {
              const { now, cutoffIso } = yield* computeProvisionalHabitInactivityCutoff(
                input.nowIso,
              );
              return yield* db.sql<ProvisionalHabitRow>`
                UPDATE hub_provisional_habits
                SET status = 'dismissed',
                    stale_reason = NULL,
                    updated_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND (
                    status = 'stale'
                    OR (status = 'active' AND last_confirmed_at <= ${cutoffIso})
                  )
                RETURNING *
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "memory.habits.pruneStale", cause }),
                ),
              );
            }),
          )
          .pipe(
            Effect.catchTags({
              SqlError: (cause) =>
                Effect.fail(
                  new ProjectHubStorageError({ operation: "memory.habits.pruneStale", cause }),
                ),
            }),
          ),
      );
      if (prunedRows.length > 0) {
        yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
      }
      return {
        dismissedCount: prunedRows.length,
        habits: prunedRows.map(decodeProvisionalHabit),
      } satisfies ProjectHubProvisionalHabitPruneStaleResult;
    });

  return ProjectMemoryService.of({
    seedDefaults,
    edit,
    closeRequest,
    reopenRequest,
    maintainRequests,
    list,
    read,
    write,
    append,
    search,
    history,
    revert,
    remove,
    withWriteLock,
    reconcileProjectDisk,
    reconcileAllProjectsDisk,
    listProvisionalHabits,
    proposeProvisionalHabit,
    sweepInactiveProvisionalHabits,
    markProvisionalHabitsStaleForModelChange,
    promoteProvisionalHabit,
    keepProvisionalHabit,
    dismissProvisionalHabit,
    restoreProvisionalHabit,
    pruneStaleProvisionalHabits,
  });
});

export const layer = Layer.effect(ProjectMemoryService, make);
