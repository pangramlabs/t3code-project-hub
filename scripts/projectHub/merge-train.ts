#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  classifyProjectHubRepoPaths,
  findProtectedUpstreamPaths,
  findSensitiveForkReleasePaths,
  isProtectedUpstreamPath,
  isSensitiveForkReleasePath,
  normalizeProjectHubRepoPath,
  PROTECTED_UPSTREAM_EXACT_PATHS,
  PROTECTED_UPSTREAM_PREFIX_PATHS,
  SENSITIVE_FORK_RELEASE_EXACT_PATHS,
  SENSITIVE_FORK_RELEASE_PREFIX_PATHS,
} from "@t3tools/contracts/projectHub";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { vitePlusCommand } from "../check-changed-command.ts";
import {
  buildSanitizedCheckEnv,
  findMatchingUrlRewriteRules,
  formatPlannedCommand,
  isUpstreamRepositoryUrl,
  parseGitUrlRewriteRules,
  REQUIRED_DISABLED_REMOTE,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  UPSTREAM_REPO_SLUG,
  type CommandResult,
  type GitUrlRewriteRule,
  type PlannedCommand,
} from "./fork-safety.ts";

export const PROTECTED_EXACT_PATHS = PROTECTED_UPSTREAM_EXACT_PATHS;
export const PROTECTED_PREFIX_PATHS = PROTECTED_UPSTREAM_PREFIX_PATHS;
export {
  findSensitiveForkReleasePaths,
  isSensitiveForkReleasePath,
  SENSITIVE_FORK_RELEASE_EXACT_PATHS,
  SENSITIVE_FORK_RELEASE_PREFIX_PATHS,
};

const IN_PROGRESS_GIT_MARKERS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

export interface MergeTrainMaintainerApproval {
  readonly decision: "approved" | "rejected" | "pending";
  readonly approvedHeadSha: string;
  readonly approvedPaths: ReadonlyArray<string>;
  readonly approvedBy?: string | undefined;
}

export interface MergeTrainOptions {
  readonly branch?: string | undefined;
  readonly commit?: string | undefined;
  readonly target: string;
  readonly remote: string;
  readonly repo?: string | undefined;
  readonly base?: string | undefined;
  readonly skipPush: boolean;
  readonly skipI18n: boolean;
  readonly dryRun: boolean;
  readonly allowDirtyTarget: boolean;
  readonly allowCreateRemoteBranch?: boolean | undefined;
  readonly maintainerApproved?: boolean | undefined;
  readonly maintainerApprovedSha?: string | undefined;
  readonly maintainerApprovedPaths?: ReadonlyArray<string> | undefined;
  readonly maintainerApprovalFile?: string | undefined;
  readonly maintainerApproval?: MergeTrainMaintainerApproval | undefined;
  readonly keepWorktree: boolean;
}

export type ParseMergeTrainArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: MergeTrainOptions }
  | { readonly kind: "error"; readonly message: string };

export interface MergeTrainRemoteSafetyInput {
  readonly remote: string;
  readonly pushUrls: ReadonlyArray<string>;
  readonly urlRewriteRules?: ReadonlyArray<GitUrlRewriteRule>;
  readonly urlRewriteInspectionError?: string;
}

export interface MergeTrainRemoteSafetyReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly verifiedPushUrl?: string;
}

export interface MergeTrainResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly alreadyUpToDate?: boolean;
  readonly repoRoot?: string;
  readonly targetBranch: string;
  readonly candidateRef: string;
  readonly initialTargetOid?: string;
  readonly candidateOid?: string;
  readonly verifiedSha?: string;
  readonly worktreePath?: string;
  readonly worktreeCleanedUp?: boolean;
  readonly refUpdated?: boolean;
  readonly checkoutUpdated?: boolean;
  readonly rollbackSucceeded?: boolean;
  readonly recoveryHint?: string;
  readonly pushed?: boolean;
  readonly plannedCommands?: ReadonlyArray<PlannedCommand>;
  readonly touchedProtectedPaths?: ReadonlyArray<string>;
  readonly touchedSensitiveForkReleasePaths?: ReadonlyArray<string>;
  readonly conflicts?: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

export interface RunMergeTrainOverrides {
  readonly runVpCheck?: (input: {
    readonly worktreePath: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
  }) => Effect.Effect<
    CommandResult,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onBeforeMerge?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onBeforeRefPrepare?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onAfterRefPrepare?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onBeforeRefCommit?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly simulateRefCommitFailure?: boolean;
  readonly onBeforePush?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onBeforeRemoteGit?: (input: {
    readonly operation: "ls-remote" | "push";
    readonly args: ReadonlyArray<string>;
  }) => Effect.Effect<void, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner>;
}

const DEFAULT_TARGET_BRANCH = "main";
const DEFAULT_REMOTE_NAME = "fork";
const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const SAFE_PUSH_URL_SCHEMES: ReadonlySet<string> = new Set(["https:", "ssh:", "git:", "file:"]);
const GITHUB_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "ssh.github.com",
  "www.github.com",
]);
const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const GIT_REMOTE_HELPER_PREFIX_PATTERN = /^[A-Za-z0-9+.-]+::/u;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/u;
const SCP_STYLE_URL_PATTERN = /^([A-Za-z0-9._][A-Za-z0-9._-]*)@([A-Za-z0-9.-]+):([^\s:][^\s]*)$/u;

export function normalizeRepoRelativePath(rawPath: string): string {
  return normalizeProjectHubRepoPath(rawPath);
}

export function isProtectedPath(rawPath: string): boolean {
  return isProtectedUpstreamPath(rawPath);
}

export function findProtectedPaths(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  return findProtectedUpstreamPaths(paths);
}

export function parseNulSeparatedPaths(stdout: string): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  // Strip only newline record separators from git log -z; preserve literal spaces in Git paths.
  return stdout
    .split("\0")
    .map((entry) => entry.replace(/^[\r\n]+|[\r\n]+$/gu, ""))
    .filter((entry) => entry.length > 0);
}

function normalizeGitApprovalPathPreservingWhitespace(raw: string): string {
  const replaced = raw.replaceAll("\\", "/");
  const segments: Array<string> = [];
  for (const segment of replaced.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

export function buildMergeTrainCheckEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return {
    ...buildSanitizedCheckEnv(baseEnv),
    TMPDIR: "/tmp",
  };
}

function parseStrictGitHubOwnerRepo(rawPath: string): string | undefined {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  const segments = decoded
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length !== 2) return undefined;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/iu, "");
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !REPO_SEGMENT_PATTERN.test(owner) ||
    !REPO_SEGMENT_PATTERN.test(repo)
  ) {
    return undefined;
  }
  return `${owner}/${repo}`.toLowerCase();
}

function validatePushDestinationUrl(
  rawUrl: string,
  remote: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: `Push URL on remote "${remote}" cannot be empty.` };
  }
  if (/[\0\r\n]/u.test(trimmed)) {
    return {
      ok: false,
      reason: `Refusing push URL with control characters on remote "${remote}".`,
    };
  }
  if (GIT_REMOTE_HELPER_PREFIX_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason: `Refusing Git remote-helper transport on remote "${remote}" (${trimmed}). Use a direct https://, ssh://, git://, file://, SCP-style git@host:owner/repo, or local filesystem destination.`,
    };
  }

  if (trimmed.includes("://")) {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(trimmed)) {
      return {
        ok: false,
        reason: `Refusing unrecognized push URL transport on remote "${remote}" (${trimmed}).`,
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        reason: `Refusing malformed push URL on remote "${remote}" (${trimmed}).`,
      };
    }
    const scheme = parsed.protocol.toLowerCase();
    if (!SAFE_PUSH_URL_SCHEMES.has(scheme)) {
      return {
        ok: false,
        reason: `Refusing unsupported push URL scheme "${parsed.protocol}" on remote "${remote}" (${trimmed}). Allowed schemes: https://, ssh://, git://, file://.`,
      };
    }
    if (scheme === "file:") {
      const host = parsed.hostname.toLowerCase();
      if (host !== "" && host !== "localhost") {
        return {
          ok: false,
          reason: `Refusing remote-host file:// push URL on remote "${remote}" (${trimmed}).`,
        };
      }
      if (parsed.pathname.length === 0 || parsed.pathname === "/") {
        return {
          ok: false,
          reason: `Refusing empty file:// push URL on remote "${remote}" (${trimmed}).`,
        };
      }
      return { ok: true };
    }
    if (/\s/u.test(trimmed) || parsed.hostname.length === 0 || parsed.pathname.length <= 1) {
      return {
        ok: false,
        reason: `Refusing malformed push URL on remote "${remote}" (${trimmed}).`,
      };
    }
    if (isUpstreamRepositoryUrl(trimmed)) {
      return {
        ok: false,
        reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
      };
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, "");
    if (GITHUB_HOSTS.has(hostname)) {
      const slug = parseStrictGitHubOwnerRepo(parsed.pathname);
      if (slug === UPSTREAM_REPO_SLUG) {
        return {
          ok: false,
          reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
        };
      }
      if (!slug) {
        return {
          ok: false,
          reason: `Refusing unrecognized GitHub repository path on remote "${remote}" (${trimmed}).`,
        };
      }
    }
    return { ok: true };
  }

  if (trimmed.includes("::")) {
    return {
      ok: false,
      reason: `Refusing Git remote-helper syntax on remote "${remote}" (${trimmed}).`,
    };
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    WINDOWS_DRIVE_PATH_PATTERN.test(trimmed)
  ) {
    if (trimmed === "/" || trimmed === "." || trimmed === "..") {
      return {
        ok: false,
        reason: `Refusing invalid local filesystem push path on remote "${remote}" (${trimmed}).`,
      };
    }
    return { ok: true };
  }

  const scpMatch = SCP_STYLE_URL_PATTERN.exec(trimmed);
  if (scpMatch) {
    const hostname = scpMatch[2]!.toLowerCase().replace(/\.$/u, "");
    const repoPath = scpMatch[3]!;
    if (
      hostname.length === 0 ||
      hostname.startsWith(".") ||
      hostname.includes("..") ||
      repoPath.startsWith("//") ||
      repoPath.split("/").some((segment) => segment === "..")
    ) {
      return {
        ok: false,
        reason: `Refusing malformed SCP-style push URL on remote "${remote}" (${trimmed}).`,
      };
    }
    if (isUpstreamRepositoryUrl(trimmed)) {
      return {
        ok: false,
        reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
      };
    }
    if (GITHUB_HOSTS.has(hostname)) {
      const slug = parseStrictGitHubOwnerRepo(repoPath);
      if (slug === UPSTREAM_REPO_SLUG) {
        return {
          ok: false,
          reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
        };
      }
      if (!slug) {
        return {
          ok: false,
          reason: `Refusing unrecognized GitHub repository path on remote "${remote}" (${trimmed}).`,
        };
      }
    }
    return { ok: true };
  }

  return {
    ok: false,
    reason: `Refusing unrecognized push URL transport on remote "${remote}" (${trimmed}). Expected https://, ssh://, git://, file://, SCP-style git@host:owner/repo, or an explicit local filesystem path.`,
  };
}

export function evaluateMergeTrainRemoteSafety(
  input: MergeTrainRemoteSafetyInput,
): MergeTrainRemoteSafetyReport {
  const errors: Array<string> = [];
  const remote = input.remote.trim();
  const pushUrls = input.pushUrls.map((url) => url.trim()).filter((url) => url.length > 0);
  const urlRewriteRules = input.urlRewriteRules ?? [];

  if (remote.length === 0) {
    errors.push("Push remote name cannot be empty.");
  } else if (remote === REQUIRED_DISABLED_REMOTE) {
    errors.push(
      `Refusing to push to "${REQUIRED_DISABLED_REMOTE}": "${REQUIRED_DISABLED_REMOTE}" is reserved for upstream ${UPSTREAM_REPO_SLUG}. Pass a fork remote (for example --remote ${DEFAULT_REMOTE_NAME}) or --skip-push.`,
    );
  }

  if (input.urlRewriteInspectionError) {
    errors.push(
      `Failed to inspect Git url.*.insteadOf / url.*.pushInsteadOf rewrite rules: ${input.urlRewriteInspectionError}`,
    );
  }

  if (pushUrls.length === 0) {
    errors.push(
      `Push remote "${remote}" has no configured push URL. Configure the remote or pass --skip-push.`,
    );
  } else if (pushUrls.length > 1) {
    errors.push(
      `Push remote "${remote}" must have exactly one verified push URL (found ${pushUrls.length}: ${JSON.stringify(pushUrls)}). Configure a single push destination or pass --skip-push.`,
    );
  }

  for (const pushUrl of pushUrls) {
    const validated = validatePushDestinationUrl(pushUrl, remote);
    if (!validated.ok) {
      errors.push(validated.reason);
    }
    for (const rule of findMatchingUrlRewriteRules(pushUrl, urlRewriteRules)) {
      const rewrittenUrl = `${rule.base}${pushUrl.slice(rule.prefix.length)}`;
      if (isUpstreamRepositoryUrl(rewrittenUrl)) {
        errors.push(
          `Git config rule url.${rule.base}.${rule.kind}=${JSON.stringify(rule.prefix)} rewrites push URL "${pushUrl}" on remote "${remote}" to upstream ${UPSTREAM_REPO_SLUG} ("${rewrittenUrl}").`,
        );
      } else {
        const rewrittenCheck = validatePushDestinationUrl(rewrittenUrl, remote);
        const detail = rewrittenCheck.ok ? "" : ` (${rewrittenCheck.reason})`;
        errors.push(
          `Git config rule url.${rule.base}.${rule.kind}=${JSON.stringify(rule.prefix)} matches push URL "${pushUrl}" on remote "${remote}" (would rewrite to "${rewrittenUrl}")${detail}. Remove or narrow that rewrite rule before pushing.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    ...(errors.length === 0 && pushUrls[0] !== undefined ? { verifiedPushUrl: pushUrls[0] } : {}),
  };
}

export function resolveMergeTrainWorktreeParent(repoRoot: string): string {
  const normalizedRoot = repoRoot.replace(/[/\\]+$/u, "");
  const lastSep = Math.max(normalizedRoot.lastIndexOf("/"), normalizedRoot.lastIndexOf("\\"));
  return lastSep > 0 ? normalizedRoot.slice(0, lastSep) : ".";
}

export function formatMergeTrainHelp(): string {
  return [
    "Usage: node scripts/projectHub/merge-train.ts (--branch <branch> | --commit <sha>) [options]",
    "",
    "Safely rebase, verify, and atomically --ff-only merge an approved branch or commit onto the target integration branch using an isolated sibling git worktree.",
    "",
    "Inputs:",
    "  --branch <branch>            Approved branch to rebase and merge (mutually exclusive with --commit).",
    "  --commit <sha>               Approved commit SHA to rebase and merge (mutually exclusive with --branch).",
    "  --target <branch>            Target integration branch (default: main).",
    "  --remote <name>              Push remote name (default: fork; refuses origin / pingdotgg/t3code).",
    "  --repo <dir>                 Target git repository directory (default: current working directory).",
    "  --base <ref>                 Explicit baseline commit/ref to audit against when creating a new remote branch with --allow-create-remote-branch.",
    "  --skip-push                  Skip pushing the fast-forwarded target branch to --remote.",
    "  --skip-i18n                  Skip `vp run i18n:check` inside the isolated worktree.",
    "  --dry-run                    Validate args, target cleanliness, remote safety, and protected paths, then print the exact plan with zero mutations.",
    "  --allow-dirty-target         Allow running when the target checkout has uncommitted changes (default: false).",
    "  --allow-create-remote-branch Allow creating refs/heads/<target> on --remote when it does not exist yet (audits outgoing range first).",
    "  --maintainer-approved        Require explicit commit-and-path-bound maintainer approval (must be paired with --maintainer-approval-file or --maintainer-approved-sha + --maintainer-approved-path).",
    "  --maintainer-approval-file <file>  JSON receipt from maintainer review containing decision/state, approvedHeadSha, and approvedPaths.",
    "  --maintainer-approved-sha <sha>    Exact full candidate commit SHA approved by the maintainer.",
    "  --maintainer-approved-path <path>  Exact case-sensitive sensitive fork-owned release path approved by the maintainer (repeatable).",
    "  --keep-worktree              Keep the temporary sibling worktree after completion or failure.",
    "  -h, --help                   Show this help.",
  ].join("\n");
}

function readFlagValue(
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    return { ok: false, message: `Missing value for ${flag}.` };
  }
  return { ok: true, value };
}

const FULL_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

export function parseMergeTrainArgs(argv: ReadonlyArray<string>): ParseMergeTrainArgsResult {
  let branch: string | undefined;
  let commit: string | undefined;
  let target = DEFAULT_TARGET_BRANCH;
  let remote = DEFAULT_REMOTE_NAME;
  let repo: string | undefined;
  let base: string | undefined;
  let skipPush = false;
  let skipI18n = false;
  let dryRun = false;
  let allowDirtyTarget = false;
  let allowCreateRemoteBranch = false;
  let maintainerApproved = false;
  let maintainerApprovedSha: string | undefined;
  const maintainerApprovedPaths: Array<string> = [];
  let maintainerApprovalFile: string | undefined;
  let keepWorktree = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--skip-push") {
      skipPush = true;
      continue;
    }
    if (arg === "--skip-i18n") {
      skipI18n = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-dirty-target") {
      allowDirtyTarget = true;
      continue;
    }
    if (arg === "--allow-create-remote-branch") {
      allowCreateRemoteBranch = true;
      continue;
    }
    if (arg === "--maintainer-approved") {
      maintainerApproved = true;
      continue;
    }
    if (arg === "--keep-worktree") {
      keepWorktree = true;
      continue;
    }
    if (
      arg === "--branch" ||
      arg === "--commit" ||
      arg === "--target" ||
      arg === "--remote" ||
      arg === "--repo" ||
      arg === "--base" ||
      arg === "--maintainer-approval-file" ||
      arg === "--maintainer-approved-sha" ||
      arg === "--maintainer-approved-path"
    ) {
      const next = readFlagValue(argv, index, arg);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      if (arg === "--branch") branch = next.value;
      else if (arg === "--commit") commit = next.value;
      else if (arg === "--target") target = next.value;
      else if (arg === "--remote") remote = next.value;
      else if (arg === "--repo") repo = next.value;
      else if (arg === "--base") base = next.value;
      else if (arg === "--maintainer-approval-file") maintainerApprovalFile = next.value;
      else if (arg === "--maintainer-approved-sha") maintainerApprovedSha = next.value;
      else maintainerApprovedPaths.push(next.value);
      continue;
    }
    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  if (branch !== undefined && commit !== undefined) {
    return { kind: "error", message: "Specify either --branch or --commit, not both." };
  }
  if (branch === undefined && commit === undefined) {
    return { kind: "error", message: "One of --branch <branch> or --commit <sha> is required." };
  }
  if (target.trim().length === 0) {
    return { kind: "error", message: "--target must be a non-empty branch name." };
  }
  if (!skipPush && remote.trim().length === 0) {
    return { kind: "error", message: "--remote must be a non-empty remote name." };
  }
  if (base !== undefined && base.trim().length === 0) {
    return { kind: "error", message: "--base must be a non-empty ref." };
  }
  if (
    maintainerApprovalFile !== undefined &&
    (maintainerApprovedSha !== undefined || maintainerApprovedPaths.length > 0)
  ) {
    return {
      kind: "error",
      message:
        "Specify either --maintainer-approval-file or --maintainer-approved-sha/--maintainer-approved-path, not both.",
    };
  }
  if (
    maintainerApproved &&
    maintainerApprovalFile === undefined &&
    (maintainerApprovedSha === undefined || maintainerApprovedPaths.length === 0)
  ) {
    return {
      kind: "error",
      message:
        "--maintainer-approved requires commit-and-path binding via --maintainer-approval-file <path> or --maintainer-approved-sha <sha> with --maintainer-approved-path <path>.",
    };
  }
  if (
    maintainerApprovedSha !== undefined &&
    !FULL_COMMIT_SHA_PATTERN.test(maintainerApprovedSha.trim())
  ) {
    return {
      kind: "error",
      message: "--maintainer-approved-sha must be a full 40- or 64-character hex commit SHA.",
    };
  }
  if (maintainerApprovedSha !== undefined && maintainerApprovedPaths.length === 0) {
    return {
      kind: "error",
      message: "--maintainer-approved-sha requires at least one --maintainer-approved-path <path>.",
    };
  }
  if (maintainerApprovedPaths.length > 0 && maintainerApprovedSha === undefined) {
    return {
      kind: "error",
      message: "--maintainer-approved-path requires --maintainer-approved-sha <sha>.",
    };
  }

  return {
    kind: "options",
    options: {
      ...(branch !== undefined ? { branch } : {}),
      ...(commit !== undefined ? { commit } : {}),
      target: target.trim(),
      remote: remote.trim(),
      ...(repo !== undefined ? { repo } : {}),
      ...(base !== undefined ? { base: base.trim() } : {}),
      skipPush,
      skipI18n,
      dryRun,
      allowDirtyTarget,
      allowCreateRemoteBranch,
      ...(maintainerApproved ? { maintainerApproved: true } : {}),
      ...(maintainerApprovedSha !== undefined
        ? { maintainerApprovedSha: maintainerApprovedSha.trim() }
        : {}),
      ...(maintainerApprovedPaths.length > 0
        ? { maintainerApprovedPaths: [...maintainerApprovedPaths] }
        : {}),
      ...(maintainerApprovalFile !== undefined ? { maintainerApprovalFile } : {}),
      keepWorktree,
    },
  };
}

export function planMergeTrainCommands(
  options: MergeTrainOptions,
  context: {
    readonly worktreePath: string;
    readonly candidateOid: string;
    readonly targetOid: string;
    readonly verifiedShaPlaceholder?: string;
    readonly verifiedPushUrl?: string;
  },
): ReadonlyArray<PlannedCommand> {
  const verifiedSha = context.verifiedShaPlaceholder ?? "<verified-sha>";
  const targetRef = `refs/heads/${options.target}`;
  const pushDestination = context.verifiedPushUrl ?? options.remote;
  const checkSetEnv = { TMPDIR: "/tmp" } as const;
  const commands: Array<PlannedCommand> = [
    {
      label: "Create isolated sibling worktree",
      command: "git",
      args: ["worktree", "add", "--detach", context.worktreePath, context.candidateOid],
    },
    {
      label: `Rebase onto ${options.target} (${context.targetOid.slice(0, 12)})`,
      command: "git",
      args: ["-C", context.worktreePath, "rebase", "--no-update-refs", context.targetOid],
    },
    {
      label: "Audit protected paths on rebased diff",
      command: "git",
      args: [
        "-C",
        context.worktreePath,
        "--no-optional-locks",
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        `${context.targetOid}..HEAD`,
      ],
    },
    {
      label: "Check whitespace and conflict markers",
      command: "git",
      args: [
        "-C",
        context.worktreePath,
        "--no-optional-locks",
        "diff",
        "--check",
        `${context.targetOid}..HEAD`,
      ],
    },
  ];

  if (!options.skipI18n) {
    commands.push({
      label: "Verify i18n catalogs",
      command: "vp",
      args: ["run", "i18n:check"],
      unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      setEnv: checkSetEnv,
    });
  }

  commands.push(
    {
      label: `Verify changed files against ${context.targetOid.slice(0, 12)}`,
      command: "vp",
      args: ["run", "check:changed", context.targetOid],
      unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      setEnv: checkSetEnv,
    },
    {
      label: `Re-verify ${options.target} HEAD unchanged (TOCTOU guard)`,
      command: "git",
      args: ["--no-optional-locks", "rev-parse", "--verify", `${targetRef}^{commit}`],
    },
    {
      label: `Prepare locked HEAD/${targetRef} transaction from ${context.targetOid.slice(0, 12)}`,
      command: "git",
      args: [
        "update-ref",
        "-m",
        `merge-train: fast-forward ${options.target} to ${verifiedSha}`,
        "--stdin",
      ],
    },
    {
      label: `Fast-forward ${options.target} index and working tree under HEAD lock`,
      command: "git",
      args: ["read-tree", "-m", "-u", context.targetOid, verifiedSha],
    },
  );

  if (!options.skipPush) {
    const pushConfigArgs: Array<string> = ["-c", "http.followRedirects=false"];
    if (
      context.verifiedPushUrl !== undefined &&
      isHttpRemoteUrl(context.verifiedPushUrl) &&
      !context.verifiedPushUrl.includes("=")
    ) {
      pushConfigArgs.push("-c", `http.${context.verifiedPushUrl}.followRedirects=false`);
    }
    commands.push({
      label: `Push verified OID to ${options.remote}/${options.target}`,
      command: "git",
      args: [
        ...pushConfigArgs,
        "push",
        "--no-follow-tags",
        `--force-with-lease=${targetRef}:<checked-remote-oid>`,
        pushDestination,
        `${verifiedSha}:${targetRef}`,
      ],
    });
  }

  if (!options.keepWorktree) {
    commands.push({
      label: "Remove isolated sibling worktree",
      command: "git",
      args: ["worktree", "remove", "--force", context.worktreePath],
    });
  }

  return commands;
}

function parseNonEmptyLines(result: CommandResult): ReadonlyArray<string> {
  if (result.exitCode !== 0) return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseRemoteBranchOid(stdout: string, targetBranch: string): string | undefined {
  const expectedRef = `refs/heads/${targetBranch}`;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const [oid, ref] = line.split(/\s+/u);
    if (oid && ref === expectedRef) {
      return oid;
    }
  }
  return undefined;
}

const detectInProgressGitOperation = Effect.fn("projectHub.mergeTrain.detectInProgressGitOp")(
  function* (repoRoot: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const active: Array<string> = [];
    for (const marker of IN_PROGRESS_GIT_MARKERS) {
      const markerResult = yield* runGitCapture(repoRoot, [
        "--no-optional-locks",
        "rev-parse",
        "--git-path",
        marker,
      ]);
      if (markerResult.exitCode !== 0) continue;
      const rawMarkerPath = markerResult.stdout.trim();
      if (rawMarkerPath.length === 0) continue;
      const markerPath = path.resolve(repoRoot, rawMarkerPath);
      if (yield* fs.exists(markerPath)) {
        active.push(marker);
      }
    }
    return active;
  },
);

const inspectWorkingTreeDirtiness = Effect.fn("projectHub.mergeTrain.inspectWorkingTreeDirtiness")(
  function* (repoRoot: string) {
    const statusResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (statusResult.exitCode !== 0) {
      return {
        ok: false as const,
        error: `Failed to inspect target repository cleanliness: ${statusResult.stderr.trim() || `git status exited ${statusResult.exitCode}`}`,
      };
    }
    const dirtyLines = statusResult.stdout
      .split(/\r?\n/u)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    return {
      ok: true as const,
      dirtyLines,
    };
  },
);

const resolveAndVerifyPushDestination = Effect.fn("projectHub.mergeTrain.resolvePushDestination")(
  function* (repoRoot: string, remote: string, expectedPushUrl?: string) {
    const [remotePushResult, urlRewritesResult] = yield* Effect.all(
      [
        runGitCapture(repoRoot, [
          "--no-optional-locks",
          "remote",
          "get-url",
          "--push",
          "--all",
          remote,
        ]),
        runGitCapture(repoRoot, [
          "--no-optional-locks",
          "config",
          "--null",
          "--get-regexp",
          "^url\\..*\\.(push)?insteadOf$",
        ]),
      ],
      { concurrency: 2 },
    );
    const urlRewriteRules =
      urlRewritesResult.exitCode === 0 ? parseGitUrlRewriteRules(urlRewritesResult.stdout) : [];
    const urlRewriteInspectionError =
      urlRewritesResult.exitCode === 0 || urlRewritesResult.exitCode === 1
        ? undefined
        : urlRewritesResult.stderr.trim() ||
          `git config --null --get-regexp failed (exit ${urlRewritesResult.exitCode}).`;
    const pushUrls = remotePushResult.exitCode === 0 ? parseNonEmptyLines(remotePushResult) : [];
    const remoteSafety = evaluateMergeTrainRemoteSafety({
      remote,
      pushUrls,
      urlRewriteRules,
      ...(urlRewriteInspectionError ? { urlRewriteInspectionError } : {}),
    });
    if (!remoteSafety.ok || !remoteSafety.verifiedPushUrl) {
      const errors =
        remotePushResult.exitCode !== 0 && remotePushResult.stderr.trim().length > 0
          ? [
              ...remoteSafety.errors,
              `git remote get-url --push --all ${remote} failed: ${remotePushResult.stderr.trim()}`,
            ]
          : remoteSafety.errors;
      return { ok: false as const, errors };
    }
    if (expectedPushUrl !== undefined && remoteSafety.verifiedPushUrl !== expectedPushUrl) {
      return {
        ok: false as const,
        errors: [
          `TOCTOU abort: push destination for remote "${remote}" changed before push (expected "${expectedPushUrl}", found "${remoteSafety.verifiedPushUrl}"). Refusing to push.`,
        ],
      };
    }
    return {
      ok: true as const,
      verifiedPushUrl: remoteSafety.verifiedPushUrl,
    };
  },
);

function isHttpRemoteUrl(url: string): boolean {
  return /^https?:\/\//iu.test(url);
}

export function buildPinnedRemoteGitInvocation(input: {
  readonly verifiedPushUrl: string;
  readonly destinationToken: string;
  readonly subcommandArgs: ReadonlyArray<string>;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}): {
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
} {
  const isHttp = isHttpRemoteUrl(input.verifiedPushUrl);

  if (!input.verifiedPushUrl.includes("=")) {
    return {
      args: [
        "-c",
        "http.followRedirects=false",
        // Exact full-URL override has maximal Git urlmatch specificity and beats repo/global
        // http.<prefix>.followRedirects=true or http.<exact-url>.followRedirects=true rules.
        ...(isHttp ? ["-c", `http.${input.verifiedPushUrl}.followRedirects=false`] : []),
        "-c",
        `url.${input.verifiedPushUrl}.insteadOf=${input.destinationToken}`,
        "-c",
        `url.${input.verifiedPushUrl}.pushInsteadOf=${input.destinationToken}`,
        ...input.subcommandArgs,
      ],
    };
  }

  // Fallback for destinations containing "=" where `-c key=value` would split inside the subsection.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.baseEnv ?? {})) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  const existingCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let nextIndex = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
  env[`GIT_CONFIG_KEY_${nextIndex}`] = `url.${input.verifiedPushUrl}.insteadOf`;
  env[`GIT_CONFIG_VALUE_${nextIndex}`] = input.destinationToken;
  nextIndex += 1;
  env[`GIT_CONFIG_KEY_${nextIndex}`] = `url.${input.verifiedPushUrl}.pushInsteadOf`;
  env[`GIT_CONFIG_VALUE_${nextIndex}`] = input.destinationToken;
  nextIndex += 1;
  if (isHttp) {
    env[`GIT_CONFIG_KEY_${nextIndex}`] = `http.${input.verifiedPushUrl}.followRedirects`;
    env[`GIT_CONFIG_VALUE_${nextIndex}`] = "false";
    nextIndex += 1;
  }
  env.GIT_CONFIG_COUNT = String(nextIndex);

  return {
    args: ["-c", "http.followRedirects=false", ...input.subcommandArgs],
    env,
  };
}

const runPinnedRemoteGit = Effect.fn("projectHub.mergeTrain.runPinnedRemoteGit")(function* (input: {
  readonly cwd: string;
  readonly verifiedPushUrl: string;
  readonly operation: "ls-remote" | "push";
  readonly buildSubcommandArgs: (destinationToken: string) => ReadonlyArray<string>;
  readonly overrides?: RunMergeTrainOverrides | undefined;
}) {
  const baseEnv = yield* HostProcess.Environment;
  // Pin the destination via a per-call random prefix so no pre-existing or racing
  // url.*.insteadOf / url.*.pushInsteadOf rule can match a longer prefix or re-rewrite it.
  const tokenEntropy = yield* Effect.flatMap(SecureRandom.SecureRandom, (random) =>
    random.uuidV4(),
  ).pipe(Effect.provide(NodeCrypto.layer));
  const destinationToken = `t3-merge-train-verified-${tokenEntropy.replaceAll("-", "")}:`;
  const invocation = buildPinnedRemoteGitInvocation({
    verifiedPushUrl: input.verifiedPushUrl,
    destinationToken,
    subcommandArgs: input.buildSubcommandArgs(destinationToken),
    baseEnv,
  });
  if (input.overrides?.onBeforeRemoteGit) {
    yield* input.overrides.onBeforeRemoteGit({
      operation: input.operation,
      args: invocation.args,
    });
  }
  if (isHttpRemoteUrl(input.verifiedPushUrl)) {
    const redirectVerifyInvocation = buildPinnedRemoteGitInvocation({
      verifiedPushUrl: input.verifiedPushUrl,
      destinationToken,
      subcommandArgs: [
        "--no-optional-locks",
        "config",
        "--get-urlmatch",
        "http.followRedirects",
        input.verifiedPushUrl,
      ],
      baseEnv,
    });
    const redirectCheck = yield* runCommandCapture({
      command: "git",
      args: ["-c", "core.quotePath=false", ...redirectVerifyInvocation.args],
      cwd: input.cwd,
      ...(redirectVerifyInvocation.env ? { env: redirectVerifyInvocation.env } : {}),
    });
    if (redirectCheck.exitCode !== 0 || redirectCheck.stdout.trim().toLowerCase() !== "false") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Refusing remote git ${input.operation}: http.followRedirects resolved to "${redirectCheck.stdout.trim() || "(unset)"}" instead of "false" for "${input.verifiedPushUrl}".`,
      } satisfies CommandResult;
    }
  }
  return yield* runCommandCapture({
    command: "git",
    args: ["-c", "core.quotePath=false", ...invocation.args],
    cwd: input.cwd,
    ...(invocation.env ? { env: invocation.env } : {}),
  });
});

const isCommitAncestor = Effect.fn("projectHub.mergeTrain.isCommitAncestor")(function* (
  cwd: string,
  ancestorOid: string,
  descendantOid: string,
) {
  const checkResult = yield* runGitCapture(cwd, [
    "--no-optional-locks",
    "merge-base",
    "--is-ancestor",
    ancestorOid,
    descendantOid,
  ]);
  return checkResult.exitCode === 0;
});

function parseAllRemoteBranchHeads(
  lsRemoteStdout: string,
): ReadonlyArray<{ readonly ref: string; readonly oid: string }> {
  const heads: Array<{ readonly ref: string; readonly oid: string }> = [];
  for (const rawLine of lsRemoteStdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const [oid, ref] = line.split(/\s+/u);
    if (oid && ref && ref.startsWith("refs/heads/") && FULL_COMMIT_SHA_PATTERN.test(oid)) {
      heads.push({ ref, oid });
    }
  }
  return heads;
}

const inspectRemoteBranchHeads = Effect.fn("projectHub.mergeTrain.inspectRemoteBranchHeads")(
  function* (
    repoRoot: string,
    remote: string,
    verifiedPushUrl: string,
    overrides?: RunMergeTrainOverrides,
  ) {
    const lsRemoteResult = yield* runPinnedRemoteGit({
      cwd: repoRoot,
      verifiedPushUrl,
      operation: "ls-remote",
      buildSubcommandArgs: (destinationToken) => [
        "--no-optional-locks",
        "ls-remote",
        "--heads",
        destinationToken,
      ],
      overrides,
    });
    if (lsRemoteResult.exitCode !== 0) {
      return {
        ok: false as const,
        error: `Failed to inspect remote heads on "${remote}" (${verifiedPushUrl}): ${lsRemoteResult.stderr.trim() || lsRemoteResult.stdout.trim() || `git ls-remote exited ${lsRemoteResult.exitCode}`}`,
      };
    }
    return {
      ok: true as const,
      heads: parseAllRemoteBranchHeads(lsRemoteResult.stdout),
    };
  },
);

const resolveCreateRemoteBranchBaseline = Effect.fn(
  "projectHub.mergeTrain.resolveCreateRemoteBranchBaseline",
)(function* (input: {
  readonly repoRoot: string;
  readonly remote: string;
  readonly targetBranch: string;
  readonly initialTargetOid: string;
  readonly verifiedPushUrl: string;
  readonly explicitBase?: string | undefined;
  readonly overrides?: RunMergeTrainOverrides | undefined;
}) {
  const remoteHeadsResult = yield* inspectRemoteBranchHeads(
    input.repoRoot,
    input.remote,
    input.verifiedPushUrl,
    input.overrides,
  );
  if (!remoteHeadsResult.ok) {
    return {
      ok: false as const,
      error: remoteHeadsResult.error,
    };
  }

  // Only commits verified present on the live remote can act as already-published audit baselines.
  const localLiveRemoteHeads: Array<{ readonly ref: string; readonly oid: string }> = [];
  for (const head of remoteHeadsResult.heads) {
    const verifiedLocal = yield* runGitCapture(input.repoRoot, [
      "--no-optional-locks",
      "rev-parse",
      "--verify",
      "--quiet",
      `${head.oid}^{commit}`,
    ]);
    if (verifiedLocal.exitCode === 0 && verifiedLocal.stdout.trim().length > 0) {
      localLiveRemoteHeads.push({ ref: head.ref, oid: verifiedLocal.stdout.trim() });
    }
  }

  let verifiedRemoteAuditBase: string | undefined;
  const preferredHeads = [
    ...localLiveRemoteHeads.filter((head) => head.ref === "refs/heads/main"),
    ...localLiveRemoteHeads.filter((head) => head.ref !== "refs/heads/main"),
  ];
  for (const head of preferredHeads) {
    const mergeBaseResult = yield* runGitCapture(input.repoRoot, [
      "--no-optional-locks",
      "merge-base",
      head.oid,
      input.initialTargetOid,
    ]);
    if (mergeBaseResult.exitCode === 0 && mergeBaseResult.stdout.trim().length > 0) {
      const candidateBase = mergeBaseResult.stdout.trim();
      if (verifiedRemoteAuditBase === undefined) {
        verifiedRemoteAuditBase = candidateBase;
      } else if (
        candidateBase !== verifiedRemoteAuditBase &&
        (yield* isCommitAncestor(input.repoRoot, verifiedRemoteAuditBase, candidateBase))
      ) {
        verifiedRemoteAuditBase = candidateBase;
      }
    }
  }

  if (input.explicitBase !== undefined) {
    const explicitResult = yield* runGitCapture(input.repoRoot, [
      "--no-optional-locks",
      "rev-parse",
      "--verify",
      `${input.explicitBase}^{commit}`,
    ]);
    if (explicitResult.exitCode !== 0 || explicitResult.stdout.trim().length === 0) {
      return {
        ok: false as const,
        error: `Baseline ref "${input.explicitBase}" passed to --base could not be resolved: ${explicitResult.stderr.trim() || "not found"}`,
      };
    }
    const baseOid = explicitResult.stdout.trim();
    const isAncestor = yield* isCommitAncestor(input.repoRoot, baseOid, input.initialTargetOid);
    if (!isAncestor) {
      return {
        ok: false as const,
        error: `Baseline ref "${input.explicitBase}" (${baseOid.slice(0, 12)}) is not an ancestor of "${input.targetBranch}" (${input.initialTargetOid.slice(0, 12)}). Pass an ancestor commit via --base.`,
      };
    }
    // Never let an unpushed local --base (such as the local target tip) hide unpushed target commits from audit.
    let explicitBaseIsOnRemote = false;
    for (const head of localLiveRemoteHeads) {
      if (yield* isCommitAncestor(input.repoRoot, baseOid, head.oid)) {
        explicitBaseIsOnRemote = true;
        break;
      }
    }
    const auditBaseOid = explicitBaseIsOnRemote
      ? baseOid
      : (verifiedRemoteAuditBase ?? EMPTY_TREE_OID);
    return {
      ok: true as const,
      auditBaseOid,
      checkChangedBaseOid: baseOid,
      verifiedBaseOid: baseOid,
    };
  }

  if (verifiedRemoteAuditBase !== undefined) {
    return {
      ok: true as const,
      auditBaseOid: verifiedRemoteAuditBase,
      checkChangedBaseOid: verifiedRemoteAuditBase,
      verifiedBaseOid: verifiedRemoteAuditBase,
    };
  }

  const rootListResult = yield* runGitCapture(input.repoRoot, [
    "--no-optional-locks",
    "rev-list",
    "--max-parents=0",
    input.initialTargetOid,
  ]);
  const rootOid = parseNonEmptyLines(rootListResult)[0];
  if (!rootOid) {
    return {
      ok: false as const,
      error: `Could not determine a baseline or root commit for "${input.targetBranch}" (${input.initialTargetOid.slice(0, 12)}). Pass --base <ref> explicitly.`,
    };
  }
  return {
    ok: true as const,
    auditBaseOid: EMPTY_TREE_OID,
    checkChangedBaseOid: rootOid,
    verifiedBaseOid: undefined,
  };
});

const inspectRemoteTargetTip = Effect.fn("projectHub.mergeTrain.inspectRemoteTargetTip")(function* (
  repoRoot: string,
  remote: string,
  targetBranch: string,
  verifiedPushUrl: string,
  overrides?: RunMergeTrainOverrides,
) {
  const targetRef = `refs/heads/${targetBranch}`;
  const lsRemoteResult = yield* runPinnedRemoteGit({
    cwd: repoRoot,
    verifiedPushUrl,
    operation: "ls-remote",
    buildSubcommandArgs: (destinationToken) => [
      "--no-optional-locks",
      "ls-remote",
      "--heads",
      destinationToken,
      targetRef,
    ],
    overrides,
  });
  if (lsRemoteResult.exitCode !== 0) {
    return {
      ok: false as const,
      error: `Failed to inspect remote "${remote}" (${verifiedPushUrl}): ${lsRemoteResult.stderr.trim() || lsRemoteResult.stdout.trim() || `git ls-remote exited ${lsRemoteResult.exitCode}`}`,
    };
  }
  return {
    ok: true as const,
    remoteTargetOid: parseRemoteBranchOid(lsRemoteResult.stdout, targetBranch),
  };
});

const pushVerifiedOid = Effect.fn("projectHub.mergeTrain.pushVerifiedOid")(function* (input: {
  readonly repoRoot: string;
  readonly remote: string;
  readonly targetBranch: string;
  readonly verifiedSha: string;
  readonly expectedPushUrl: string;
  readonly verifiedBaseOid?: string | undefined;
  readonly expectedRemoteExisted: boolean;
  readonly allowCreateRemoteBranch: boolean;
  readonly overrides?: RunMergeTrainOverrides | undefined;
}) {
  const { repoRoot, remote, targetBranch, verifiedSha, expectedPushUrl, overrides } = input;
  const verifiedDest = yield* resolveAndVerifyPushDestination(repoRoot, remote, expectedPushUrl);
  if (!verifiedDest.ok) {
    return {
      ok: false as const,
      errors: verifiedDest.errors,
    };
  }
  const remoteTipCheck = yield* inspectRemoteTargetTip(
    repoRoot,
    remote,
    targetBranch,
    verifiedDest.verifiedPushUrl,
    overrides,
  );
  if (!remoteTipCheck.ok) {
    return {
      ok: false as const,
      errors: [remoteTipCheck.error],
    };
  }
  const targetRef = `refs/heads/${targetBranch}`;
  const liveRemoteOid = remoteTipCheck.remoteTargetOid;
  if (liveRemoteOid === verifiedSha) {
    return { ok: true as const, alreadySynced: true as const };
  }

  let forceWithLeaseArg: string;
  if (liveRemoteOid === undefined) {
    if (input.expectedRemoteExisted) {
      return {
        ok: false as const,
        errors: [
          `TOCTOU abort: remote branch "${remote}/${targetBranch}" disappeared before push. Refusing to recreate it automatically; inspect the remote and re-run.`,
        ],
      };
    }
    if (!input.allowCreateRemoteBranch) {
      return {
        ok: false as const,
        errors: [
          `Refusing push: remote branch "${remote}/${targetBranch}" does not exist on "${remote}". Push an initial baseline branch first, or pass --allow-create-remote-branch.`,
        ],
      };
    }
    forceWithLeaseArg = `--force-with-lease=${targetRef}:`;
  } else {
    if (!input.expectedRemoteExisted) {
      return {
        ok: false as const,
        errors: [
          `TOCTOU abort: remote branch "${remote}/${targetBranch}" was created concurrently at ${liveRemoteOid.slice(0, 12)} before push. Re-run merge-train against the existing remote branch.`,
        ],
      };
    }
    const remoteIsAncestor = yield* isCommitAncestor(repoRoot, liveRemoteOid, verifiedSha);
    if (!remoteIsAncestor) {
      return {
        ok: false as const,
        errors: [
          `Refusing push: remote "${remote}/${targetBranch}" is at ${liveRemoteOid.slice(0, 12)}, which is not an ancestor of ${verifiedSha.slice(0, 12)}. Fetch and reconcile before pushing.`,
        ],
      };
    }
    if (input.verifiedBaseOid !== undefined) {
      const coveredByVerification = yield* isCommitAncestor(
        repoRoot,
        input.verifiedBaseOid,
        liveRemoteOid,
      );
      if (!coveredByVerification) {
        return {
          ok: false as const,
          errors: [
            `TOCTOU abort: remote "${remote}/${targetBranch}" moved to ${liveRemoteOid.slice(0, 12)}, which is outside the verified range starting at ${input.verifiedBaseOid.slice(0, 12)}. Re-run merge-train so the full outgoing range is audited and checked.`,
          ],
        };
      }
    }
    forceWithLeaseArg = `--force-with-lease=${targetRef}:${liveRemoteOid}`;
  }

  const pushResult = yield* runPinnedRemoteGit({
    cwd: repoRoot,
    verifiedPushUrl: verifiedDest.verifiedPushUrl,
    operation: "push",
    buildSubcommandArgs: (destinationToken) => [
      "push",
      "--no-follow-tags",
      forceWithLeaseArg,
      destinationToken,
      `${verifiedSha}:${targetRef}`,
    ],
    overrides,
  });
  if (pushResult.exitCode !== 0) {
    return {
      ok: false as const,
      errors: [
        `git push of ${verifiedSha.slice(0, 12)} to "${remote}" (${verifiedDest.verifiedPushUrl}) failed: ${pushResult.stderr.trim() || pushResult.stdout.trim()}`,
      ],
    };
  }
  const trackingRef = `refs/remotes/${remote}/${targetBranch}`;
  const validTrackingRef = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "check-ref-format",
    trackingRef,
  ]);
  if (validTrackingRef.exitCode === 0) {
    yield* runGitCapture(repoRoot, ["update-ref", trackingRef, verifiedSha]).pipe(Effect.ignore);
  }
  return { ok: true as const, alreadySynced: false as const };
});

const landFastForwardTransaction = Effect.fn("projectHub.mergeTrain.landFastForwardTransaction")(
  function* (input: {
    readonly repoRoot: string;
    readonly targetBranch: string;
    readonly targetRef: string;
    readonly initialTargetOid: string;
    readonly verifiedSha: string;
    readonly allowDirtyTarget: boolean;
    readonly overrides?: RunMergeTrainOverrides | undefined;
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    if (input.overrides?.onBeforeRefPrepare) {
      yield* input.overrides.onBeforeRefPrepare();
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const stdoutLines = yield* Queue.unbounded<string, Cause.Done>();

        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "git",
            [
              "-c",
              "core.quotePath=false",
              "update-ref",
              "-m",
              `merge-train: fast-forward ${input.targetBranch} to ${input.verifiedSha.slice(0, 12)}`,
              "--stdin",
            ],
            {
              cwd: input.repoRoot,
              extendEnv: true,
              stdin: { stream: Stream.fromQueue(stdinQueue), endOnDone: true },
            },
          ),
        );

        const stderrFiber = yield* Stream.decodeText()(handle.stderr).pipe(
          Stream.runCollect,
          Effect.map((chunks) => chunks.join("")),
          Effect.orElseSucceed(() => ""),
          Effect.forkScoped,
        );
        const stdoutFiber = yield* Stream.decodeText()(handle.stdout).pipe(
          Stream.splitLines,
          Stream.runForEach((line) => Queue.offer(stdoutLines, line).pipe(Effect.asVoid)),
          Effect.ignore,
          Effect.ensuring(Queue.end(stdoutLines).pipe(Effect.ignore)),
          Effect.forkScoped,
        );

        let transactionFinished = false;
        const send = (commandText: string) =>
          Queue.offer(stdinQueue, encoder.encode(commandText)).pipe(Effect.asVoid);
        const readLine = Queue.take(stdoutLines).pipe(Effect.option);
        const closeAndCollect = Effect.gen(function* () {
          transactionFinished = true;
          yield* Queue.end(stdinQueue).pipe(Effect.ignore);
          const [exitCode, stderr] = yield* Effect.all(
            [
              handle.exitCode.pipe(Effect.orElseSucceed(() => 1)),
              Fiber.join(stderrFiber).pipe(Effect.orElseSucceed(() => "")),
              Fiber.join(stdoutFiber).pipe(Effect.ignore),
            ],
            { concurrency: "unbounded" },
          );
          return { exitCode, stderr: stderr.trim() };
        });
        const abortTransaction = Effect.gen(function* () {
          yield* send("abort\n").pipe(Effect.ignore);
          yield* readLine.pipe(Effect.ignore);
          return yield* closeAndCollect;
        });

        // Registered after spawn (LIFO) so fiber interruption aborts the prepared
        // transaction and lets git remove its lockfiles before spawn finalizer kills it.
        yield* Effect.addFinalizer(() =>
          transactionFinished
            ? Effect.void
            : Effect.gen(function* () {
                yield* send("abort\n").pipe(Effect.ignore);
                yield* Queue.end(stdinQueue).pipe(Effect.ignore);
                yield* handle.exitCode.pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
              }),
        );

        // Dereferencing `update HEAD <new> <old>` locks BOTH HEAD and its referent ref until
        // commit/abort, preventing concurrent branch switches or ref writes during read-tree.
        yield* send(`start\nupdate HEAD ${input.verifiedSha} ${input.initialTargetOid}\nprepare\n`);
        const startLine = yield* readLine;
        const prepareLine = yield* readLine;

        if (
          Option.getOrUndefined(startLine) !== "start: ok" ||
          Option.getOrUndefined(prepareLine) !== "prepare: ok"
        ) {
          const closed = yield* closeAndCollect;
          const detail =
            closed.stderr ||
            Option.getOrUndefined(prepareLine) ||
            Option.getOrUndefined(startLine) ||
            `git update-ref --stdin exited ${closed.exitCode}`;
          return {
            ok: false as const,
            refUpdated: false,
            checkoutUpdated: false,
            errors: [
              `TOCTOU abort: atomic ref transaction prepare for HEAD (${input.targetRef}) from ${input.initialTargetOid.slice(0, 12)} to ${input.verifiedSha.slice(0, 12)} failed: ${detail}`,
            ],
          };
        }

        if (input.overrides?.onAfterRefPrepare) {
          yield* input.overrides.onAfterRefPrepare();
        }

        const lockedHeadResult = yield* runGitCapture(input.repoRoot, [
          "--no-optional-locks",
          "symbolic-ref",
          "--quiet",
          "HEAD",
        ]);
        const lockedHeadRef = lockedHeadResult.exitCode === 0 ? lockedHeadResult.stdout.trim() : "";
        if (lockedHeadRef !== input.targetRef) {
          yield* abortTransaction;
          return {
            ok: false as const,
            refUpdated: false,
            checkoutUpdated: false,
            rollbackSucceeded: true,
            errors: [
              `Target repository switched branches before atomic update (expected "${input.targetRef}", found ${lockedHeadRef ? `"${lockedHeadRef}"` : "detached HEAD"}). Aborted prepared transaction with zero ref or working-tree mutations.`,
            ],
          };
        }

        if (!input.allowDirtyTarget) {
          const lockedDirtiness = yield* inspectWorkingTreeDirtiness(input.repoRoot);
          if (!lockedDirtiness.ok) {
            yield* abortTransaction;
            return {
              ok: false as const,
              refUpdated: false,
              checkoutUpdated: false,
              rollbackSucceeded: true,
              errors: [lockedDirtiness.error],
            };
          }
          if (lockedDirtiness.dirtyLines.length > 0) {
            yield* abortTransaction;
            return {
              ok: false as const,
              refUpdated: false,
              checkoutUpdated: false,
              rollbackSucceeded: true,
              errors: [
                `Target checkout became dirty before atomic update (${lockedDirtiness.dirtyLines.length} path(s)). Aborted prepared transaction with zero ref or working-tree mutations.`,
              ],
            };
          }
        }

        const applyReadTreeResult = yield* runGitCapture(input.repoRoot, [
          "read-tree",
          "-m",
          "-u",
          input.initialTargetOid,
          input.verifiedSha,
        ]);
        if (applyReadTreeResult.exitCode !== 0) {
          const readTreeDetail =
            applyReadTreeResult.stderr.trim() ||
            applyReadTreeResult.stdout.trim() ||
            `git read-tree exited ${applyReadTreeResult.exitCode}`;
          yield* abortTransaction;
          return {
            ok: false as const,
            refUpdated: false,
            checkoutUpdated: false,
            rollbackSucceeded: true,
            errors: [
              `Failed to update target index and working tree to ${input.verifiedSha.slice(0, 12)} (aborted prepared transaction; ${input.targetRef} remained at ${input.initialTargetOid.slice(0, 12)}): ${readTreeDetail}`,
            ],
          };
        }

        if (input.overrides?.onBeforeRefCommit) {
          yield* input.overrides.onBeforeRefCommit();
        }

        let commitLine: Option.Option<string>;
        let closed: { readonly exitCode: number; readonly stderr: string };
        if (input.overrides?.simulateRefCommitFailure) {
          closed = yield* abortTransaction;
          commitLine = Option.none();
        } else {
          yield* send("commit\n");
          commitLine = yield* readLine;
          closed = yield* closeAndCollect;
        }

        if (Option.getOrUndefined(commitLine) === "commit: ok" && closed.exitCode === 0) {
          return {
            ok: true as const,
            refUpdated: true,
            checkoutUpdated: true,
          };
        }

        const commitDetail =
          closed.stderr ||
          Option.getOrUndefined(commitLine) ||
          (input.overrides?.simulateRefCommitFailure
            ? "simulated ref commit failure"
            : `git update-ref --stdin commit exited ${closed.exitCode}`);
        const postCommitRefResult = yield* runGitCapture(input.repoRoot, [
          "--no-optional-locks",
          "rev-parse",
          "--verify",
          `${input.targetRef}^{commit}`,
        ]).pipe(
          Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" }) as CommandResult),
        );
        const postCommitOid =
          postCommitRefResult.exitCode === 0 ? postCommitRefResult.stdout.trim() : "";
        if (postCommitOid === input.verifiedSha) {
          return {
            ok: false as const,
            refUpdated: true,
            checkoutUpdated: true,
            errors: [
              `git update-ref commit reported an error (${commitDetail}), although ${input.targetRef} is now at ${input.verifiedSha.slice(0, 12)} and the working tree was updated. Verify git status before pushing.`,
            ],
          };
        }

        const revertTreeResult = yield* runGitCapture(input.repoRoot, [
          "read-tree",
          "-m",
          "-u",
          input.verifiedSha,
          input.initialTargetOid,
        ]).pipe(
          Effect.orElseSucceed(
            () =>
              ({
                exitCode: 1,
                stdout: "",
                stderr: "git read-tree rollback failed to spawn",
              }) as CommandResult,
          ),
        );
        if (revertTreeResult.exitCode === 0) {
          return {
            ok: false as const,
            refUpdated: false,
            checkoutUpdated: false,
            rollbackSucceeded: true,
            errors: [
              `Failed to commit prepared ref transaction for ${input.targetRef} (${commitDetail}); rolled back index and working tree to ${input.initialTargetOid.slice(0, 12)}.`,
            ],
          };
        }

        const revertDetail =
          revertTreeResult.stderr.trim() ||
          revertTreeResult.stdout.trim() ||
          `git read-tree exited ${revertTreeResult.exitCode}`;
        const recoveryHint = `Run "git reset --hard ${input.initialTargetOid}" to restore pre-merge state or "git merge --ff-only ${input.verifiedSha}" to complete landing.`;
        return {
          ok: false as const,
          refUpdated: false,
          checkoutUpdated: true,
          rollbackSucceeded: false,
          recoveryHint,
          errors: [
            `Failed to commit prepared ref transaction for ${input.targetRef} (${commitDetail}), and working-tree rollback to ${input.initialTargetOid.slice(0, 12)} FAILED (${revertDetail}). Manual recovery required: ${recoveryHint}`,
          ],
        };
      }),
    );
  },
);

const removeOwnedWorktreeRegistration = Effect.fn(
  "projectHub.mergeTrain.removeOwnedWorktreeRegistration",
)(function* (repoRoot: string, targetWorktreePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commonDirResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--git-common-dir",
  ]);
  if (commonDirResult.exitCode !== 0 || commonDirResult.stdout.trim().length === 0) {
    return { removed: false as const, locked: false as const };
  }
  const worktreesAdminDir = path.join(
    path.resolve(repoRoot, commonDirResult.stdout.trim()),
    "worktrees",
  );
  if (!(yield* fs.exists(worktreesAdminDir).pipe(Effect.orElseSucceed(() => false)))) {
    return { removed: false as const, locked: false as const };
  }

  const normalizedTargetDir = path.resolve(targetWorktreePath);
  const realTargetDir = yield* fs
    .realPath(normalizedTargetDir)
    .pipe(Effect.orElseSucceed(() => normalizedTargetDir));
  const targetGitFiles = new Set<string>([
    path.join(normalizedTargetDir, ".git"),
    path.join(realTargetDir, ".git"),
  ]);

  const entries = yield* fs
    .readDirectory(worktreesAdminDir)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  let removedAny = false;
  let foundLocked = false;

  for (const entryName of entries) {
    const entryDir = path.join(worktreesAdminDir, entryName);
    const gitdirFile = path.join(entryDir, "gitdir");
    const rawGitdir = yield* fs
      .readFileString(gitdirFile)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (rawGitdir === undefined) continue;
    const trimmedGitdir = rawGitdir.trim();
    if (trimmedGitdir.length === 0) continue;

    const resolvedGitdir = path.resolve(repoRoot, trimmedGitdir);
    const gitdirParent = path.dirname(resolvedGitdir);
    const realGitdirParent = yield* fs
      .realPath(gitdirParent)
      .pipe(Effect.orElseSucceed(() => gitdirParent));
    const canonicalGitdir = path.join(realGitdirParent, path.basename(resolvedGitdir));

    if (!targetGitFiles.has(resolvedGitdir) && !targetGitFiles.has(canonicalGitdir)) {
      continue;
    }

    const lockFile = path.join(entryDir, "locked");
    if (yield* fs.exists(lockFile).pipe(Effect.orElseSucceed(() => false))) {
      foundLocked = true;
      continue;
    }

    const removed = yield* fs.remove(entryDir, { recursive: true, force: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (removed) {
      removedAny = true;
    }
  }

  return { removed: removedAny, locked: foundLocked };
});

const cleanupOwnedWorktree = Effect.fn("projectHub.mergeTrain.cleanupOwnedWorktree")(function* (
  repoRoot: string,
  tempWorktreeContainer: string,
  worktreePath: string,
  keepWorktree: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  if (keepWorktree) {
    yield* Console.log(`Keeping isolated worktree at ${worktreePath} (--keep-worktree).`);
    return false;
  }

  const worktreeExistsBefore = yield* fs
    .exists(worktreePath)
    .pipe(Effect.orElseSucceed(() => true));
  const registrationBefore = yield* isWorktreeRegistered(repoRoot, worktreePath).pipe(
    Effect.orElseSucceed(() => ({ ok: false as const, registered: true, error: "unknown" })),
  );

  if (worktreeExistsBefore) {
    const worktreeInProgress = yield* detectInProgressGitOperation(worktreePath).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
    if (
      worktreeInProgress.some((marker) => marker.includes("rebase") || marker === "REBASE_HEAD")
    ) {
      yield* runGitCapture(worktreePath, ["rebase", "--abort"]).pipe(Effect.ignore);
    }
  }

  if (worktreeExistsBefore || registrationBefore.registered || !registrationBefore.ok) {
    yield* runGitCapture(repoRoot, ["worktree", "remove", "--force", worktreePath]).pipe(
      Effect.ignore,
    );
  }

  // Never run repo-wide `git worktree prune`; if this run's registration survived
  // `worktree remove --force` (for example after an interrupted add), remove only our own entry.
  const registrationMid = yield* isWorktreeRegistered(repoRoot, worktreePath).pipe(
    Effect.orElseSucceed(() => ({ ok: false as const, registered: true, error: "unknown" })),
  );
  let worktreeLocked = false;
  if (registrationMid.registered || !registrationMid.ok) {
    const registrationCleanup = yield* removeOwnedWorktreeRegistration(repoRoot, worktreePath).pipe(
      Effect.orElseSucceed(() => ({ removed: false as const, locked: false as const })),
    );
    worktreeLocked = registrationCleanup.locked;
  }

  if (!worktreeLocked) {
    const containerExistsMid = yield* fs
      .exists(tempWorktreeContainer)
      .pipe(Effect.orElseSucceed(() => true));
    if (containerExistsMid) {
      yield* fs.remove(tempWorktreeContainer, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }

  const [containerExistsAfter, worktreeExistsAfter, registrationAfter] = yield* Effect.all(
    [
      fs.exists(tempWorktreeContainer).pipe(Effect.orElseSucceed(() => true)),
      fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)),
      isWorktreeRegistered(repoRoot, worktreePath).pipe(
        Effect.orElseSucceed(() => ({ ok: false as const, registered: true, error: "unknown" })),
      ),
    ],
    { concurrency: 3 },
  );
  const worktreeCleanedUp =
    !containerExistsAfter &&
    !worktreeExistsAfter &&
    registrationAfter.ok &&
    !registrationAfter.registered;
  if (!worktreeCleanedUp) {
    yield* Console.error(
      `merge-train: Failed to completely clean up isolated worktree "${worktreePath}" (containerExists=${containerExistsAfter}, worktreeExists=${worktreeExistsAfter}, registered=${registrationAfter.registered}).`,
    );
  }
  return worktreeCleanedUp;
});

const isWorktreeRegistered = Effect.fn("projectHub.mergeTrain.isWorktreeRegistered")(function* (
  repoRoot: string,
  targetWorktreePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "worktree",
    "list",
    "--porcelain",
  ]);
  if (listResult.exitCode !== 0) {
    return {
      ok: false as const,
      registered: true,
      error: listResult.stderr.trim() || `git worktree list exited ${listResult.exitCode}`,
    };
  }
  const normalizedTarget = path.resolve(targetWorktreePath);
  const realTarget = yield* fs
    .realPath(normalizedTarget)
    .pipe(Effect.orElseSucceed(() => normalizedTarget));
  for (const rawLine of listResult.stdout.split(/\r?\n/u)) {
    if (!rawLine.startsWith("worktree ")) continue;
    const entryPath = rawLine.slice("worktree ".length).trim();
    if (entryPath.length === 0) continue;
    const normalizedEntry = path.resolve(entryPath);
    const realEntry = yield* fs
      .realPath(normalizedEntry)
      .pipe(Effect.orElseSucceed(() => normalizedEntry));
    if (
      normalizedEntry === normalizedTarget ||
      normalizedEntry === realTarget ||
      realEntry === normalizedTarget ||
      realEntry === realTarget
    ) {
      return { ok: true as const, registered: true };
    }
  }
  return { ok: true as const, registered: false };
});

const resolveCandidateOid = Effect.fn("projectHub.mergeTrain.resolveCandidateOid")(function* (
  repoRoot: string,
  options: Pick<MergeTrainOptions, "branch" | "commit">,
) {
  if (options.commit !== undefined) {
    const result = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "rev-parse",
      "--verify",
      `${options.commit}^{commit}`,
    ]);
    if (result.exitCode !== 0 || result.stdout.trim().length === 0) {
      return {
        ok: false as const,
        error: `Commit "${options.commit}" could not be resolved: ${result.stderr.trim() || "not found"}`,
      };
    }
    return { ok: true as const, oid: result.stdout.trim() };
  }

  const branchName = options.branch!;
  const localRefResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--verify",
    `refs/heads/${branchName}^{commit}`,
  ]);
  if (localRefResult.exitCode === 0 && localRefResult.stdout.trim().length > 0) {
    return { ok: true as const, oid: localRefResult.stdout.trim() };
  }

  const fallbackResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--verify",
    `${branchName}^{commit}`,
  ]);
  if (fallbackResult.exitCode !== 0 || fallbackResult.stdout.trim().length === 0) {
    return {
      ok: false as const,
      error: `Branch "${branchName}" could not be resolved: ${fallbackResult.stderr.trim() || "not found"}`,
    };
  }
  return { ok: true as const, oid: fallbackResult.stdout.trim() };
});

interface DiffSensitiveApprovalContext {
  readonly approvedHeadSha: string;
  readonly approvedPaths: ReadonlySet<string>;
  readonly allowedPathsSubset?: ReadonlySet<string> | undefined;
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const resolveMergeTrainMaintainerApproval = Effect.fn(
  "projectHub.mergeTrain.resolveMaintainerApproval",
)(function* (options: MergeTrainOptions, candidateOid: string, workingDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const hasFlagBinding =
    options.maintainerApprovedSha !== undefined ||
    (options.maintainerApprovedPaths !== undefined && options.maintainerApprovedPaths.length > 0);
  const hasFileBinding = options.maintainerApprovalFile !== undefined;
  const hasDirectBinding = options.maintainerApproval !== undefined;
  const bindingCount =
    (hasFlagBinding ? 1 : 0) + (hasFileBinding ? 1 : 0) + (hasDirectBinding ? 1 : 0);

  if (bindingCount > 1) {
    return {
      ok: false as const,
      error:
        "Refusing to merge: specify only one maintainer approval source (receipt file, SHA+paths flags, or programmatic approval).",
    };
  }

  if (bindingCount === 0) {
    if (options.maintainerApproved) {
      return {
        ok: false as const,
        error:
          "Refusing to merge: --maintainer-approved requires commit-and-path binding via --maintainer-approval-file <path> or --maintainer-approved-sha <sha> with --maintainer-approved-path <path>.",
      };
    }
    return { ok: true as const, context: null as DiffSensitiveApprovalContext | null };
  }

  let approval: MergeTrainMaintainerApproval;
  if (options.maintainerApproval !== undefined) {
    approval = options.maintainerApproval;
  } else if (options.maintainerApprovalFile !== undefined) {
    const resolvedFile = path.resolve(workingDirectory, options.maintainerApprovalFile);
    const rawContent = yield* fs.readFileString(resolvedFile).pipe(
      Effect.map((content) => ({ ok: true as const, content })),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          error: `Refusing to merge: failed to read maintainer approval file "${resolvedFile}": ${String(error)}`,
        }),
      ),
    );
    if (!rawContent.ok) {
      return rawContent;
    }
    const decodedJson = decodeUnknownJson(rawContent.content);
    if (Option.isNone(decodedJson)) {
      return {
        ok: false as const,
        error: `Refusing to merge: invalid JSON in maintainer approval file "${resolvedFile}".`,
      };
    }
    const parsed = decodedJson.value;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false as const,
        error: `Refusing to merge: maintainer approval file "${resolvedFile}" must contain a JSON object.`,
      };
    }
    const record = parsed as Record<string, unknown>;
    const rawDecision =
      typeof record.decision === "string"
        ? record.decision
        : typeof record.state === "string"
          ? record.state
          : "";
    if (rawDecision !== "approved" && rawDecision !== "rejected" && rawDecision !== "pending") {
      return {
        ok: false as const,
        error: `Refusing to merge: maintainer approval receipt has invalid decision/state "${rawDecision || "(missing)"}".`,
      };
    }
    const nestedApproval =
      record.approval !== null &&
      typeof record.approval === "object" &&
      !Array.isArray(record.approval)
        ? (record.approval as Record<string, unknown>)
        : null;
    const rawSha =
      typeof record.approvedHeadSha === "string"
        ? record.approvedHeadSha
        : typeof nestedApproval?.approvedHeadSha === "string"
          ? nestedApproval.approvedHeadSha
          : typeof record.candidateHeadSha === "string"
            ? record.candidateHeadSha
            : "";
    const rawPaths = Array.isArray(record.approvedPaths)
      ? record.approvedPaths
      : Array.isArray(nestedApproval?.approvedPaths)
        ? nestedApproval.approvedPaths
        : Array.isArray(record.sensitiveForkReleasePaths)
          ? record.sensitiveForkReleasePaths
          : [];
    const approvedPaths = rawPaths.filter((entry): entry is string => typeof entry === "string");
    approval = {
      decision: rawDecision,
      approvedHeadSha: rawSha,
      approvedPaths,
    };
  } else {
    const sha = options.maintainerApprovedSha?.trim() ?? "";
    const paths = options.maintainerApprovedPaths ?? [];
    if (!FULL_COMMIT_SHA_PATTERN.test(sha) || paths.length === 0) {
      return {
        ok: false as const,
        error:
          "Refusing to merge: --maintainer-approved-sha must be a full commit SHA paired with at least one --maintainer-approved-path.",
      };
    }
    approval = {
      decision: "approved",
      approvedHeadSha: sha,
      approvedPaths: paths,
    };
  }

  if (approval.decision === "rejected") {
    return {
      ok: false as const,
      error: `Refusing to merge: maintainer review decision is "rejected" for commit ${approval.approvedHeadSha || candidateOid}.`,
    };
  }
  if (approval.decision !== "approved") {
    return {
      ok: false as const,
      error: `Refusing to merge: maintainer review decision is "${approval.decision}" (must be "approved").`,
    };
  }

  const approvedHeadSha = approval.approvedHeadSha.trim();
  if (!FULL_COMMIT_SHA_PATTERN.test(approvedHeadSha)) {
    return {
      ok: false as const,
      error: `Refusing to merge: maintainer approval approvedHeadSha "${approvedHeadSha}" is not a full commit SHA.`,
    };
  }
  if (approvedHeadSha.toLowerCase() !== candidateOid.toLowerCase()) {
    return {
      ok: false as const,
      error: `Refusing to merge: candidate commit ${candidateOid} does not match maintainer-approved commit ${approvedHeadSha} (branch moved after review).`,
    };
  }

  const approvedPaths = new Set(
    approval.approvedPaths
      .map((entry) => normalizeGitApprovalPathPreservingWhitespace(entry))
      .filter((entry) => entry.length > 0),
  );
  if (approvedPaths.size === 0) {
    return {
      ok: false as const,
      error: `Refusing to merge: maintainer approval for commit ${approvedHeadSha} lists no approved sensitive paths.`,
    };
  }

  return {
    ok: true as const,
    context: {
      approvedHeadSha,
      approvedPaths,
    } satisfies DiffSensitiveApprovalContext,
  };
});

interface GitTreeEntrySnapshot {
  readonly exists: boolean;
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
}

const inspectGitTreeEntry = Effect.fn("projectHub.mergeTrain.inspectGitTreeEntry")(function* (
  cwd: string,
  rev: string,
  repoPath: string,
) {
  const result = yield* runGitCapture(cwd, [
    "--no-optional-locks",
    "ls-tree",
    "-z",
    "--full-tree",
    rev,
    "--",
    repoPath,
  ]);
  if (result.exitCode !== 0) {
    return {
      ok: false as const,
      error: `Failed to inspect git tree entry for "${repoPath}" at ${rev.slice(0, 12)}: ${result.stderr.trim() || `git ls-tree exited ${result.exitCode}`}`,
    };
  }
  const rawRecord = result.stdout.split("\0").find((entry) => entry.length > 0);
  if (rawRecord === undefined) {
    return {
      ok: true as const,
      entry: { exists: false, mode: "", type: "", oid: "" } satisfies GitTreeEntrySnapshot,
    };
  }
  const tabIndex = rawRecord.indexOf("\t");
  const header = tabIndex === -1 ? rawRecord : rawRecord.slice(0, tabIndex);
  const [mode = "", type = "", oid = ""] = header.trim().split(/\s+/u);
  if (mode.length === 0 || type.length === 0 || !FULL_COMMIT_SHA_PATTERN.test(oid)) {
    return {
      ok: false as const,
      error: `Unexpected git ls-tree output for "${repoPath}" at ${rev.slice(0, 12)}: "${rawRecord}"`,
    };
  }
  return {
    ok: true as const,
    entry: { exists: true, mode, type, oid } satisfies GitTreeEntrySnapshot,
  };
});

function sameGitTreeEntry(a: GitTreeEntrySnapshot, b: GitTreeEntrySnapshot): boolean {
  return a.exists === b.exists && a.mode === b.mode && a.type === b.type && a.oid === b.oid;
}

const verifyApprovedSensitivePathsMatchCandidate = Effect.fn(
  "projectHub.mergeTrain.verifyApprovedSensitivePathsMatchCandidate",
)(function* (input: {
  readonly cwd: string;
  readonly candidateOid: string;
  readonly rebasedHeadRef: string;
  readonly initialTargetOid: string;
  readonly targetBranch: string;
  readonly sensitivePaths: ReadonlyArray<string>;
}) {
  const uniquePaths = Array.from(new Set(input.sensitivePaths));
  if (uniquePaths.length === 0) {
    return { ok: true as const };
  }

  const driftedPaths: Array<string> = [];
  for (const repoPath of uniquePaths) {
    const [candidateTree, rebasedTree] = yield* Effect.all([
      inspectGitTreeEntry(input.cwd, input.candidateOid, repoPath),
      inspectGitTreeEntry(input.cwd, input.rebasedHeadRef, repoPath),
    ]);
    if (!candidateTree.ok) {
      return { ok: false as const, driftedPaths: [repoPath], error: candidateTree.error };
    }
    if (!rebasedTree.ok) {
      return { ok: false as const, driftedPaths: [repoPath], error: rebasedTree.error };
    }
    if (!sameGitTreeEntry(candidateTree.entry, rebasedTree.entry)) {
      driftedPaths.push(repoPath);
    }
  }

  if (driftedPaths.length > 0) {
    return {
      ok: false as const,
      driftedPaths,
      error: `Refusing to merge: sensitive fork-owned release path(s) changed during rebase onto "${input.targetBranch}" (${input.initialTargetOid.slice(0, 12)}) and no longer match maintainer-approved commit ${input.candidateOid.slice(0, 12)}: ${driftedPaths.join(", ")}. Rebase onto "${input.targetBranch}" and obtain fresh maintainer approval for the updated commit.`,
    };
  }

  // If the candidate has multiple commits, also ensure target did not alter any approved sensitive
  // path after the merge-base (which could alter intermediate rebased commits even if HEAD matched).
  const rebasedCountResult = yield* runGitCapture(input.cwd, [
    "--no-optional-locks",
    "rev-list",
    "--count",
    `${input.initialTargetOid}..${input.rebasedHeadRef}`,
  ]);
  const rebasedCount = Number.parseInt(rebasedCountResult.stdout.trim(), 10);
  if (Number.isFinite(rebasedCount) && rebasedCount > 1) {
    const mergeBaseResult = yield* runGitCapture(input.cwd, [
      "--no-optional-locks",
      "merge-base",
      input.initialTargetOid,
      input.candidateOid,
    ]);
    const mergeBaseOid = mergeBaseResult.stdout.trim();
    if (mergeBaseResult.exitCode === 0 && FULL_COMMIT_SHA_PATTERN.test(mergeBaseOid)) {
      const targetDrifted: Array<string> = [];
      for (const repoPath of uniquePaths) {
        const [baseTree, targetTree] = yield* Effect.all([
          inspectGitTreeEntry(input.cwd, mergeBaseOid, repoPath),
          inspectGitTreeEntry(input.cwd, input.initialTargetOid, repoPath),
        ]);
        if (!baseTree.ok) {
          return { ok: false as const, driftedPaths: [repoPath], error: baseTree.error };
        }
        if (!targetTree.ok) {
          return { ok: false as const, driftedPaths: [repoPath], error: targetTree.error };
        }
        if (!sameGitTreeEntry(baseTree.entry, targetTree.entry)) {
          targetDrifted.push(repoPath);
        }
      }
      if (targetDrifted.length > 0) {
        return {
          ok: false as const,
          driftedPaths: targetDrifted,
          error: `Refusing to merge: target "${input.targetBranch}" (${input.initialTargetOid.slice(0, 12)}) modified approved sensitive fork-owned release path(s) since merge-base: ${targetDrifted.join(", ")}. Rebase onto "${input.targetBranch}" and obtain fresh maintainer approval.`,
        };
      }
    }
  }

  return { ok: true as const };
});

function parseDiffRevRange(revRange: string): {
  readonly baseOid: string;
  readonly headRef: string;
} | null {
  const threeDotIdx = revRange.indexOf("...");
  if (threeDotIdx !== -1) {
    const baseOid = revRange.slice(0, threeDotIdx);
    const headRef = revRange.slice(threeDotIdx + 3);
    return baseOid.length > 0 && headRef.length > 0 ? { baseOid, headRef } : null;
  }
  const twoDotIdx = revRange.indexOf("..");
  if (twoDotIdx !== -1) {
    const baseOid = revRange.slice(0, twoDotIdx);
    const headRef = revRange.slice(twoDotIdx + 2);
    return baseOid.length > 0 && headRef.length > 0 ? { baseOid, headRef } : null;
  }
  return null;
}

const collectCommitRangeChangedPaths = Effect.fn(
  "projectHub.mergeTrain.collectCommitRangeChangedPaths",
)(function* (cwd: string, revRange: string) {
  const parsedRange = parseDiffRevRange(revRange);
  if (parsedRange === null) {
    return {
      ok: false as const,
      paths: [] as ReadonlyArray<string>,
      error: `Invalid revision range "${revRange}" for per-commit audit.`,
    };
  }
  const { baseOid, headRef } = parsedRange;
  const commitRange = baseOid === EMPTY_TREE_OID ? headRef : `${baseOid}..${headRef}`;
  const collected: Array<string> = [];

  // Inspect every non-merge commit (including root commits) so edit+revert pairs cannot cancel out.
  const logResult = yield* runGitCapture(cwd, [
    "--no-optional-locks",
    "log",
    "--no-merges",
    "--format=",
    "--name-only",
    "-z",
    "--no-renames",
    "--root",
    commitRange,
  ]);
  if (logResult.exitCode !== 0) {
    return {
      ok: false as const,
      paths: [] as ReadonlyArray<string>,
      error: `Failed to inspect per-commit paths for ${commitRange}: ${logResult.stderr.trim() || `git log exited ${logResult.exitCode}`}`,
    };
  }
  for (const entry of parseNulSeparatedPaths(logResult.stdout)) {
    collected.push(entry);
  }

  // Also inspect every merge commit so evil merges and merge-reverts cannot hide sensitive edits.
  const mergesResult = yield* runGitCapture(cwd, [
    "--no-optional-locks",
    "rev-list",
    "--merges",
    "--parents",
    commitRange,
  ]);
  if (mergesResult.exitCode !== 0) {
    return {
      ok: false as const,
      paths: [] as ReadonlyArray<string>,
      error: `Failed to inspect merge commits for ${commitRange}: ${mergesResult.stderr.trim() || `git rev-list exited ${mergesResult.exitCode}`}`,
    };
  }
  for (const line of parseNonEmptyLines(mergesResult)) {
    const parts = line.split(/\s+/u).filter((part) => part.length > 0);
    const mergeOid = parts[0];
    const parentOids = parts.slice(1);
    if (!mergeOid) continue;

    const combinedResult = yield* runGitCapture(cwd, [
      "--no-optional-locks",
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      "--no-renames",
      "-c",
      mergeOid,
    ]);
    if (combinedResult.exitCode !== 0) {
      return {
        ok: false as const,
        paths: [] as ReadonlyArray<string>,
        error: `Failed to inspect merge commit ${mergeOid.slice(0, 12)}: ${combinedResult.stderr.trim() || `git diff-tree exited ${combinedResult.exitCode}`}`,
      };
    }
    for (const entry of parseNulSeparatedPaths(combinedResult.stdout)) {
      collected.push(entry);
    }

    for (const parentOid of parentOids) {
      const parentOnBaseLineage =
        baseOid === EMPTY_TREE_OID || (yield* isCommitAncestor(cwd, baseOid, parentOid));
      if (!parentOnBaseLineage) continue;
      const parentDiff = yield* runGitCapture(cwd, [
        "--no-optional-locks",
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        parentOid,
        mergeOid,
      ]);
      if (parentDiff.exitCode !== 0) {
        return {
          ok: false as const,
          paths: [] as ReadonlyArray<string>,
          error: `Failed to inspect merge parent diff ${parentOid.slice(0, 12)}..${mergeOid.slice(0, 12)}: ${parentDiff.stderr.trim() || `git diff exited ${parentDiff.exitCode}`}`,
        };
      }
      for (const entry of parseNulSeparatedPaths(parentDiff.stdout)) {
        collected.push(entry);
      }
    }
  }

  return { ok: true as const, paths: collected };
});

const auditDiffProtectedPaths = Effect.fn("projectHub.mergeTrain.auditDiffProtectedPaths")(
  function* (
    cwd: string,
    revRange: string,
    approvalContext: DiffSensitiveApprovalContext | null = null,
  ) {
    const diffResult = yield* runGitCapture(cwd, [
      "--no-optional-locks",
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      revRange,
    ]);
    if (diffResult.exitCode !== 0) {
      return {
        ok: false as const,
        touched: [] as ReadonlyArray<string>,
        touchedSensitiveForkRelease: [] as ReadonlyArray<string>,
        touchedSensitiveForkReleaseRaw: [] as ReadonlyArray<string>,
        error: `Failed to inspect changed paths for ${revRange}: ${diffResult.stderr.trim() || `git diff exited ${diffResult.exitCode}`}`,
      };
    }
    const perCommitResult = yield* collectCommitRangeChangedPaths(cwd, revRange);
    if (!perCommitResult.ok) {
      return {
        ok: false as const,
        touched: [] as ReadonlyArray<string>,
        touchedSensitiveForkRelease: [] as ReadonlyArray<string>,
        touchedSensitiveForkReleaseRaw: [] as ReadonlyArray<string>,
        error: perCommitResult.error,
      };
    }
    const changedPaths = [...parseNulSeparatedPaths(diffResult.stdout), ...perCommitResult.paths];
    const classified = classifyProjectHubRepoPaths(changedPaths);
    const touched = classified.protectedUpstreamPaths;
    const touchedSensitiveForkRelease = classified.sensitiveForkReleasePaths;
    // Preserve exact raw Git paths (including trailing whitespace) for approval matching and literal ls-tree lookup.
    const touchedSensitiveForkReleaseRaw = Array.from(
      new Set(
        changedPaths.filter((entry) => {
          const single = classifyProjectHubRepoPaths([entry]);
          return (
            single.protectedUpstreamPaths.length === 0 &&
            single.sensitiveForkReleasePaths.length > 0
          );
        }),
      ),
    );
    if (touched.length > 0) {
      const forkNote =
        touchedSensitiveForkRelease.length > 0
          ? ` (also modifies sensitive fork-owned release path(s): ${touchedSensitiveForkRelease.join(", ")})`
          : "";
      return {
        ok: false as const,
        touched,
        touchedSensitiveForkRelease,
        touchedSensitiveForkReleaseRaw,
        error: `Refusing to merge: protected upstream path(s) modified: ${touched.join(", ")}${forkNote}`,
      };
    }
    if (touchedSensitiveForkReleaseRaw.length > 0) {
      if (approvalContext === null) {
        return {
          ok: false as const,
          touched: [] as ReadonlyArray<string>,
          touchedSensitiveForkRelease,
          touchedSensitiveForkReleaseRaw,
          error: `Refusing to merge without commit-and-path-bound maintainer review: sensitive fork-owned release/deploy/signing/brand path(s) modified in ${revRange}: ${touchedSensitiveForkReleaseRaw.join(", ")}. Re-run with --maintainer-approval-file <receipt.json> or --maintainer-approved --maintainer-approved-sha <sha> --maintainer-approved-path <path> after explicit maintainer review.`,
        };
      }
      const unapprovedPaths = touchedSensitiveForkReleaseRaw.filter(
        (entry) =>
          !approvalContext.approvedPaths.has(entry) ||
          (approvalContext.allowedPathsSubset !== undefined &&
            !approvalContext.allowedPathsSubset.has(entry)),
      );
      if (unapprovedPaths.length > 0) {
        return {
          ok: false as const,
          touched: [] as ReadonlyArray<string>,
          touchedSensitiveForkRelease,
          touchedSensitiveForkReleaseRaw,
          error: `Refusing to merge: sensitive fork-owned release path(s) not covered by maintainer approval for commit ${approvalContext.approvedHeadSha}: ${unapprovedPaths.join(", ")}.`,
        };
      }
    }
    return {
      ok: true as const,
      touched: [] as ReadonlyArray<string>,
      touchedSensitiveForkRelease,
      touchedSensitiveForkReleaseRaw,
    };
  },
);

const runVpStepInWorktree = Effect.fn("projectHub.mergeTrain.runVpStep")(function* (
  worktreePath: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  overrides?: RunMergeTrainOverrides,
) {
  if (overrides?.runVpCheck) {
    return yield* overrides.runVpCheck({ worktreePath, args, env });
  }
  const platform = yield* HostProcess.Platform;
  const [command, commandArgs] = vitePlusCommand(args, platform);
  return yield* runCommandCapture({
    command,
    args: commandArgs,
    cwd: worktreePath,
    env,
  });
});

export const runMergeTrain = Effect.fn("projectHub.mergeTrain.run")(function* (
  options: MergeTrainOptions,
  overrides?: RunMergeTrainOverrides,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const baseEnv = yield* HostProcess.Environment;

  const candidateRef = options.branch ?? options.commit ?? "";
  const requestedRepoDir = path.resolve(workingDirectory, options.repo ?? ".");

  // Shares the enclosing mergeTrain.run span.
  const fail = Effect.fnUntraced(function* (
    errors: ReadonlyArray<string>,
    extra?: Partial<MergeTrainResult>,
  ) {
    for (const message of errors) {
      yield* Console.error(`merge-train: ${message}`);
    }
    return {
      ok: false,
      dryRun: options.dryRun,
      targetBranch: options.target,
      candidateRef,
      errors,
      ...extra,
    } satisfies MergeTrainResult;
  });

  const targetRef = `refs/heads/${options.target}`;

  // 1. Resolve target git repository root.
  const topLevelResult = yield* runGitCapture(requestedRepoDir, [
    "--no-optional-locks",
    "rev-parse",
    "--show-toplevel",
  ]);
  if (topLevelResult.exitCode !== 0 || topLevelResult.stdout.trim().length === 0) {
    return yield* fail([
      `Directory "${requestedRepoDir}" is not inside a git worktree: ${topLevelResult.stderr.trim() || "git rev-parse --show-toplevel failed"}`,
    ]);
  }
  const rawRepoRoot = topLevelResult.stdout.trim();
  const repoRoot = yield* fs
    .realPath(rawRepoRoot)
    .pipe(Effect.orElseSucceed(() => path.resolve(rawRepoRoot)));

  // 2. Verify target checkout state: no in-progress git op, on --target branch, clean working tree.
  const inProgressOps = yield* detectInProgressGitOperation(repoRoot);
  if (inProgressOps.length > 0) {
    return yield* fail(
      [
        `Target repository "${repoRoot}" has an in-progress git operation (${inProgressOps.join(", ")}). Complete or abort it before running merge-train.`,
      ],
      { repoRoot },
    );
  }

  const headRefResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "symbolic-ref",
    "--quiet",
    "HEAD",
  ]);
  const currentHeadRef = headRefResult.exitCode === 0 ? headRefResult.stdout.trim() : "";
  if (currentHeadRef !== targetRef) {
    return yield* fail(
      [
        `Target repository "${repoRoot}" must be checked out on branch "${options.target}" (currently ${currentHeadRef ? `"${currentHeadRef}"` : "detached HEAD"}).`,
      ],
      { repoRoot },
    );
  }

  const preflightDirtiness = yield* inspectWorkingTreeDirtiness(repoRoot);
  if (!preflightDirtiness.ok) {
    return yield* fail([preflightDirtiness.error], { repoRoot });
  }
  if (preflightDirtiness.dirtyLines.length > 0 && !options.allowDirtyTarget) {
    const sample = preflightDirtiness.dirtyLines.slice(0, 5).join("; ");
    return yield* fail(
      [
        `Target checkout "${repoRoot}" has uncommitted changes (${preflightDirtiness.dirtyLines.length} path(s): ${sample}). Clean or stash changes, or pass --allow-dirty-target.`,
      ],
      { repoRoot },
    );
  }

  // 3. Verify remote safety BEFORE mutating anything (unless --skip-push).
  let verifiedPushUrl: string | undefined;
  if (!options.skipPush) {
    const resolvedPush = yield* resolveAndVerifyPushDestination(repoRoot, options.remote);
    if (!resolvedPush.ok) {
      return yield* fail(resolvedPush.errors, { repoRoot });
    }
    verifiedPushUrl = resolvedPush.verifiedPushUrl;
  }

  // 4. Resolve target HEAD and candidate commit OIDs.
  const targetOidResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--verify",
    `${targetRef}^{commit}`,
  ]);
  if (targetOidResult.exitCode !== 0 || targetOidResult.stdout.trim().length === 0) {
    return yield* fail(
      [
        `Target branch "${options.target}" could not be resolved: ${targetOidResult.stderr.trim() || "not found"}`,
      ],
      { repoRoot },
    );
  }
  const initialTargetOid = targetOidResult.stdout.trim();

  const resolvedCandidate = yield* resolveCandidateOid(repoRoot, options);
  if (!resolvedCandidate.ok) {
    return yield* fail([resolvedCandidate.error], { repoRoot, initialTargetOid });
  }
  const candidateOid = resolvedCandidate.oid;

  const resolvedApproval = yield* resolveMergeTrainMaintainerApproval(
    options,
    candidateOid,
    workingDirectory,
  );
  if (!resolvedApproval.ok) {
    return yield* fail([resolvedApproval.error], { repoRoot, initialTargetOid, candidateOid });
  }
  const candidateApprovalContext = resolvedApproval.context;

  // 5. Preflight protected-path audit on candidate diff relative to merge-base with target.
  const preflightProtected = yield* auditDiffProtectedPaths(
    repoRoot,
    `${initialTargetOid}...${candidateOid}`,
    candidateApprovalContext,
  );
  if (!preflightProtected.ok) {
    return yield* fail([preflightProtected.error], {
      repoRoot,
      initialTargetOid,
      candidateOid,
      touchedProtectedPaths: preflightProtected.touched,
      ...(preflightProtected.touchedSensitiveForkRelease.length > 0
        ? { touchedSensitiveForkReleasePaths: preflightProtected.touchedSensitiveForkRelease }
        : {}),
    });
  }

  // Check if candidate is already contained in target.
  const ancestorCheck = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "merge-base",
    "--is-ancestor",
    candidateOid,
    initialTargetOid,
  ]);
  const alreadyUpToDate = ancestorCheck.exitCode === 0;

  // 6. Handle --dry-run with zero mutations.
  if (options.dryRun) {
    const siblingParent = resolveMergeTrainWorktreeParent(repoRoot);
    const previewWorktreePath = path.join(siblingParent, ".t3-merge-train-<unique>", "worktree");
    const plannedCommands = planMergeTrainCommands(options, {
      worktreePath: previewWorktreePath,
      candidateOid,
      targetOid: initialTargetOid,
      ...(verifiedPushUrl !== undefined ? { verifiedPushUrl } : {}),
    });

    yield* Console.log("Merge-train dry-run validated (zero mutations performed):");
    yield* Console.log(`  Repo:      ${repoRoot}`);
    yield* Console.log(`  Target:    ${options.target} (${initialTargetOid.slice(0, 12)})`);
    yield* Console.log(`  Candidate: ${candidateRef} (${candidateOid.slice(0, 12)})`);
    yield* Console.log(
      `  Push:      ${options.skipPush ? "skipped (--skip-push)" : `${options.remote}/${options.target} (${verifiedPushUrl})`}`,
    );
    yield* Console.log("  Protected: clean (0 protected paths touched)");
    if (preflightProtected.touchedSensitiveForkRelease.length > 0) {
      yield* Console.log(
        `  Fork release (maintainer-approved): ${preflightProtected.touchedSensitiveForkRelease.join(", ")}`,
      );
    }
    if (alreadyUpToDate) {
      yield* Console.log(
        options.skipPush
          ? `  Status:    Candidate is already an ancestor of ${options.target}; live run would be a no-op.`
          : `  Status:    Candidate is already an ancestor of ${options.target}; live run would skip rebase/merge and ensure ${options.remote}/${options.target} is pushed.`,
      );
    }
    yield* Console.log("Execution plan:");
    for (const step of plannedCommands) {
      yield* Console.log(`  - ${step.label}: ${formatPlannedCommand(step)}`);
    }

    return {
      ok: true,
      dryRun: true,
      alreadyUpToDate,
      repoRoot,
      targetBranch: options.target,
      candidateRef,
      initialTargetOid,
      candidateOid,
      plannedCommands,
      touchedProtectedPaths: [],
      ...(preflightProtected.touchedSensitiveForkRelease.length > 0
        ? { touchedSensitiveForkReleasePaths: preflightProtected.touchedSensitiveForkRelease }
        : {}),
      errors: [],
    } satisfies MergeTrainResult;
  }

  if (alreadyUpToDate) {
    if (options.skipPush) {
      yield* Console.log(
        `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) is already contained in "${options.target}" (${initialTargetOid.slice(0, 12)}). Nothing to merge.`,
      );
      return {
        ok: true,
        dryRun: false,
        alreadyUpToDate: true,
        repoRoot,
        targetBranch: options.target,
        candidateRef,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
        touchedProtectedPaths: [],
        errors: [],
      } satisfies MergeTrainResult;
    }

    const reVerifiedPush = yield* resolveAndVerifyPushDestination(
      repoRoot,
      options.remote,
      verifiedPushUrl,
    );
    if (!reVerifiedPush.ok) {
      return yield* fail(reVerifiedPush.errors, {
        repoRoot,
        alreadyUpToDate: true,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
      });
    }

    const remoteTipCheck = yield* inspectRemoteTargetTip(
      repoRoot,
      options.remote,
      options.target,
      reVerifiedPush.verifiedPushUrl,
      overrides,
    );
    if (!remoteTipCheck.ok) {
      return yield* fail(
        [
          `Candidate "${candidateRef}" is already in "${options.target}" (${initialTargetOid.slice(0, 12)}), but ${remoteTipCheck.error}`,
        ],
        {
          repoRoot,
          alreadyUpToDate: true,
          initialTargetOid,
          candidateOid,
          verifiedSha: initialTargetOid,
          pushed: false,
        },
      );
    }

    const remoteTargetOid = remoteTipCheck.remoteTargetOid;
    if (remoteTargetOid === initialTargetOid) {
      yield* Console.log(
        `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) is already contained in "${options.target}" and synced on ${options.remote}/${options.target} (${initialTargetOid.slice(0, 12)}).`,
      );
      return {
        ok: true,
        dryRun: false,
        alreadyUpToDate: true,
        repoRoot,
        targetBranch: options.target,
        candidateRef,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
        touchedProtectedPaths: [],
        errors: [],
      } satisfies MergeTrainResult;
    }

    const allowCreateRemoteBranch = Boolean(options.allowCreateRemoteBranch);
    let retryAuditBaseOid: string;
    let retryCheckChangedBaseOid: string;
    let retryVerifiedBaseOid: string | undefined;
    let retryExpectedRemoteExisted: boolean;

    if (remoteTargetOid === undefined) {
      if (!allowCreateRemoteBranch) {
        return yield* fail(
          [
            `Remote branch "${options.remote}/${options.target}" does not exist on "${options.remote}". Push an initial baseline branch first, or re-run with --allow-create-remote-branch (optionally with --base <ref>) to audit and create it.`,
          ],
          {
            repoRoot,
            alreadyUpToDate: true,
            initialTargetOid,
            candidateOid,
            verifiedSha: initialTargetOid,
            pushed: false,
          },
        );
      }
      const baseline = yield* resolveCreateRemoteBranchBaseline({
        repoRoot,
        remote: options.remote,
        targetBranch: options.target,
        initialTargetOid,
        verifiedPushUrl: reVerifiedPush.verifiedPushUrl,
        explicitBase: options.base,
        overrides,
      });
      if (!baseline.ok) {
        return yield* fail([baseline.error], {
          repoRoot,
          alreadyUpToDate: true,
          initialTargetOid,
          candidateOid,
          verifiedSha: initialTargetOid,
          pushed: false,
        });
      }
      retryAuditBaseOid = baseline.auditBaseOid;
      retryCheckChangedBaseOid = baseline.checkChangedBaseOid;
      retryVerifiedBaseOid = baseline.verifiedBaseOid;
      retryExpectedRemoteExisted = false;
    } else {
      const remoteIsAncestor = yield* isCommitAncestor(repoRoot, remoteTargetOid, initialTargetOid);
      if (!remoteIsAncestor) {
        return yield* fail(
          [
            `Remote "${options.remote}/${options.target}" is at ${remoteTargetOid.slice(0, 12)}, which is not an ancestor of local "${options.target}" (${initialTargetOid.slice(0, 12)}). Fetch and reconcile before pushing.`,
          ],
          {
            repoRoot,
            alreadyUpToDate: true,
            initialTargetOid,
            candidateOid,
            verifiedSha: initialTargetOid,
            pushed: false,
          },
        );
      }
      retryAuditBaseOid = remoteTargetOid;
      retryCheckChangedBaseOid = remoteTargetOid;
      retryVerifiedBaseOid = remoteTargetOid;
      retryExpectedRemoteExisted = true;
    }

    const retryApprovalContext =
      candidateApprovalContext !== null &&
      initialTargetOid.toLowerCase() === candidateApprovalContext.approvedHeadSha.toLowerCase()
        ? candidateApprovalContext
        : null;
    const outgoingProtected = yield* auditDiffProtectedPaths(
      repoRoot,
      `${retryAuditBaseOid}..${initialTargetOid}`,
      retryApprovalContext,
    );
    if (!outgoingProtected.ok) {
      return yield* fail([outgoingProtected.error], {
        repoRoot,
        alreadyUpToDate: true,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
        touchedProtectedPaths: outgoingProtected.touched,
        ...(outgoingProtected.touchedSensitiveForkRelease.length > 0
          ? { touchedSensitiveForkReleasePaths: outgoingProtected.touchedSensitiveForkRelease }
          : {}),
      });
    }

    const outgoingDiffCheck = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "diff",
      "--check",
      `${retryAuditBaseOid}..${initialTargetOid}`,
    ]);
    if (outgoingDiffCheck.exitCode !== 0) {
      const detail = outgoingDiffCheck.stdout.trim() || outgoingDiffCheck.stderr.trim();
      return yield* fail(
        [
          `git diff --check ${retryAuditBaseOid.slice(0, 12)}..${initialTargetOid.slice(0, 12)} failed: ${detail}`,
        ],
        {
          repoRoot,
          alreadyUpToDate: true,
          initialTargetOid,
          candidateOid,
          verifiedSha: initialTargetOid,
          pushed: false,
        },
      );
    }

    const siblingParent = resolveMergeTrainWorktreeParent(repoRoot);
    const retryContainer = yield* fs.makeTempDirectory({
      directory: siblingParent,
      prefix: ".t3-merge-train-",
    });
    const retryWorktreePath = path.join(retryContainer, "worktree");
    let retryWorktreeCleanedUp = false;

    const cleanupRetryWorktree = Effect.gen(function* () {
      retryWorktreeCleanedUp = yield* cleanupOwnedWorktree(
        repoRoot,
        retryContainer,
        retryWorktreePath,
        options.keepWorktree,
      );
    });

    const verifyAndPushRetry = Effect.gen(function* () {
      const addResult = yield* runGitCapture(repoRoot, [
        "worktree",
        "add",
        "--detach",
        retryWorktreePath,
        initialTargetOid,
      ]);
      if (addResult.exitCode !== 0) {
        return yield* fail(
          [
            `Failed to create isolated sibling worktree at "${retryWorktreePath}": ${addResult.stderr.trim() || addResult.stdout.trim()}`,
          ],
          {
            repoRoot,
            alreadyUpToDate: true,
            initialTargetOid,
            candidateOid,
            verifiedSha: initialTargetOid,
            worktreePath: retryWorktreePath,
            pushed: false,
          },
        );
      }

      const checkEnv = buildMergeTrainCheckEnv(baseEnv);
      if (!overrides?.runVpCheck) {
        const [hasPkgJson, hasLockfile, hasNodeModules] = yield* Effect.all(
          [
            fs.exists(path.join(retryWorktreePath, "package.json")),
            fs.exists(path.join(retryWorktreePath, "pnpm-lock.yaml")),
            fs.exists(path.join(retryWorktreePath, "node_modules")),
          ],
          { concurrency: 3 },
        );
        if (hasPkgJson && hasLockfile && !hasNodeModules) {
          const installResult = yield* runVpStepInWorktree(
            retryWorktreePath,
            ["i", "--frozen-lockfile"],
            checkEnv,
          );
          if (installResult.exitCode !== 0) {
            return yield* fail(
              [
                `vp i --frozen-lockfile failed in isolated worktree: ${installResult.stderr.trim() || installResult.stdout.trim()}`,
              ],
              {
                repoRoot,
                alreadyUpToDate: true,
                initialTargetOid,
                candidateOid,
                verifiedSha: initialTargetOid,
                worktreePath: retryWorktreePath,
                pushed: false,
              },
            );
          }
        }
      }

      if (!options.skipI18n) {
        const i18nResult = yield* runVpStepInWorktree(
          retryWorktreePath,
          ["run", "i18n:check"],
          checkEnv,
          overrides,
        );
        if (i18nResult.exitCode !== 0) {
          return yield* fail(
            [
              `vp run i18n:check failed in isolated worktree: ${i18nResult.stderr.trim() || i18nResult.stdout.trim()}`,
            ],
            {
              repoRoot,
              alreadyUpToDate: true,
              initialTargetOid,
              candidateOid,
              verifiedSha: initialTargetOid,
              worktreePath: retryWorktreePath,
              pushed: false,
            },
          );
        }
      }

      const checkChangedResult = yield* runVpStepInWorktree(
        retryWorktreePath,
        ["run", "check:changed", retryCheckChangedBaseOid],
        checkEnv,
        overrides,
      );
      if (checkChangedResult.exitCode !== 0) {
        return yield* fail(
          [
            `vp run check:changed ${retryCheckChangedBaseOid.slice(0, 12)} failed in isolated worktree: ${checkChangedResult.stderr.trim() || checkChangedResult.stdout.trim()}`,
          ],
          {
            repoRoot,
            alreadyUpToDate: true,
            initialTargetOid,
            candidateOid,
            verifiedSha: initialTargetOid,
            worktreePath: retryWorktreePath,
            pushed: false,
          },
        );
      }

      if (overrides?.onBeforePush) {
        yield* overrides.onBeforePush();
      }

      const pushOutcome = yield* pushVerifiedOid({
        repoRoot,
        remote: options.remote,
        targetBranch: options.target,
        verifiedSha: initialTargetOid,
        expectedPushUrl: reVerifiedPush.verifiedPushUrl,
        verifiedBaseOid: retryVerifiedBaseOid,
        expectedRemoteExisted: retryExpectedRemoteExisted,
        allowCreateRemoteBranch,
        overrides,
      });
      if (!pushOutcome.ok) {
        return yield* fail(pushOutcome.errors, {
          repoRoot,
          alreadyUpToDate: true,
          initialTargetOid,
          candidateOid,
          verifiedSha: initialTargetOid,
          worktreePath: retryWorktreePath,
          pushed: false,
        });
      }

      const pushed = !pushOutcome.alreadySynced;
      yield* Console.log(
        pushed
          ? `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) was already contained in "${options.target}"; verified ${retryAuditBaseOid.slice(0, 12)}..${initialTargetOid.slice(0, 12)} and pushed ${initialTargetOid.slice(0, 12)} to ${options.remote}/${options.target}.`
          : `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) is already contained in "${options.target}" and synced on ${options.remote}/${options.target} (${initialTargetOid.slice(0, 12)}).`,
      );
      return {
        ok: true,
        dryRun: false,
        alreadyUpToDate: true,
        repoRoot,
        targetBranch: options.target,
        candidateRef,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        worktreePath: retryWorktreePath,
        pushed,
        touchedProtectedPaths: [],
        errors: [],
      } satisfies MergeTrainResult;
    });

    const retryOutcome = yield* verifyAndPushRetry.pipe(Effect.ensuring(cleanupRetryWorktree));
    return {
      ...retryOutcome,
      worktreeCleanedUp: retryWorktreeCleanedUp,
    } satisfies MergeTrainResult;
  }

  // 6b. When pushing, inspect remote target tip so any local-only commits on target are also audited and checked.
  const allowCreateRemoteBranch = Boolean(options.allowCreateRemoteBranch);
  let auditBaseOid = initialTargetOid;
  let verificationBaseOid = initialTargetOid;
  let pushVerifiedBaseOid: string | undefined = initialTargetOid;
  let expectedRemoteExisted = false;
  if (!options.skipPush) {
    const initialRemoteCheck = yield* inspectRemoteTargetTip(
      repoRoot,
      options.remote,
      options.target,
      verifiedPushUrl!,
      overrides,
    );
    if (!initialRemoteCheck.ok) {
      return yield* fail([initialRemoteCheck.error], {
        repoRoot,
        initialTargetOid,
        candidateOid,
      });
    }
    const initialRemoteTargetOid = initialRemoteCheck.remoteTargetOid;
    if (initialRemoteTargetOid === undefined) {
      if (!allowCreateRemoteBranch) {
        return yield* fail(
          [
            `Remote branch "${options.remote}/${options.target}" does not exist on "${options.remote}". Push an initial baseline branch first, or re-run with --allow-create-remote-branch (optionally with --base <ref>) to audit and create it.`,
          ],
          { repoRoot, initialTargetOid, candidateOid },
        );
      }
      const baseline = yield* resolveCreateRemoteBranchBaseline({
        repoRoot,
        remote: options.remote,
        targetBranch: options.target,
        initialTargetOid,
        verifiedPushUrl: verifiedPushUrl!,
        explicitBase: options.base,
        overrides,
      });
      if (!baseline.ok) {
        return yield* fail([baseline.error], { repoRoot, initialTargetOid, candidateOid });
      }
      // Candidate maintainer approval never waives unrelated local-only commits already on target.
      const localOnlyProtected = yield* auditDiffProtectedPaths(
        repoRoot,
        `${baseline.auditBaseOid}..${initialTargetOid}`,
        null,
      );
      if (!localOnlyProtected.ok) {
        return yield* fail([localOnlyProtected.error], {
          repoRoot,
          initialTargetOid,
          candidateOid,
          touchedProtectedPaths: localOnlyProtected.touched,
          ...(localOnlyProtected.touchedSensitiveForkRelease.length > 0
            ? { touchedSensitiveForkReleasePaths: localOnlyProtected.touchedSensitiveForkRelease }
            : {}),
        });
      }
      auditBaseOid = baseline.auditBaseOid;
      verificationBaseOid = baseline.checkChangedBaseOid;
      pushVerifiedBaseOid = baseline.verifiedBaseOid;
      expectedRemoteExisted = false;
    } else {
      expectedRemoteExisted = true;
      if (initialRemoteTargetOid !== initialTargetOid) {
        const remoteIsAncestor = yield* isCommitAncestor(
          repoRoot,
          initialRemoteTargetOid,
          initialTargetOid,
        );
        if (!remoteIsAncestor) {
          return yield* fail(
            [
              `Remote "${options.remote}/${options.target}" is at ${initialRemoteTargetOid.slice(0, 12)}, which is not an ancestor of local "${options.target}" (${initialTargetOid.slice(0, 12)}). Fetch and reconcile before running merge-train.`,
            ],
            { repoRoot, initialTargetOid, candidateOid },
          );
        }
        // Candidate maintainer approval never waives unrelated local-only commits already on target.
        const localOnlyProtected = yield* auditDiffProtectedPaths(
          repoRoot,
          `${initialRemoteTargetOid}..${initialTargetOid}`,
          null,
        );
        if (!localOnlyProtected.ok) {
          return yield* fail([localOnlyProtected.error], {
            repoRoot,
            initialTargetOid,
            candidateOid,
            touchedProtectedPaths: localOnlyProtected.touched,
            ...(localOnlyProtected.touchedSensitiveForkRelease.length > 0
              ? { touchedSensitiveForkReleasePaths: localOnlyProtected.touchedSensitiveForkRelease }
              : {}),
          });
        }
        auditBaseOid = initialRemoteTargetOid;
        verificationBaseOid = initialRemoteTargetOid;
        pushVerifiedBaseOid = initialRemoteTargetOid;
      }
    }
  }

  // 7. Create isolated sibling worktree next to repoRoot (NOT /tmp).
  const siblingParent = resolveMergeTrainWorktreeParent(repoRoot);
  const tempWorktreeContainer = yield* fs.makeTempDirectory({
    directory: siblingParent,
    prefix: ".t3-merge-train-",
  });
  const worktreePath = path.join(tempWorktreeContainer, "worktree");
  let worktreeCleanedUp = false;

  const cleanupWorktree = Effect.gen(function* () {
    worktreeCleanedUp = yield* cleanupOwnedWorktree(
      repoRoot,
      tempWorktreeContainer,
      worktreePath,
      options.keepWorktree,
    );
  });

  const executeInIsolatedWorktree = Effect.gen(function* () {
    const addResult = yield* runGitCapture(repoRoot, [
      "worktree",
      "add",
      "--detach",
      worktreePath,
      candidateOid,
    ]);
    if (addResult.exitCode !== 0) {
      return yield* fail(
        [
          `Failed to create isolated sibling worktree at "${worktreePath}": ${addResult.stderr.trim() || addResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, worktreePath },
      );
    }

    // 8. Rebase candidate onto target HEAD inside isolated worktree.
    const rebaseResult = yield* runGitCapture(worktreePath, [
      "rebase",
      "--no-update-refs",
      initialTargetOid,
    ]);
    if (rebaseResult.exitCode !== 0) {
      const conflictListResult = yield* runGitCapture(worktreePath, [
        "--no-optional-locks",
        "diff",
        "--name-only",
        "--diff-filter=U",
        "-z",
      ]);
      const conflicts = parseNulSeparatedPaths(conflictListResult.stdout);
      yield* runGitCapture(worktreePath, ["rebase", "--abort"]).pipe(Effect.ignore);
      const conflictSummary =
        conflicts.length > 0
          ? `Conflicted file(s): ${conflicts.join(", ")}.`
          : rebaseResult.stderr.trim() || rebaseResult.stdout.trim() || "Rebase failed.";
      return yield* fail(
        [
          `Rebase of "${candidateRef}" onto "${options.target}" (${initialTargetOid.slice(0, 12)}) conflicted and was cleanly aborted. ${conflictSummary}`,
        ],
        {
          repoRoot,
          initialTargetOid,
          candidateOid,
          worktreePath,
          conflicts,
        },
      );
    }

    const verifiedShaResult = yield* runGitCapture(worktreePath, [
      "--no-optional-locks",
      "rev-parse",
      "HEAD",
    ]);
    if (verifiedShaResult.exitCode !== 0 || verifiedShaResult.stdout.trim().length === 0) {
      return yield* fail(
        [
          `Failed to resolve rebased HEAD inside isolated worktree: ${verifiedShaResult.stderr.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, worktreePath },
      );
    }
    const verifiedSha = verifiedShaResult.stdout.trim();

    // 9. Audit protected paths across the full outgoing range (remoteTip/baseline..HEAD or target..HEAD).
    const postRebaseApprovalContext: DiffSensitiveApprovalContext | null =
      candidateApprovalContext === null
        ? null
        : {
            ...candidateApprovalContext,
            allowedPathsSubset: new Set(preflightProtected.touchedSensitiveForkReleaseRaw),
          };
    const postRebaseProtected = yield* auditDiffProtectedPaths(
      worktreePath,
      `${auditBaseOid}..HEAD`,
      postRebaseApprovalContext,
    );
    if (!postRebaseProtected.ok) {
      return yield* fail([postRebaseProtected.error], {
        repoRoot,
        initialTargetOid,
        candidateOid,
        verifiedSha,
        worktreePath,
        touchedProtectedPaths: postRebaseProtected.touched,
        ...(postRebaseProtected.touchedSensitiveForkRelease.length > 0
          ? { touchedSensitiveForkReleasePaths: postRebaseProtected.touchedSensitiveForkRelease }
          : {}),
      });
    }

    const allTouchedSensitiveForkRelease = Array.from(
      new Set([
        ...preflightProtected.touchedSensitiveForkReleaseRaw,
        ...postRebaseProtected.touchedSensitiveForkReleaseRaw,
      ]),
    );
    if (allTouchedSensitiveForkRelease.length > 0) {
      const contentMatch = yield* verifyApprovedSensitivePathsMatchCandidate({
        cwd: worktreePath,
        candidateOid,
        rebasedHeadRef: "HEAD",
        initialTargetOid,
        targetBranch: options.target,
        sensitivePaths: allTouchedSensitiveForkRelease,
      });
      if (!contentMatch.ok) {
        return yield* fail([contentMatch.error], {
          repoRoot,
          initialTargetOid,
          candidateOid,
          verifiedSha,
          worktreePath,
          touchedSensitiveForkReleasePaths: contentMatch.driftedPaths,
        });
      }
    }

    // 10. Run git diff --check across the full outgoing range inside isolated worktree.
    const diffCheckResult = yield* runGitCapture(worktreePath, [
      "--no-optional-locks",
      "diff",
      "--check",
      `${auditBaseOid}..HEAD`,
    ]);
    if (diffCheckResult.exitCode !== 0) {
      const detail = diffCheckResult.stdout.trim() || diffCheckResult.stderr.trim();
      return yield* fail(
        [`git diff --check ${auditBaseOid.slice(0, 12)}..HEAD failed: ${detail}`],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    // 11. Run sanitized vp checks inside isolated worktree across the full outgoing range.
    const checkEnv = buildMergeTrainCheckEnv(baseEnv);

    if (!overrides?.runVpCheck) {
      const [hasPkgJson, hasLockfile, hasNodeModules] = yield* Effect.all(
        [
          fs.exists(path.join(worktreePath, "package.json")),
          fs.exists(path.join(worktreePath, "pnpm-lock.yaml")),
          fs.exists(path.join(worktreePath, "node_modules")),
        ],
        { concurrency: 3 },
      );
      if (hasPkgJson && hasLockfile && !hasNodeModules) {
        const installResult = yield* runVpStepInWorktree(
          worktreePath,
          ["i", "--frozen-lockfile"],
          checkEnv,
        );
        if (installResult.exitCode !== 0) {
          return yield* fail(
            [
              `vp i --frozen-lockfile failed in isolated worktree: ${installResult.stderr.trim() || installResult.stdout.trim()}`,
            ],
            { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
          );
        }
      }
    }

    if (!options.skipI18n) {
      const i18nResult = yield* runVpStepInWorktree(
        worktreePath,
        ["run", "i18n:check"],
        checkEnv,
        overrides,
      );
      if (i18nResult.exitCode !== 0) {
        return yield* fail(
          [
            `vp run i18n:check failed in isolated worktree: ${i18nResult.stderr.trim() || i18nResult.stdout.trim()}`,
          ],
          { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
        );
      }
    }

    const checkChangedResult = yield* runVpStepInWorktree(
      worktreePath,
      ["run", "check:changed", verificationBaseOid],
      checkEnv,
      overrides,
    );
    if (checkChangedResult.exitCode !== 0) {
      return yield* fail(
        [
          `vp run check:changed ${verificationBaseOid.slice(0, 12)} failed in isolated worktree: ${checkChangedResult.stderr.trim() || checkChangedResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    // 12. TOCTOU re-verification before atomic fast-forward landing.
    if (overrides?.onBeforeMerge) {
      yield* overrides.onBeforeMerge();
    }

    const postHeadRefResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    const postHeadRef = postHeadRefResult.exitCode === 0 ? postHeadRefResult.stdout.trim() : "";
    if (postHeadRef !== targetRef) {
      return yield* fail(
        [
          `Target repository switched branches while checks ran (expected "${targetRef}", found ${postHeadRef ? `"${postHeadRef}"` : "detached HEAD"}). Aborting merge.`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    if (!options.allowDirtyTarget) {
      const postDirtiness = yield* inspectWorkingTreeDirtiness(repoRoot);
      if (!postDirtiness.ok) {
        return yield* fail([postDirtiness.error], {
          repoRoot,
          initialTargetOid,
          candidateOid,
          verifiedSha,
          worktreePath,
        });
      }
      if (postDirtiness.dirtyLines.length > 0) {
        return yield* fail(
          [
            `Target checkout became dirty while checks ran (${postDirtiness.dirtyLines.length} path(s)). Aborting merge.`,
          ],
          { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
        );
      }
    }

    const postTargetOidResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "rev-parse",
      "--verify",
      `${targetRef}^{commit}`,
    ]);
    const currentTargetOid =
      postTargetOidResult.exitCode === 0 ? postTargetOidResult.stdout.trim() : "";
    if (currentTargetOid !== initialTargetOid) {
      return yield* fail(
        [
          `TOCTOU abort: target branch "${options.target}" moved while checks ran (expected ${initialTargetOid}, found ${currentTargetOid || "unresolved"}). Re-run merge-train to rebase onto the latest target HEAD.`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    if (!options.skipPush) {
      const preMergePushCheck = yield* resolveAndVerifyPushDestination(
        repoRoot,
        options.remote,
        verifiedPushUrl,
      );
      if (!preMergePushCheck.ok) {
        return yield* fail(preMergePushCheck.errors, {
          repoRoot,
          initialTargetOid,
          candidateOid,
          verifiedSha,
          worktreePath,
        });
      }
    }

    // 13. Prepare locked HEAD/target ref transaction, update index + worktree under lock, then commit ref.
    const landOutcome = yield* landFastForwardTransaction({
      repoRoot,
      targetBranch: options.target,
      targetRef,
      initialTargetOid,
      verifiedSha,
      allowDirtyTarget: options.allowDirtyTarget,
      overrides,
    });
    if (!landOutcome.ok) {
      return yield* fail(landOutcome.errors, {
        repoRoot,
        initialTargetOid,
        candidateOid,
        verifiedSha,
        worktreePath,
        refUpdated: landOutcome.refUpdated,
        checkoutUpdated: landOutcome.checkoutUpdated,
        ...(landOutcome.rollbackSucceeded !== undefined
          ? { rollbackSucceeded: landOutcome.rollbackSucceeded }
          : {}),
        ...(landOutcome.recoveryHint !== undefined
          ? { recoveryHint: landOutcome.recoveryHint }
          : {}),
      });
    }

    // 14. Push exact verified OID directly to verified fork destination unless --skip-push.
    let pushed = false;
    if (!options.skipPush) {
      if (overrides?.onBeforePush) {
        yield* overrides.onBeforePush();
      }
      const pushOutcome = yield* pushVerifiedOid({
        repoRoot,
        remote: options.remote,
        targetBranch: options.target,
        verifiedSha,
        expectedPushUrl: verifiedPushUrl!,
        verifiedBaseOid: pushVerifiedBaseOid,
        expectedRemoteExisted,
        allowCreateRemoteBranch,
        overrides,
      });
      if (!pushOutcome.ok) {
        return yield* fail(
          [
            `Merged locally to ${verifiedSha.slice(0, 12)}, but push failed: ${pushOutcome.errors.join("; ")}`,
          ],
          {
            repoRoot,
            initialTargetOid,
            candidateOid,
            verifiedSha,
            worktreePath,
            refUpdated: true,
            checkoutUpdated: true,
            pushed: false,
          },
        );
      }
      pushed = !pushOutcome.alreadySynced;
    }

    yield* Console.log(
      `Merged "${candidateRef}" onto "${options.target}" at ${verifiedSha.slice(0, 12)}${pushed ? ` and pushed to ${options.remote}/${options.target}` : " (push skipped)"}.`,
    );

    return {
      ok: true,
      dryRun: false,
      alreadyUpToDate: false,
      repoRoot,
      targetBranch: options.target,
      candidateRef,
      initialTargetOid,
      candidateOid,
      verifiedSha,
      worktreePath,
      refUpdated: true,
      checkoutUpdated: true,
      pushed,
      touchedProtectedPaths: [],
      ...(postRebaseProtected.touchedSensitiveForkRelease.length > 0
        ? { touchedSensitiveForkReleasePaths: postRebaseProtected.touchedSensitiveForkRelease }
        : {}),
      errors: [],
    } satisfies MergeTrainResult;
  });

  const outcome = yield* executeInIsolatedWorktree.pipe(Effect.ensuring(cleanupWorktree));
  return {
    ...outcome,
    worktreeCleanedUp,
  } satisfies MergeTrainResult;
});

const main = Effect.fn("projectHub.mergeTrain.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseMergeTrainArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatMergeTrainHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`merge-train: ${parsed.message}`);
    yield* Console.error(formatMergeTrainHelp());
    process.exitCode = 1;
    return;
  }
  const result = yield* runMergeTrain(parsed.options);
  if (!result.ok) {
    process.exitCode = 1;
  }
});

if (import.meta.main) {
  main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
