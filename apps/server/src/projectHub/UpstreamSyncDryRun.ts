import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const SAFE_GIT_REF_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;

export function isSafeGitRefSegment(value: string): boolean {
  const trimmed = value.trim();
  if (!SAFE_GIT_REF_SEGMENT_PATTERN.test(trimmed)) return false;
  if (trimmed.includes("..") || trimmed.includes("@{") || trimmed.endsWith(".lock")) return false;
  return true;
}

const HARDENED_GIT_CONFIG_ARGS: ReadonlyArray<string> = [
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
];

const SAFE_PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "SSH_AUTH_SOCK",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

const MAX_CAPTURED_BYTES = 512 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_500;
const MAX_DETAIL_CHARS = 600;

export function buildMinimalGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_PASSTHROUGH_ENV_KEYS) {
    const value = baseEnv[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_LFS_SKIP_SMUDGE = "1";
  return env;
}

export interface HardenedGitOptions {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly timeoutMs: number;
  readonly killGraceMs?: number | undefined;
  readonly env?: Record<string, string> | undefined;
}

export interface HardenedGitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly signal: NodeJS.Signals | null;
  /** Output past the capture bound was dropped; callers that need the full list must fail closed. */
  readonly stdoutTruncated: boolean;
}

function truncateDetail(value: string, maxChars: number = MAX_DETAIL_CHARS): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

const collectBoundedText = <E>(
  stream: Stream.Stream<Uint8Array, E>,
): Effect.Effect<{ readonly text: string; readonly truncated: boolean }, E> =>
  Stream.runFold(
    stream,
    () => ({ chunks: [] as Array<Uint8Array>, bytes: 0, truncated: false }),
    (acc, chunk) => {
      if (acc.bytes >= MAX_CAPTURED_BYTES) {
        if (chunk.byteLength > 0) acc.truncated = true;
        return acc;
      }
      const remaining = MAX_CAPTURED_BYTES - acc.bytes;
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      if (slice.byteLength < chunk.byteLength) acc.truncated = true;
      acc.chunks.push(slice);
      acc.bytes += slice.byteLength;
      return acc;
    },
  ).pipe(
    Effect.map(({ chunks, truncated }) => {
      const decoder = new TextDecoder();
      let text = "";
      for (const chunk of chunks) {
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return { text, truncated };
    }),
  );

/** Splits `git ... -z` output; a truncated capture drops its trailing partial entry. */
export function splitNulDelimitedPaths(stdout: string, truncated: boolean): Array<string> {
  const entries = stdout.split("\0");
  if (truncated) entries.pop();
  return entries.filter((entry) => entry.length > 0);
}

export const runHardenedGit = Effect.fn("UpstreamSyncDryRun.runHardenedGit")(function* (
  options: HardenedGitOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs));
  const killGraceMs = Math.max(50, Math.trunc(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS));
  const env = options.env ?? buildMinimalGitEnv();

  const command = ChildProcess.make("git", [...HARDENED_GIT_CONFIG_ARGS, ...options.args], {
    cwd: options.cwd,
    env,
    extendEnv: false,
    killSignal: "SIGTERM",
    forceKillAfter: Duration.millis(killGraceMs),
  });

  const outcome = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBoundedText(handle.stdout), collectBoundedText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return {
        exitCode: Number(exitCode),
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut: false,
        signal: null as NodeJS.Signals | null,
        stdoutTruncated: stdout.truncated,
      } satisfies HardenedGitResult;
    }),
  ).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.catch((cause) =>
      Effect.succeedSome<HardenedGitResult>({
        exitCode: 1,
        stdout: "",
        stderr: cause instanceof Error ? cause.message : String(cause),
        timedOut: false,
        signal: null,
        stdoutTruncated: false,
      }),
    ),
  );

  if (Option.isNone(outcome)) {
    return {
      exitCode: 124,
      stdout: "",
      stderr: `git ${options.args[0] ?? ""} timed out after ${timeoutMs}ms.`,
      timedOut: true,
      signal: "SIGTERM",
      stdoutTruncated: false,
    } satisfies HardenedGitResult;
  }
  return outcome.value;
});

export const UpstreamSyncDryRunStatus = Schema.Literals(["clean", "conflicts", "error"]);
export type UpstreamSyncDryRunStatus = typeof UpstreamSyncDryRunStatus.Type;

export const UpstreamSyncDryRunReport = Schema.Struct({
  status: UpstreamSyncDryRunStatus,
  ok: Schema.Boolean,
  branch: Schema.String,
  upstream: Schema.String,
  branchHeadSha: Schema.optional(Schema.NullOr(Schema.String)),
  upstreamHeadSha: Schema.optional(Schema.NullOr(Schema.String)),
  behind: Schema.Number,
  ahead: Schema.Number,
  conflicts: Schema.Array(Schema.String),
  conflictingCommit: Schema.optional(Schema.NullOr(Schema.String)),
  // The conflict list hit the capture bound, so unlisted paths may include protected ones.
  conflictsTruncated: Schema.optional(Schema.Boolean),
  upstreamCommits: Schema.optional(Schema.Array(Schema.String)),
  remoteSafetyOk: Schema.Boolean,
  remoteSafetyWarnings: Schema.optional(Schema.Array(Schema.String)),
  remoteSafetyErrors: Schema.optional(Schema.Array(Schema.String)),
  elapsedMs: Schema.Number,
  detail: Schema.optional(Schema.NullOr(Schema.String)),
});
export type UpstreamSyncDryRunReport = typeof UpstreamSyncDryRunReport.Type;

export interface UpstreamSyncDryRunInput {
  readonly repoRoot: string;
  readonly branch: string;
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly fetchUpstream: boolean;
  readonly timeoutMs: number;
}

function parseBehindAheadCounts(
  stdout: string,
): { readonly behind: number; readonly ahead: number } | null {
  const parts = stdout.trim().split(/\s+/u);
  if (parts.length !== 2) return null;
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isInteger(behind) || !Number.isInteger(ahead) || behind < 0 || ahead < 0) {
    return null;
  }
  return { behind, ahead };
}

function resolveRemoteFetchTarget(
  repoRoot: string,
  rawUrl: string,
  path: Path.Path,
): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) return null;
  if (trimmed.toLowerCase().includes("ext::")) return null;
  if (trimmed.includes("://") || /^[^/\\]+:/u.test(trimmed)) {
    return trimmed;
  }
  return path.resolve(repoRoot, trimmed);
}

export const runUpstreamSyncDryRun = Effect.fn("UpstreamSyncDryRun.runUpstreamSyncDryRun")(
  function* (input: UpstreamSyncDryRunInput) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const startedMs = yield* Clock.currentTimeMillis;
    const timeoutMs = Math.max(1_000, Math.trunc(input.timeoutMs));
    const deadlineMs = startedMs + timeoutMs;
    const upstreamDisplay = `${input.upstreamRemote}/${input.upstreamBranch}`;

    const elapsedNow = () =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, now - startedMs)));

    const remainingTimeoutMs = () =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, deadlineMs - now)));

    const makeErrorReport = (
      detail: string,
      extra?: Partial<UpstreamSyncDryRunReport>,
    ): Effect.Effect<UpstreamSyncDryRunReport> =>
      elapsedNow().pipe(
        Effect.map((elapsedMs): UpstreamSyncDryRunReport => ({
          status: "error",
          ok: false,
          branch: input.branch,
          upstream: upstreamDisplay,
          branchHeadSha: null,
          upstreamHeadSha: null,
          behind: 0,
          ahead: 0,
          conflicts: [],
          conflictingCommit: null,
          upstreamCommits: [],
          remoteSafetyOk: extra?.remoteSafetyOk ?? true,
          remoteSafetyWarnings: extra?.remoteSafetyWarnings ?? [],
          remoteSafetyErrors: extra?.remoteSafetyErrors ?? [],
          elapsedMs,
          detail: truncateDetail(detail),
          ...extra,
        })),
      );

    if (
      !isSafeGitRefSegment(input.branch) ||
      !isSafeGitRefSegment(input.upstreamRemote) ||
      !isSafeGitRefSegment(input.upstreamBranch)
    ) {
      return yield* makeErrorReport(
        "Invalid git branch or remote name supplied to upstream sync watchdog.",
        { remoteSafetyOk: false },
      );
    }

    const repoRoot = path.resolve(input.repoRoot);
    const repoExists = yield* fs.exists(repoRoot).pipe(Effect.orElseSucceed(() => false));
    if (!repoExists) {
      return yield* makeErrorReport(`Repository root does not exist: ${repoRoot}`, {
        remoteSafetyOk: false,
      });
    }

    const gitStep = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
      const remaining = yield* remainingTimeoutMs();
      if (remaining <= 0) {
        return {
          exitCode: 124,
          stdout: "",
          stderr: `Upstream sync dry-run timed out after ${timeoutMs}ms.`,
          timedOut: true,
          signal: "SIGTERM" as NodeJS.Signals,
          stdoutTruncated: false,
        } satisfies HardenedGitResult;
      }
      return yield* runHardenedGit({ cwd, args, timeoutMs: remaining });
    });

    // 1. Read-only inspection of the live repository (never mutates refs, FETCH_HEAD, index, or worktrees).
    const commonDirRes = yield* gitStep(repoRoot, ["rev-parse", "--git-common-dir"]);
    if (commonDirRes.timedOut) {
      return yield* makeErrorReport(`Upstream sync dry-run timed out after ${timeoutMs}ms.`);
    }
    if (commonDirRes.exitCode !== 0 || commonDirRes.stdout.trim().length === 0) {
      return yield* makeErrorReport(
        commonDirRes.stderr.trim() || `Not a git repository: ${repoRoot}`,
        { remoteSafetyOk: false },
      );
    }
    const gitCommonDir = path.resolve(repoRoot, commonDirRes.stdout.trim());

    const remoteSafetyWarnings: Array<string> = [];
    const remoteSafetyErrors: Array<string> = [];
    const originPushRes = yield* gitStep(repoRoot, [
      "config",
      "--get-all",
      "remote.origin.pushurl",
    ]);
    if (originPushRes.timedOut) {
      return yield* makeErrorReport(`Upstream sync dry-run timed out after ${timeoutMs}ms.`);
    }
    const originPushUrls =
      originPushRes.exitCode === 0
        ? originPushRes.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
    if (!(originPushUrls.length === 1 && originPushUrls[0] === "DISABLED")) {
      remoteSafetyErrors.push('Remote "origin" pushurl is not explicitly set to "DISABLED".');
    }
    if (input.upstreamRemote !== "origin") {
      const upstreamPushRes = yield* gitStep(repoRoot, [
        "config",
        "--get-all",
        `remote.${input.upstreamRemote}.pushurl`,
      ]);
      if (upstreamPushRes.timedOut) {
        return yield* makeErrorReport(`Upstream sync dry-run timed out after ${timeoutMs}ms.`);
      }
      const upstreamPushUrls =
        upstreamPushRes.exitCode === 0
          ? upstreamPushRes.stdout
              .split(/\r?\n/u)
              .map((line) => line.trim())
              .filter(Boolean)
          : [];
      if (!(upstreamPushUrls.length === 1 && upstreamPushUrls[0] === "DISABLED")) {
        remoteSafetyErrors.push(
          `Remote "${input.upstreamRemote}" pushurl is not explicitly set to "DISABLED".`,
        );
      }
    }
    const remoteSafetyOk = remoteSafetyErrors.length === 0;
    const safetyFields = {
      remoteSafetyOk,
      remoteSafetyWarnings,
      remoteSafetyErrors,
    };

    const branchFullRef = `refs/heads/${input.branch}`;
    const branchOidRes = yield* gitStep(repoRoot, [
      "rev-parse",
      "--verify",
      `${branchFullRef}^{commit}`,
    ]);
    if (branchOidRes.timedOut) {
      return yield* makeErrorReport(
        `Upstream sync dry-run timed out after ${timeoutMs}ms.`,
        safetyFields,
      );
    }
    if (branchOidRes.exitCode !== 0 || branchOidRes.stdout.trim().length === 0) {
      return yield* makeErrorReport(
        branchOidRes.stderr.trim() || `Branch "${input.branch}" does not exist.`,
        safetyFields,
      );
    }
    const branchOid = branchOidRes.stdout.trim();

    let remoteFetchTarget: string | null = null;
    let localUpstreamOid: string | null = null;
    if (input.fetchUpstream) {
      const remoteUrlRes = yield* gitStep(repoRoot, [
        "config",
        "--get",
        `remote.${input.upstreamRemote}.url`,
      ]);
      if (remoteUrlRes.timedOut) {
        return yield* makeErrorReport(
          `Upstream sync dry-run timed out after ${timeoutMs}ms.`,
          safetyFields,
        );
      }
      if (remoteUrlRes.exitCode !== 0 || remoteUrlRes.stdout.trim().length === 0) {
        return yield* makeErrorReport(
          `Remote "${input.upstreamRemote}" is not configured.`,
          safetyFields,
        );
      }
      remoteFetchTarget = resolveRemoteFetchTarget(repoRoot, remoteUrlRes.stdout.trim(), path);
      if (remoteFetchTarget === null) {
        return yield* makeErrorReport(
          `Remote "${input.upstreamRemote}" has an unsafe or unsupported fetch URL.`,
          safetyFields,
        );
      }
    } else {
      const upstreamFullRef = `refs/remotes/${input.upstreamRemote}/${input.upstreamBranch}`;
      const upstreamOidRes = yield* gitStep(repoRoot, [
        "rev-parse",
        "--verify",
        `${upstreamFullRef}^{commit}`,
      ]);
      if (upstreamOidRes.timedOut) {
        return yield* makeErrorReport(
          `Upstream sync dry-run timed out after ${timeoutMs}ms.`,
          safetyFields,
        );
      }
      if (upstreamOidRes.exitCode !== 0 || upstreamOidRes.stdout.trim().length === 0) {
        return yield* makeErrorReport(
          upstreamOidRes.stderr.trim() || `Upstream ref "${upstreamDisplay}" does not exist.`,
          safetyFields,
        );
      }
      localUpstreamOid = upstreamOidRes.stdout.trim();
    }

    // 2. Rehearse inside a completely isolated temporary git directory using read-only object alternates.
    let cleanedUp = false;
    const cleanupTempDir = (tempDir: string): Effect.Effect<string | null> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (cleanedUp) return null;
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

    const acquired = yield* fs.makeTempDirectory({ prefix: "t3-upstream-sync-dry-run-" }).pipe(
      Effect.map((dir) => ({ ok: true as const, dir })),
      Effect.catch((cause) => Effect.succeed({ ok: false as const, error: String(cause) })),
    );
    if (!acquired.ok) {
      return yield* makeErrorReport(
        `Failed to create temporary dry-run directory: ${acquired.error}`,
        safetyFields,
      );
    }

    return yield* Effect.acquireUseRelease(
      Effect.succeed(acquired.dir),
      (tempDir) =>
        Effect.gen(function* () {
          const rehearsalDir = path.join(tempDir, "rehearsal");
          const initRes = yield* gitStep(tempDir, ["init", "--quiet", rehearsalDir]);
          if (initRes.timedOut) {
            return yield* makeErrorReport(
              `Upstream sync dry-run timed out after ${timeoutMs}ms.`,
              safetyFields,
            );
          }
          if (initRes.exitCode !== 0) {
            return yield* makeErrorReport(
              initRes.stderr.trim() || "Failed to initialize isolated rehearsal repository.",
              safetyFields,
            );
          }

          const alternatesDir = path.join(rehearsalDir, ".git", "objects", "info");
          const alternatesWriteError = yield* fs
            .makeDirectory(alternatesDir, { recursive: true })
            .pipe(
              Effect.andThen(
                fs.writeFileString(
                  path.join(alternatesDir, "alternates"),
                  `${path.join(gitCommonDir, "objects")}\n`,
                ),
              ),
              Effect.as<string | null>(null),
              Effect.catch((cause) => Effect.succeed(String(cause))),
            );
          if (alternatesWriteError !== null) {
            return yield* makeErrorReport(
              `Failed to configure isolated git object alternates: ${alternatesWriteError}`,
              safetyFields,
            );
          }

          const rehearsalBranchRef = "refs/heads/rehearsal-branch";
          const rehearsalUpstreamRef = `refs/remotes/rehearsal-upstream/${input.upstreamBranch}`;

          const setBranchRes = yield* gitStep(rehearsalDir, [
            "update-ref",
            rehearsalBranchRef,
            branchOid,
          ]);
          if (setBranchRes.timedOut || setBranchRes.exitCode !== 0) {
            return yield* makeErrorReport(
              setBranchRes.stderr.trim() ||
                "Failed to materialize branch ref in temp rehearsal repo.",
              safetyFields,
            );
          }

          if (input.fetchUpstream && remoteFetchTarget !== null) {
            const fetchRes = yield* gitStep(rehearsalDir, [
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "--",
              remoteFetchTarget,
              `+refs/heads/${input.upstreamBranch}:${rehearsalUpstreamRef}`,
            ]);
            if (fetchRes.timedOut) {
              return yield* makeErrorReport(
                `Upstream sync dry-run timed out after ${timeoutMs}ms while fetching ${upstreamDisplay}.`,
                safetyFields,
              );
            }
            if (fetchRes.exitCode !== 0) {
              return yield* makeErrorReport(
                fetchRes.stderr.trim() ||
                  fetchRes.stdout.trim() ||
                  `git fetch failed for ${upstreamDisplay}.`,
                safetyFields,
              );
            }
          } else if (localUpstreamOid !== null) {
            const setUpRes = yield* gitStep(rehearsalDir, [
              "update-ref",
              rehearsalUpstreamRef,
              localUpstreamOid,
            ]);
            if (setUpRes.timedOut || setUpRes.exitCode !== 0) {
              return yield* makeErrorReport(
                setUpRes.stderr.trim() ||
                  "Failed to materialize upstream ref in temp rehearsal repo.",
                safetyFields,
              );
            }
          }

          const [countRes, branchShaRes, upstreamShaRes, upstreamLogRes] = yield* Effect.all(
            [
              gitStep(rehearsalDir, [
                "rev-list",
                "--left-right",
                "--count",
                `${rehearsalUpstreamRef}...${rehearsalBranchRef}`,
              ]),
              gitStep(rehearsalDir, ["rev-parse", "--short=12", rehearsalBranchRef]),
              gitStep(rehearsalDir, ["rev-parse", "--short=12", rehearsalUpstreamRef]),
              gitStep(rehearsalDir, [
                "log",
                "--oneline",
                "-n",
                "20",
                `${rehearsalBranchRef}..${rehearsalUpstreamRef}`,
              ]),
            ],
            { concurrency: 4 },
          );
          if (
            countRes.timedOut ||
            branchShaRes.timedOut ||
            upstreamShaRes.timedOut ||
            upstreamLogRes.timedOut
          ) {
            return yield* makeErrorReport(
              `Upstream sync dry-run timed out after ${timeoutMs}ms.`,
              safetyFields,
            );
          }
          if (countRes.exitCode !== 0) {
            return yield* makeErrorReport(
              countRes.stderr.trim() || `Failed to compare ${upstreamDisplay} and ${input.branch}.`,
              safetyFields,
            );
          }

          const counts = parseBehindAheadCounts(countRes.stdout) ?? { behind: 0, ahead: 0 };
          const branchHeadSha =
            branchShaRes.exitCode === 0 && branchShaRes.stdout.trim().length > 0
              ? branchShaRes.stdout.trim()
              : null;
          const upstreamHeadSha =
            upstreamShaRes.exitCode === 0 && upstreamShaRes.stdout.trim().length > 0
              ? upstreamShaRes.stdout.trim()
              : null;
          const upstreamCommits =
            upstreamLogRes.exitCode === 0
              ? upstreamLogRes.stdout
                  .split(/\r?\n/u)
                  .map((line) => line.trim())
                  .filter(Boolean)
              : [];

          const checkoutRes = yield* gitStep(rehearsalDir, [
            "checkout",
            "--quiet",
            "--detach",
            rehearsalBranchRef,
          ]);
          if (checkoutRes.timedOut) {
            return yield* makeErrorReport(`Upstream sync dry-run timed out after ${timeoutMs}ms.`, {
              ...safetyFields,
              branchHeadSha,
              upstreamHeadSha,
              behind: counts.behind,
              ahead: counts.ahead,
              upstreamCommits,
            });
          }
          if (checkoutRes.exitCode !== 0) {
            return yield* makeErrorReport(
              checkoutRes.stderr.trim() || "Failed to checkout branch in isolated rehearsal repo.",
              {
                ...safetyFields,
                branchHeadSha,
                upstreamHeadSha,
                behind: counts.behind,
                ahead: counts.ahead,
                upstreamCommits,
              },
            );
          }

          const rebaseRes = yield* gitStep(rehearsalDir, [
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

          let report: UpstreamSyncDryRunReport;
          if (rebaseRes.timedOut) {
            report = yield* makeErrorReport(
              `Upstream sync dry-run timed out after ${timeoutMs}ms during rebase rehearsal.`,
              {
                ...safetyFields,
                branchHeadSha,
                upstreamHeadSha,
                behind: counts.behind,
                ahead: counts.ahead,
                upstreamCommits,
              },
            );
          } else if (rebaseRes.exitCode === 0) {
            report = {
              status: "clean",
              ok: true,
              branch: input.branch,
              upstream: upstreamDisplay,
              branchHeadSha,
              upstreamHeadSha,
              behind: counts.behind,
              ahead: counts.ahead,
              conflicts: [],
              conflictingCommit: null,
              upstreamCommits,
              ...safetyFields,
              elapsedMs: yield* elapsedNow(),
              detail: null,
            };
          } else {
            // NUL-delimited output is never C-quoted, so paths compare verbatim against policy.
            const conflictRes = yield* gitStep(rehearsalDir, [
              "diff",
              "--name-only",
              "-z",
              "--diff-filter=U",
            ]);
            const conflictsTruncated = conflictRes.exitCode === 0 && conflictRes.stdoutTruncated;
            const conflicts =
              conflictRes.exitCode === 0
                ? splitNulDelimitedPaths(conflictRes.stdout, conflictRes.stdoutTruncated)
                : [];
            if (conflicts.length > 0) {
              const conflictingCommitRes = yield* gitStep(rehearsalDir, [
                "log",
                "-1",
                "--oneline",
                "REBASE_HEAD",
              ]);
              const conflictingCommit =
                conflictingCommitRes.exitCode === 0 && conflictingCommitRes.stdout.trim().length > 0
                  ? conflictingCommitRes.stdout.trim()
                  : null;
              report = {
                status: "conflicts",
                ok: false,
                branch: input.branch,
                upstream: upstreamDisplay,
                branchHeadSha,
                upstreamHeadSha,
                behind: counts.behind,
                ahead: counts.ahead,
                conflicts,
                conflictingCommit,
                ...(conflictsTruncated ? { conflictsTruncated: true } : {}),
                upstreamCommits,
                ...safetyFields,
                elapsedMs: yield* elapsedNow(),
                detail: truncateDetail(
                  rebaseRes.stderr.trim() ||
                    rebaseRes.stdout.trim() ||
                    "Rebase reported conflicts.",
                ),
              };
            } else {
              report = yield* makeErrorReport(
                rebaseRes.stderr.trim() ||
                  rebaseRes.stdout.trim() ||
                  `git rebase exited with code ${rebaseRes.exitCode} without unmerged files.`,
                {
                  ...safetyFields,
                  branchHeadSha,
                  upstreamHeadSha,
                  behind: counts.behind,
                  ahead: counts.ahead,
                  upstreamCommits,
                },
              );
            }
          }

          const cleanupErr = yield* cleanupTempDir(tempDir);
          if (cleanupErr !== null) {
            return yield* makeErrorReport([report.detail, cleanupErr].filter(Boolean).join(" | "), {
              ...safetyFields,
              branchHeadSha: report.branchHeadSha ?? null,
              upstreamHeadSha: report.upstreamHeadSha ?? null,
              behind: report.behind,
              ahead: report.ahead,
              upstreamCommits: report.upstreamCommits ?? [],
            });
          }
          return report;
        }),
      (tempDir) => cleanupTempDir(tempDir).pipe(Effect.asVoid),
    );
  },
);
