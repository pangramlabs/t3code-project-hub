import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { graphiteUrlForPr } from "./prStackTopology.ts";

const GRAPHITE_COMMAND_TIMEOUT = Duration.seconds(120);
const GRAPHITE_VERSION_TIMEOUT = Duration.seconds(15);

export interface GraphiteCliCommandInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly timeout?: Duration.Input | undefined;
}

export interface GraphiteCliCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly spawnError?: string | undefined;
  readonly spawnErrorCode?: string | undefined;
}

export class GraphiteCliRunner extends Context.Service<
  GraphiteCliRunner,
  {
    readonly run: (input: GraphiteCliCommandInput) => Effect.Effect<GraphiteCliCommandResult>;
  }
>()("t3/projectHub/graphiteStackCli/GraphiteCliRunner") {}

export type GraphiteCliFailureReason =
  | "cli-missing"
  | "cli-unauthenticated"
  | "not-initialized"
  | "detached-head"
  | "head-is-trunk"
  | "invalid-branch"
  | "private-unsupported"
  | "command-failed";

export class GraphiteCliError extends Schema.TaggedError<GraphiteCliError>()("GraphiteCliError", {
  reason: Schema.Literals([
    "cli-missing",
    "cli-unauthenticated",
    "not-initialized",
    "detached-head",
    "head-is-trunk",
    "invalid-branch",
    "private-unsupported",
    "command-failed",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface ParsedGraphitePrRef {
  readonly owner: string;
  readonly repo: string;
  readonly repository: string;
  readonly number: number;
  readonly githubUrl: string;
  readonly graphiteUrl: string;
}

export interface GraphiteSubmitInput {
  readonly cwd: string;
  readonly headBranch?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly draft?: boolean | undefined;
  readonly stack?: boolean | undefined;
  readonly skipVerifyHooks?: boolean | undefined;
  readonly existingPullRequest?:
    | {
        readonly url: string;
        readonly number?: number | undefined;
        readonly repository?: string | undefined;
      }
    | null
    | undefined;
}

export interface GraphiteSubmitResult {
  readonly branch: string;
  readonly trunk: string;
  readonly gitCommonDir: string;
  readonly alreadyExisted: boolean;
  readonly prRefs: ReadonlyArray<ParsedGraphitePrRef>;
  readonly output: string;
}

export function normalizeGraphitePrUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const match =
    /^https?:\/\/app\.graphite\.(?:com|dev)\/github\/pr\/([^/\s]+)\/([^/\s]+)\/(\d+)\/?(?:#.*|\?.*)?$/i.exec(
      trimmed,
    );
  if (!match) return trimmed;
  return `https://app.graphite.dev/github/pr/${match[1]}/${match[2]}/${match[3]}`;
}

export function extractPullRequestRefsFromGraphiteOutput(
  output: string,
): ReadonlyArray<ParsedGraphitePrRef> {
  const refs: Array<ParsedGraphitePrRef> = [];
  const seen = new Set<string>();
  const pattern =
    /https?:\/\/(?:app\.graphite\.(?:com|dev)\/github\/pr|github\.com)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:pull\/)?(\d+)/gi;
  for (const match of output.matchAll(pattern)) {
    const owner = match[1];
    const repo = match[2];
    const num = Number(match[3]);
    if (!owner || !repo || !Number.isInteger(num) || num <= 0) continue;
    const repository = `${owner}/${repo}`;
    const key = `${repository.toLowerCase()}#${num}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({
      owner,
      repo,
      repository,
      number: num,
      githubUrl: `https://github.com/${repository}/pull/${num}`,
      graphiteUrl: `https://app.graphite.dev/github/pr/${repository}/${num}`,
    });
  }
  return refs;
}

function parseGraphiteRepoConfigTrunk(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.trunk === "string" && record.trunk.trim().length > 0) {
      return record.trunk.trim();
    }
    if (Array.isArray(record.trunks)) {
      const first = record.trunks.find(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
      );
      if (first) return first.trim();
    }
    return null;
  } catch {
    return null;
  }
}

function isGraphiteAuthError(output: string): boolean {
  return /\b(?:not authenticated|authentication required|auth token|gt auth\b|unauthorized|invalid (?:auth )?token|missing (?:auth )?token|(?:HTTP|status)\s*401\b)/i.test(
    output,
  );
}

// Reject leading `-` (flag injection), whitespace/control characters, and invalid git ref syntax.
const UNSAFE_BRANCH_CHAR = /[\x00-\x20\x7f~^:?*[\]\\]/;
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;

const assertSafeBranchRef = (
  raw: string,
  label: "head" | "base" | "trunk",
): Effect.Effect<string, GraphiteCliError> => {
  const branch = raw.trim();
  if (
    branch.length === 0 ||
    CONTROL_CHAR.test(raw) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch === "@" ||
    UNSAFE_BRANCH_CHAR.test(branch) ||
    branch.split("/").some((segment) => segment.startsWith(".") || segment.endsWith(".lock"))
  ) {
    return Effect.fail(
      new GraphiteCliError({
        reason: "invalid-branch",
        detail: `Invalid ${label} branch name \`${raw}\`: branch names must be valid git refs and cannot start with \`-\` or contain whitespace or control characters.`,
      }),
    );
  }
  return Effect.succeed(branch);
};

const isGraphiteUntrackedParentError = (output: string): boolean =>
  /\b(?:not tracked|untracked|must be set to a tracked branch|cannot track)\b/i.test(output);

const isSpawnMissing = (result: GraphiteCliCommandResult): boolean =>
  result.spawnErrorCode === "ENOENT" ||
  (result.spawnError !== undefined && /ENOENT|not found|No such file/i.test(result.spawnError));

const isBrokenGraphiteInstall = (output: string): boolean =>
  /(?:spawn\b[^\n]*\bgt(?:\.exe)?\b[^\n]*\bENOENT\b|Failed to find binary for platform:)/i.test(
    output,
  );

const combineOutput = (result: GraphiteCliCommandResult): string =>
  [result.stdout.trim(), result.stderr.trim()].filter((part) => part.length > 0).join("\n");

const summarizeErrorOutput = (result: GraphiteCliCommandResult): string => {
  const combined = combineOutput(result);
  if (combined.length === 0) return `exit code ${result.exitCode}`;
  return combined.length > 600 ? `${combined.slice(0, 600)}…` : combined;
};

const makeDefaultRunner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): GraphiteCliRunner["Service"] => ({
  run: (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(input.command, [...input.args], { cwd: input.cwd }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return {
          stdout,
          stderr,
          exitCode: Number(exitCode),
        };
      }),
    ).pipe(
      Effect.timeoutOption(input.timeout ?? GRAPHITE_COMMAND_TIMEOUT),
      Effect.map(
        Option.getOrElse((): GraphiteCliCommandResult => ({
          stdout: "",
          stderr: `Command '${input.command}' timed out.`,
          exitCode: 124,
        })),
      ),
      Effect.catchCause((cause) => {
        const message = String(cause);
        const enoent = /ENOENT|not found/i.test(message);
        return Effect.succeed<GraphiteCliCommandResult>({
          stdout: "",
          stderr: message,
          exitCode: 127,
          spawnError: message,
          ...(enoent ? { spawnErrorCode: "ENOENT" } : {}),
        });
      }),
    ),
});

export const resolveGraphiteCliRunner = Effect.gen(function* () {
  const custom = yield* Effect.serviceOption(GraphiteCliRunner);
  if (Option.isSome(custom)) return custom.value;
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isSome(spawner)) return makeDefaultRunner(spawner.value);
  return {
    run: () =>
      Effect.succeed<GraphiteCliCommandResult>({
        stdout: "",
        stderr: "No child process spawner available.",
        exitCode: 127,
        spawnError: "ENOENT",
        spawnErrorCode: "ENOENT",
      }),
  } satisfies GraphiteCliRunner["Service"];
});

const resolveRunner = resolveGraphiteCliRunner;

const CLI_MISSING_DETAIL =
  'Graphite CLI (`gt`) is not installed or not on PATH on this server. Install Graphite CLI (`npm install -g @withgraphite/graphite-cli`) and run `gt auth`, or switch this Hub\'s PR stack CLI back to "default" in Project Hub Settings.';

const CLI_UNAUTHENTICATED_DETAIL =
  'Graphite CLI (`gt`) is not authenticated on this server. Run `gt auth --token <token>` on the server, or switch this Hub\'s PR stack CLI back to "default" in Project Hub Settings.';

const NOT_INITIALIZED_DETAIL =
  'This repository is not initialized for Graphite (missing or invalid `.graphite_repo_config` in git common dir). Run `gt init` in the repository, or switch this Hub\'s PR stack CLI back to "default" in Project Hub Settings.';

const verifyGraphiteCliAvailable = Effect.fn("graphiteStackCli.verifyAvailable")(function* (
  cwd: string,
  runner: GraphiteCliRunner["Service"],
) {
  const result = yield* runner.run({
    command: "gt",
    args: ["--version"],
    cwd,
    timeout: GRAPHITE_VERSION_TIMEOUT,
  });
  if (isSpawnMissing(result) || result.exitCode !== 0) {
    return yield* new GraphiteCliError({
      reason: "cli-missing",
      detail: CLI_MISSING_DETAIL,
    });
  }
});

const resolveGitCommonDir = Effect.fn("graphiteStackCli.resolveGitCommonDir")(function* (
  cwd: string,
  runner: GraphiteCliRunner["Service"],
) {
  const path = yield* Path.Path;
  const result = yield* runner.run({
    command: "git",
    args: ["rev-parse", "--git-common-dir"],
    cwd,
    timeout: GRAPHITE_VERSION_TIMEOUT,
  });
  const raw = result.stdout.trim();
  if (result.exitCode !== 0 || raw.length === 0) {
    return yield* new GraphiteCliError({
      reason: "command-failed",
      detail: `Could not resolve git common dir in ${cwd}: ${summarizeErrorOutput(result)}`,
    });
  }
  return path.resolve(cwd, raw);
});

const readGraphiteRepoTrunk = Effect.fn("graphiteStackCli.readRepoTrunk")(function* (
  gitCommonDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(gitCommonDir, ".graphite_repo_config");
  const raw = yield* fs.readFileString(configPath).pipe(Effect.option);
  if (Option.isNone(raw)) {
    return yield* new GraphiteCliError({
      reason: "not-initialized",
      detail: NOT_INITIALIZED_DETAIL,
    });
  }
  const trunk = parseGraphiteRepoConfigTrunk(raw.value);
  if (trunk === null) {
    return yield* new GraphiteCliError({
      reason: "not-initialized",
      detail: NOT_INITIALIZED_DETAIL,
    });
  }
  return yield* assertSafeBranchRef(trunk, "trunk");
});

const resolveTargetBranch = Effect.fn("graphiteStackCli.resolveTargetBranch")(function* (
  cwd: string,
  requestedBranch: string | undefined,
  runner: GraphiteCliRunner["Service"],
) {
  if (requestedBranch !== undefined) {
    return yield* assertSafeBranchRef(requestedBranch, "head");
  }
  const result = yield* runner.run({
    command: "git",
    args: ["rev-parse", "--abbrev-ref", "HEAD"],
    cwd,
    timeout: GRAPHITE_VERSION_TIMEOUT,
  });
  const current = result.stdout.trim();
  if (result.exitCode !== 0 || current.length === 0) {
    return yield* new GraphiteCliError({
      reason: "command-failed",
      detail: `Could not determine current git branch in ${cwd}: ${summarizeErrorOutput(result)}`,
    });
  }
  if (current === "HEAD") {
    return yield* new GraphiteCliError({
      reason: "detached-head",
      detail:
        "Cannot submit with Graphite from a detached HEAD. Check out a branch or pass `head`.",
    });
  }
  return yield* assertSafeBranchRef(current, "head");
});

const ensureBranchTracked = Effect.fn("graphiteStackCli.ensureBranchTracked")(function* (input: {
  readonly cwd: string;
  readonly branch: string;
  readonly trunk: string;
  readonly baseBranch?: string | undefined;
  readonly runner: GraphiteCliRunner["Service"];
}) {
  const { cwd, branch, trunk, runner } = input;
  const requestedBase =
    input.baseBranch !== undefined
      ? yield* assertSafeBranchRef(input.baseBranch, "base")
      : undefined;

  const trackBranch = (targetBranch: string, parent: string) =>
    runner.run({
      command: "gt",
      args: ["track", targetBranch, `--parent=${parent}`, "--no-interactive"],
      cwd,
    });

  if (requestedBase !== undefined) {
    let tracked = yield* trackBranch(branch, requestedBase);
    if (tracked.exitCode === 0) return;
    const firstOutput = combineOutput(tracked);
    if (isSpawnMissing(tracked) || isBrokenGraphiteInstall(firstOutput)) {
      return yield* new GraphiteCliError({
        reason: "cli-missing",
        detail: CLI_MISSING_DETAIL,
      });
    }
    if (isGraphiteAuthError(firstOutput)) {
      return yield* new GraphiteCliError({
        reason: "cli-unauthenticated",
        detail: CLI_UNAUTHENTICATED_DETAIL,
      });
    }
    if (requestedBase !== trunk && isGraphiteUntrackedParentError(firstOutput)) {
      const parentTracked = yield* trackBranch(requestedBase, trunk);
      if (parentTracked.exitCode === 0) {
        tracked = yield* trackBranch(branch, requestedBase);
        if (tracked.exitCode === 0) return;
      }
    }
    return yield* new GraphiteCliError({
      reason: "command-failed",
      detail: `Graphite could not track branch \`${branch}\` with parent \`${requestedBase}\`: ${summarizeErrorOutput(tracked)}`,
    });
  }

  // Without an explicit base, preserve an existing Graphite parent if the branch is already tracked.
  const info = yield* runner.run({
    command: "gt",
    args: ["branch", "info", `--branch=${branch}`, "--no-interactive"],
    cwd,
    timeout: GRAPHITE_VERSION_TIMEOUT,
  });
  if (info.exitCode === 0) return;

  // Untracked worktree branch: fall back to trunk from `.graphite_repo_config` (never `gt trunk`).
  const tracked = yield* trackBranch(branch, trunk);
  if (tracked.exitCode === 0) return;
  const output = combineOutput(tracked);
  if (isSpawnMissing(tracked) || isBrokenGraphiteInstall(output)) {
    return yield* new GraphiteCliError({
      reason: "cli-missing",
      detail: CLI_MISSING_DETAIL,
    });
  }
  if (isGraphiteAuthError(output)) {
    return yield* new GraphiteCliError({
      reason: "cli-unauthenticated",
      detail: CLI_UNAUTHENTICATED_DETAIL,
    });
  }
  return yield* new GraphiteCliError({
    reason: "command-failed",
    detail: `Graphite could not track branch \`${branch}\` onto trunk \`${trunk}\`: ${summarizeErrorOutput(tracked)}`,
  });
});

const submitWithGraphiteVerified = Effect.fn("graphiteStackCli.submitVerified")(function* (
  input: GraphiteSubmitInput,
  runner: GraphiteCliRunner["Service"],
) {
  const safeBaseBranch =
    input.baseBranch !== undefined
      ? yield* assertSafeBranchRef(input.baseBranch, "base")
      : undefined;
  const gitCommonDir = yield* resolveGitCommonDir(input.cwd, runner);
  const trunk = yield* readGraphiteRepoTrunk(gitCommonDir);
  const branch = yield* resolveTargetBranch(input.cwd, input.headBranch, runner);
  if (branch === trunk) {
    return yield* new GraphiteCliError({
      reason: "head-is-trunk",
      detail: `Cannot submit Graphite trunk branch \`${trunk}\` as a pull request. Check out a feature branch or pass \`head\`.`,
    });
  }

  yield* ensureBranchTracked({
    cwd: input.cwd,
    branch,
    trunk,
    baseBranch: safeBaseBranch,
    runner,
  });

  const alreadyExisted = input.existingPullRequest != null;
  const submitArgs: Array<string> = [
    "submit",
    `--branch=${branch}`,
    "--no-edit",
    "--no-interactive",
    "--ignore-out-of-sync-trunk",
  ];
  if (alreadyExisted) {
    // Idempotent metadata sync: never force-flip open PRs to draft or overwrite title/body.
    submitArgs.push("--update-only");
  } else {
    // Never pass `--publish`: `gt submit` publishes every submitted ancestor PR too, which would
    // flip downstack draft PRs to ready. Non-draft promotion happens per-PR via the forge below.
    submitArgs.push("--no-ai");
    if (input.draft === true) {
      submitArgs.push("--draft");
    }
  }
  // Always pass `--no-stack`: `pull_request_create`'s `stack` flag joins the base stack, not
  // Graphite's `--stack` (which pushes unrelated upstack descendants across worktrees).
  submitArgs.push("--no-stack");
  if (input.skipVerifyHooks === true) {
    submitArgs.push("--no-verify");
  }

  const submitted = yield* runner.run({
    command: "gt",
    args: submitArgs,
    cwd: input.cwd,
  });
  const combined = combineOutput(submitted);
  if (submitted.exitCode !== 0) {
    if (isSpawnMissing(submitted) || isBrokenGraphiteInstall(combined)) {
      return yield* new GraphiteCliError({
        reason: "cli-missing",
        detail: CLI_MISSING_DETAIL,
      });
    }
    if (isGraphiteAuthError(combined)) {
      return yield* new GraphiteCliError({
        reason: "cli-unauthenticated",
        detail: CLI_UNAUTHENTICATED_DETAIL,
      });
    }
    return yield* new GraphiteCliError({
      reason: "command-failed",
      detail: `Graphite \`gt submit\` failed for branch \`${branch}\`: ${summarizeErrorOutput(submitted)}`,
    });
  }

  const prRefs = extractPullRequestRefsFromGraphiteOutput(combined);
  return {
    branch,
    trunk,
    gitCommonDir,
    alreadyExisted,
    prRefs,
    output: combined,
  } satisfies GraphiteSubmitResult;
});

export const submitWithGraphite = Effect.fn("graphiteStackCli.submit")(function* (
  input: GraphiteSubmitInput,
) {
  // Validate caller-supplied refs before invoking `gt` or `git`.
  if (input.headBranch !== undefined) {
    yield* assertSafeBranchRef(input.headBranch, "head");
  }
  if (input.baseBranch !== undefined) {
    yield* assertSafeBranchRef(input.baseBranch, "base");
  }
  const runner = yield* resolveRunner;
  yield* verifyGraphiteCliAvailable(input.cwd, runner);
  return yield* submitWithGraphiteVerified(input, runner);
});

export type ExistingBranchPullRequestLookup =
  | {
      readonly status: "found";
      readonly pr: {
        readonly url: string;
        readonly number: number;
        readonly repository?: string | undefined;
        readonly isDraft?: boolean | undefined;
      };
    }
  | { readonly status: "none" }
  | { readonly status: "unknown" };

export interface CreatePullRequestWithGraphiteDeps<
  TTarget,
  TResolveError,
  TLinkError,
  TGraphiteError,
> {
  readonly cwd: string;
  readonly project: OrchestrationProjectShell;
  readonly input: {
    readonly head?: string | undefined;
    readonly base?: string | undefined;
    readonly title: string;
    readonly body?: string | undefined;
    readonly draft?: boolean | undefined;
    readonly private?: boolean | undefined;
    readonly labels?: ReadonlyArray<string> | undefined;
    readonly stack?: boolean | undefined;
  };
  readonly skipVerifyHooks?: boolean | undefined;
  readonly pushHooksSkippedNote?: string | undefined;
  readonly branchPullRequest?: { readonly url: string; readonly number: number } | null | undefined;
  readonly threadBranch?: string | null | undefined;
  readonly findOpenBranchPullRequest: (
    branch: string,
  ) => Effect.Effect<ExistingBranchPullRequestLookup>;
  readonly updatePullRequest: (
    ref: PullRequestRef,
    patch: { readonly title: string; readonly body?: string | undefined },
  ) => Effect.Effect<unknown, { readonly message: string }>;
  readonly markReadyForReview: (
    ref: PullRequestRef,
  ) => Effect.Effect<unknown, { readonly message: string }>;
  readonly setLabels: (
    ref: PullRequestRef,
    labels: ReadonlyArray<string>,
  ) => Effect.Effect<unknown, { readonly message: string }>;
  readonly resolveTarget: (url: string) => Effect.Effect<TTarget, TResolveError>;
  readonly targetRef: (target: TTarget) => {
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly url: string;
  };
  readonly linkToThread: (target: TTarget) => Effect.Effect<void, TLinkError>;
  readonly mapGraphiteError: (error: GraphiteCliError) => TGraphiteError;
  readonly labelsNotAddedNote: string;
  readonly childNext?: string | undefined;
}

export const createPullRequestWithGraphite = Effect.fn("graphiteStackCli.createPullRequest")(
  function* <TTarget, TResolveError, TLinkError, TGraphiteError>(
    deps: CreatePullRequestWithGraphiteDeps<TTarget, TResolveError, TLinkError, TGraphiteError>,
  ) {
    const { input, project, cwd } = deps;
    if (input.private === true) {
      return yield* Effect.fail(
        deps.mapGraphiteError(
          new GraphiteCliError({
            reason: "private-unsupported",
            detail:
              'Private pull requests are not supported when PR stack CLI is set to Graphite (`gt`). Omit `private` or switch PR stack CLI back to "default" in Project Hub Settings.',
          }),
        ),
      );
    }

    if (input.head !== undefined) {
      yield* assertSafeBranchRef(input.head, "head").pipe(Effect.mapError(deps.mapGraphiteError));
    }
    const safeBase =
      input.base !== undefined
        ? yield* assertSafeBranchRef(input.base, "base").pipe(
            Effect.mapError(deps.mapGraphiteError),
          )
        : undefined;

    const runner = yield* resolveRunner;
    yield* verifyGraphiteCliAvailable(cwd, runner).pipe(Effect.mapError(deps.mapGraphiteError));
    const branch = yield* resolveTargetBranch(cwd, input.head, runner).pipe(
      Effect.mapError(deps.mapGraphiteError),
    );

    const beforeLookup = yield* deps.findOpenBranchPullRequest(branch);
    const existingPullRequest =
      beforeLookup.status === "found"
        ? {
            url: beforeLookup.pr.url,
            number: beforeLookup.pr.number,
            ...(beforeLookup.pr.repository === undefined
              ? {}
              : { repository: beforeLookup.pr.repository }),
          }
        : deps.branchPullRequest != null && deps.threadBranch === branch
          ? { url: deps.branchPullRequest.url, number: deps.branchPullRequest.number }
          : null;
    const existenceUnknown = beforeLookup.status === "unknown" && existingPullRequest === null;

    const submitted = yield* submitWithGraphiteVerified(
      {
        cwd,
        headBranch: branch,
        baseBranch: safeBase,
        draft: input.draft,
        stack: input.stack,
        skipVerifyHooks: deps.skipVerifyHooks,
        existingPullRequest,
      },
      runner,
    ).pipe(Effect.mapError(deps.mapGraphiteError));

    const afterLookup = yield* deps.findOpenBranchPullRequest(branch);
    const matchedAfter = afterLookup.status === "found" ? afterLookup.pr : null;
    const parsedTip = submitted.prRefs.at(-1) ?? null;
    const canonicalUrl =
      matchedAfter?.url ?? existingPullRequest?.url ?? parsedTip?.githubUrl ?? null;

    if (canonicalUrl === null) {
      return yield* Effect.fail(
        deps.mapGraphiteError(
          new GraphiteCliError({
            reason: "command-failed",
            detail:
              "Graphite submitted the branch, but the pull request URL is not listed yet. Find it with pull_request_list.",
          }),
        ),
      );
    }

    const target = yield* deps.resolveTarget(canonicalUrl);
    yield* deps.linkToThread(target);
    const identity = deps.targetRef(target);
    const ref: PullRequestRef = {
      projectId: project.id,
      host: identity.host,
      repository: identity.repository,
      number: identity.number,
    };

    const notes: Array<string> = [];
    if (!submitted.alreadyExisted && !existenceUnknown) {
      const updated = yield* deps
        .updatePullRequest(ref, {
          title: input.title,
          ...(input.body === undefined ? {} : { body: input.body }),
        })
        .pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
      if (updated !== null) {
        notes.push(
          `The PR was created via Graphite, but updating its title/body failed: ${updated}`,
        );
      }
      // `gt submit --no-interactive` creates new PRs in draft mode by default. Promote ONLY this
      // target PR to ready for review so downstack draft PRs are never flipped by `--publish`.
      if (input.draft !== true && matchedAfter?.isDraft !== false) {
        const markedReady = yield* deps.markReadyForReview(ref).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
        if (markedReady !== null) {
          notes.push(
            `The PR was created as a draft via Graphite, and marking it ready for review failed: ${markedReady}`,
          );
        }
      }
    }

    if (input.labels !== undefined && input.labels.length > 0) {
      const labelsAdded = yield* deps.setLabels(ref, input.labels).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!labelsAdded) {
        notes.push(deps.labelsNotAddedNote);
      }
    }

    if (deps.skipVerifyHooks === true && deps.pushHooksSkippedNote !== undefined) {
      notes.push(deps.pushHooksSkippedNote);
    }

    const graphiteUrl =
      graphiteUrlForPr(
        SourceControlProviderKind.make("github"),
        identity.host,
        identity.repository,
        identity.number,
      ) ?? (parsedTip ? normalizeGraphitePrUrl(parsedTip.graphiteUrl) : null);

    return {
      ...identity,
      ...(graphiteUrl === null ? {} : { graphiteUrl }),
      headBranch: submitted.branch,
      created: !submitted.alreadyExisted && !existenceUnknown,
      ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
      ...(deps.childNext === undefined ? {} : { next: deps.childNext }),
    };
  },
);
