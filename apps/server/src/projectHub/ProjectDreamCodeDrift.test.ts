import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectDreamCodeDrift from "./ProjectDreamCodeDrift.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

const makeGitRepo = Effect.fn("test.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const gitRepo = yield* fs.makeTempDirectoryScoped({ prefix });
  const runGit = (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", ["-C", gitRepo, ...args], {
            shell: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        );
        expect(Number(yield* child.exitCode)).toBe(0);
      }),
    );
  yield* runGit(["init"]);
  yield* runGit(["config", "user.email", "dream-test@example.com"]);
  yield* runGit(["config", "user.name", "Dream Test"]);
  return { gitRepo, runGit };
});

it.effect(
  "detects missing repo paths, ignores non-repo noise, blocks symlink escapes, and surfaces drift in the dream prompt and brief",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-dream-drift-workspace-",
        });
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dream-drift-outside-" });
        const outsideSecret = path.join(outsideDir, "secret.txt");
        yield* fs.writeFileString(outsideSecret, "do-not-expose");

        yield* fs.makeDirectory(path.join(workspaceRoot, "apps/server/src/projectHub"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "docs/internals"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps/server/src/projectHub/RealService.ts"),
          "export const ok = true;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "docs/internals/01_arch.md"),
          "# Arch\n",
        );
        yield* fs.symlink(
          path.join(workspaceRoot, "docs/internals/01_arch.md"),
          path.join(workspaceRoot, "docs/arch-alias.md"),
        );
        yield* fs.symlink(outsideSecret, path.join(workspaceRoot, "docs/escape-file.md"));
        yield* fs.symlink(outsideDir, path.join(workspaceRoot, "docs/escape-dir"));

        expect(
          ProjectDreamCodeDrift.extractWorkspacePathCitations(
            [
              "See `apps/server/src/projectHub/RealService.ts:42` and [missing](packages/contracts/src/removed.ts#L10-L20).",
              "Ignore `https://github.com/t3/code/blob/main/apps/server/src/foo.ts`, `apps/server/src/*.ts`, `apps/server/src/<name>.ts`, `path/to/example.ts`, `local/remote`, `topics/arch.md`, `decisions/2026-11-28.md`.",
              "```ts",
              "// `apps/server/src/InsideCodeFence.ts` should be ignored",
              "```",
            ].join("\n"),
          ),
        ).toEqual([
          "apps/server/src/projectHub/RealService.ts",
          "packages/contracts/src/removed.ts",
        ]);

        const verify = (relPath: string) =>
          ProjectDreamCodeDrift.verifyWorkspaceRelativePath(workspaceRoot, relPath);
        expect(yield* verify("apps/server/src/projectHub/RealService.ts")).toEqual({
          status: "exists",
        });
        expect(yield* verify("docs/arch-alias.md")).toEqual({ status: "exists" });
        expect(yield* verify("packages/contracts/src/removed.ts")).toEqual({ status: "missing" });
        expect(yield* verify("docs/escape-file.md")).toEqual({ status: "escaped" });
        expect(yield* verify("docs/escape-dir/secret.txt")).toEqual({ status: "escaped" });
        expect(yield* verify("../../etc/passwd")).toEqual({ status: "invalid" });
        expect(yield* verify("/etc/passwd")).toEqual({ status: "invalid" });

        // End to end: the dream resolves the workspace root through ProjectService.
        const projectId = ProjectId.make("proj-dream-drift");
        const prompts: Array<string> = [];
        const stack = ProjectHubLayer.layerTest(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-dream-drift-hub-" }),
          undefined,
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            start: (input) =>
              Effect.sync(() => {
                prompts.push(input.prompt);
                return { threadId: ThreadId.make("dream-drift-thread") };
              }),
            isSettled: () => Effect.succeed(false),
            stop: () => Effect.void,
            archive: () => Effect.void,
          }),
        ).pipe(
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(
                  id === projectId
                    ? Option.some({
                        id,
                        title: "Drift Test",
                        workspaceRoot,
                        deletedAt: null,
                      } as never)
                    : Option.none(),
                ),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({
            projectId,
            coordinatorModelSelection: null,
            dreamConfig: {
              modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "haiku" },
            },
            createCoordinatorThread: false,
          });
          yield* memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: [
              "# Project Memory Index",
              "- Valid: `apps/server/src/projectHub/RealService.ts`",
              "- Valid alias: `docs/arch-alias.md`",
              "- Missing: `apps/server/src/projectHub/DeletedService.ts`",
              "- Escape: `docs/escape-file.md`",
            ].join("\n"),
            actorKind: "user",
          });
          yield* memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Decisions\n- Migrated `scripts/retired-tool.sh`.\n",
            actorKind: "user",
          });

          const run = yield* dreams.triggerDream({ projectId, trigger: "scheduled" });
          expect(run.status).toBe("running");

          // The worker prompt names the stale and escaped paths, never the symlink target.
          const driftPaths = [
            "apps/server/src/projectHub/DeletedService.ts",
            "docs/escape-file.md",
            "scripts/retired-tool.sh",
          ];
          expect(prompts).toHaveLength(1);
          expect(prompts[0]).toContain("These paths are cited in memory but no longer exist");
          for (const driftPath of driftPaths) expect(prompts[0]).toContain(`\`${driftPath}\``);
          expect(prompts[0]).not.toContain("RealService.ts");
          expect(prompts[0]).not.toContain(outsideSecret);

          const done = yield* dreams.finishDream({
            projectId,
            dreamRunId: run.id,
            summary: "Pruned nothing yet.",
          });
          expect(done.summary).not.toContain(outsideSecret);
          expect(done.diagnostics?.codeDriftCount).toBe(3);
          expect(done.diagnostics?.codeDriftPaths).toEqual(driftPaths);

          const [brief] = yield* outbox.list(projectId);
          expect(brief?.level).toBe("digest");
          expect(brief?.title).toBe("Nightly Dream Brief");
          expect(brief?.body).toContain(`Code drift (3 stale): ${driftPaths.join(", ")}`);
          expect(brief?.body).not.toContain(outsideSecret);

          const [listed] = yield* dreams.listRuns(projectId);
          expect(listed?.diagnostics?.codeDriftCount).toBe(3);
          expect(listed?.diagnostics?.codeDriftPaths).toEqual(driftPaths);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Git HEAD drift ignores untracked files, local deletions, and arbitrary-root links, and checks root-level repo files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { gitRepo, runGit } = yield* makeGitRepo("t3-dream-git-head-drift-");

        yield* fs.makeDirectory(path.join(gitRepo, "apps/server/src"), { recursive: true });
        yield* fs.writeFileString(path.join(gitRepo, "AGENTS.md"), "# Agents\n");
        yield* fs.writeFileString(path.join(gitRepo, "README.md"), "# Readme\n");
        yield* fs.writeFileString(path.join(gitRepo, "package.json"), "{}\n");
        yield* fs.writeFileString(
          path.join(gitRepo, "apps/server/src/CommittedService.ts"),
          "export const v = 1;\n",
        );
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "initial commit"]);

        // An uncommitted deletion is not drift; an untracked file doesn't hide drift.
        yield* fs.remove(path.join(gitRepo, "apps/server/src/CommittedService.ts"));
        yield* fs.remove(path.join(gitRepo, "README.md"));
        yield* fs.writeFileString(
          path.join(gitRepo, "apps/server/src/UntrackedOnly.ts"),
          "export const untracked = true;\n",
        );

        const findings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "MEMORY.md",
              content: [
                "# Project Memory Index",
                "- Memory internal refs must be ignored: `INSTRUCTIONS.md`, `decisions.md`, `MEMORY.md`.",
                "- Committed root files (exist in HEAD even if README.md deleted locally): `AGENTS.md`, `README.md`, `package.json`.",
                "- Missing root files (not in HEAD): `TRADEMARK.md`, [Security](SECURITY.md#reporting).",
                "- Committed nested file deleted locally (exists in HEAD): `apps/server/src/CommittedService.ts`.",
                "- Untracked file only on disk (missing in HEAD): `apps/server/src/UntrackedOnly.ts`.",
                "- Non-repo / arbitrary-root links & identifiers must be ignored: `Effect.gen`, `app.t3.codes`, [ext](github.com/org/repo.ts), [noise](arbitrary-root/guide.md), `@t3tools/contracts/src/foo.ts`.",
              ].join("\n"),
            },
          ],
        });
        expect(findings.map((finding) => finding.citedPath)).toEqual([
          "SECURITY.md",
          "TRADEMARK.md",
          "apps/server/src/UntrackedOnly.ts",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "flags removed root files cited by bare name (via Git history) or ./ path without prose false positives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { gitRepo, runGit } = yield* makeGitRepo("t3-dream-removed-root-file-");

        yield* fs.writeFileString(path.join(gitRepo, "bootstrap.js"), "console.log('boot');\n");
        yield* fs.writeFileString(path.join(gitRepo, "Justfile"), "build:\n\techo ok\n");
        yield* fs.writeFileString(path.join(gitRepo, "Procfile"), "web: node index.js\n");
        yield* fs.writeFileString(path.join(gitRepo, "still-here.ts"), "export const ok = true;\n");
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "add root files"]);
        yield* runGit(["rm", "bootstrap.js", "Justfile"]);
        yield* runGit(["commit", "-m", "remove bootstrap.js and Justfile"]);

        const bareFindings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "MEMORY.md",
              content: [
                "# Project Memory Index",
                "- Entrypoint was `bootstrap.js`, task runner was `Justfile`, live runner is `Procfile`, and live helper is `still-here.ts`.",
                "- Non-existent prose/hostnames/memory files must NOT false-positive: `never-committed.js`, `status`, `MEMORY.md`, `decisions.md`, `app.t3.codes`, `Effect.gen`, `process.env`.",
              ].join("\n"),
            },
          ],
        });
        expect(bareFindings).toEqual([
          { citedPath: "Justfile", memoryRelPaths: ["MEMORY.md"] },
          { citedPath: "bootstrap.js", memoryRelPaths: ["MEMORY.md"] },
        ]);

        // An explicit ./ path is checked whether or not Git ever saw it.
        const dotSlashFindings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "decisions.md",
              content: [
                "# Decisions",
                "- Removed root entrypoint `./bootstrap.js`.",
                "- Explicit root path `./never-committed.js` and live `./still-here.ts`.",
              ].join("\n"),
            },
          ],
        });
        expect(dotSlashFindings).toEqual([
          { citedPath: "bootstrap.js", memoryRelPaths: ["decisions.md"] },
          { citedPath: "never-committed.js", memoryRelPaths: ["decisions.md"] },
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "flags root files added in merge commits and requires exact-case Git evidence for untyped root citations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { gitRepo, runGit } = yield* makeGitRepo("t3-dream-merge-root-file-");

        yield* fs.writeFileString(path.join(gitRepo, "Status"), "green\n");
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "base"]);

        yield* runGit(["checkout", "-b", "side"]);
        yield* fs.writeFileString(path.join(gitRepo, "side.ts"), "export {};\n");
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "side work"]);
        yield* runGit(["checkout", "-"]);

        // `Procfile` exists only because the merge commit itself adds it.
        yield* runGit(["merge", "--no-ff", "--no-commit", "side"]);
        yield* fs.writeFileString(path.join(gitRepo, "Procfile"), "web: node index.js\n");
        yield* runGit(["add", "Procfile"]);
        yield* runGit(["commit", "-m", "merge side with Procfile"]);
        yield* runGit(["rm", "Procfile"]);
        yield* runGit(["commit", "-m", "remove Procfile"]);

        const findings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "MEMORY.md",
              content: [
                "# Project Memory Index",
                "- The web runner was `Procfile`; the live dashboard file is `Status`.",
                "- Pass the lowercase `status` flag to the CLI (never committed under that name).",
              ].join("\n"),
            },
          ],
        });
        expect(findings).toEqual([{ citedPath: "Procfile", memoryRelPaths: ["MEMORY.md"] }]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
