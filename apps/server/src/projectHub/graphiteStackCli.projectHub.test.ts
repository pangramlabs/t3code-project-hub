import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "../mcp/toolkits/projectHub/handlers.ts";
import { ProjectHubToolkit } from "../mcp/toolkits/projectHub/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import {
  extractPullRequestRefsFromGraphiteOutput,
  GraphiteCliRunner,
  normalizeGraphitePrUrl,
  submitWithGraphite,
  type GraphiteCliCommandInput,
  type GraphiteCliCommandResult,
} from "./graphiteStackCli.ts";

const PROJECT_ID = ProjectId.make("project-graphite-1");
const THREAD_ID = ThreadId.make("thread-graphite-1");

const ok = (stdout = "", stderr = ""): GraphiteCliCommandResult => ({
  stdout,
  stderr,
  exitCode: 0,
});

const fail = (stderr: string, exitCode = 1): GraphiteCliCommandResult => ({
  stdout: "",
  stderr,
  exitCode,
});

const makeRecordedRunner = (
  handler: (input: GraphiteCliCommandInput) => GraphiteCliCommandResult,
) => {
  const calls: Array<GraphiteCliCommandInput> = [];
  const layer = Layer.succeed(GraphiteCliRunner, {
    run: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return handler(input);
      }),
  });
  return { calls, layer };
};

const setupWorktreeWithGraphiteConfig = Effect.fn("setupWorktreeWithGraphiteConfig")(function* (
  repoConfigContent?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const commonGitDir = path.join(root, "repo", ".git");
  const worktreeDir = path.join(root, "worktrees", "wt-1");
  yield* fs.makeDirectory(commonGitDir, { recursive: true });
  yield* fs.makeDirectory(worktreeDir, { recursive: true });
  if (repoConfigContent !== undefined) {
    yield* fs.writeFileString(path.join(commonGitDir, ".graphite_repo_config"), repoConfigContent);
  }
  return {
    root,
    commonGitDir,
    worktreeDir,
    relativeCommonDir: path.relative(worktreeDir, commonGitDir),
  };
});

describe("graphiteStackCli", () => {
  it("normalizes app.graphite.com PR URLs to app.graphite.dev and extracts GitHub + Graphite refs", () => {
    expect(normalizeGraphitePrUrl("https://app.graphite.com/github/pr/pangramlabs/app/4029/")).toBe(
      "https://app.graphite.dev/github/pr/pangramlabs/app/4029",
    );

    const refs = extractPullRequestRefsFromGraphiteOutput(
      [
        "Submitted PR #4024: https://app.graphite.com/github/pr/pangramlabs/app/4024",
        "Submitted PR #4029: https://app.graphite.com/github/pr/pangramlabs/app/4029",
      ].join("\n"),
    );
    expect(refs).toEqual([
      {
        owner: "pangramlabs",
        repo: "app",
        repository: "pangramlabs/app",
        number: 4024,
        githubUrl: "https://github.com/pangramlabs/app/pull/4024",
        graphiteUrl: "https://app.graphite.dev/github/pr/pangramlabs/app/4024",
      },
      {
        owner: "pangramlabs",
        repo: "app",
        repository: "pangramlabs/app",
        number: 4029,
        githubUrl: "https://github.com/pangramlabs/app/pull/4029",
        graphiteUrl: "https://app.graphite.dev/github/pr/pangramlabs/app/4029",
      },
    ]);
  });

  it.effect(
    "passes --ignore-out-of-sync-trunk, reads trunk from .graphite_repo_config, tracks untracked worktree branch, and tolerates warning stderr",
    () =>
      Effect.gen(function* () {
        const { worktreeDir, relativeCommonDir } = yield* setupWorktreeWithGraphiteConfig(
          JSON.stringify({ trunk: "main" }),
        );
        const runner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${relativeCommonDir}\n`);
          }
          if (cmd.command === "git" && cmd.args[1] === "--abbrev-ref") {
            return ok("feat/worktree-branch\n");
          }
          if (cmd.command === "gt" && cmd.args[0] === "branch" && cmd.args[1] === "info") {
            return fail("ERROR: Branch feat/worktree-branch is not tracked by Graphite.");
          }
          if (cmd.command === "gt" && cmd.args[0] === "track") return ok("Tracked branch\n");
          if (cmd.command === "gt" && cmd.args[0] === "submit") {
            return ok(
              "https://app.graphite.com/github/pr/acme/repo/101\n",
              "WARNING: trunk branch main is out of sync with origin/main\n",
            );
          }
          return fail(`unexpected command: ${cmd.command} ${cmd.args.join(" ")}`);
        });

        const result = yield* submitWithGraphite({ cwd: worktreeDir }).pipe(
          Effect.provide(runner.layer),
        );

        expect(result.branch).toBe("feat/worktree-branch");
        expect(result.trunk).toBe("main");
        expect(result.alreadyExisted).toBe(false);
        expect(result.prRefs[0]?.graphiteUrl).toBe(
          "https://app.graphite.dev/github/pr/acme/repo/101",
        );
        expect(runner.calls.some((call) => call.command === "gt" && call.args[0] === "trunk")).toBe(
          false,
        );
        expect(runner.calls.find((call) => call.args[0] === "track")?.args).toEqual([
          "track",
          "feat/worktree-branch",
          "--parent=main",
          "--no-interactive",
        ]);
        const submitArgs = runner.calls.find((call) => call.args[0] === "submit")?.args ?? [];
        expect(submitArgs).toEqual([
          "submit",
          "--branch=feat/worktree-branch",
          "--no-edit",
          "--no-interactive",
          "--ignore-out-of-sync-trunk",
          "--no-ai",
          "--no-stack",
        ]);
        expect(submitArgs).not.toContain("--publish");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses --draft when creating a draft PR and preserves already-tracked parent", () =>
    Effect.gen(function* () {
      const { worktreeDir, relativeCommonDir } = yield* setupWorktreeWithGraphiteConfig(
        JSON.stringify({ trunk: "main" }),
      );
      const runner = makeRecordedRunner((cmd) => {
        if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
        if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
          return ok(`${relativeCommonDir}\n`);
        }
        if (cmd.command === "gt" && cmd.args[0] === "branch" && cmd.args[1] === "info") {
          return ok("Parent: feat/base\n");
        }
        if (cmd.command === "gt" && cmd.args[0] === "submit") {
          return ok("https://app.graphite.com/github/pr/acme/repo/102\n");
        }
        return fail(`unexpected command: ${cmd.command} ${cmd.args.join(" ")}`);
      });

      yield* submitWithGraphite({
        cwd: worktreeDir,
        headBranch: "feat/child",
        draft: true,
      }).pipe(Effect.provide(runner.layer));

      expect(runner.calls.some((call) => call.args[0] === "track")).toBe(false);
      expect(runner.calls.find((call) => call.args[0] === "submit")?.args).toContain("--draft");
      expect(runner.calls.find((call) => call.args[0] === "submit")?.args).not.toContain(
        "--publish",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses idempotent --update-only sync on existing PRs, always passes --no-stack even when stack: true, and ignores misleading draft log line",
    () =>
      Effect.gen(function* () {
        const { worktreeDir, relativeCommonDir } = yield* setupWorktreeWithGraphiteConfig(
          JSON.stringify({ trunk: "main" }),
        );
        const runner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${relativeCommonDir}\n`);
          }
          if (cmd.command === "gt" && cmd.args[0] === "track") return ok("Tracked\n");
          if (cmd.command === "gt" && cmd.args[0] === "submit") {
            return ok(
              "https://app.graphite.com/github/pr/acme/repo/4029\n",
              "Note: new PRs will be created in draft mode under --no-interactive\n",
            );
          }
          return fail(`unexpected: ${cmd.command} ${cmd.args.join(" ")}`);
        });

        const result = yield* submitWithGraphite({
          cwd: worktreeDir,
          headBranch: "feat/upstack",
          baseBranch: "feat/downstack",
          stack: true,
          existingPullRequest: { url: "https://github.com/acme/repo/pull/4029", number: 4029 },
        }).pipe(Effect.provide(runner.layer));

        expect(result.alreadyExisted).toBe(true);
        expect(runner.calls.find((call) => call.args[0] === "track")?.args).toEqual([
          "track",
          "feat/upstack",
          "--parent=feat/downstack",
          "--no-interactive",
        ]);
        const submitArgs = runner.calls.find((call) => call.args[0] === "submit")?.args ?? [];
        expect(submitArgs).toEqual([
          "submit",
          "--branch=feat/upstack",
          "--no-edit",
          "--no-interactive",
          "--ignore-out-of-sync-trunk",
          "--update-only",
          "--no-stack",
        ]);
        expect(submitArgs).not.toContain("--stack");
        expect(submitArgs).not.toContain("--draft");
        expect(submitArgs).not.toContain("--publish");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects flag injection via head or base before invoking gt or git", () =>
    Effect.gen(function* () {
      const { worktreeDir } = yield* setupWorktreeWithGraphiteConfig(
        JSON.stringify({ trunk: "main" }),
      );
      const runner = makeRecordedRunner(() => ok("should never run"));

      const badHead = yield* submitWithGraphite({
        cwd: worktreeDir,
        headBranch: "--force",
      }).pipe(Effect.provide(runner.layer), Effect.flip);
      expect(badHead.reason).toBe("invalid-branch");
      expect(badHead.message).toContain("head");

      const badBase = yield* submitWithGraphite({
        cwd: worktreeDir,
        headBranch: "feat/safe",
        baseBranch: "--publish",
      }).pipe(Effect.provide(runner.layer), Effect.flip);
      expect(badBase.reason).toBe("invalid-branch");
      expect(badBase.message).toContain("base");

      const whitespaceHead = yield* submitWithGraphite({
        cwd: worktreeDir,
        headBranch: "feat/has space",
      }).pipe(Effect.provide(runner.layer), Effect.flip);
      expect(whitespaceHead.reason).toBe("invalid-branch");

      const dotdotBase = yield* submitWithGraphite({
        cwd: worktreeDir,
        headBranch: "feat/safe",
        baseBranch: "main..other",
      }).pipe(Effect.provide(runner.layer), Effect.flip);
      expect(dotdotBase.reason).toBe("invalid-branch");

      expect(runner.calls).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not misclassify PR numbers like #401 or #1401 as auth errors, while still detecting HTTP 401",
    () =>
      Effect.gen(function* () {
        const { worktreeDir, relativeCommonDir } = yield* setupWorktreeWithGraphiteConfig(
          JSON.stringify({ trunk: "main" }),
        );

        const prNumberRunner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${relativeCommonDir}\n`);
          }
          if (cmd.command === "gt" && cmd.args[0] === "branch") return ok("Parent: main\n");
          if (cmd.command === "gt" && cmd.args[0] === "submit") {
            return fail("ERROR: Failed to push PR #401 (related to #1401): branch diverged");
          }
          return fail("unexpected");
        });
        const prErr = yield* submitWithGraphite({
          cwd: worktreeDir,
          headBranch: "feat/pr-401",
        }).pipe(Effect.provide(prNumberRunner.layer), Effect.flip);
        expect(prErr.reason).toBe("command-failed");

        const http401Runner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${relativeCommonDir}\n`);
          }
          if (cmd.command === "gt" && cmd.args[0] === "branch") return ok("Parent: main\n");
          if (cmd.command === "gt" && cmd.args[0] === "submit") {
            return fail("ERROR: Graphite API returned HTTP 401");
          }
          return fail("unexpected");
        });
        const httpErr = yield* submitWithGraphite({
          cwd: worktreeDir,
          headBranch: "feat/http-401",
        }).pipe(Effect.provide(http401Runner.layer), Effect.flip);
        expect(httpErr.reason).toBe("cli-unauthenticated");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed with actionable errors when gt is missing, uninitialized, or unauthenticated",
    () =>
      Effect.gen(function* () {
        const { worktreeDir, relativeCommonDir } =
          yield* setupWorktreeWithGraphiteConfig(undefined);

        const missingRunner = makeRecordedRunner(() => ({
          stdout: "",
          stderr: "spawn gt ENOENT",
          exitCode: 127,
          spawnError: "spawn gt ENOENT",
          spawnErrorCode: "ENOENT",
        }));
        const missingErr = yield* submitWithGraphite({ cwd: worktreeDir }).pipe(
          Effect.provide(missingRunner.layer),
          Effect.flip,
        );
        expect(missingErr.reason).toBe("cli-missing");
        expect(missingErr.message).toContain("gt");
        expect(missingErr.message).toContain("default");

        const uninitRunner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${relativeCommonDir}\n`);
          }
          return fail("unexpected");
        });
        const uninitErr = yield* submitWithGraphite({ cwd: worktreeDir }).pipe(
          Effect.provide(uninitRunner.layer),
          Effect.flip,
        );
        expect(uninitErr.reason).toBe("not-initialized");
        expect(uninitErr.message).toContain(".graphite_repo_config");
        expect(uninitErr.message).toContain("gt init");

        const { worktreeDir: authWt, relativeCommonDir: authRelCommon } =
          yield* setupWorktreeWithGraphiteConfig(JSON.stringify({ trunk: "main" }));
        const unauthRunner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${authRelCommon}\n`);
          }
          if (cmd.command === "gt" && cmd.args[0] === "branch") return ok("Parent: main\n");
          if (cmd.command === "gt" && cmd.args[0] === "submit") {
            return fail("ERROR: You are not authenticated. Please run `gt auth --token <token>`.");
          }
          return fail("unexpected");
        });
        const unauthErr = yield* submitWithGraphite({
          cwd: authWt,
          headBranch: "feat/x",
        }).pipe(Effect.provide(unauthRunner.layer), Effect.flip);
        expect(unauthErr.reason).toBe("cli-unauthenticated");
        expect(unauthErr.message).toContain("gt auth");

        // Broken @withgraphite/graphite-cli wrapper ENOENT classifies as cli-missing, not a raw stack trace.
        const brokenInstallRunner = makeRecordedRunner((cmd) => {
          if (cmd.command === "gt" && cmd.args[0] === "--version") return ok("1.8.7\n");
          if (cmd.command === "git" && cmd.args[1] === "--git-common-dir") {
            return ok(`${authRelCommon}\n`);
          }
          if (cmd.command === "gt" && cmd.args[0] === "branch") return ok("Parent: main\n");
          if (cmd.command === "gt" && cmd.args[0] === "submit") {
            return fail(
              "UNCAUGHT EXCEPTION: spawn /opt/node/lib/node_modules/@withgraphite/graphite-cli/node_modules/@withgraphite/graphite-cli-linux-x64/bin/gt ENOENT",
            );
          }
          return fail("unexpected");
        });
        const brokenErr = yield* submitWithGraphite({
          cwd: authWt,
          headBranch: "feat/x",
        }).pipe(Effect.provide(brokenInstallRunner.layer), Effect.flip);
        expect(brokenErr.reason).toBe("cli-missing");
        expect(brokenErr.message).toContain("Graphite CLI (`gt`)");
        expect(brokenErr.message).not.toContain("UNCAUGHT EXCEPTION");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Project Hub prStackCli preference, MCP config & context injection", () => {
  it.effect(
    "persists prStackCli via migration 030, exposes it in project_hub update_config/status, and injects 1-line context note",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped();
        const hubLayer = ProjectHubLayer.layerTest(rootDir);

        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-1"),
          requestNamespace: "session-1",
          projectHubEnabled: true,
          thread: {
            threadId: THREAD_ID,
            providerSessionId: "session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const mockShell = {
          ...McpToolAccessTestkit.liveThreadShell(THREAD_ID),
          projectId: PROJECT_ID,
          providerInstanceId: ProviderInstanceId.make("codex"),
          title: "Coordinator",
        };
        const deps = Layer.mergeAll(
          hubLayer,
          ServerConfig.layerTest(rootDir, { prefix: "t3-hub-graphite-" }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- MCP ProjectHub handler tests require ThreadManagementService.getThreadShell to resolve the calling thread's projectId without booting the full orchestration engine.
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(id === THREAD_ID ? mockShell : null),
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
          const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

          const enabled = yield* hub.enable({
            projectId: PROJECT_ID,
            goal: "Ship Graphite stack preference",
            createCoordinatorThread: false,
          });
          expect(enabled.prStackCli).toBe("default");
          yield* configSvc.updateExisting({
            projectId: PROJECT_ID,
            coordinatorThreadId: THREAD_ID,
          });

          const defaultCtx = yield* contextBuilder.buildTurnContext({
            projectId: PROJECT_ID,
            threadId: THREAD_ID,
          });
          expect(defaultCtx).not.toContain("PR Stack CLI: Graphite");

          const toolkit = yield* ProjectHubToolkit.pipe(
            Effect.provide(
              McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(Layer.provide(deps)),
            ),
          );
          const call = (params: Parameters<typeof toolkit.handle<"project_hub">>[1]) =>
            toolkit.handle("project_hub", params).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((chunk) => chunk.at(-1)!.result),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );

          const updated = (yield* call({
            action: "update_config",
            prStackCli: "graphite",
          })) as { readonly config?: { readonly prStackCli?: string } };
          expect(updated.config?.prStackCli).toBe("graphite");

          const status = (yield* call({ action: "status" })) as {
            readonly config?: { readonly prStackCli?: string };
          };
          expect(status.config?.prStackCli).toBe("graphite");

          const graphiteCtx = yield* contextBuilder.buildTurnContext({
            projectId: PROJECT_ID,
            threadId: THREAD_ID,
          });
          expect(graphiteCtx).toContain("PR Stack CLI: Graphite (`gt`)");
          expect(graphiteCtx).toContain("https://app.graphite.dev/github/pr/<owner>/<repo>/<n>");
        }).pipe(Effect.provide(deps));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
