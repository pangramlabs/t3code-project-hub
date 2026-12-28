import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import type {
  ProjectDreamCodeDriftFinding,
  ProjectMemoryFile,
} from "@t3tools/contracts/projectHub";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

const MAX_CHECKED_CITATIONS = 100;
const MAX_GIT_HISTORY_ROOT_CHECKS = 100;
const MAX_GIT_HISTORY_FALLBACK_CHECKS = 25;
const MAX_DRIFT_FINDINGS = 20;
const MAX_CANDIDATE_PATH_LENGTH = 260;
const GIT_COMMAND_TIMEOUT = Duration.seconds(5);
const MAX_GIT_OUTPUT_BYTES = 256 * 1024;

const KNOWN_REPO_ROOT_DIRS: ReadonlySet<string> = new Set([
  ".agents",
  ".github",
  "apps",
  "backend",
  "client",
  "cmd",
  "config",
  "desktop",
  "docs",
  "evals",
  "frontend",
  "internal",
  "lib",
  "mobile",
  "packages",
  "pkg",
  "scripts",
  "server",
  "services",
  "src",
  "test",
  "tests",
  "web",
]);

const KNOWN_REPO_ROOT_FILES: ReadonlySet<string> = new Set([
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".nvmrc",
  ".oxlintrc.json",
  "agents.md",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "cargo.toml",
  "changelog.md",
  "claude.md",
  "code_of_conduct.md",
  "composer.json",
  "contributing.md",
  "docker-compose.yaml",
  "docker-compose.yml",
  "dockerfile",
  "gemfile",
  "go.mod",
  "go.sum",
  "license",
  "license.md",
  "license.txt",
  "makefile",
  "nx.json",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "pyproject.toml",
  "readme.md",
  "requirements.txt",
  "security.md",
  "trademark.md",
  "tsconfig.base.json",
  "tsconfig.json",
  "turbo.json",
  "vite.config.ts",
  "vitest.config.ts",
  "yarn.lock",
]);

const MEMORY_INTERNAL_ROOTS: ReadonlySet<string> = new Set(["decisions", "episodic", "topics"]);
const MEMORY_INTERNAL_FILES: ReadonlySet<string> = new Set([
  "decisions.md",
  "instructions.md",
  "memory.md",
]);
const RECOGNIZED_ROOT_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "astro",
  "bash",
  "bat",
  "c",
  "cc",
  "cfg",
  "cjs",
  "clj",
  "cljs",
  "cmake",
  "cmd",
  "conf",
  "cpp",
  "cs",
  "css",
  "cts",
  "cxx",
  "dart",
  "env",
  "erl",
  "ex",
  "exs",
  "fish",
  "fs",
  "go",
  "gql",
  "gradle",
  "graphql",
  "h",
  "hcl",
  "hh",
  "hpp",
  "hrl",
  "hs",
  "htm",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "json5",
  "jsonc",
  "jsx",
  "kt",
  "kts",
  "less",
  "lock",
  "lua",
  "m",
  "md",
  "mdx",
  "mjs",
  "mk",
  "ml",
  "mli",
  "mm",
  "mts",
  "nim",
  "nix",
  "php",
  "pl",
  "plist",
  "pm",
  "podspec",
  "prisma",
  "properties",
  "proto",
  "ps1",
  "py",
  "r",
  "rb",
  "rs",
  "sass",
  "scala",
  "scss",
  "sh",
  "sql",
  "svelte",
  "swift",
  "tf",
  "tfvars",
  "toml",
  "ts",
  "tsx",
  "txt",
  "vue",
  "xml",
  "yaml",
  "yml",
  "zig",
  "zsh",
]);
const PLACEHOLDER_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  "example",
  "foo",
  "my-app",
  "my-project",
  "path",
  "repo",
  "your-app",
  "your-project",
  "your-repo",
]);

const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|[^\s]*)/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;
const DISALLOWED_CHARS_PATTERN = /[\s\\*?[\]{}<>$%\0"'`]/;
const CLEAN_SEGMENT_PATTERN = /^[a-zA-Z0-9._@+-]+$/;
const FILE_EXTENSION_PATTERN = /\/[^/]+\.[a-zA-Z][a-zA-Z0-9_-]{0,9}$/;
const SINGLE_SEGMENT_FILE_EXTENSION_PATTERN = /^[^/]+\.[a-zA-Z][a-zA-Z0-9_-]{0,9}$/;
const LINE_SUFFIX_PATTERN = /(?::\d+(?::\d+)?|#[^\s]*)$/;
const INLINE_CODE_SPAN_PATTERN = /`([^`\r\n]+)`/g;
const MARKDOWN_LINK_PATTERN = /\]\(([^)\r\n]+)\)/g;

type ExtractedCitationKind =
  | "multi_segment"
  | "known_root_file"
  | "explicit_dot_slash_root"
  | "bare_root_file"
  | "bare_root_untyped";

const BARE_ROOT_UNTYPED_PATTERN = /^[A-Za-z._][A-Za-z0-9._+-]{1,}$/;

interface ExtractedCitation {
  readonly path: string;
  readonly kind: ExtractedCitationKind;
}

const hasRecognizedRootFileExtension = (fileName: string): boolean => {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot >= fileName.length - 1) return false;
  return RECOGNIZED_ROOT_FILE_EXTENSIONS.has(fileName.slice(lastDot + 1).toLowerCase());
};

export type WorkspacePathCheckResult =
  | { readonly status: "exists" }
  | { readonly status: "missing" }
  | { readonly status: "escaped" }
  | { readonly status: "invalid" }
  | { readonly status: "root_unavailable" };

const isCodeDriftTargetMemoryPath = (relPath: string): boolean => {
  const lower = relPath.trim().replace(/\\/g, "/").toLowerCase();
  return (
    lower === "memory.md" ||
    lower === "decisions.md" ||
    (lower.startsWith("decisions/") && lower.endsWith(".md")) ||
    (lower.startsWith("topics/") && lower.endsWith(".md"))
  );
};

const isWithinRoot = (candidate: string, canonicalRoot: string, sep: string): boolean =>
  candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}${sep}`);

function citationRepository(path: string, names?: ReadonlySet<string>) {
  const slash = path.indexOf("/");
  if (!names || slash <= 0) return null;
  const name = path.slice(0, slash);
  return name !== "." && name !== ".." && names.has(name) ? name : null;
}

const normalizeCandidateCitation = (
  raw: string,
  repositories?: ReadonlySet<string>,
): ExtractedCitation | null => {
  let candidate = raw.trim();
  if (candidate.length === 0 || candidate.length > MAX_CANDIDATE_PATH_LENGTH) {
    return null;
  }
  if (candidate.startsWith("<") && candidate.endsWith(">")) {
    candidate = candidate.slice(1, -1).trim();
  }
  candidate = candidate.replace(/[.,;:!?)]+$/, "");
  candidate = candidate.replace(LINE_SUFFIX_PATTERN, "");
  candidate = candidate.replace(/\/+$/, "");
  const hadDotSlashPrefix = candidate.startsWith("./");
  if (hadDotSlashPrefix) {
    candidate = candidate.slice(2);
  }
  const repository = citationRepository(candidate, repositories);
  if (repository !== null) candidate = candidate.slice(repository.length + 1);

  if (
    candidate.length === 0 ||
    candidate.length > MAX_CANDIDATE_PATH_LENGTH ||
    candidate.startsWith("/") ||
    candidate.startsWith("~") ||
    candidate.startsWith("#") ||
    candidate.includes("...") ||
    URL_SCHEME_PATTERN.test(candidate) ||
    WINDOWS_DRIVE_PATTERN.test(candidate) ||
    DISALLOWED_CHARS_PATTERN.test(candidate)
  ) {
    return null;
  }

  const segments = candidate.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      !CLEAN_SEGMENT_PATTERN.test(segment)
    ) {
      return null;
    }
  }

  if (repository !== null) return { path: `${repository}/${candidate}`, kind: "multi_segment" };
  const firstLower = segments[0]!.toLowerCase();
  if (segments.length === 1) {
    if (
      MEMORY_INTERNAL_FILES.has(firstLower) ||
      PLACEHOLDER_FIRST_SEGMENTS.has(firstLower) ||
      firstLower.startsWith("@")
    ) {
      return null;
    }
    if (hadDotSlashPrefix) {
      return { path: segments[0]!, kind: "explicit_dot_slash_root" };
    }
    if (KNOWN_REPO_ROOT_FILES.has(firstLower)) {
      return { path: segments[0]!, kind: "known_root_file" };
    }
    if (
      SINGLE_SEGMENT_FILE_EXTENSION_PATTERN.test(segments[0]!) &&
      !/^\d/.test(firstLower) &&
      hasRecognizedRootFileExtension(segments[0]!)
    ) {
      return { path: segments[0]!, kind: "bare_root_file" };
    }
    if (BARE_ROOT_UNTYPED_PATTERN.test(segments[0]!) && !/^\d/.test(firstLower)) {
      return { path: segments[0]!, kind: "bare_root_untyped" };
    }
    return null;
  }

  if (
    MEMORY_INTERNAL_ROOTS.has(firstLower) ||
    PLACEHOLDER_FIRST_SEGMENTS.has(firstLower) ||
    firstLower.startsWith("@") ||
    (firstLower.includes(".") && !firstLower.startsWith("."))
  ) {
    return null;
  }
  if (firstLower === "path" && segments[1]?.toLowerCase() === "to") {
    return null;
  }

  const normalized = segments.join("/");
  if (KNOWN_REPO_ROOT_DIRS.has(firstLower)) {
    return { path: normalized, kind: "multi_segment" };
  }
  if (FILE_EXTENSION_PATTERN.test(normalized) && !/^\d/.test(firstLower)) {
    return { path: normalized, kind: "multi_segment" };
  }
  return null;
};

const citationKindPriority = (kind: ExtractedCitationKind): number => {
  switch (kind) {
    case "explicit_dot_slash_root":
      return 4;
    case "known_root_file":
    case "multi_segment":
      return 3;
    case "bare_root_file":
      return 2;
    case "bare_root_untyped":
      return 1;
  }
};

const extractWorkspacePathCitationEntries = (
  markdown: string,
  repositories?: ReadonlySet<string>,
): ReadonlyArray<ExtractedCitation> => {
  if (markdown.trim().length === 0) return [];
  const lines = markdown.split(/\r?\n/);
  const found = new Map<string, ExtractedCitationKind>();
  const record = (citation: ExtractedCitation) => {
    const existing = found.get(citation.path);
    if (
      existing === undefined ||
      citationKindPriority(citation.kind) > citationKindPriority(existing)
    ) {
      found.set(citation.path, citation.kind);
    }
  };
  let inFence = false;
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  for (const line of lines) {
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

    for (const match of line.matchAll(INLINE_CODE_SPAN_PATTERN)) {
      const normalized = normalizeCandidateCitation(match[1] ?? "", repositories);
      if (normalized !== null) {
        record(normalized);
      }
    }

    for (const match of line.matchAll(MARKDOWN_LINK_PATTERN)) {
      const rawTarget = (match[1] ?? "").trim();
      const targetWithoutTitle = rawTarget.split(/\s+/)[0] ?? "";
      const normalized = normalizeCandidateCitation(targetWithoutTitle, repositories);
      if (normalized !== null) {
        record(normalized);
      }
    }
  }

  return Array.from(found.entries())
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, kind]) => ({ path, kind }));
};

export const extractWorkspacePathCitations = (markdown: string): ReadonlyArray<string> =>
  extractWorkspacePathCitationEntries(markdown)
    .filter((entry) => entry.kind !== "bare_root_untyped")
    .map((entry) => entry.path);

const validateRelativeSegments = (relPath: string): ReadonlyArray<string> | null => {
  const trimmed = relPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return null;
    }
  }
  return segments;
};

const verifyRelativeSegmentsInCanonicalRoot = Effect.fn(
  "ProjectDreamCodeDrift.verifyRelativeSegmentsInCanonicalRoot",
)(function* (canonicalRoot: string, relPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const segments = validateRelativeSegments(relPath);
  if (segments === null) {
    return { status: "invalid" } satisfies WorkspacePathCheckResult;
  }

  const candidateFull = path.resolve(canonicalRoot, ...segments);
  if (!isWithinRoot(candidateFull, canonicalRoot, path.sep)) {
    return { status: "escaped" } satisfies WorkspacePathCheckResult;
  }

  // Walk prefix-by-prefix with lstat so an intermediate symlink pointing outside the workspace
  // is caught before the OS ever traverses into external directories.
  let currentPath = canonicalRoot;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    if (!isWithinRoot(currentPath, canonicalRoot, path.sep)) {
      return { status: "escaped" } satisfies WorkspacePathCheckResult;
    }
    const infoOpt = yield* fs.lstat(currentPath).pipe(Effect.orElseSucceed(() => null));
    if (infoOpt === null) {
      return { status: "missing" } satisfies WorkspacePathCheckResult;
    }
    if (infoOpt.type === "SymbolicLink") {
      const resolvedOpt = yield* fs.realPath(currentPath).pipe(Effect.orElseSucceed(() => null));
      if (resolvedOpt === null) {
        const linkTargetOpt = yield* fs
          .readLink(currentPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (linkTargetOpt !== null) {
          const resolvedLink = path.resolve(path.dirname(currentPath), linkTargetOpt);
          if (!isWithinRoot(resolvedLink, canonicalRoot, path.sep)) {
            return { status: "escaped" } satisfies WorkspacePathCheckResult;
          }
        }
        return { status: "missing" } satisfies WorkspacePathCheckResult;
      }
      if (!isWithinRoot(resolvedOpt, canonicalRoot, path.sep)) {
        return { status: "escaped" } satisfies WorkspacePathCheckResult;
      }
    }
  }

  const finalReal = yield* fs.realPath(candidateFull).pipe(Effect.orElseSucceed(() => null));
  if (finalReal === null) {
    return { status: "missing" } satisfies WorkspacePathCheckResult;
  }
  if (!isWithinRoot(finalReal, canonicalRoot, path.sep)) {
    return { status: "escaped" } satisfies WorkspacePathCheckResult;
  }
  return { status: "exists" } satisfies WorkspacePathCheckResult;
});

export const verifyWorkspaceRelativePath = Effect.fn(
  "ProjectDreamCodeDrift.verifyWorkspaceRelativePath",
)(function* (workspaceRoot: string, relPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const segments = validateRelativeSegments(relPath);
  if (segments === null) {
    return { status: "invalid" } satisfies WorkspacePathCheckResult;
  }
  const canonicalRoot = yield* fs.realPath(workspaceRoot).pipe(Effect.orElseSucceed(() => null));
  if (canonicalRoot === null) {
    return { status: "root_unavailable" } satisfies WorkspacePathCheckResult;
  }
  return yield* verifyRelativeSegmentsInCanonicalRoot(canonicalRoot, relPath);
});

const runGitReadOnly = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  canonicalRoot: string,
  args: ReadonlyArray<string>,
  stdin?: string,
): Effect.Effect<{ readonly exitCode: number; readonly stdout: string } | null> =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("git", ["--no-optional-locks", "-C", canonicalRoot, ...args], {
          shell: false,
          stdin: stdin === undefined ? "ignore" : "pipe",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: Duration.seconds(2),
        }),
      );
      const writeStdin =
        stdin === undefined
          ? Effect.void
          : Stream.run(Stream.encodeText(Stream.make(stdin)), child.stdin);
      const readStdout = Effect.gen(function* () {
        let totalBytes = 0;
        let overflowed = false;
        const decoder = new TextDecoder("utf-8");
        let text = "";
        yield* Stream.runForEach(child.stdout, (chunk) =>
          Effect.sync(() => {
            if (overflowed) return;
            if (totalBytes + chunk.byteLength > MAX_GIT_OUTPUT_BYTES) {
              overflowed = true;
              return;
            }
            totalBytes += chunk.byteLength;
            text += decoder.decode(chunk, { stream: true });
          }),
        );
        if (overflowed) return null;
        return text + decoder.decode();
      });
      const [stdout] = yield* Effect.all([readStdout, writeStdin], { concurrency: "unbounded" });
      const exitCode = yield* child.exitCode;
      if (stdout === null) return null;
      return { exitCode: Number(exitCode), stdout };
    }),
  ).pipe(
    Effect.timeoutOption(GIT_COMMAND_TIMEOUT),
    Effect.map((opt) => Option.getOrNull(opt)),
    Effect.orElseSucceed(() => null),
    Effect.catchDefect(() => Effect.succeed(null)),
  );

type GitHeadContext =
  | {
      readonly kind: "git_head";
      readonly prefix: string;
      readonly topLevelEntries: ReadonlySet<string>;
    }
  | { readonly kind: "git_no_head" }
  | { readonly kind: "not_git" };

const resolveGitHeadContext = Effect.fn("ProjectDreamCodeDrift.resolveGitHeadContext")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  canonicalRoot: string,
) {
  const inside = yield* runGitReadOnly(spawner, canonicalRoot, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (inside === null || inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return { kind: "not_git" } satisfies GitHeadContext;
  }

  const headCheck = yield* runGitReadOnly(spawner, canonicalRoot, [
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  if (headCheck === null || headCheck.exitCode !== 0) {
    return { kind: "git_no_head" } satisfies GitHeadContext;
  }

  const prefixResult = yield* runGitReadOnly(spawner, canonicalRoot, [
    "rev-parse",
    "--show-prefix",
  ]);
  const prefix =
    prefixResult !== null && prefixResult.exitCode === 0 ? prefixResult.stdout.trim() : "";
  const treeSpec = prefix.length > 0 ? `HEAD:${prefix.replace(/\/+$/, "")}` : "HEAD";
  const topLevelResult = yield* runGitReadOnly(spawner, canonicalRoot, [
    "ls-tree",
    "-z",
    "--name-only",
    treeSpec,
  ]);
  const topLevelEntries = new Set<string>();
  if (topLevelResult !== null && topLevelResult.exitCode === 0) {
    for (const entry of topLevelResult.stdout.split("\0")) {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        topLevelEntries.add(trimmed);
      }
    }
  }
  return {
    kind: "git_head",
    prefix,
    topLevelEntries,
  } satisfies GitHeadContext;
});

const checkGitHeadPaths = Effect.fn("ProjectDreamCodeDrift.checkGitHeadPaths")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  canonicalRoot: string,
  prefix: string,
  citedPaths: ReadonlyArray<string>,
) {
  if (citedPaths.length === 0) {
    return new Set<string>() as ReadonlySet<string> | null;
  }
  const stdin = `${citedPaths.map((citedPath) => `HEAD:${prefix}${citedPath}`).join("\n")}\n`;
  const result = yield* runGitReadOnly(
    spawner,
    canonicalRoot,
    ["cat-file", "--batch-check=%(objecttype)"],
    stdin,
  );
  if (result === null || result.exitCode !== 0) {
    return null as ReadonlySet<string> | null;
  }
  const lines = result.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length !== citedPaths.length) {
    return null as ReadonlySet<string> | null;
  }
  const missing = new Set<string>();
  for (let idx = 0; idx < citedPaths.length; idx += 1) {
    const objectType = lines[idx]?.trim() ?? "";
    if (objectType !== "blob" && objectType !== "tree" && objectType !== "commit") {
      missing.add(citedPaths[idx]!);
    }
  }
  return missing as ReadonlySet<string> | null;
});

const wasCommittedInGitHistory = Effect.fn("ProjectDreamCodeDrift.wasCommittedInGitHistory")(
  function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    canonicalRoot: string,
    citedPath: string,
  ) {
    const result = yield* runGitReadOnly(spawner, canonicalRoot, [
      "log",
      "-n",
      "1",
      "--format=%H",
      "--",
      `:(literal)${citedPath}`,
    ]);
    return result !== null && result.exitCode === 0 && result.stdout.trim().length > 0;
  },
);

const findPreviouslyCommittedPathsInGitHistory = Effect.fn(
  "ProjectDreamCodeDrift.findPreviouslyCommittedPathsInGitHistory",
)(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  canonicalRoot: string,
  prefix: string,
  citedPaths: ReadonlyArray<string>,
) {
  const committed = new Set<string>();
  if (citedPaths.length === 0) {
    return committed as ReadonlySet<string>;
  }
  const pathspecs = citedPaths.map((citedPath) => `:(literal)${citedPath}`);
  const batchResult = yield* runGitReadOnly(spawner, canonicalRoot, [
    "log",
    "--no-renames",
    "--diff-merges=first-parent",
    "--diff-filter=A",
    "--format=",
    "--name-only",
    "-z",
    "--",
    ...pathspecs,
  ]);
  if (batchResult !== null && batchResult.exitCode === 0) {
    const candidateSet = new Set(citedPaths);
    for (const rawEntry of batchResult.stdout.split("\0")) {
      const entry = rawEntry.trim();
      if (entry.length === 0) continue;
      const relative =
        prefix.length > 0 && entry.startsWith(prefix) ? entry.slice(prefix.length) : entry;
      if (candidateSet.has(relative)) {
        committed.add(relative);
      }
    }
    return committed as ReadonlySet<string>;
  }
  for (const citedPath of citedPaths.slice(0, MAX_GIT_HISTORY_FALLBACK_CHECKS)) {
    const existed = yield* wasCommittedInGitHistory(spawner, canonicalRoot, citedPath);
    if (existed) {
      committed.add(citedPath);
    }
  }
  return committed as ReadonlySet<string>;
});

export const detectProjectMemoryCodeDrift = Effect.fn(
  "ProjectDreamCodeDrift.detectProjectMemoryCodeDrift",
)(function* (input: {
  readonly workspaceRoot: string;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly memoryFiles: ReadonlyArray<Pick<ProjectMemoryFile, "relPath" | "content">>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const path = yield* Path.Path;
  const folders = [
    { name: path.basename(input.workspaceRoot.trim()), path: input.workspaceRoot.trim() },
    ...(input.trackedFolders ?? []),
  ];
  const repositories =
    folders.length > 1 ? new Set(folders.map((folder) => folder.name)) : undefined;
  const files = input.memoryFiles
    .filter((file) => isCodeDriftTargetMemoryPath(file.relPath))
    .map((file) => ({
      relPath: file.relPath,
      citations: extractWorkspacePathCitationEntries(file.content, repositories),
    }));
  if (!files.some((file) => file.citations.length > 0))
    return [] as ReadonlyArray<ProjectDreamCodeDriftFinding>;

  const roots = yield* Effect.forEach(
    folders,
    (folder) =>
      Effect.gen(function* () {
        if (!folder.path) return null;
        const stat = yield* fs.stat(folder.path).pipe(Effect.orElseSucceed(() => null));
        if (stat?.type !== "Directory") return null;
        const canonicalRoot = yield* fs
          .realPath(folder.path)
          .pipe(Effect.orElseSucceed(() => null));
        if (canonicalRoot === null) return null;
        const git: GitHeadContext = Option.isSome(spawnerOpt)
          ? yield* resolveGitHeadContext(spawnerOpt.value, canonicalRoot)
          : { kind: "not_git" };
        if (git.kind === "git_no_head") return null;
        const entries =
          git.kind === "git_head"
            ? git.topLevelEntries
            : yield* fs.readDirectory(canonicalRoot).pipe(Effect.orElseSucceed(() => []));
        return { canonicalRoot, git, entries };
      }),
    { concurrency: 4 },
  );
  const topLevelEntries = new Set<string>();
  for (const root of roots) {
    if (root) for (const entry of root.entries) topLevelEntries.add(entry);
  }
  const hasGit = roots.some((root) => root?.git.kind === "git_head");
  const topLevelEntriesLower = new Set(Array.from(topLevelEntries, (entry) => entry.toLowerCase()));
  const memoryPathsByCitation = new Map<string, Set<string>>();
  const bareRootHistoryCandidates = new Map<
    string,
    { kind: "bare_root_file" | "bare_root_untyped"; sources: Set<string> }
  >();
  const recordUnconditionalCitation = (citedPath: string, memoryRelPath: string) => {
    const priorHistoryEntry = bareRootHistoryCandidates.get(citedPath);
    if (priorHistoryEntry !== undefined) {
      bareRootHistoryCandidates.delete(citedPath);
    }
    let sources = memoryPathsByCitation.get(citedPath);
    if (sources === undefined) {
      if (memoryPathsByCitation.size >= MAX_CHECKED_CITATIONS) {
        return;
      }
      sources = new Set<string>();
      memoryPathsByCitation.set(citedPath, sources);
    }
    if (priorHistoryEntry !== undefined) {
      for (const relPath of priorHistoryEntry.sources) {
        sources.add(relPath);
      }
    }
    sources.add(memoryRelPath);
  };

  for (const file of files) {
    for (const citation of file.citations) {
      const citedPath = citation.path;
      const firstSegment = citedPath.split("/")[0]?.toLowerCase() ?? "";
      if (citation.kind === "multi_segment") {
        if (
          citationRepository(citedPath, repositories) === null &&
          !KNOWN_REPO_ROOT_DIRS.has(firstSegment) &&
          !topLevelEntriesLower.has(firstSegment)
        ) {
          continue;
        }
        recordUnconditionalCitation(citedPath, file.relPath);
        continue;
      }
      if (
        citation.kind === "explicit_dot_slash_root" ||
        citation.kind === "known_root_file" ||
        // Exact case: a prose `status` next to a tracked `Status` needs its own Git evidence.
        topLevelEntries.has(citedPath) ||
        memoryPathsByCitation.has(citedPath)
      ) {
        recordUnconditionalCitation(citedPath, file.relPath);
        continue;
      }
      if (hasGit) {
        const existingHistory = bareRootHistoryCandidates.get(citedPath);
        if (existingHistory !== undefined) {
          if (citation.kind === "bare_root_file") {
            existingHistory.kind = "bare_root_file";
          }
          existingHistory.sources.add(file.relPath);
          continue;
        }
        bareRootHistoryCandidates.set(citedPath, {
          kind: citation.kind,
          sources: new Set([file.relPath]),
        });
      }
    }
  }

  const findings: Array<ProjectDreamCodeDriftFinding> = [];
  const sortedCitations = Array.from(memoryPathsByCitation.keys()).toSorted();
  const sortedHistoryCandidates = Array.from(bareRootHistoryCandidates.entries())
    .toSorted(([pathA, entryA], [pathB, entryB]) => {
      const priorityDiff = citationKindPriority(entryB.kind) - citationKindPriority(entryA.kind);
      if (priorityDiff !== 0) return priorityDiff;
      return pathA < pathB ? -1 : pathA > pathB ? 1 : 0;
    })
    .slice(0, MAX_GIT_HISTORY_ROOT_CHECKS)
    .map(([citedPath]) => citedPath);
  if (sortedCitations.length === 0 && sortedHistoryCandidates.length === 0) {
    return findings as ReadonlyArray<ProjectDreamCodeDriftFinding>;
  }

  // Check the prefix-stripped path in a matching repository, and also allow the full
  // path across checkouts so a tracked folder named e.g. `docs` doesn't hide `docs/...`
  // inside another repository.
  const missing = new Set([...sortedCitations, ...sortedHistoryCandidates]);
  const historical = new Set<string>();
  for (const [index, root] of roots.entries()) {
    const paths = new Map<string, ReadonlyArray<string>>();
    for (const citation of missing) {
      const prefix = citationRepository(citation, repositories);
      paths.set(
        citation,
        prefix === folders[index]!.name
          ? [citation.slice(prefix.length + 1), citation]
          : [citation],
      );
    }
    if (paths.size === 0) continue;
    if (!root) {
      // An unavailable checkout cannot establish that a citation is stale.
      for (const citation of paths.keys()) missing.delete(citation);
      continue;
    }
    if (root.git.kind === "git_head" && Option.isSome(spawnerOpt)) {
      const absent = yield* checkGitHeadPaths(
        spawnerOpt.value,
        root.canonicalRoot,
        root.git.prefix,
        [...new Set([...paths.values()].flat())],
      );
      for (const [citation, relatives] of paths) {
        if (relatives.some((relative) => !absent?.has(relative))) missing.delete(citation);
      }
      const candidates = sortedHistoryCandidates.filter(
        (citation) => missing.has(citation) && !historical.has(citation),
      );
      const committed = yield* findPreviouslyCommittedPathsInGitHistory(
        spawnerOpt.value,
        root.canonicalRoot,
        root.git.prefix,
        candidates,
      );
      for (const citation of committed) historical.add(citation);
    } else {
      for (const [citation, relatives] of paths) {
        for (const relative of relatives) {
          const check = yield* verifyRelativeSegmentsInCanonicalRoot(root.canonicalRoot, relative);
          if (check.status !== "missing" && check.status !== "escaped") {
            missing.delete(citation);
            break;
          }
        }
      }
    }
  }
  for (const citedPath of missing) {
    if (findings.length >= MAX_DRIFT_FINDINGS) break;
    const sources =
      memoryPathsByCitation.get(citedPath) ??
      (historical.has(citedPath) ? bareRootHistoryCandidates.get(citedPath)?.sources : undefined);
    if (sources) findings.push({ citedPath, memoryRelPaths: [...sources].toSorted() });
  }
  return findings.sort((a, b) =>
    a.citedPath < b.citedPath ? -1 : a.citedPath > b.citedPath ? 1 : 0,
  );
});
