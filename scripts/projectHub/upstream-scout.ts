#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Read-only sync scout CLI; synchronous Node APIs keep it fast and self-contained.
//
// Read-only upstream sync scout for B3 Project Hub.
// Computes exact divergence, runs an in-memory `git merge-tree --write-tree` dry-run,
// categorizes conflicts, checks upstream delta risks (workflows, locales, Migrations.ts,
// Orchestrator.ts, security commits, mega-sweeps, brand overlay anchors), and emits
// Markdown (default) or structured JSON (`--json`).
//
// Zero working-tree mutations; never fetches unless `--fetch` is explicitly passed.
//
//   node scripts/projectHub/upstream-scout.ts [--upstream origin/main] [--trunk fork/main] [--fetch] [--json] [--repo <dir>]
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import type { BrandLiteral, BrandPatch } from "./brand-overlay.ts";
import { isI18nCatalogPath } from "./i18n-merge-3way.ts";
import { parseArrivedUpstreamWorkflows } from "./workflow-lockdown.ts";

export const DEFAULT_UPSTREAM_REF = "origin/main";
export const DEFAULT_TRUNK_REF = "fork/main";
export const DEFAULT_MEGA_SWEEP_MIN_FILES = 50;
export const UPSTREAM_MIGRATIONS_PATH = "apps/server/src/persistence/Migrations.ts";
export const UPSTREAM_ORCHESTRATOR_PATH = "apps/server/src/orchestration-v2/Orchestrator.ts";
export const UPSTREAM_SECURITY_DOC_PATH = "SECURITY.md";

export type ConflictCategory = "upstreamTests" | "i18nCatalogs" | "mechanical" | "production";

export interface MergeTreeConflict {
  readonly path: string;
  readonly kind: string;
  readonly detail?: string;
}

export type MergeTreeResult =
  | {
      readonly status: "clean";
      readonly treeSha: string;
      readonly conflicts: ReadonlyArray<MergeTreeConflict>;
    }
  | {
      readonly status: "conflicts";
      readonly treeSha: string;
      readonly conflicts: ReadonlyArray<MergeTreeConflict>;
    }
  | {
      readonly status: "error";
      readonly message: string;
    };

export interface CategorizedConflicts {
  readonly total: number;
  readonly byKind: Readonly<Record<string, number>>;
  readonly upstreamTests: ReadonlyArray<MergeTreeConflict>;
  readonly i18nCatalogs: ReadonlyArray<MergeTreeConflict>;
  readonly mechanical: ReadonlyArray<MergeTreeConflict>;
  readonly production: {
    readonly total: number;
    readonly byArea: Readonly<Record<string, ReadonlyArray<MergeTreeConflict>>>;
  };
}

export interface CommitSummary {
  readonly sha: string;
  readonly shortSha: string;
  readonly date: string;
  readonly subject: string;
}

export interface MegaSweepCommit extends CommitSummary {
  readonly filesChanged: number;
}

export interface AddedMigrationEntry {
  readonly id: number;
  readonly name: string;
}

export interface FileDeltaSummary {
  readonly path: string;
  readonly touchedUpstream: boolean;
  readonly upstreamInsertions: number;
  readonly upstreamDeletions: number;
  readonly touchedFork: boolean;
  readonly forkInsertions: number;
  readonly forkDeletions: number;
  readonly conflicted: boolean;
}

export type BrandAnchorDrift =
  | {
      readonly kind: "patch";
      readonly file: string;
      readonly find: string;
      readonly expected: number;
      readonly actual: number;
      readonly reason: "missing-file" | "count-mismatch";
    }
  | {
      readonly kind: "protect" | "sentinel";
      readonly file: string;
      readonly text: string;
      readonly reason: "missing-file" | "missing-text";
    };

export type BrandAnchorKind = "patch" | "protect" | "sentinel";

export interface BrandAnchorConflictedFile {
  readonly file: string;
  readonly status: "conflicted";
  readonly kinds: ReadonlyArray<BrandAnchorKind>;
  readonly anchorCount: number;
}

export type BrandAnchorReport =
  | {
      readonly status: "checked" | "conflicted";
      readonly patchesTotal: number;
      readonly patchesOk: number;
      readonly protectTotal: number;
      readonly protectOk: number;
      readonly sentinelsTotal: number;
      readonly sentinelsOk: number;
      readonly driftCount: number;
      readonly drifts: ReadonlyArray<BrandAnchorDrift>;
      readonly conflictedCount: number;
      readonly conflictedFiles: ReadonlyArray<BrandAnchorConflictedFile>;
    }
  | {
      readonly status: "skipped";
      readonly reason: string;
    };

export interface ScoutAttention {
  readonly level: "quiet" | "attention";
  readonly reasons: ReadonlyArray<string>;
}

export interface UpstreamScoutReport {
  readonly trunkRef: string;
  readonly trunkSha: string;
  readonly trunkDate: string;
  readonly upstreamRef: string;
  readonly upstreamSha: string;
  readonly upstreamDate: string;
  readonly mergeBaseSha: string;
  readonly mergeBaseDate: string;
  readonly behind: number;
  readonly ahead: number;
  readonly daysBehind: number;
  readonly fetched: boolean;
  readonly elapsedMs: number;
  readonly mergeTreeStatus: "clean" | "conflicts";
  readonly mergeTreeSha: string;
  readonly conflicts: CategorizedConflicts;
  readonly risks: {
    readonly newUpstreamWorkflows: ReadonlyArray<string>;
    readonly newI18nLocales: ReadonlyArray<string>;
    readonly migrations: FileDeltaSummary & {
      readonly addedMigrations: ReadonlyArray<AddedMigrationEntry>;
    };
    readonly orchestrator: FileDeltaSummary;
    readonly securityCommits: ReadonlyArray<CommitSummary>;
    readonly securityDocTouched: boolean;
    readonly megaSweepThreshold: number;
    readonly megaSweeps: ReadonlyArray<MegaSweepCommit>;
    readonly brandAnchors: BrandAnchorReport;
  };
  readonly attention: ScoutAttention;
}

export interface UpstreamScoutOptions {
  readonly repoRoot: string;
  readonly upstreamRef: string;
  readonly trunkRef: string;
  readonly fetch: boolean;
  readonly megaSweepMinFiles?: number;
}

export type ParsedScoutArgs =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "run";
      readonly upstreamRef: string;
      readonly trunkRef: string;
      readonly fetch: boolean;
      readonly json: boolean;
      readonly repoRoot?: string;
    };

const UPSTREAM_TEST_PATTERN =
  /(?:^|\/)(?:(?:__tests__|testkit)\/|.*(?:testkit|testHarness|test-harness)[^/]*$|\S+\.(?:test|spec)\.[cm]?[jt]sx?$)/iu;

const MECHANICAL_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)pnpm-lock\.yaml$/u,
  /(?:^|\/)agentContextBudget\.json$/u,
  /(?:^|\/)Cargo\.lock$/u,
];

const SECURITY_COMMIT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bCVE-\d{4}-\d+\b/iu,
  /\bGHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/iu,
  /^(?:fix|chore|security|feat|refactor)\([^)]*(?:security|auth|sandbox|csrf|xss|ssrf)[^)]*\):/iu,
  /\b(?:security|vulnerability|vuln|xss|csrf|ssrf|rce|sql injection|command injection|path traversal|auth bypass|privilege escalation|sandbox escape|clickjacking|open redirect|token leak|secret leak|hardening)\b/iu,
];

export function classifyConflictCategory(filePath: string): ConflictCategory {
  if (isI18nCatalogPath(filePath)) return "i18nCatalogs";
  if (MECHANICAL_PATH_PATTERNS.some((pattern) => pattern.test(filePath))) return "mechanical";
  if (UPSTREAM_TEST_PATTERN.test(filePath)) return "upstreamTests";
  return "production";
}

export function areaForPath(filePath: string): string {
  const segments = filePath.split("/");
  if (segments.length <= 1) return "root";
  const top = segments[0]!;
  if ((top === "apps" || top === "packages" || top === "infra") && segments.length >= 2) {
    return `${top}/${segments[1]!}`;
  }
  return top;
}

function normalizeConflictKind(rawType: string): string {
  const match = /^CONFLICT\s*\(([^)]+)\)/u.exec(rawType.trim());
  const inner = (match?.[1] ?? rawType).trim().toLowerCase();
  if (inner === "contents") return "content";
  return inner.length > 0 ? inner : "unknown";
}

/**
 * Parses `git merge-tree --write-tree --name-only -z <trunk> <upstream>` output.
 *
 * Format (git >= 2.38):
 *   exit 0: `<tree-oid>\0`
 *   exit 1: `<tree-oid>\0<path1>\0...\0\0<N>\0<p1>\0...<pN>\0<type>\0<message>\0...`
 */
export function parseMergeTreeOutput(stdout: string, exitCode: number): MergeTreeResult {
  if (exitCode !== 0 && exitCode !== 1) {
    return {
      status: "error",
      message: `git merge-tree exited with code ${exitCode}.`,
    };
  }

  const parts = stdout.split("\0");
  const treeSha = parts[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40,64}$/iu.test(treeSha)) {
    return {
      status: "error",
      message: `Unexpected git merge-tree tree OID: ${JSON.stringify(treeSha)}.`,
    };
  }

  if (exitCode === 0) {
    return { status: "clean", treeSha, conflicts: [] };
  }

  const emptyIndex = parts.indexOf("", 1);
  const rawPaths =
    emptyIndex === -1
      ? parts.slice(1).filter((entry) => entry.length > 0)
      : parts.slice(1, emptyIndex).filter((entry) => entry.length > 0);

  const infoByPath = new Map<string, { readonly kind: string; readonly detail: string }>();
  if (emptyIndex !== -1) {
    let index = emptyIndex + 1;
    while (index < parts.length) {
      const countToken = parts[index];
      if (countToken === undefined || countToken.length === 0) {
        index += 1;
        continue;
      }
      const pathCount = Number.parseInt(countToken, 10);
      if (!Number.isFinite(pathCount) || pathCount < 0) break;
      const msgPaths = parts.slice(index + 1, index + 1 + pathCount);
      const conflictType = parts[index + 1 + pathCount] ?? "";
      const detail = (parts[index + 2 + pathCount] ?? "").trim();
      index += pathCount + 3;

      if (conflictType.startsWith("CONFLICT")) {
        const kind = normalizeConflictKind(conflictType);
        for (const msgPath of msgPaths) {
          if (!infoByPath.has(msgPath)) {
            infoByPath.set(msgPath, { kind, detail });
          }
        }
      }
    }
  }

  const seen = new Set<string>();
  const conflicts: Array<MergeTreeConflict> = [];
  for (const conflictPath of rawPaths) {
    if (seen.has(conflictPath)) continue;
    seen.add(conflictPath);
    const info = infoByPath.get(conflictPath);
    conflicts.push({
      path: conflictPath,
      kind: info?.kind ?? "unknown",
      ...(info?.detail ? { detail: info.detail } : {}),
    });
  }

  return {
    status: conflicts.length === 0 ? "clean" : "conflicts",
    treeSha,
    conflicts,
  };
}

export function categorizeConflicts(
  conflicts: ReadonlyArray<MergeTreeConflict>,
): CategorizedConflicts {
  const byKind: Record<string, number> = {};
  const upstreamTests: Array<MergeTreeConflict> = [];
  const i18nCatalogs: Array<MergeTreeConflict> = [];
  const mechanical: Array<MergeTreeConflict> = [];
  const productionByAreaMap = new Map<string, Array<MergeTreeConflict>>();
  let productionTotal = 0;

  for (const conflict of conflicts) {
    byKind[conflict.kind] = (byKind[conflict.kind] ?? 0) + 1;
    const category = classifyConflictCategory(conflict.path);
    if (category === "upstreamTests") {
      upstreamTests.push(conflict);
    } else if (category === "i18nCatalogs") {
      i18nCatalogs.push(conflict);
    } else if (category === "mechanical") {
      mechanical.push(conflict);
    } else {
      const area = areaForPath(conflict.path);
      const list = productionByAreaMap.get(area) ?? [];
      list.push(conflict);
      productionByAreaMap.set(area, list);
      productionTotal += 1;
    }
  }

  const productionByArea: Record<string, ReadonlyArray<MergeTreeConflict>> = {};
  const sortedAreas = [...productionByAreaMap.entries()].toSorted(
    ([areaA, itemsA], [areaB, itemsB]) =>
      itemsB.length - itemsA.length || areaA.localeCompare(areaB),
  );
  for (const [area, items] of sortedAreas) {
    productionByArea[area] = items;
  }

  return {
    total: conflicts.length,
    byKind,
    upstreamTests,
    i18nCatalogs,
    mechanical,
    production: {
      total: productionTotal,
      byArea: productionByArea,
    },
  };
}

/** Extracts newly added or renamed-in i18n locale catalog files from `git diff --name-status -z`. */
export function parseArrivedI18nLocales(nameStatusZ: string): ReadonlyArray<string> {
  const fields = nameStatusZ.split("\0").filter((field) => field.length > 0);
  const arrived: Array<string> = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index] ?? "";
    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    const candidatePath = fields[index + pathCount] ?? "";
    if (/^[ARC]/u.test(status) && isI18nCatalogPath(candidatePath)) {
      arrived.push(candidatePath);
    }
    index += pathCount + 1;
  }
  return arrived;
}

export function parseAddedMigrations(diffText: string): ReadonlyArray<AddedMigrationEntry> {
  const entries: Array<AddedMigrationEntry> = [];
  const seen = new Set<number>();
  for (const line of diffText.split(/\r?\n/u)) {
    const match = /^\+\s*\[(\d+),\s*"([^"]+)",\s*Migration\d+\]/u.exec(line);
    if (!match) continue;
    const id = Number.parseInt(match[1]!, 10);
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, name: match[2]! });
  }
  return entries.toSorted((a, b) => a.id - b.id);
}

export function isSecurityCommitSubject(subject: string): boolean {
  return SECURITY_COMMIT_PATTERNS.some((pattern) => pattern.test(subject));
}

/**
 * Parses a single `git log --no-merges --raw --format=COMMIT%x1f%H%x1f%cI%x1f%s` output
 * into all commit summaries plus commits touching at least `minFiles` files.
 */
export function parseUpstreamCommitLogRaw(
  stdout: string,
  minFiles: number = DEFAULT_MEGA_SWEEP_MIN_FILES,
): {
  readonly commits: ReadonlyArray<CommitSummary>;
  readonly megaSweeps: ReadonlyArray<MegaSweepCommit>;
} {
  const commits: Array<CommitSummary> = [];
  const sweeps: Array<MegaSweepCommit> = [];
  let current: CommitSummary | undefined;
  let filesChanged = 0;

  const flush = (): void => {
    if (current === undefined) return;
    commits.push(current);
    if (filesChanged >= minFiles) {
      sweeps.push({ ...current, filesChanged });
    }
    current = undefined;
    filesChanged = 0;
  };

  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith("COMMIT\u001f")) {
      flush();
      const [, sha = "", date = "", subject = ""] = line.split("\u001f");
      if (sha.length > 0) {
        current = { sha, shortSha: sha.slice(0, 10), date, subject };
      }
      continue;
    }
    if (current !== undefined && line.startsWith(":")) {
      filesChanged += 1;
    }
  }
  flush();

  return {
    commits,
    megaSweeps: sweeps.toSorted((a, b) => b.filesChanged - a.filesChanged),
  };
}

const countOccurrences = (text: string, needle: string): number =>
  needle.length === 0 ? 0 : text.split(needle).length - 1;

export interface BrandAnchorManifestSlice {
  readonly patches: ReadonlyArray<BrandPatch>;
  readonly protect: ReadonlyArray<BrandLiteral>;
  readonly sentinels: ReadonlyArray<BrandLiteral>;
}

export function evaluateBrandAnchors(
  manifest: BrandAnchorManifestSlice,
  readBlob: (filePath: string) => string | undefined,
  conflictedPaths?: ReadonlySet<string>,
): BrandAnchorReport {
  const cache = new Map<string, string | undefined>();
  const getBlob = (filePath: string): string | undefined => {
    if (!cache.has(filePath)) {
      cache.set(filePath, readBlob(filePath));
    }
    return cache.get(filePath);
  };

  const drifts: Array<BrandAnchorDrift> = [];
  const conflictedByFile = new Map<string, { kinds: Set<BrandAnchorKind>; anchorCount: number }>();
  let conflictedCount = 0;
  const recordConflicted = (file: string, kind: BrandAnchorKind): void => {
    conflictedCount += 1;
    const entry = conflictedByFile.get(file) ?? {
      kinds: new Set<BrandAnchorKind>(),
      anchorCount: 0,
    };
    entry.kinds.add(kind);
    entry.anchorCount += 1;
    conflictedByFile.set(file, entry);
  };

  let patchesOk = 0;
  for (const patch of manifest.patches) {
    if (conflictedPaths?.has(patch.file)) {
      recordConflicted(patch.file, "patch");
      continue;
    }
    const expected = patch.count ?? 1;
    const content = getBlob(patch.file);
    if (content === undefined) {
      drifts.push({
        kind: "patch",
        file: patch.file,
        find: patch.find,
        expected,
        actual: 0,
        reason: "missing-file",
      });
      continue;
    }
    const actual = countOccurrences(content, patch.find);
    if (actual === expected) {
      patchesOk += 1;
    } else {
      drifts.push({
        kind: "patch",
        file: patch.file,
        find: patch.find,
        expected,
        actual,
        reason: "count-mismatch",
      });
    }
  }

  const checkLiterals = (
    kind: "protect" | "sentinel",
    entries: ReadonlyArray<BrandLiteral>,
  ): number => {
    let ok = 0;
    for (const entry of entries) {
      if (conflictedPaths?.has(entry.file)) {
        recordConflicted(entry.file, kind);
        continue;
      }
      const content = getBlob(entry.file);
      if (content === undefined) {
        drifts.push({ kind, file: entry.file, text: entry.text, reason: "missing-file" });
      } else if (content.includes(entry.text)) {
        ok += 1;
      } else {
        drifts.push({ kind, file: entry.file, text: entry.text, reason: "missing-text" });
      }
    }
    return ok;
  };

  const protectOk = checkLiterals("protect", manifest.protect);
  const sentinelsOk = checkLiterals("sentinel", manifest.sentinels);
  const conflictedFiles: ReadonlyArray<BrandAnchorConflictedFile> = [...conflictedByFile.entries()]
    .toSorted(([fileA], [fileB]) => fileA.localeCompare(fileB))
    .map(([file, entry]) => ({
      file,
      status: "conflicted",
      kinds: [...entry.kinds],
      anchorCount: entry.anchorCount,
    }));

  return {
    status: conflictedFiles.length > 0 ? "conflicted" : "checked",
    patchesTotal: manifest.patches.length,
    patchesOk,
    protectTotal: manifest.protect.length,
    protectOk,
    sentinelsTotal: manifest.sentinels.length,
    sentinelsOk,
    driftCount: drifts.length,
    drifts,
    conflictedCount,
    conflictedFiles,
  };
}

export function evaluateAttention(input: {
  readonly daysBehind: number;
  readonly conflicts: CategorizedConflicts;
  readonly risks: UpstreamScoutReport["risks"];
}): ScoutAttention {
  const reasons: Array<string> = [];
  if (input.risks.securityCommits.length > 0) {
    reasons.push(`${input.risks.securityCommits.length} security-labeled upstream commit(s)`);
  }
  if (input.risks.brandAnchors.status !== "skipped") {
    if (input.risks.brandAnchors.driftCount > 0) {
      reasons.push(`${input.risks.brandAnchors.driftCount} brand overlay anchor drift(s)`);
    }
    if (input.risks.brandAnchors.conflictedFiles.length > 0) {
      reasons.push(
        `${input.risks.brandAnchors.conflictedFiles.length} brand overlay target file(s) conflicted`,
      );
    }
  }
  if (input.risks.newUpstreamWorkflows.length > 0) {
    reasons.push(
      `${input.risks.newUpstreamWorkflows.length} new upstream workflow(s) requiring lockdown`,
    );
  }
  if (input.risks.newI18nLocales.length > 0) {
    reasons.push(`${input.risks.newI18nLocales.length} new upstream i18n locale file(s)`);
  }
  if (input.conflicts.production.total >= 25) {
    reasons.push(`${input.conflicts.production.total} production conflicts (>= 25)`);
  }
  if (input.risks.megaSweeps.length > 0) {
    reasons.push(`${input.risks.megaSweeps.length} upstream mega-sweep commit(s)`);
  }
  if (input.daysBehind >= 7) {
    reasons.push(`${input.daysBehind.toFixed(1)} days behind upstream (>= 7d)`);
  }
  return {
    level: reasons.length > 0 ? "attention" : "quiet",
    reasons,
  };
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runGitOrThrow(cwd: string, args: ReadonlyArray<string>): string {
  const result = runGit(cwd, args);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${result.exitCode}): ${detail}`);
  }
  return result.stdout;
}

function parseNumstatSingleFile(stdout: string): {
  readonly touched: boolean;
  readonly insertions: number;
  readonly deletions: number;
} {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return { touched: false, insertions: 0, deletions: 0 };
  const firstLine = trimmed.split(/\r?\n/u)[0] ?? "";
  const [ins = "0", del = "0"] = firstLine.split("\t");
  return {
    touched: true,
    insertions: ins === "-" ? 0 : Number.parseInt(ins, 10) || 0,
    deletions: del === "-" ? 0 : Number.parseInt(del, 10) || 0,
  };
}

function resolveCommitMeta(
  cwd: string,
  ref: string,
): { readonly sha: string; readonly date: string } {
  const out = runGitOrThrow(cwd, ["show", "-s", "--format=%H%x1f%cI", ref]).trim();
  const [sha = "", date = ""] = out.split("\u001f");
  if (sha.length === 0 || date.length === 0) {
    throw new Error(`Could not resolve commit metadata for ${ref}.`);
  }
  return { sha, date };
}

function computeDaysBehind(mergeBaseDate: string, upstreamDate: string): number {
  const deltaMs = Math.max(0, Date.parse(upstreamDate) - Date.parse(mergeBaseDate));
  return Math.round((deltaMs / 86_400_000) * 10) / 10;
}

function readBrandAnchorManifest(
  repoRoot: string,
  trunkRef: string,
): BrandAnchorManifestSlice | undefined {
  const shown = runGit(repoRoot, ["show", `${trunkRef}:brand/brand.json`]);
  if (shown.exitCode !== 0) return undefined;
  const raw = JSON.parse(shown.stdout) as Partial<BrandAnchorManifestSlice>;
  return {
    patches: raw.patches ?? [],
    protect: raw.protect ?? [],
    sentinels: raw.sentinels ?? [],
  };
}

function fetchConfiguredRemotes(cwd: string, refs: ReadonlyArray<string>): void {
  const configured = new Set(
    runGitOrThrow(cwd, ["remote"])
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
  const remotes: Array<string> = [];
  for (const ref of refs) {
    const slashIndex = ref.indexOf("/");
    if (slashIndex === -1) continue;
    const candidate = ref.slice(0, slashIndex);
    if (configured.has(candidate) && !remotes.includes(candidate)) {
      remotes.push(candidate);
    }
  }
  if (remotes.length === 0) {
    for (const fallback of ["origin", "fork"]) {
      if (configured.has(fallback)) remotes.push(fallback);
    }
  }
  if (remotes.length === 1) {
    runGitOrThrow(cwd, ["fetch", remotes[0]!]);
  } else if (remotes.length > 1) {
    runGitOrThrow(cwd, ["fetch", "--multiple", ...remotes]);
  }
}

export function runUpstreamScout(options: UpstreamScoutOptions): UpstreamScoutReport {
  const startedAtNs = process.hrtime.bigint();
  const { repoRoot, upstreamRef, trunkRef } = options;

  if (options.fetch) {
    fetchConfiguredRemotes(repoRoot, [upstreamRef, trunkRef]);
  }

  const trunkMeta = resolveCommitMeta(repoRoot, trunkRef);
  const upstreamMeta = resolveCommitMeta(repoRoot, upstreamRef);
  const mergeBaseSha = runGitOrThrow(repoRoot, ["merge-base", trunkRef, upstreamRef]).trim();
  const mergeBaseMeta = resolveCommitMeta(repoRoot, mergeBaseSha);

  const countOut = runGitOrThrow(repoRoot, [
    "rev-list",
    "--left-right",
    "--count",
    `${trunkRef}...${upstreamRef}`,
  ]).trim();
  const [aheadRaw = "0", behindRaw = "0"] = countOut.split(/\s+/u);
  const ahead = Number.parseInt(aheadRaw, 10);
  const behind = Number.parseInt(behindRaw, 10);
  const daysBehind = computeDaysBehind(mergeBaseMeta.date, upstreamMeta.date);

  const mergeTreeRun = runGit(repoRoot, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "-z",
    trunkRef,
    upstreamRef,
  ]);
  const mergeTree = parseMergeTreeOutput(mergeTreeRun.stdout, mergeTreeRun.exitCode);
  if (mergeTree.status === "error") {
    throw new Error(
      `${mergeTree.message}${mergeTreeRun.stderr.trim() ? ` ${mergeTreeRun.stderr.trim()}` : ""}`,
    );
  }

  const conflicts = categorizeConflicts(mergeTree.conflicts);
  const conflictPathSet = new Set(mergeTree.conflicts.map((entry) => entry.path));

  const workflowNameStatusZ = runGitOrThrow(repoRoot, [
    "diff",
    "--name-status",
    "-z",
    `${mergeBaseSha}..${upstreamRef}`,
    "--",
    ".github/workflows",
  ]);
  const newUpstreamWorkflows = parseArrivedUpstreamWorkflows(workflowNameStatusZ);

  const localeNameStatusZ = runGitOrThrow(repoRoot, [
    "diff",
    "--name-status",
    "-z",
    `${mergeBaseSha}..${upstreamRef}`,
    "--",
    "apps/web/src/i18n/translations",
    "apps/mobile/src/i18n/translations",
    "apps/desktop/src/i18n/translations",
  ]);
  const newI18nLocales = parseArrivedI18nLocales(localeNameStatusZ);

  const inspectFileDelta = (filePath: string): FileDeltaSummary => {
    const up = parseNumstatSingleFile(
      runGitOrThrow(repoRoot, [
        "diff",
        "--numstat",
        `${mergeBaseSha}..${upstreamRef}`,
        "--",
        filePath,
      ]),
    );
    const fork = parseNumstatSingleFile(
      runGitOrThrow(repoRoot, [
        "diff",
        "--numstat",
        `${mergeBaseSha}..${trunkRef}`,
        "--",
        filePath,
      ]),
    );
    return {
      path: filePath,
      touchedUpstream: up.touched,
      upstreamInsertions: up.insertions,
      upstreamDeletions: up.deletions,
      touchedFork: fork.touched,
      forkInsertions: fork.insertions,
      forkDeletions: fork.deletions,
      conflicted: conflictPathSet.has(filePath),
    };
  };

  const migrationsBase = inspectFileDelta(UPSTREAM_MIGRATIONS_PATH);
  const migrationsDiff = migrationsBase.touchedUpstream
    ? runGitOrThrow(repoRoot, [
        "diff",
        `${mergeBaseSha}..${upstreamRef}`,
        "--",
        UPSTREAM_MIGRATIONS_PATH,
      ])
    : "";
  const addedMigrations = parseAddedMigrations(migrationsDiff);

  const orchestrator = inspectFileDelta(UPSTREAM_ORCHESTRATOR_PATH);
  const securityDocTouched =
    runGitOrThrow(repoRoot, [
      "diff",
      "--name-only",
      `${mergeBaseSha}..${upstreamRef}`,
      "--",
      UPSTREAM_SECURITY_DOC_PATH,
    ]).trim().length > 0;

  const rawCommitLogOut = runGitOrThrow(repoRoot, [
    "log",
    "--no-merges",
    "--raw",
    "--format=COMMIT%x1f%H%x1f%cI%x1f%s",
    `${mergeBaseSha}..${upstreamRef}`,
  ]);
  const megaSweepThreshold = options.megaSweepMinFiles ?? DEFAULT_MEGA_SWEEP_MIN_FILES;
  const { commits, megaSweeps } = parseUpstreamCommitLogRaw(rawCommitLogOut, megaSweepThreshold);
  const securityCommits = commits.filter((commit) => isSecurityCommitSubject(commit.subject));

  // Check brand anchors against clean blobs in the merged tree; conflicted brand targets
  // cannot be verified until their merge conflicts are resolved.
  const brandManifest = readBrandAnchorManifest(repoRoot, trunkRef);
  const brandAnchors: BrandAnchorReport =
    brandManifest === undefined
      ? { status: "skipped", reason: `brand/brand.json not found in ${trunkRef}` }
      : evaluateBrandAnchors(
          brandManifest,
          (filePath) => {
            const shown = runGit(repoRoot, ["show", `${mergeTree.treeSha}:${filePath}`]);
            return shown.exitCode === 0 ? shown.stdout : undefined;
          },
          conflictPathSet,
        );

  const risks: UpstreamScoutReport["risks"] = {
    newUpstreamWorkflows,
    newI18nLocales,
    migrations: {
      ...migrationsBase,
      addedMigrations,
    },
    orchestrator,
    securityCommits,
    securityDocTouched,
    megaSweepThreshold,
    megaSweeps,
    brandAnchors,
  };

  const attention = evaluateAttention({ daysBehind, conflicts, risks });

  return {
    trunkRef,
    trunkSha: trunkMeta.sha,
    trunkDate: trunkMeta.date,
    upstreamRef,
    upstreamSha: upstreamMeta.sha,
    upstreamDate: upstreamMeta.date,
    mergeBaseSha,
    mergeBaseDate: mergeBaseMeta.date,
    behind,
    ahead,
    daysBehind,
    fetched: options.fetch,
    elapsedMs: Number((process.hrtime.bigint() - startedAtNs) / 1_000_000n),
    mergeTreeStatus: mergeTree.status,
    mergeTreeSha: mergeTree.treeSha,
    conflicts,
    risks,
    attention,
  };
}

export function formatScoutMarkdown(report: UpstreamScoutReport): string {
  const lines: Array<string> = [];
  const kindSummary = Object.entries(report.conflicts.byKind)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => `${count} ${kind}`)
    .join(", ");

  lines.push(`# Upstream Sync Scout (${report.attention.level.toUpperCase()})`);
  lines.push("");
  lines.push(
    `- **Trunk:** \`${report.trunkRef}\` @ \`${report.trunkSha.slice(0, 10)}\` (${report.trunkDate})`,
  );
  lines.push(
    `- **Upstream:** \`${report.upstreamRef}\` @ \`${report.upstreamSha.slice(0, 10)}\` (${report.upstreamDate})`,
  );
  lines.push(
    `- **Merge-base:** \`${report.mergeBaseSha.slice(0, 10)}\` (${report.mergeBaseDate}) — **${report.daysBehind.toFixed(1)}d behind**`,
  );
  lines.push(
    `- **Divergence:** **${report.behind}** behind / **${report.ahead}** ahead · scout ran in ${report.elapsedMs}ms`,
  );

  if (report.attention.reasons.length > 0) {
    lines.push(`- **Attention triggers:** ${report.attention.reasons.join("; ")}`);
  }

  lines.push("");
  lines.push("## Dry-Run Conflicts (`git merge-tree --write-tree`)");
  lines.push("");
  if (report.conflicts.total === 0) {
    lines.push("Clean merge (0 conflicts).");
  } else {
    lines.push(`- **Total:** ${report.conflicts.total} (${kindSummary})`);
    lines.push(`- **Upstream tests:** ${report.conflicts.upstreamTests.length}`);
    lines.push(`- **i18n catalogs:** ${report.conflicts.i18nCatalogs.length}`);
    lines.push(`- **Mechanical:** ${report.conflicts.mechanical.length}`);
    lines.push(`- **Production / docs:** ${report.conflicts.production.total}`);

    const areaLines = Object.entries(report.conflicts.production.byArea).map(
      ([area, items]) => `\`${area}\` (${items.length})`,
    );
    if (areaLines.length > 0) {
      lines.push(`  - By area: ${areaLines.join(", ")}`);
    }

    const nonContent = [
      ...Object.values(report.conflicts.production.byArea).flat(),
      ...report.conflicts.upstreamTests,
      ...report.conflicts.i18nCatalogs,
      ...report.conflicts.mechanical,
    ].filter((conflict) => conflict.kind !== "content");
    if (nonContent.length > 0) {
      lines.push(`- **Non-content conflicts (${nonContent.length}):**`);
      for (const conflict of nonContent) {
        lines.push(`  - \`${conflict.path}\` (${conflict.kind})`);
      }
    }
  }

  lines.push("");
  lines.push("## Upstream Delta Risks");
  lines.push("");
  lines.push(
    `- **New upstream workflows:** ${
      report.risks.newUpstreamWorkflows.length === 0
        ? "none"
        : report.risks.newUpstreamWorkflows.map((wf) => `\`${wf}\``).join(", ")
    }`,
  );
  lines.push(
    `- **New upstream i18n locales:** ${
      report.risks.newI18nLocales.length === 0
        ? "none"
        : report.risks.newI18nLocales.map((loc) => `\`${loc}\``).join(", ")
    }`,
  );

  const mig = report.risks.migrations;
  const migIds =
    mig.addedMigrations.length > 0
      ? ` (v${mig.addedMigrations[0]!.id}–v${mig.addedMigrations[mig.addedMigrations.length - 1]!.id}, ${mig.addedMigrations.length} added)`
      : "";
  lines.push(
    `- **Migrations.ts:** upstream ${mig.touchedUpstream ? `+${mig.upstreamInsertions}/-${mig.upstreamDeletions}${migIds}` : "untouched"}, fork ${mig.touchedFork ? `TOUCHED (+${mig.forkInsertions}/-${mig.forkDeletions})` : "untouched (invariant OK)"}`,
  );

  const orch = report.risks.orchestrator;
  lines.push(
    `- **Orchestrator.ts:** upstream ${orch.touchedUpstream ? `+${orch.upstreamInsertions}/-${orch.upstreamDeletions}` : "untouched"}, fork ${orch.touchedFork ? `+${orch.forkInsertions}/-${orch.forkDeletions}` : "untouched"}${orch.conflicted ? " (**CONFLICT**)" : ""}`,
  );

  lines.push(
    `- **Security/CVE commits:** ${report.risks.securityCommits.length}${report.risks.securityDocTouched ? " (`SECURITY.md` also modified upstream)" : ""}`,
  );
  for (const commit of report.risks.securityCommits.slice(0, 10)) {
    lines.push(`  - \`${commit.shortSha}\` ${commit.subject}`);
  }

  lines.push(
    `- **Mega-sweeps (>=${report.risks.megaSweepThreshold} files):** ${report.risks.megaSweeps.length}`,
  );
  for (const sweep of report.risks.megaSweeps.slice(0, 5)) {
    lines.push(`  - \`${sweep.shortSha}\` (${sweep.filesChanged} files) ${sweep.subject}`);
  }

  const brand = report.risks.brandAnchors;
  if (brand.status === "skipped") {
    lines.push(`- **Brand overlay anchors:** skipped (${brand.reason})`);
  } else {
    const conflictedNote =
      brand.conflictedCount > 0
        ? `, conflicted: ${brand.conflictedCount} across ${brand.conflictedFiles.length} file(s)`
        : "";
    lines.push(
      `- **Brand overlay anchors:** patches ${brand.patchesOk}/${brand.patchesTotal}, protect ${brand.protectOk}/${brand.protectTotal}, sentinels ${brand.sentinelsOk}/${brand.sentinelsTotal} (drift: ${brand.driftCount}${conflictedNote})`,
    );
    for (const entry of brand.conflictedFiles) {
      const countNote = entry.anchorCount > 1 ? `, ${entry.anchorCount} anchors` : "";
      lines.push(`  - [conflicted] \`${entry.file}\` (${entry.kinds.join(", ")}${countNote})`);
    }
    for (const drift of brand.drifts.slice(0, 10)) {
      lines.push(`  - [${drift.kind}] \`${drift.file}\` (${drift.reason})`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function parseArgs(argv: ReadonlyArray<string>): ParsedScoutArgs {
  let upstreamRef = DEFAULT_UPSTREAM_REF;
  let trunkRef = DEFAULT_TRUNK_REF;
  let fetch = false;
  let json = false;
  let repoRoot: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--fetch") {
      fetch = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--upstream" || arg === "--trunk" || arg === "--repo") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { kind: "error", message: `Missing value for ${arg}.` };
      }
      if (arg === "--upstream") upstreamRef = value;
      else if (arg === "--trunk") trunkRef = value;
      else repoRoot = value;
      index += 1;
    } else {
      return { kind: "error", message: `Unknown argument ${arg}.` };
    }
  }

  return {
    kind: "run",
    upstreamRef,
    trunkRef,
    fetch,
    json,
    ...(repoRoot !== undefined ? { repoRoot } : {}),
  };
}

function usage(): string {
  return "Usage: node scripts/projectHub/upstream-scout.ts [--upstream origin/main] [--trunk fork/main] [--fetch] [--json] [--repo <dir>]";
}

function resolveDefaultRepoRoot(): string {
  const result = runGit(process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (result.exitCode === 0 && result.stdout.trim().length > 0) {
    return result.stdout.trim();
  }
  return NodePath.resolve(import.meta.dirname, "../..");
}

export function main(argv: ReadonlyArray<string>): number {
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") {
    console.log(usage());
    return 0;
  }
  if (parsed.kind === "error") {
    console.error(`upstream-scout: ${parsed.message}`);
    console.error(usage());
    return 2;
  }

  const report = runUpstreamScout({
    repoRoot: parsed.repoRoot ?? resolveDefaultRepoRoot(),
    upstreamRef: parsed.upstreamRef,
    trunkRef: parsed.trunkRef,
    fetch: parsed.fetch,
  });

  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatScoutMarkdown(report));
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`upstream-scout: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
