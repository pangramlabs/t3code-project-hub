#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { vitePlusCommand } from "../check-changed-command.ts";
import {
  buildSanitizedCheckEnv,
  evaluateRemoteSafety,
  formatPlannedCommand,
  inspectGitRemotes,
  resolveRepoRoot,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  shellQuote,
  type CommandResult,
  type PlannedCommand,
} from "./fork-safety.ts";
import { parseArrivedUpstreamWorkflows } from "./workflow-lockdown.ts";

export interface SyncUpstreamOptions {
  readonly dryRun: boolean;
  readonly json?: boolean;
  readonly repoRoot?: string;
  readonly push: boolean;
  readonly runChecks: boolean;
  readonly fetchUpstream: boolean;
  readonly forceInstall: boolean;
  readonly branch: string;
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly forkRemote: string;
}

export type ParseSyncArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: SyncUpstreamOptions }
  | { readonly kind: "error"; readonly message: string };

export interface BehindAheadCounts {
  readonly behind: number;
  readonly ahead: number;
}

export interface RehearsalOutcome {
  readonly ok: boolean;
  readonly behind: number;
  readonly ahead: number;
  readonly conflicts: ReadonlyArray<string>;
  readonly branchHeadSha?: string;
  readonly upstreamHeadSha?: string;
  readonly conflictingCommit?: string;
  readonly upstreamCommits?: ReadonlyArray<string>;
  readonly elapsedMs: number;
  readonly detail?: string;
}

export type SyncUpstreamDryRunStatus = "clean" | "conflicts" | "error";

export interface SyncUpstreamDryRunJsonReport {
  readonly status: SyncUpstreamDryRunStatus;
  readonly ok: boolean;
  readonly branch: string;
  readonly upstream: string;
  readonly branchHeadSha: string | null;
  readonly upstreamHeadSha: string | null;
  readonly behind: number;
  readonly ahead: number;
  readonly conflicts: ReadonlyArray<string>;
  readonly conflictingCommit: string | null;
  readonly upstreamCommits: ReadonlyArray<string>;
  readonly remoteSafetyOk: boolean;
  readonly remoteSafetyWarnings: ReadonlyArray<string>;
  readonly remoteSafetyErrors: ReadonlyArray<string>;
  readonly elapsedMs: number;
  readonly detail: string | null;
}

export interface LiveSyncPreflightReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

export interface ForkTargetTipReport {
  readonly ok: boolean;
  readonly expectedOid: string;
  readonly error?: string;
}

export interface RunSyncUpstreamOverrides {
  readonly approvedForkPushUrls?: ReadonlyArray<string>;
}

type GitRunner = (
  cwd: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<
  CommandResult,
  PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner
>;

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const IN_PROGRESS_GIT_MARKERS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

const DEFAULT_SYNC_OPTIONS: SyncUpstreamOptions = {
  dryRun: false,
  json: false,
  push: false,
  runChecks: true,
  fetchUpstream: true,
  forceInstall: false,
  branch: "main",
  upstreamRemote: "origin",
  upstreamBranch: "main",
  forkRemote: "fork",
};

export function formatSyncUpstreamHelp(): string {
  return [
    "Usage: node scripts/projectHub/sync-upstream.ts [options]",
    "",
    "Sync personal fork branch against upstream pingdotgg/t3code main.",
    "",
    "Options:",
    "  --dry-run                  Rehearse `git rebase --no-update-refs origin/main` in a",
    "                             unique temporary worktree next to the repo root, report",
    "                             behind/ahead/conflicts/time, and clean up without",
    "                             modifying local branches or refs.",
    "  --json                     Emit machine-readable JSON summary (requires --dry-run).",
    "  --push                     Push the rebased branch to fork with an explicit-lease",
    "                             --force-with-lease and --no-follow-tags",
    '                             (refuses if origin pushurl is not "DISABLED").',
    "  --check                    Run i18n:check and sanitized check:changed (default in live mode).",
    "  --skip-checks, --no-check  Skip verification checks after rebase.",
    "  --no-fetch                 Skip `git fetch <upstream-remote>` (use local remote-tracking refs).",
    "  --install                  Always run `vp i --frozen-lockfile` after rebase.",
    "  --branch <name>            Integration branch to rebase (default: main).",
    "  --upstream-remote <name>   Read-only upstream remote (default: origin).",
    "  --upstream-branch <name>   Upstream base branch (default: main).",
    "  --fork-remote <name>       Private personal fork remote (default: fork).",
    "  -h, --help                 Show this help.",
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

export function parseSyncUpstreamArgs(argv: ReadonlyArray<string>): ParseSyncArgsResult {
  let dryRun = DEFAULT_SYNC_OPTIONS.dryRun;
  let json = DEFAULT_SYNC_OPTIONS.json ?? false;
  let repoRoot: string | undefined;
  let push = DEFAULT_SYNC_OPTIONS.push;
  let runChecks = DEFAULT_SYNC_OPTIONS.runChecks;
  let fetchUpstream = DEFAULT_SYNC_OPTIONS.fetchUpstream;
  let forceInstall = DEFAULT_SYNC_OPTIONS.forceInstall;
  let branch = DEFAULT_SYNC_OPTIONS.branch;
  let upstreamRemote = DEFAULT_SYNC_OPTIONS.upstreamRemote;
  let upstreamBranch = DEFAULT_SYNC_OPTIONS.upstreamBranch;
  let forkRemote = DEFAULT_SYNC_OPTIONS.forkRemote;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--push") {
      push = true;
      continue;
    }
    if (arg === "--check") {
      runChecks = true;
      continue;
    }
    if (arg === "--skip-checks" || arg === "--no-check") {
      runChecks = false;
      continue;
    }
    if (arg === "--no-fetch") {
      fetchUpstream = false;
      continue;
    }
    if (arg === "--install") {
      forceInstall = true;
      continue;
    }
    if (
      arg === "--branch" ||
      arg === "--upstream-remote" ||
      arg === "--upstream-branch" ||
      arg === "--fork-remote" ||
      arg === "--repo-root"
    ) {
      const next = readFlagValue(argv, index, arg);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      if (arg === "--branch") branch = next.value;
      else if (arg === "--upstream-remote") upstreamRemote = next.value;
      else if (arg === "--upstream-branch") upstreamBranch = next.value;
      else if (arg === "--repo-root") repoRoot = next.value;
      else forkRemote = next.value;
      continue;
    }
    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  if (json && !dryRun) {
    return { kind: "error", message: "--json is only supported with --dry-run." };
  }

  return {
    kind: "options",
    options: {
      dryRun,
      json,
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      push,
      runChecks,
      fetchUpstream,
      forceInstall,
      branch,
      upstreamRemote,
      upstreamBranch,
      forkRemote,
    },
  };
}

export function parseBehindAheadCounts(stdout: string): BehindAheadCounts | undefined {
  const parts = stdout.trim().split(/\s+/u);
  if (parts.length !== 2) return undefined;
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isInteger(behind) || !Number.isInteger(ahead) || behind < 0 || ahead < 0) {
    return undefined;
  }
  return { behind, ahead };
}

export function parseLsRemoteRefOid(stdout: string, expectedRef: string): string | undefined {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [oid, ref] = line.split(/\s+/u);
    if (ref === expectedRef && oid && /^[0-9a-f]{40,64}$/iu.test(oid)) {
      return oid.toLowerCase();
    }
  }
  return undefined;
}

function stripTrailingNewline(value: string): string {
  return value.replace(/\r?\n$/u, "");
}

export interface GitWorktreeEntry {
  readonly path: string;
  readonly branch: string | undefined;
  readonly bare: boolean;
}

export function parseGitWorktreeList(stdout: string): ReadonlyArray<GitWorktreeEntry> {
  const entries: Array<GitWorktreeEntry> = [];
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  let currentBare = false;

  const flush = () => {
    if (currentPath !== undefined) {
      entries.push({ path: currentPath, branch: currentBranch, bare: currentBare });
    }
    currentPath = undefined;
    currentBranch = undefined;
    currentBare = false;
  };

  const lines = stdout.includes("\0") ? stdout.split("\0") : stdout.split(/\r?\n/u);
  for (const line of lines) {
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      currentPath = line.slice("worktree ".length);
      continue;
    }
    if (line.startsWith("branch ")) {
      currentBranch = line.slice("branch ".length);
      continue;
    }
    if (line === "bare") {
      currentBare = true;
    }
  }
  flush();
  return entries;
}

export function resolveRehearsalWorktreePath(repoRoot: string, suffix: string): string {
  const normalizedRoot = repoRoot.replace(/[/\\]+$/u, "");
  const lastSep = Math.max(normalizedRoot.lastIndexOf("/"), normalizedRoot.lastIndexOf("\\"));
  const parentDir = lastSep > 0 ? normalizedRoot.slice(0, lastSep) : ".";
  const sep = normalizedRoot.includes("\\") && !normalizedRoot.includes("/") ? "\\" : "/";
  const safeSuffix = suffix.replace(/[^A-Za-z0-9._-]+/gu, "-");
  return `${parentDir}${sep}.t3-sync-rehearsal-${safeSuffix}`;
}

export function buildForkPushArgs(options: {
  readonly forkRemote: string;
  readonly forkPushUrl?: string;
  readonly branch: string;
  readonly expectedForkBranchOid: string;
}): ReadonlyArray<string> {
  const branchRef = `refs/heads/${options.branch}`;
  const pushTarget = options.forkPushUrl ?? options.forkRemote;
  return [
    "push",
    "--no-follow-tags",
    `--force-with-lease=${branchRef}:${options.expectedForkBranchOid}`,
    pushTarget,
    `${branchRef}:${branchRef}`,
  ];
}

export function planSyncCommands(
  options: SyncUpstreamOptions,
  context: {
    readonly currentBranch: string;
    readonly lockfileChanged?: boolean;
    readonly rehearsalDir?: string;
    readonly expectedForkBranchOid?: string;
    readonly forkPushUrl?: string;
  },
): ReadonlyArray<PlannedCommand> {
  const upstreamFullRef = `refs/remotes/${options.upstreamRemote}/${options.upstreamBranch}`;
  const branchFullRef = `refs/heads/${options.branch}`;
  const commands: Array<PlannedCommand> = [];

  if (options.fetchUpstream) {
    commands.push({
      label: "Fetch upstream",
      command: "git",
      args: ["fetch", options.upstreamRemote],
    });
  }

  if (options.dryRun) {
    const worktreeDir = context.rehearsalDir ?? "../.t3-sync-rehearsal-<unique>/worktree";
    commands.push(
      {
        label: "Create detached rehearsal worktree",
        command: "git",
        args: ["worktree", "add", "--detach", worktreeDir, branchFullRef],
      },
      {
        label: "Rehearse rebase in temporary worktree",
        command: "git",
        args: ["-C", worktreeDir, "rebase", "--no-update-refs", upstreamFullRef],
      },
      {
        label: "Clean up temporary worktree",
        command: "git",
        args: ["worktree", "remove", "--force", worktreeDir],
      },
    );
    return commands;
  }

  if (context.currentBranch !== options.branch) {
    commands.push({
      label: `Checkout ${options.branch}`,
      command: "git",
      args: ["checkout", options.branch],
    });
  }

  commands.push({
    label: `Rebase ${options.branch} onto ${options.upstreamRemote}/${options.upstreamBranch}`,
    command: "git",
    args: ["rebase", upstreamFullRef],
  });

  if (options.forceInstall || context.lockfileChanged) {
    commands.push({
      label: "Sync workspace dependencies",
      command: "vp",
      args: ["i", "--frozen-lockfile"],
    });
  }

  if (options.runChecks) {
    commands.push(
      {
        label: "Verify i18n catalogs",
        command: "vp",
        args: ["run", "i18n:check"],
      },
      {
        label: "Verify changed files",
        command: "vp",
        args: ["run", "check:changed"],
        unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      },
    );
  }

  if (options.push) {
    commands.push({
      label: `Push ${options.branch} to ${options.forkRemote}`,
      command: "git",
      args: buildForkPushArgs({
        forkRemote: options.forkRemote,
        ...(context.forkPushUrl ? { forkPushUrl: context.forkPushUrl } : {}),
        branch: options.branch,
        expectedForkBranchOid: context.expectedForkBranchOid ?? "<pre-rebase-fork-oid>",
      }),
    });
  }

  return commands;
}

export const validateLiveSyncPreflight = Effect.fn("projectHub.validateLiveSyncPreflight")(
  function* (
    repoRoot: string,
    options: Pick<SyncUpstreamOptions, "branch" | "upstreamRemote" | "upstreamBranch">,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const errors: Array<string> = [];

    const gitDirResult = yield* runGitCapture(repoRoot, ["rev-parse", "--git-dir"]);
    const rawGitDir = stripTrailingNewline(gitDirResult.stdout);
    if (gitDirResult.exitCode !== 0 || rawGitDir.length === 0) {
      errors.push(gitDirResult.stderr.trim() || "Failed to locate git metadata directory.");
      return { ok: false, errors } satisfies LiveSyncPreflightReport;
    }
    const gitDir = path.resolve(repoRoot, rawGitDir);

    for (const marker of IN_PROGRESS_GIT_MARKERS) {
      if (yield* fs.exists(path.join(gitDir, marker))) {
        errors.push(
          `Git operation already in progress (${marker} present in ${gitDir}). Finish or abort it before running sync-upstream.`,
        );
      }
    }

    const branchFullRef = `refs/heads/${options.branch}`;
    const upstreamFullRef = `refs/remotes/${options.upstreamRemote}/${options.upstreamBranch}`;

    const refChecks: ReadonlyArray<readonly [label: string, ref: string]> = [
      ["target branch", branchFullRef],
      ["upstream ref", upstreamFullRef],
    ];

    for (const [label, fullRef] of refChecks) {
      const formatCheck = yield* runGitCapture(repoRoot, ["check-ref-format", fullRef]);
      if (formatCheck.exitCode !== 0) {
        errors.push(`Invalid ${label} ref "${fullRef}".`);
        continue;
      }
      const resolveCheck = yield* runGitCapture(repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${fullRef}^{commit}`,
      ]);
      if (resolveCheck.exitCode !== 0) {
        errors.push(
          `Required ${label} "${fullRef}" does not exist or does not resolve to a commit.`,
        );
      }
    }

    const [topLevelResult, worktreeListResult] = yield* Effect.all(
      [
        runGitCapture(repoRoot, ["rev-parse", "--show-toplevel"]),
        runGitCapture(repoRoot, ["worktree", "list", "--porcelain", "-z"]),
      ],
      { concurrency: 2 },
    );

    const rawTopLevel = stripTrailingNewline(topLevelResult.stdout);
    if (topLevelResult.exitCode !== 0 || rawTopLevel.length === 0) {
      errors.push(topLevelResult.stderr.trim() || "Failed to resolve current worktree root.");
    } else if (worktreeListResult.exitCode !== 0) {
      errors.push(worktreeListResult.stderr.trim() || "Failed to inspect linked git worktrees.");
    } else {
      const currentTop = yield* fs
        .realPath(rawTopLevel)
        .pipe(Effect.orElseSucceed(() => path.resolve(rawTopLevel)));
      const worktrees = parseGitWorktreeList(worktreeListResult.stdout);
      for (const worktree of worktrees) {
        const worktreeRealPath = yield* fs
          .realPath(worktree.path)
          .pipe(Effect.orElseSucceed(() => path.resolve(worktree.path)));
        if (worktreeRealPath === currentTop) continue;
        if (worktree.branch === branchFullRef) {
          errors.push(
            `Target branch "${options.branch}" is already checked out in another worktree (${worktree.path}).`,
          );
          continue;
        }
        if (worktree.bare) continue;
        // A worktree paused mid-rebase appears detached in `worktree list --porcelain -z`,
        // but Git still locks the rebasing branch via `<gitdir>/rebase-{merge,apply}/head-name`.
        if (!(yield* fs.exists(worktree.path))) {
          errors.push(
            `Cannot inspect linked worktree (${worktree.path}): directory does not exist (run \`git worktree prune\` if it was removed) so active rebase state cannot be verified.`,
          );
          continue;
        }
        const [wtTopLevelResult, wtGitDirResult] = yield* Effect.all(
          [
            runGitCapture(worktree.path, ["rev-parse", "--show-toplevel"]).pipe(
              Effect.catch((cause) =>
                Effect.succeed<CommandResult>({ exitCode: 1, stdout: "", stderr: String(cause) }),
              ),
            ),
            runGitCapture(worktree.path, ["rev-parse", "--git-dir"]).pipe(
              Effect.catch((cause) =>
                Effect.succeed<CommandResult>({ exitCode: 1, stdout: "", stderr: String(cause) }),
              ),
            ),
          ],
          { concurrency: 2 },
        );
        const rawWtTopLevel = stripTrailingNewline(wtTopLevelResult.stdout);
        if (wtTopLevelResult.exitCode !== 0 || rawWtTopLevel.length === 0) {
          errors.push(
            `Failed to inspect git metadata for linked worktree (${worktree.path}): ${wtTopLevelResult.stderr.trim() || `git rev-parse --show-toplevel exited ${wtTopLevelResult.exitCode}`}. Resolve or prune the worktree before running sync-upstream.`,
          );
          continue;
        }
        const wtResolvedTop = yield* fs
          .realPath(rawWtTopLevel)
          .pipe(Effect.orElseSucceed(() => path.resolve(rawWtTopLevel)));
        if (wtResolvedTop !== worktreeRealPath) {
          errors.push(
            `Linked worktree (${worktree.path}) resolved to a different git worktree root (${rawWtTopLevel}); its .git metadata may be missing or damaged. Resolve or prune the worktree before running sync-upstream.`,
          );
          continue;
        }
        const rawWtGitDir = stripTrailingNewline(wtGitDirResult.stdout);
        if (wtGitDirResult.exitCode !== 0 || rawWtGitDir.length === 0) {
          errors.push(
            `Failed to inspect git metadata for linked worktree (${worktree.path}): ${wtGitDirResult.stderr.trim() || `git rev-parse --git-dir exited ${wtGitDirResult.exitCode}`}. Resolve or prune the worktree before running sync-upstream.`,
          );
          continue;
        }
        const wtGitDir = path.resolve(worktree.path, rawWtGitDir);
        for (const rebaseDir of ["rebase-merge", "rebase-apply"] as const) {
          const headNamePath = path.join(wtGitDir, rebaseDir, "head-name");
          if (!(yield* fs.exists(headNamePath))) continue;
          const headNameRead = yield* fs.readFileString(headNamePath).pipe(
            Effect.map((content) => ({ ok: true as const, value: content.trim() })),
            Effect.catch((cause) => Effect.succeed({ ok: false as const, error: String(cause) })),
          );
          if (!headNameRead.ok) {
            errors.push(
              `Failed to read rebase state (${headNamePath}) in linked worktree (${worktree.path}): ${headNameRead.error}`,
            );
            continue;
          }
          const headName = headNameRead.value;
          if (headName === branchFullRef) {
            errors.push(
              `Target branch "${options.branch}" is currently paused in a rebase in another worktree (${worktree.path}). Finish or abort that rebase before running sync-upstream.`,
            );
          }
        }
      }
    }

    return {
      ok: errors.length === 0,
      errors,
    } satisfies LiveSyncPreflightReport;
  },
);

export const inspectForkTargetTip = Effect.fn("projectHub.inspectForkTargetTip")(function* (
  repoRoot: string,
  forkTarget: string,
  branch: string,
  forkRemoteLabel?: string,
) {
  const branchFullRef = `refs/heads/${branch}`;
  const displayTarget = forkRemoteLabel
    ? `"${forkRemoteLabel}" (${forkTarget})`
    : `"${forkTarget}"`;
  const lsRemote = yield* runGitCapture(repoRoot, [
    "ls-remote",
    "--heads",
    forkTarget,
    branchFullRef,
  ]);
  if (lsRemote.exitCode !== 0) {
    return {
      ok: false,
      expectedOid: "",
      error:
        lsRemote.stderr.trim() ||
        `Failed to query ${displayTarget} for ${branchFullRef} before rebasing.`,
    } satisfies ForkTargetTipReport;
  }

  const remoteOid = parseLsRemoteRefOid(lsRemote.stdout, branchFullRef);
  if (!remoteOid) {
    return { ok: true, expectedOid: "" } satisfies ForkTargetTipReport;
  }

  const ancestorCheck = yield* runGitCapture(repoRoot, [
    "merge-base",
    "--is-ancestor",
    remoteOid,
    branchFullRef,
  ]);
  if (ancestorCheck.exitCode !== 0) {
    return {
      ok: false,
      expectedOid: remoteOid,
      error: `Fork destination ${displayTarget} branch "${branch}" is at ${remoteOid}, which is not incorporated into local ${branchFullRef}. Fetch "${forkRemoteLabel ?? forkTarget}" and integrate fork-only commits before rebasing or pushing.`,
    } satisfies ForkTargetTipReport;
  }

  return { ok: true, expectedOid: remoteOid } satisfies ForkTargetTipReport;
});

export const rehearseRebaseInTempWorktree = Effect.fn("projectHub.rehearseRebaseInTempWorktree")(
  function* (options: {
    readonly repoRoot: string;
    readonly branch: string;
    readonly upstreamRef: string;
    readonly suffix?: string;
    readonly runGit?: GitRunner;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git: GitRunner = options.runGit ?? runGitCapture;
    const startedMs = yield* Clock.currentTimeMillis;

    const countResult = yield* git(options.repoRoot, [
      "rev-list",
      "--left-right",
      "--count",
      `${options.upstreamRef}...${options.branch}`,
    ]);
    if (countResult.exitCode !== 0) {
      return {
        ok: false,
        behind: 0,
        ahead: 0,
        conflicts: [],
        elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
        detail:
          countResult.stderr.trim() ||
          `Failed to inspect ${options.upstreamRef}...${options.branch}.`,
      } satisfies RehearsalOutcome;
    }

    const counts = parseBehindAheadCounts(countResult.stdout) ?? { behind: 0, ahead: 0 };
    const safeGit = (cwd: string, args: ReadonlyArray<string>) =>
      git(cwd, args).pipe(
        Effect.orElseSucceed((): CommandResult => ({ exitCode: 1, stdout: "", stderr: "" })),
      );
    const [branchShaRes, upstreamShaRes, upstreamLogRes] = yield* Effect.all(
      [
        safeGit(options.repoRoot, ["rev-parse", "--short=12", options.branch]),
        safeGit(options.repoRoot, ["rev-parse", "--short=12", options.upstreamRef]),
        safeGit(options.repoRoot, [
          "log",
          "--oneline",
          "-n",
          "20",
          `${options.branch}..${options.upstreamRef}`,
        ]),
      ],
      { concurrency: 3 },
    );
    const branchHeadSha =
      branchShaRes.exitCode === 0 && branchShaRes.stdout.trim().length > 0
        ? branchShaRes.stdout.trim()
        : undefined;
    const upstreamHeadSha =
      upstreamShaRes.exitCode === 0 && upstreamShaRes.stdout.trim().length > 0
        ? upstreamShaRes.stdout.trim()
        : undefined;
    const upstreamCommits =
      upstreamLogRes.exitCode === 0
        ? upstreamLogRes.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
    const metadataFields = {
      ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
      ...(upstreamHeadSha !== undefined ? { upstreamHeadSha } : {}),
      ...(upstreamCommits.length > 0 ? { upstreamCommits } : {}),
    };
    const parentDir = path.dirname(path.resolve(options.repoRoot));
    const safeSuffix = options.suffix
      ? `${options.suffix.replace(/[^A-Za-z0-9._-]+/gu, "-")}-`
      : "";

    let worktreeAdded = false;
    let cleanedUp = false;

    const cleanupOwned = (ownedParentDir: string, worktreeDir: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (cleanedUp) return [] as ReadonlyArray<string>;
          cleanedUp = true;
          const cleanupErrors: Array<string> = [];

          const shouldRemoveWorktree =
            worktreeAdded ||
            (yield* fs.exists(worktreeDir).pipe(Effect.orElseSucceed(() => false)));
          if (shouldRemoveWorktree) {
            const removeResult = yield* git(options.repoRoot, [
              "worktree",
              "remove",
              "--force",
              worktreeDir,
            ]).pipe(
              Effect.catch((cause) =>
                Effect.succeed<CommandResult>({ exitCode: 1, stdout: "", stderr: String(cause) }),
              ),
            );
            if (removeResult.exitCode !== 0) {
              cleanupErrors.push(
                `git worktree remove failed (exit ${removeResult.exitCode}): ${removeResult.stderr.trim() || removeResult.stdout.trim() || "unknown error"}`,
              );
            }
          }

          if (cleanupErrors.length === 0) {
            const removeDirError = yield* fs
              .remove(ownedParentDir, { recursive: true, force: true })
              .pipe(
                Effect.as<string | undefined>(undefined),
                Effect.catch((cause) =>
                  Effect.succeed(
                    `Failed to remove owned rehearsal directory ${ownedParentDir}: ${String(cause)}`,
                  ),
                ),
              );
            if (removeDirError) {
              cleanupErrors.push(removeDirError);
            }
          }

          return cleanupErrors;
        }),
      );

    return yield* Effect.acquireUseRelease(
      fs.makeTempDirectory({
        directory: parentDir,
        prefix: `.t3-sync-rehearsal-${safeSuffix}`,
      }),
      (ownedParentDir) =>
        Effect.gen(function* () {
          const worktreeDir = path.join(ownedParentDir, "worktree");
          const addResult = yield* git(options.repoRoot, [
            "worktree",
            "add",
            "--detach",
            worktreeDir,
            options.branch,
          ]);

          let outcome: RehearsalOutcome;
          if (addResult.exitCode !== 0) {
            outcome = {
              ok: false,
              behind: counts.behind,
              ahead: counts.ahead,
              conflicts: [],
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: addResult.stderr.trim() || "Failed to create temporary rehearsal worktree.",
            };
          } else {
            worktreeAdded = true;
            const rebaseResult = yield* git(worktreeDir, [
              "rebase",
              "--no-update-refs",
              options.upstreamRef,
            ]);
            if (rebaseResult.exitCode === 0) {
              outcome = {
                ok: true,
                behind: counts.behind,
                ahead: counts.ahead,
                conflicts: [],
                ...metadataFields,
                elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              };
            } else {
              // NUL-delimited output is never C-quoted, so paths match protected prefixes verbatim.
              const conflictResult = yield* git(worktreeDir, [
                "diff",
                "--name-only",
                "-z",
                "--diff-filter=U",
              ]);
              const conflicts = conflictResult.stdout
                .split("\0")
                .filter((entry) => entry.length > 0);
              const conflictingCommitRes = yield* safeGit(worktreeDir, [
                "log",
                "-1",
                "--oneline",
                "REBASE_HEAD",
              ]);
              const conflictingCommit =
                conflictingCommitRes.exitCode === 0 && conflictingCommitRes.stdout.trim().length > 0
                  ? conflictingCommitRes.stdout.trim()
                  : undefined;
              const abortResult = yield* git(worktreeDir, ["rebase", "--abort"]).pipe(
                Effect.catch((cause) =>
                  Effect.succeed<CommandResult>({ exitCode: 1, stdout: "", stderr: String(cause) }),
                ),
              );
              const detailParts = [rebaseResult.stderr.trim() || rebaseResult.stdout.trim()];
              if (abortResult.exitCode !== 0) {
                detailParts.push(
                  `git rebase --abort failed (exit ${abortResult.exitCode}): ${abortResult.stderr.trim() || abortResult.stdout.trim() || "unknown error"}`,
                );
              }
              outcome = {
                ok: false,
                behind: counts.behind,
                ahead: counts.ahead,
                conflicts,
                ...metadataFields,
                ...(conflictingCommit !== undefined ? { conflictingCommit } : {}),
                elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
                detail: detailParts.filter(Boolean).join(" | "),
              };
            }
          }

          const cleanupErrors = yield* cleanupOwned(ownedParentDir, worktreeDir);
          if (cleanupErrors.length > 0) {
            const combinedDetail = [outcome.detail, ...cleanupErrors].filter(Boolean).join(" | ");
            return {
              ...outcome,
              ok: false,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: combinedDetail,
            } satisfies RehearsalOutcome;
          }

          return {
            ...outcome,
            elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
          } satisfies RehearsalOutcome;
        }),
      (ownedParentDir) =>
        cleanupOwned(ownedParentDir, path.join(ownedParentDir, "worktree")).pipe(
          Effect.flatMap((cleanupErrors) =>
            cleanupErrors.length > 0
              ? Console.error(`WARN: Rehearsal cleanup error: ${cleanupErrors.join(" | ")}`)
              : Effect.void,
          ),
        ),
    );
  },
);

const runVpStep = Effect.fn("projectHub.syncUpstream.runVpStep")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
  unsetEnv?: ReadonlyArray<string>,
) {
  const platform = yield* HostProcess.Platform;
  const baseEnv = yield* HostProcess.Environment;
  const [command, commandArgs] = vitePlusCommand(args, platform);
  const env = unsetEnv ? buildSanitizedCheckEnv(baseEnv, unsetEnv) : undefined;
  return yield* runCommandCapture({
    command,
    args: commandArgs,
    cwd: repoRoot,
    ...(env ? { env } : {}),
  });
});

const rehearseIsolatedReadOnlyDryRun = Effect.fn("projectHub.rehearseIsolatedReadOnlyDryRun")(
  function* (options: {
    readonly repoRoot: string;
    readonly branch: string;
    readonly upstreamRemote: string;
    readonly upstreamBranch: string;
    readonly fetchUpstream: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const startedMs = yield* Clock.currentTimeMillis;

    const hardenedGit = (cwd: string, args: ReadonlyArray<string>) =>
      runGitCapture(cwd, [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "http.followRedirects=false",
        ...args,
      ]);

    const commonDirRes = yield* hardenedGit(options.repoRoot, ["rev-parse", "--git-common-dir"]);
    if (commonDirRes.exitCode !== 0 || commonDirRes.stdout.trim().length === 0) {
      return {
        status: "error" as const,
        ok: false,
        behind: 0,
        ahead: 0,
        conflicts: [] as ReadonlyArray<string>,
        elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
        detail: commonDirRes.stderr.trim() || `Not a git repository: ${options.repoRoot}`,
      };
    }
    const gitCommonDir = path.resolve(options.repoRoot, commonDirRes.stdout.trim());

    const branchFullRef = `refs/heads/${options.branch}`;
    const branchOidRes = yield* hardenedGit(options.repoRoot, [
      "rev-parse",
      "--verify",
      `${branchFullRef}^{commit}`,
    ]);
    if (branchOidRes.exitCode !== 0 || branchOidRes.stdout.trim().length === 0) {
      return {
        status: "error" as const,
        ok: false,
        behind: 0,
        ahead: 0,
        conflicts: [] as ReadonlyArray<string>,
        elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
        detail: branchOidRes.stderr.trim() || `Branch "${options.branch}" does not exist.`,
      };
    }
    const branchOid = branchOidRes.stdout.trim();

    let remoteFetchTarget: string | null = null;
    let localUpstreamOid: string | null = null;
    if (options.fetchUpstream) {
      const remoteUrlRes = yield* hardenedGit(options.repoRoot, [
        "config",
        "--get",
        `remote.${options.upstreamRemote}.url`,
      ]);
      if (remoteUrlRes.exitCode !== 0 || remoteUrlRes.stdout.trim().length === 0) {
        return {
          status: "error" as const,
          ok: false,
          behind: 0,
          ahead: 0,
          conflicts: [] as ReadonlyArray<string>,
          elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
          detail: `Remote "${options.upstreamRemote}" is not configured.`,
        };
      }
      const rawUrl = remoteUrlRes.stdout.trim();
      if (rawUrl.startsWith("-") || rawUrl.toLowerCase().includes("ext::")) {
        return {
          status: "error" as const,
          ok: false,
          behind: 0,
          ahead: 0,
          conflicts: [] as ReadonlyArray<string>,
          elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
          detail: `Remote "${options.upstreamRemote}" has an unsafe fetch URL.`,
        };
      }
      remoteFetchTarget =
        rawUrl.includes("://") || /^[^/\\]+:/u.test(rawUrl)
          ? rawUrl
          : path.resolve(options.repoRoot, rawUrl);
    } else {
      const upstreamFullRef = `refs/remotes/${options.upstreamRemote}/${options.upstreamBranch}`;
      const upstreamOidRes = yield* hardenedGit(options.repoRoot, [
        "rev-parse",
        "--verify",
        `${upstreamFullRef}^{commit}`,
      ]);
      if (upstreamOidRes.exitCode !== 0 || upstreamOidRes.stdout.trim().length === 0) {
        return {
          status: "error" as const,
          ok: false,
          behind: 0,
          ahead: 0,
          conflicts: [] as ReadonlyArray<string>,
          elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
          detail:
            upstreamOidRes.stderr.trim() ||
            `Upstream ref "${options.upstreamRemote}/${options.upstreamBranch}" does not exist.`,
        };
      }
      localUpstreamOid = upstreamOidRes.stdout.trim();
    }

    let cleanedUp = false;
    const cleanupDir = (tempDir: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (cleanedUp) return null as string | null;
          cleanedUp = true;
          return yield* fs.remove(tempDir, { recursive: true, force: true }).pipe(
            Effect.as<string | null>(null),
            Effect.catch((cause) =>
              Effect.succeed(
                `Failed to remove dry-run temp directory ${tempDir}: ${String(cause)}`,
              ),
            ),
          );
        }),
      );

    return yield* Effect.acquireUseRelease(
      fs.makeTempDirectory({ prefix: "t3-sync-dry-run-" }),
      (tempDir) =>
        Effect.gen(function* () {
          const rehearsalDir = path.join(tempDir, "rehearsal");
          const initRes = yield* hardenedGit(tempDir, ["init", "--quiet", rehearsalDir]);
          if (initRes.exitCode !== 0) {
            return {
              status: "error" as const,
              ok: false,
              behind: 0,
              ahead: 0,
              conflicts: [] as ReadonlyArray<string>,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: initRes.stderr.trim() || "Failed to initialize temp rehearsal repo.",
            };
          }

          const alternatesDir = path.join(rehearsalDir, ".git", "objects", "info");
          yield* fs.makeDirectory(alternatesDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(alternatesDir, "alternates"),
            `${path.join(gitCommonDir, "objects")}\n`,
          );

          const rehearsalBranchRef = "refs/heads/rehearsal-branch";
          const rehearsalUpstreamRef = `refs/remotes/rehearsal-upstream/${options.upstreamBranch}`;
          yield* hardenedGit(rehearsalDir, ["update-ref", rehearsalBranchRef, branchOid]);

          if (options.fetchUpstream && remoteFetchTarget !== null) {
            const fetchRes = yield* hardenedGit(rehearsalDir, [
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "--",
              remoteFetchTarget,
              `+refs/heads/${options.upstreamBranch}:${rehearsalUpstreamRef}`,
            ]);
            if (fetchRes.exitCode !== 0) {
              return {
                status: "error" as const,
                ok: false,
                behind: 0,
                ahead: 0,
                conflicts: [] as ReadonlyArray<string>,
                elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
                detail: fetchRes.stderr.trim() || "git fetch failed.",
              };
            }
          } else if (localUpstreamOid !== null) {
            yield* hardenedGit(rehearsalDir, [
              "update-ref",
              rehearsalUpstreamRef,
              localUpstreamOid,
            ]);
          }

          const [countRes, branchShaRes, upstreamShaRes, upstreamLogRes] = yield* Effect.all(
            [
              hardenedGit(rehearsalDir, [
                "rev-list",
                "--left-right",
                "--count",
                `${rehearsalUpstreamRef}...${rehearsalBranchRef}`,
              ]),
              hardenedGit(rehearsalDir, ["rev-parse", "--short=12", rehearsalBranchRef]),
              hardenedGit(rehearsalDir, ["rev-parse", "--short=12", rehearsalUpstreamRef]),
              hardenedGit(rehearsalDir, [
                "log",
                "--oneline",
                "-n",
                "20",
                `${rehearsalBranchRef}..${rehearsalUpstreamRef}`,
              ]),
            ],
            { concurrency: 4 },
          );
          if (countRes.exitCode !== 0) {
            return {
              status: "error" as const,
              ok: false,
              behind: 0,
              ahead: 0,
              conflicts: [] as ReadonlyArray<string>,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: countRes.stderr.trim() || "Failed to inspect divergence counts.",
            };
          }

          const counts = parseBehindAheadCounts(countRes.stdout) ?? { behind: 0, ahead: 0 };
          const branchHeadSha =
            branchShaRes.exitCode === 0 && branchShaRes.stdout.trim().length > 0
              ? branchShaRes.stdout.trim()
              : undefined;
          const upstreamHeadSha =
            upstreamShaRes.exitCode === 0 && upstreamShaRes.stdout.trim().length > 0
              ? upstreamShaRes.stdout.trim()
              : undefined;
          const upstreamCommits =
            upstreamLogRes.exitCode === 0
              ? upstreamLogRes.stdout
                  .split(/\r?\n/u)
                  .map((line) => line.trim())
                  .filter(Boolean)
              : [];
          const metadataFields = {
            ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
            ...(upstreamHeadSha !== undefined ? { upstreamHeadSha } : {}),
            ...(upstreamCommits.length > 0 ? { upstreamCommits } : {}),
          };

          const checkoutRes = yield* hardenedGit(rehearsalDir, [
            "checkout",
            "--quiet",
            "--detach",
            rehearsalBranchRef,
          ]);
          if (checkoutRes.exitCode !== 0) {
            return {
              status: "error" as const,
              ok: false,
              behind: counts.behind,
              ahead: counts.ahead,
              conflicts: [] as ReadonlyArray<string>,
              ...metadataFields,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: checkoutRes.stderr.trim() || "Failed to checkout rehearsal branch.",
            };
          }

          const rebaseRes = yield* hardenedGit(rehearsalDir, [
            "-c",
            "user.name=T3 Sync Watchdog",
            "-c",
            "user.email=watchdog@t3.local",
            "-c",
            "commit.gpgsign=false",
            "rebase",
            "--no-update-refs",
            rehearsalUpstreamRef,
          ]);

          let outcome: RehearsalOutcome & { readonly status: SyncUpstreamDryRunStatus };
          if (rebaseRes.exitCode === 0) {
            outcome = {
              status: "clean",
              ok: true,
              behind: counts.behind,
              ahead: counts.ahead,
              conflicts: [],
              ...metadataFields,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
            };
          } else {
            const conflictRes = yield* hardenedGit(rehearsalDir, [
              "diff",
              "--name-only",
              "-z",
              "--diff-filter=U",
            ]);
            const conflicts =
              conflictRes.exitCode === 0
                ? conflictRes.stdout.split("\0").filter((entry) => entry.length > 0)
                : [];
            if (conflicts.length > 0) {
              const conflictingCommitRes = yield* hardenedGit(rehearsalDir, [
                "log",
                "-1",
                "--oneline",
                "REBASE_HEAD",
              ]);
              const conflictingCommit =
                conflictingCommitRes.exitCode === 0 && conflictingCommitRes.stdout.trim().length > 0
                  ? conflictingCommitRes.stdout.trim()
                  : undefined;
              outcome = {
                status: "conflicts",
                ok: false,
                behind: counts.behind,
                ahead: counts.ahead,
                conflicts,
                ...metadataFields,
                ...(conflictingCommit !== undefined ? { conflictingCommit } : {}),
                elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
                detail: rebaseRes.stderr.trim() || rebaseRes.stdout.trim(),
              };
            } else {
              outcome = {
                status: "error",
                ok: false,
                behind: counts.behind,
                ahead: counts.ahead,
                conflicts: [],
                ...metadataFields,
                elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
                detail: rebaseRes.stderr.trim() || rebaseRes.stdout.trim() || "git rebase failed.",
              };
            }
          }

          const cleanupErr = yield* cleanupDir(tempDir);
          if (cleanupErr !== null) {
            return {
              ...outcome,
              status: "error" as const,
              ok: false,
              conflicts: [] as ReadonlyArray<string>,
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: [outcome.detail, cleanupErr].filter(Boolean).join(" | "),
            };
          }
          return outcome;
        }),
      (tempDir) => cleanupDir(tempDir).pipe(Effect.asVoid),
    );
  },
);

export const runSyncUpstream = Effect.fn("projectHub.runSyncUpstream")(function* (
  options: SyncUpstreamOptions,
  repoRootOverride?: string,
  overrides?: RunSyncUpstreamOverrides,
) {
  const path = yield* Path.Path;
  const repoRoot = repoRootOverride ? path.resolve(repoRootOverride) : yield* resolveRepoRoot();
  const upstreamDisplayRef = `${options.upstreamRemote}/${options.upstreamBranch}`;
  const upstreamFullRef = `refs/remotes/${options.upstreamRemote}/${options.upstreamBranch}`;
  const branchFullRef = `refs/heads/${options.branch}`;

  const remotes = yield* inspectGitRemotes(repoRoot, options.upstreamRemote, options.forkRemote);
  const remoteSafety = evaluateRemoteSafety({
    upstreamRemote: options.upstreamRemote,
    upstreamFetchUrl: remotes.upstreamFetchUrl,
    upstreamPushUrls: remotes.upstreamPushUrls,
    upstreamExplicitPushUrls: remotes.upstreamExplicitPushUrls,
    originPushUrls: remotes.originPushUrls,
    originExplicitPushUrls: remotes.originExplicitPushUrls,
    forkRemote: options.forkRemote,
    forkPushUrls: remotes.forkPushUrls,
    requireForkRemote: options.push,
    requireSingleForkPushUrl: options.push,
    urlRewriteRules: remotes.urlRewriteRules,
    ...(remotes.urlRewriteInspectionError
      ? { urlRewriteInspectionError: remotes.urlRewriteInspectionError }
      : {}),
    ...(overrides?.approvedForkPushUrls
      ? { approvedForkPushUrls: overrides.approvedForkPushUrls }
      : {}),
  });
  const validatedForkPushUrl =
    remoteSafety.ok && remotes.forkPushUrls.length === 1 ? remotes.forkPushUrls[0] : undefined;

  const jsonMode = options.dryRun && options.json === true;

  if (!jsonMode) {
    for (const warning of remoteSafety.warnings) {
      yield* Console.warn(`WARN: ${warning}`);
    }
  }

  if (options.push && !remoteSafety.ok) {
    for (const error of remoteSafety.errors) {
      yield* Console.error(`ERROR: ${error}`);
    }
    return false;
  }

  if (!jsonMode && !remoteSafety.ok) {
    for (const error of remoteSafety.errors) {
      yield* Console.warn(`SAFETY WARNING: ${error}`);
    }
  }

  const branchResult = yield* runGitCapture(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "";

  if (options.dryRun) {
    // Dry-run never runs `git fetch` or `git worktree add` against the live repository.
    const rehearsal = yield* rehearseIsolatedReadOnlyDryRun({
      repoRoot,
      branch: options.branch,
      upstreamRemote: options.upstreamRemote,
      upstreamBranch: options.upstreamBranch,
      fetchUpstream: options.fetchUpstream,
    });
    if (jsonMode) {
      const report: SyncUpstreamDryRunJsonReport = {
        status: rehearsal.status,
        ok: rehearsal.ok,
        branch: options.branch,
        upstream: upstreamDisplayRef,
        branchHeadSha: rehearsal.branchHeadSha ?? null,
        upstreamHeadSha: rehearsal.upstreamHeadSha ?? null,
        behind: rehearsal.behind,
        ahead: rehearsal.ahead,
        conflicts: rehearsal.conflicts,
        conflictingCommit: rehearsal.conflictingCommit ?? null,
        upstreamCommits: rehearsal.upstreamCommits ?? [],
        remoteSafetyOk: remoteSafety.ok,
        remoteSafetyWarnings: remoteSafety.warnings,
        remoteSafetyErrors: remoteSafety.errors,
        elapsedMs: rehearsal.elapsedMs,
        detail: rehearsal.detail ?? null,
      };
      yield* Console.log(encodeUnknownJson(report));
      return rehearsal.ok;
    }
    const elapsedSeconds = (rehearsal.elapsedMs / 1000).toFixed(2);
    yield* Console.log("");
    yield* Console.log("sync-upstream dry-run summary");
    yield* Console.log(`  branch:        ${options.branch}`);
    yield* Console.log(`  upstream:      ${upstreamDisplayRef}`);
    yield* Console.log(`  behind/ahead:  ${rehearsal.behind} behind, ${rehearsal.ahead} ahead`);
    yield* Console.log(`  remote safety: ${remoteSafety.ok ? "PASS" : "WARN (fix before --push)"}`);
    yield* Console.log(
      `  rebase check:  ${rehearsal.status === "clean" ? "CLEAN" : rehearsal.status === "conflicts" ? "CONFLICTS" : "ERROR"} (${elapsedSeconds}s)`,
    );
    if (rehearsal.conflicts.length > 0) {
      yield* Console.log("  conflicts:");
      for (const file of rehearsal.conflicts) {
        yield* Console.log(`    - ${file}`);
      }
    }
    if (!rehearsal.ok && rehearsal.detail) {
      yield* Console.error(`  detail:        ${rehearsal.detail}`);
    }

    const livePlan = planSyncCommands(
      { ...options, dryRun: false },
      {
        currentBranch,
        ...(validatedForkPushUrl ? { forkPushUrl: validatedForkPushUrl } : {}),
      },
    );
    yield* Console.log("  planned live commands:");
    for (const step of livePlan) {
      yield* Console.log(`    $ ${formatPlannedCommand(step)}`);
    }
    return rehearsal.ok;
  }

  if (options.fetchUpstream) {
    yield* Console.log(`> git fetch ${shellQuote(options.upstreamRemote)}`);
    const fetchResult = yield* runGitCapture(repoRoot, ["fetch", options.upstreamRemote]);
    if (fetchResult.exitCode !== 0) {
      yield* Console.error(fetchResult.stderr.trim() || "git fetch failed.");
      return false;
    }
  }

  const statusResult = yield* runGitCapture(repoRoot, ["status", "--porcelain"]);
  if (statusResult.exitCode !== 0) {
    yield* Console.error(statusResult.stderr.trim() || "Failed to read git status.");
    return false;
  }
  if (statusResult.stdout.trim().length > 0) {
    yield* Console.error(
      "Working tree has uncommitted changes. Commit, stash, or run --dry-run first.",
    );
    return false;
  }

  const preflight = yield* validateLiveSyncPreflight(repoRoot, options);
  if (!preflight.ok) {
    for (const error of preflight.errors) {
      yield* Console.error(`ERROR: ${error}`);
    }
    return false;
  }

  let expectedForkBranchOid = "";
  if (options.push) {
    if (!validatedForkPushUrl) {
      yield* Console.error(
        `ERROR: Fork remote "${options.forkRemote}" must have exactly one validated push destination for --push.`,
      );
      return false;
    }
    const forkTip = yield* inspectForkTargetTip(
      repoRoot,
      validatedForkPushUrl,
      options.branch,
      options.forkRemote,
    );
    if (!forkTip.ok) {
      yield* Console.error(`ERROR: ${forkTip.error}`);
      return false;
    }
    expectedForkBranchOid = forkTip.expectedOid;
  }

  const countResult = yield* runGitCapture(repoRoot, [
    "rev-list",
    "--left-right",
    "--count",
    `${upstreamFullRef}...${branchFullRef}`,
  ]);
  const counts = parseBehindAheadCounts(countResult.stdout);
  if (counts) {
    yield* Console.log(
      `Rebasing ${options.branch} onto ${upstreamDisplayRef} (${counts.behind} behind, ${counts.ahead} ahead)...`,
    );
  }

  if (currentBranch !== options.branch) {
    yield* Console.log(`> git checkout ${shellQuote(options.branch)}`);
    const checkoutResult = yield* runGitCapture(repoRoot, ["checkout", options.branch]);
    if (checkoutResult.exitCode !== 0) {
      yield* Console.error(checkoutResult.stderr.trim() || `Failed to checkout ${options.branch}.`);
      return false;
    }
  }

  const preLockfile = yield* runGitCapture(repoRoot, ["rev-parse", "HEAD:pnpm-lock.yaml"]);
  const preRebaseHead = yield* runGitCapture(repoRoot, ["rev-parse", "HEAD"]);

  yield* Console.log(`> git rebase ${shellQuote(upstreamFullRef)}`);
  const rebaseStart = yield* Clock.currentTimeMillis;
  const rebaseResult = yield* runGitCapture(repoRoot, ["rebase", upstreamFullRef]);
  if (rebaseResult.exitCode !== 0) {
    yield* Console.error(rebaseResult.stderr.trim() || rebaseResult.stdout.trim());
    yield* Console.error(
      "Rebase paused or failed. The checkout remains paused for manual resolution: resolve conflicts and run `git rebase --continue`, or abort with `git rebase --abort`.",
    );
    return false;
  }
  const rebaseElapsed = (((yield* Clock.currentTimeMillis) - rebaseStart) / 1000).toFixed(2);
  yield* Console.log(`Rebase completed in ${rebaseElapsed}s.`);

  const postLockfile = yield* runGitCapture(repoRoot, ["rev-parse", "HEAD:pnpm-lock.yaml"]);
  const lockfileChanged =
    preLockfile.exitCode === 0 &&
    postLockfile.exitCode === 0 &&
    preLockfile.stdout.trim() !== postLockfile.stdout.trim();

  if (options.forceInstall || lockfileChanged) {
    yield* Console.log("> vp i --frozen-lockfile");
    const installResult = yield* runVpStep(repoRoot, ["i", "--frozen-lockfile"]);
    if (installResult.exitCode !== 0) {
      yield* Console.error(installResult.stderr.trim() || installResult.stdout.trim());
      return false;
    }
  }

  if (options.runChecks) {
    yield* Console.log("> vp run i18n:check");
    const i18nResult = yield* runVpStep(repoRoot, ["run", "i18n:check"]);
    if (i18nResult.stdout.trim()) yield* Console.log(i18nResult.stdout.trimEnd());
    if (i18nResult.exitCode !== 0) {
      yield* Console.error(i18nResult.stderr.trim() || "i18n:check failed.");
      return false;
    }

    yield* Console.log(
      `> ${formatPlannedCommand({
        label: "Verify changed files",
        command: "vp",
        args: ["run", "check:changed"],
        unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      })}`,
    );
    const checkResult = yield* runVpStep(
      repoRoot,
      ["run", "check:changed"],
      SENSITIVE_CHECK_ENV_VARS,
    );
    if (checkResult.stdout.trim()) yield* Console.log(checkResult.stdout.trimEnd());
    if (checkResult.exitCode !== 0) {
      yield* Console.error(checkResult.stderr.trim() || "check:changed failed.");
      return false;
    }
  }

  if (options.push && validatedForkPushUrl) {
    const pushArgs = buildForkPushArgs({
      forkRemote: options.forkRemote,
      forkPushUrl: validatedForkPushUrl,
      branch: options.branch,
      expectedForkBranchOid,
    });
    yield* Console.log(
      `> ${formatPlannedCommand({ label: "Push to fork", command: "git", args: pushArgs })}`,
    );
    const pushResult = yield* runGitCapture(repoRoot, pushArgs);
    if (pushResult.exitCode !== 0) {
      yield* Console.error(
        pushResult.stderr.trim() ||
          `Failed to push ${options.branch} to ${options.forkRemote} (${validatedForkPushUrl}).`,
      );
      return false;
    }
  }

  const arrivedWorkflowsResult = yield* runGitCapture(repoRoot, [
    "diff",
    "--name-status",
    "-z",
    preRebaseHead.stdout.trim(),
    "HEAD",
    "--",
    ".github/workflows/",
  ]);
  const arrivedWorkflows =
    preRebaseHead.exitCode === 0 && arrivedWorkflowsResult.exitCode === 0
      ? parseArrivedUpstreamWorkflows(arrivedWorkflowsResult.stdout)
      : [];
  if (arrivedWorkflows.length > 0) {
    yield* Console.error(
      [
        `WARNING: upstream added workflows that GitHub enables on the fork: ${arrivedWorkflows.join(", ")}.`,
        `${options.push ? "Now" : "After pushing"}, disable them: node scripts/projectHub/workflow-lockdown.ts --apply`,
      ].join("\n"),
    );
  }

  return true;
});

const main = Effect.fn("projectHub.syncUpstream.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseSyncUpstreamArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatSyncUpstreamHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`sync-upstream: ${parsed.message}`);
    yield* Console.error(formatSyncUpstreamHelp());
    process.exitCode = 1;
    return;
  }
  const ok = yield* runSyncUpstream(parsed.options, parsed.options.repoRoot);
  if (!ok) {
    process.exitCode = 1;
  }
});

if (import.meta.main) {
  main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
