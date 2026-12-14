#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- One-shot sync CLI; synchronous Node APIs keep it small and runnable directly via `node`.
//
// Pure, deterministic 3-way semantic JSON object merger for i18n translation catalogs
// (`apps/{web,mobile,desktop}/src/i18n/translations/*.json`).
//
// Preserves upstream (`theirs`) key order verbatim to avoid ~69k-line catalog reorder churn,
// appends fork-only keys in `ours` relative order, applies clean one-sided edits and deletions,
// and reports true same-key value or modify/delete collisions.
//
//   node scripts/projectHub/i18n-merge-3way.ts --base <file> --ours <file> --theirs <file> [--out <file>] [--check] [--prefer ours|theirs] [--json]
//   node scripts/projectHub/i18n-merge-3way.ts --resolve-git [--stage] [--check] [--prefer ours|theirs] [--repo <dir>] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };
export type CatalogObject = Readonly<Record<string, JsonValue>>;
export type PreferSide = "ours" | "theirs";

export type I18nCollision =
  | {
      readonly kind: "value-conflict";
      readonly key: string;
      readonly base: JsonValue | undefined;
      readonly ours: JsonValue;
      readonly theirs: JsonValue;
    }
  | {
      readonly kind: "modify-delete";
      readonly key: string;
      readonly modifiedSide: "ours" | "theirs";
      readonly deletedSide: "ours" | "theirs";
      readonly base: JsonValue;
      readonly modifiedValue: JsonValue;
    };

export interface MergeI18nCatalogOptions {
  readonly prefer?: PreferSide;
}

export interface MergeI18nCatalogStats {
  readonly totalKeys: number;
  readonly upstreamKeys: number;
  readonly forkOnlyKeys: number;
  readonly oursEditsApplied: number;
  readonly theirsEditsApplied: number;
  readonly deletedKeys: number;
  readonly collisionCount: number;
}

export interface MergeI18nCatalogResult {
  readonly merged: Record<string, JsonValue>;
  readonly collisions: ReadonlyArray<I18nCollision>;
  readonly stats: MergeI18nCatalogStats;
}

export type ResolveGitFileOutcome =
  | {
      readonly status: "clean";
      readonly path: string;
      readonly staged: boolean;
      readonly stats: MergeI18nCatalogStats;
    }
  | {
      readonly status: "resolved-with-prefer";
      readonly path: string;
      readonly prefer: PreferSide;
      readonly staged: boolean;
      readonly collisions: ReadonlyArray<I18nCollision>;
      readonly stats: MergeI18nCatalogStats;
    }
  | {
      readonly status: "collisions";
      readonly path: string;
      readonly collisions: ReadonlyArray<I18nCollision>;
      readonly stats: MergeI18nCatalogStats;
    }
  | {
      readonly status: "file-conflict";
      readonly path: string;
      readonly reason: string;
    };

export interface ResolveGitSummary {
  readonly repoRoot: string;
  readonly files: ReadonlyArray<ResolveGitFileOutcome>;
  readonly cleanCount: number;
  readonly resolvedWithPreferCount: number;
  readonly collisionFileCount: number;
  readonly fileConflictCount: number;
  readonly totalCollisions: number;
}

export type ParsedI18nMergeArgs =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "files";
      readonly base: string;
      readonly ours: string;
      readonly theirs: string;
      readonly out?: string;
      readonly check: boolean;
      readonly prefer?: PreferSide;
      readonly json: boolean;
    }
  | {
      readonly kind: "resolve-git";
      readonly repoRoot?: string;
      readonly stage: boolean;
      readonly check: boolean;
      readonly prefer?: PreferSide;
      readonly json: boolean;
    };

const I18N_CATALOG_PATTERN =
  /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/u;

export function isI18nCatalogPath(filePath: string): boolean {
  return I18N_CATALOG_PATTERN.test(filePath);
}

function isPlainJsonObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseI18nCatalog(text: string, label: string): CatalogObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}: invalid JSON (${detail}).`, { cause: error });
  }
  if (!isPlainJsonObject(parsed)) {
    throw new Error(`${label}: expected a top-level JSON object.`);
  }
  return parsed;
}

export type I18nFileFormatter = (filePaths: ReadonlyArray<string>, repoRoot?: string) => void;

const SCRIPT_REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

export function formatWrittenI18nFiles(filePaths: ReadonlyArray<string>, repoRoot?: string): void {
  if (filePaths.length === 0) return;
  const cwd =
    repoRoot !== undefined && NodeFS.existsSync(NodePath.join(repoRoot, "vite.config.ts"))
      ? repoRoot
      : SCRIPT_REPO_ROOT;
  const binName = NodePath.sep === "\\" ? "vp.cmd" : "vp";
  const bin =
    [cwd, SCRIPT_REPO_ROOT]
      .map((root) => NodePath.join(root, "node_modules", ".bin", binName))
      .find((candidate) => NodeFS.existsSync(candidate)) ?? binName;
  try {
    NodeChildProcess.execFileSync(
      bin,
      ["fmt", "--write", "--", ...filePaths.map((filePath) => NodePath.resolve(filePath))],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (error) {
    const stderr =
      error instanceof Error && "stderr" in error ? String(error.stderr ?? "").trim() : "";
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    throw new Error(`Failed to format merged i18n catalog(s) via ${bin} fmt: ${detail}`, {
      cause: error,
    });
  }
}

export function formatI18nCatalog(catalog: CatalogObject): string {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

export function deepJsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepJsonEqual(a[index]!, b[index]!)) return false;
    }
    return true;
  }
  const objA = a as Readonly<Record<string, JsonValue>>;
  const objB = b as Readonly<Record<string, JsonValue>>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !deepJsonEqual(objA[key]!, objB[key]!)) return false;
  }
  return true;
}

function setCatalogEntry(target: Record<string, JsonValue>, key: string, value: JsonValue): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * 3-way semantic JSON merge: keeps `theirs` key order, appends fork-only keys in `ours` order,
 * and records every value or modify/delete collision while using `options.prefer ?? "ours"` for preview.
 */
export function mergeI18nCatalogs(
  base: CatalogObject,
  ours: CatalogObject,
  theirs: CatalogObject,
  options: MergeI18nCatalogOptions = {},
): MergeI18nCatalogResult {
  const prefer: PreferSide = options.prefer ?? "ours";
  const merged: Record<string, JsonValue> = {};
  const collisions: Array<I18nCollision> = [];

  let upstreamKeys = 0;
  let forkOnlyKeys = 0;
  let oursEditsApplied = 0;
  let theirsEditsApplied = 0;
  let deletedKeys = 0;

  for (const key of Object.keys(theirs)) {
    const theirsVal = theirs[key]!;
    const hasBase = Object.hasOwn(base, key);
    const hasOurs = Object.hasOwn(ours, key);

    if (hasBase && hasOurs) {
      const baseVal = base[key]!;
      const oursVal = ours[key]!;
      const oursChanged = !deepJsonEqual(baseVal, oursVal);
      const theirsChanged = !deepJsonEqual(baseVal, theirsVal);

      if (!oursChanged && !theirsChanged) {
        setCatalogEntry(merged, key, theirsVal);
        upstreamKeys += 1;
      } else if (oursChanged && !theirsChanged) {
        setCatalogEntry(merged, key, oursVal);
        upstreamKeys += 1;
        oursEditsApplied += 1;
      } else if (!oursChanged && theirsChanged) {
        setCatalogEntry(merged, key, theirsVal);
        upstreamKeys += 1;
        theirsEditsApplied += 1;
      } else if (deepJsonEqual(oursVal, theirsVal)) {
        setCatalogEntry(merged, key, theirsVal);
        upstreamKeys += 1;
      } else {
        collisions.push({
          kind: "value-conflict",
          key,
          base: baseVal,
          ours: oursVal,
          theirs: theirsVal,
        });
        setCatalogEntry(merged, key, prefer === "theirs" ? theirsVal : oursVal);
        upstreamKeys += 1;
      }
      continue;
    }

    if (hasBase && !hasOurs) {
      const baseVal = base[key]!;
      const theirsChanged = !deepJsonEqual(baseVal, theirsVal);
      if (!theirsChanged) {
        deletedKeys += 1;
      } else {
        collisions.push({
          kind: "modify-delete",
          key,
          modifiedSide: "theirs",
          deletedSide: "ours",
          base: baseVal,
          modifiedValue: theirsVal,
        });
        if (prefer === "theirs") {
          setCatalogEntry(merged, key, theirsVal);
          upstreamKeys += 1;
        } else {
          deletedKeys += 1;
        }
      }
      continue;
    }

    if (!hasBase && hasOurs) {
      const oursVal = ours[key]!;
      if (deepJsonEqual(oursVal, theirsVal)) {
        setCatalogEntry(merged, key, theirsVal);
        upstreamKeys += 1;
      } else {
        collisions.push({
          kind: "value-conflict",
          key,
          base: undefined,
          ours: oursVal,
          theirs: theirsVal,
        });
        setCatalogEntry(merged, key, prefer === "theirs" ? theirsVal : oursVal);
        upstreamKeys += 1;
      }
      continue;
    }

    // New upstream-only key.
    setCatalogEntry(merged, key, theirsVal);
    upstreamKeys += 1;
    theirsEditsApplied += 1;
  }

  for (const key of Object.keys(ours)) {
    if (Object.hasOwn(theirs, key)) continue;
    const oursVal = ours[key]!;
    const hasBase = Object.hasOwn(base, key);

    if (!hasBase) {
      setCatalogEntry(merged, key, oursVal);
      forkOnlyKeys += 1;
      continue;
    }

    const baseVal = base[key]!;
    const oursChanged = !deepJsonEqual(baseVal, oursVal);
    if (!oursChanged) {
      deletedKeys += 1;
    } else {
      collisions.push({
        kind: "modify-delete",
        key,
        modifiedSide: "ours",
        deletedSide: "theirs",
        base: baseVal,
        modifiedValue: oursVal,
      });
      if (prefer === "theirs") {
        deletedKeys += 1;
      } else {
        setCatalogEntry(merged, key, oursVal);
      }
    }
  }

  for (const key of Object.keys(base)) {
    if (!Object.hasOwn(ours, key) && !Object.hasOwn(theirs, key)) {
      deletedKeys += 1;
    }
  }

  const totalKeys = Object.keys(merged).length;
  return {
    merged,
    collisions,
    stats: {
      totalKeys,
      upstreamKeys,
      forkOnlyKeys,
      oursEditsApplied,
      theirsEditsApplied,
      deletedKeys,
      collisionCount: collisions.length,
    },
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

function readGitStage(cwd: string, stage: 1 | 2 | 3, filePath: string): string | undefined {
  const result = runGit(cwd, ["show", `:${stage}:${filePath}`]);
  return result.exitCode === 0 ? result.stdout : undefined;
}

export function resolveGitUnmergedI18n(options: {
  readonly repoRoot: string;
  readonly stage: boolean;
  readonly check: boolean;
  readonly prefer?: PreferSide;
  readonly formatFiles?: I18nFileFormatter;
}): ResolveGitSummary {
  const diffResult = runGit(options.repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  if (diffResult.exitCode !== 0) {
    throw new Error(
      `git diff --diff-filter=U failed (exit ${diffResult.exitCode}): ${diffResult.stderr.trim()}`,
    );
  }

  const unmergedI18nPaths = diffResult.stdout
    .split("\0")
    .filter((entry) => entry.length > 0 && isI18nCatalogPath(entry))
    .toSorted();

  const files: Array<ResolveGitFileOutcome> = [];
  const writtenRelPaths: Array<string> = [];
  let cleanCount = 0;
  let resolvedWithPreferCount = 0;
  let collisionFileCount = 0;
  let fileConflictCount = 0;
  let totalCollisions = 0;

  for (const relPath of unmergedI18nPaths) {
    const baseText = readGitStage(options.repoRoot, 1, relPath);
    const oursText = readGitStage(options.repoRoot, 2, relPath);
    const theirsText = readGitStage(options.repoRoot, 3, relPath);

    if (oursText === undefined || theirsText === undefined) {
      const missingSide = oursText === undefined ? "ours (:2:)" : "theirs (:3:)";
      files.push({
        status: "file-conflict",
        path: relPath,
        reason: `Missing ${missingSide} stage (file-level modify/delete conflict).`,
      });
      fileConflictCount += 1;
      continue;
    }

    let baseCatalog: CatalogObject;
    let oursCatalog: CatalogObject;
    let theirsCatalog: CatalogObject;
    try {
      // Missing :1: happens on add/add conflicts (both sides added the same locale file).
      baseCatalog = baseText !== undefined ? parseI18nCatalog(baseText, `:1:${relPath}`) : {};
      oursCatalog = parseI18nCatalog(oursText, `:2:${relPath}`);
      theirsCatalog = parseI18nCatalog(theirsText, `:3:${relPath}`);
    } catch (error) {
      files.push({
        status: "file-conflict",
        path: relPath,
        reason: error instanceof Error ? error.message : String(error),
      });
      fileConflictCount += 1;
      continue;
    }

    const result = mergeI18nCatalogs(
      baseCatalog,
      oursCatalog,
      theirsCatalog,
      options.prefer !== undefined ? { prefer: options.prefer } : {},
    );
    totalCollisions += result.collisions.length;

    if (result.collisions.length > 0 && options.prefer === undefined) {
      files.push({
        status: "collisions",
        path: relPath,
        collisions: result.collisions,
        stats: result.stats,
      });
      collisionFileCount += 1;
      continue;
    }

    if (!options.check) {
      NodeFS.writeFileSync(
        NodePath.join(options.repoRoot, relPath),
        formatI18nCatalog(result.merged),
        "utf8",
      );
      writtenRelPaths.push(relPath);
    }

    const staged = !options.check && options.stage;
    if (result.collisions.length === 0) {
      files.push({ status: "clean", path: relPath, staged, stats: result.stats });
      cleanCount += 1;
    } else {
      files.push({
        status: "resolved-with-prefer",
        path: relPath,
        prefer: options.prefer!,
        staged,
        collisions: result.collisions,
        stats: result.stats,
      });
      resolvedWithPreferCount += 1;
    }
  }

  if (writtenRelPaths.length > 0) {
    const formatter = options.formatFiles ?? formatWrittenI18nFiles;
    formatter(
      writtenRelPaths.map((relPath) => NodePath.join(options.repoRoot, relPath)),
      options.repoRoot,
    );
    if (options.stage) {
      const addResult = runGit(options.repoRoot, ["add", "--", ...writtenRelPaths]);
      if (addResult.exitCode !== 0) {
        throw new Error(`git add failed: ${addResult.stderr.trim()}`);
      }
    }
  }

  return {
    repoRoot: options.repoRoot,
    files,
    cleanCount,
    resolvedWithPreferCount,
    collisionFileCount,
    fileConflictCount,
    totalCollisions,
  };
}

export function parseArgs(argv: ReadonlyArray<string>): ParsedI18nMergeArgs {
  let resolveGit = false;
  let stage = false;
  let check = false;
  let json = false;
  let base: string | undefined;
  let ours: string | undefined;
  let theirs: string | undefined;
  let out: string | undefined;
  let repoRoot: string | undefined;
  let prefer: PreferSide | undefined;

  const takeValue = (
    flag: string,
    index: number,
  ): { value: string; nextIndex: number } | string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("-")) {
      return `Missing value for ${flag}.`;
    }
    return { value, nextIndex: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--resolve-git") {
      resolveGit = true;
    } else if (arg === "--stage") {
      stage = true;
    } else if (arg === "--check") {
      check = true;
    } else if (arg === "--json") {
      json = true;
    } else if (
      arg === "--base" ||
      arg === "--ours" ||
      arg === "--theirs" ||
      arg === "--out" ||
      arg === "--write" ||
      arg === "--repo" ||
      arg === "--prefer"
    ) {
      const taken = takeValue(arg, index);
      if (typeof taken === "string") return { kind: "error", message: taken };
      index = taken.nextIndex;
      if (arg === "--base") base = taken.value;
      else if (arg === "--ours") ours = taken.value;
      else if (arg === "--theirs") theirs = taken.value;
      else if (arg === "--out" || arg === "--write") out = taken.value;
      else if (arg === "--repo") repoRoot = taken.value;
      else if (arg === "--prefer") {
        if (taken.value !== "ours" && taken.value !== "theirs") {
          return {
            kind: "error",
            message: `--prefer must be "ours" or "theirs", got ${taken.value}.`,
          };
        }
        prefer = taken.value;
      }
    } else {
      return { kind: "error", message: `Unknown argument ${arg}.` };
    }
  }

  if (resolveGit) {
    if (base !== undefined || ours !== undefined || theirs !== undefined || out !== undefined) {
      return {
        kind: "error",
        message: "--resolve-git cannot be combined with --base/--ours/--theirs/--out.",
      };
    }
    return {
      kind: "resolve-git",
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      stage,
      check,
      ...(prefer !== undefined ? { prefer } : {}),
      json,
    };
  }

  if (stage) {
    return { kind: "error", message: "--stage requires --resolve-git." };
  }
  if (base === undefined || ours === undefined || theirs === undefined) {
    return {
      kind: "error",
      message: "Expected either --resolve-git or all three of --base, --ours, and --theirs.",
    };
  }
  return {
    kind: "files",
    base,
    ours,
    theirs,
    ...(out !== undefined ? { out } : {}),
    check,
    ...(prefer !== undefined ? { prefer } : {}),
    json,
  };
}

function usage(): string {
  return [
    "Usage:",
    "  node scripts/projectHub/i18n-merge-3way.ts --base <file> --ours <file> --theirs <file> [--out <file>] [--check] [--prefer ours|theirs] [--json]",
    "  node scripts/projectHub/i18n-merge-3way.ts --resolve-git [--stage] [--check] [--prefer ours|theirs] [--repo <dir>] [--json]",
  ].join("\n");
}

function formatCollisionLine(collision: I18nCollision): string {
  if (collision.kind === "modify-delete") {
    return `  - [${collision.kind}] key ${JSON.stringify(collision.key)}: modified in ${collision.modifiedSide}, deleted in ${collision.deletedSide}`;
  }
  return `  - [${collision.kind}] key ${JSON.stringify(collision.key)}: ours=${JSON.stringify(collision.ours)} vs theirs=${JSON.stringify(collision.theirs)}`;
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
    console.error(`i18n-merge-3way: ${parsed.message}`);
    console.error(usage());
    return 2;
  }

  if (parsed.kind === "files") {
    const base = parseI18nCatalog(NodeFS.readFileSync(parsed.base, "utf8"), parsed.base);
    const ours = parseI18nCatalog(NodeFS.readFileSync(parsed.ours, "utf8"), parsed.ours);
    const theirs = parseI18nCatalog(NodeFS.readFileSync(parsed.theirs, "utf8"), parsed.theirs);
    const result = mergeI18nCatalogs(
      base,
      ours,
      theirs,
      parsed.prefer !== undefined ? { prefer: parsed.prefer } : {},
    );
    const blocked = result.collisions.length > 0 && parsed.prefer === undefined;

    if (!blocked && !parsed.check) {
      const formatted = formatI18nCatalog(result.merged);
      if (parsed.out !== undefined) {
        NodeFS.writeFileSync(parsed.out, formatted, "utf8");
        formatWrittenI18nFiles([parsed.out]);
      } else if (!parsed.json) {
        process.stdout.write(formatted);
      }
    }

    if (parsed.json) {
      console.log(
        JSON.stringify(
          {
            ok: !blocked,
            ...(parsed.out !== undefined && !blocked && !parsed.check ? { out: parsed.out } : {}),
            ...(parsed.prefer !== undefined ? { prefer: parsed.prefer } : {}),
            stats: result.stats,
            collisions: result.collisions,
          },
          null,
          2,
        ),
      );
    } else if (blocked) {
      console.error(
        `i18n-merge-3way: ${result.collisions.length} collision(s) detected (pass --prefer ours|theirs to resolve automatically):`,
      );
      for (const collision of result.collisions) {
        console.error(formatCollisionLine(collision));
      }
    } else if (parsed.check || parsed.out !== undefined) {
      const note =
        result.collisions.length > 0
          ? ` (${result.collisions.length} collision(s) resolved with --prefer ${parsed.prefer})`
          : "";
      console.log(
        `Merged ${result.stats.totalKeys} keys (${result.stats.forkOnlyKeys} fork-only, ${result.stats.oursEditsApplied} ours edits, ${result.stats.theirsEditsApplied} theirs edits, ${result.stats.deletedKeys} deleted)${note}.`,
      );
    }

    return blocked ? 1 : 0;
  }

  const repoRoot = parsed.repoRoot ?? resolveDefaultRepoRoot();
  const summary = resolveGitUnmergedI18n({
    repoRoot,
    stage: parsed.stage,
    check: parsed.check,
    ...(parsed.prefer !== undefined ? { prefer: parsed.prefer } : {}),
  });
  const ok = summary.collisionFileCount === 0 && summary.fileConflictCount === 0;

  if (parsed.json) {
    console.log(JSON.stringify({ ok, ...summary }, null, 2));
    return ok ? 0 : 1;
  }

  if (summary.files.length === 0) {
    console.log("No unmerged i18n catalog files found.");
    return 0;
  }

  for (const file of summary.files) {
    if (file.status === "clean") {
      const stageNote = file.staged ? " [staged]" : parsed.check ? " [check]" : "";
      console.log(
        `CLEAN  ${file.path} (${file.stats.totalKeys} keys, +${file.stats.forkOnlyKeys} fork-only)${stageNote}`,
      );
    } else if (file.status === "resolved-with-prefer") {
      const stageNote = file.staged ? " [staged]" : parsed.check ? " [check]" : "";
      console.log(
        `PREFER ${file.path} (${file.collisions.length} collision(s) -> ${file.prefer})${stageNote}`,
      );
    } else if (file.status === "collisions") {
      console.error(
        `COLLISION ${file.path} (${file.collisions.length} collision(s), left unstaged):`,
      );
      for (const collision of file.collisions) {
        console.error(formatCollisionLine(collision));
      }
    } else {
      console.error(`CONFLICT ${file.path}: ${file.reason}`);
    }
  }

  console.log(
    `Summary: ${summary.cleanCount} clean, ${summary.resolvedWithPreferCount} resolved-with-prefer, ${summary.collisionFileCount} with collisions, ${summary.fileConflictCount} file-level conflicts.`,
  );
  return ok ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`i18n-merge-3way: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
