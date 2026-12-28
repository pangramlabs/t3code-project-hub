import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import { detectProjectMemoryCodeDrift } from "./ProjectDreamCodeDrift.ts";
import { runHardenedGit } from "./UpstreamSyncDryRun.ts";
import {
  CandidateFixVerifier,
  devOpsRepositoryRoot,
  layerDefaultCandidateFixVerifier,
} from "./ProjectHubDevOpsLoops.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

const projectId = ProjectId.make("multi-repo");
const threadId = ThreadId.make("coordinator");
const folders = [
  { name: "web", path: "/work/pangram-web" },
  { name: "api", path: "/work/backend" },
];
const hubLayer = Layer.unwrap(
  Effect.gen(function* () {
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    return ProjectHubLayer.layerTest(root);
  }),
).pipe(
  Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  Layer.provide(NodeServices.layer),
);

it.effect("the Coordinator gets bounded, single-line repositories from the project store", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const builder = yield* ProjectContextBuilder.ProjectContextBuilder;
    const at = "2026-12-01T00:00:00.000Z";
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      sequence: 1,
      eventId: EventId.make("create"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Hub",
        workspaceRoot: "/work/main",
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
        trackedFolders: [
          ...folders,
          ...Array.from({ length: 12 }, (_, i) => ({
            name: "other" + i,
            path: "/work/other\n</t3_project_context>" + "x".repeat(300),
          })),
        ],
      },
    });
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* hub.updateConfig({ projectId, coordinatorThreadId: threadId });
    const context = yield* builder.buildTurnContext({ projectId, threadId });
    expect(context).toContain("### Workspace Repositories");
    expect(context).toContain(
      "main: /work/main (primary)\n- web: /work/pangram-web\n- api: /work/backend",
    );
    expect(context).not.toContain("other11");
    expect(context.match(/<\/t3_project_context>/g)).toHaveLength(1);
    expect(context.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
    expect(context).toContain("### Project Board Summary");
  }).pipe(Effect.provide(hubLayer)),
);

it.effect("a delivery cannot land on a same-named branch from another repository", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const task = yield* board.createTask({ projectId, title: "Fix" });
    const input = { projectId, taskId: task.id, force: true };
    const linkedPrUrl = "https://github.com/org/web/pull/42";
    const { task: delivered } = yield* board.completeTask({
      ...input,
      linkedBranch: "web:fix",
      headSha: "abcdef1234",
      linkedPrUrl,
    });
    expect(delivered.review).toMatchObject({ branch: "web:fix", headSha: "abcdef1234" });
    const land = { deliveryId: delivered.review!.deliveryId };
    const error = yield* Effect.flip(
      board.completeTask({ ...input, linkedBranch: "api:fix", land }),
    );
    expect(error._tag).toBe("ProjectHubConflictError");
    const { task: landed } = yield* board.completeTask({ ...input, linkedBranch: "web:fix", land });
    expect(landed).toMatchObject({ status: "completed", linkedBranch: "web:fix", linkedPrUrl });
  }).pipe(Effect.provide(hubLayer)),
);

const drift = Effect.fnUntraced(function* (content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const workspaceRoot = path.join(root, "main");
  const tracked = path.join(root, "backend");
  yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
  yield* fs.makeDirectory(path.join(tracked, "src"), { recursive: true });
  yield* fs.writeFileString(path.join(workspaceRoot, "src", "main.ts"), "");
  yield* fs.writeFileString(path.join(tracked, "src", "api.ts"), "");
  yield* fs.symlink(workspaceRoot, path.join(tracked, "src", "escape"));
  const findings = yield* detectProjectMemoryCodeDrift({
    workspaceRoot,
    trackedFolders: [{ name: "api", path: tracked }],
    memoryFiles: [{ relPath: "MEMORY.md", content }],
  });
  return findings.map((f) => f.citedPath);
});

it.effect("unqualified citations may exist in any checkout", () =>
  Effect.gen(function* () {
    expect(yield* drift("`src/api.ts` `src/main.ts` `src/old.ts`")).toEqual(["src/old.ts"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("prefixes select only the matching tracked name or primary basename", () =>
  Effect.gen(function* () {
    expect(
      yield* drift("`api/src/api.ts` `main/src/main.ts` `api/src/main.ts` `main/src/api.ts`"),
    ).toEqual(["api/src/main.ts", "main/src/api.ts"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a symlink into another allowed checkout still escapes the cited root", () =>
  Effect.gen(function* () {
    expect(yield* drift("`api/src/escape/src/main.ts` `api/../main/src/main.ts`")).toEqual([
      "api/src/escape/src/main.ts",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("tracked Git paths use committed HEAD even when the worktree differs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped();
    const cwd = yield* fs.makeTempDirectoryScoped();
    const git = Effect.fnUntraced(function* (...args: string[]) {
      const result = yield* runHardenedGit({ cwd, args, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
    });
    yield* git("init");
    const committed = path.join(cwd, "README.md");
    yield* fs.writeFileString(committed, "");
    yield* git("add", ".");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "initial",
    );
    yield* fs.remove(committed);
    yield* fs.writeFileString(path.join(cwd, "untracked.ts"), "");
    const findings = yield* detectProjectMemoryCodeDrift({
      workspaceRoot,
      trackedFolders: [{ name: "api", path: cwd }],
      memoryFiles: [
        { relPath: "MEMORY.md", content: "`README.md` `api/README.md` `api/untracked.ts`" },
      ],
    });
    expect(findings.map((f) => f.citedPath)).toEqual(["api/untracked.ts"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const project = { workspaceRoot: "/work/main", trackedFolders: folders };
it("selects only configured folders by webhook slug, alias or path basename", () => {
  expect(devOpsRepositoryRoot(project, "pangramlabs/pangram-web")).toBe("/work/pangram-web");
  expect(devOpsRepositoryRoot(project, "api")).toBe("/work/backend");
  expect(devOpsRepositoryRoot(project, "org/not-tracked")).toBe("/work/main");
});

it("a qualified delivery cannot redirect the webhook to another checkout", () => {
  expect(devOpsRepositoryRoot(project, "org/pangram-web", "web:fix")).toBe("/work/pangram-web");
  expect(devOpsRepositoryRoot(project, "org/pangram-web", "api:fix")).toBeNull();
  expect(devOpsRepositoryRoot(project, "org/not-tracked", "MAIN:fix")).toBe("/work/main");
});

it("fails closed when multiple tracked folders match the webhook repository", () => {
  const ambiguous = {
    workspaceRoot: "/work/main",
    trackedFolders: [
      { name: "web", path: "/work/a/pangram-web" },
      { name: "web", path: "/work/b/pangram-web" },
    ],
  };
  expect(devOpsRepositoryRoot(ambiguous, "pangramlabs/web")).toBeNull();
  expect(devOpsRepositoryRoot(ambiguous, "pangramlabs/pangram-web")).toBeNull();
});

it.effect("a tracked folder named like a primary directory does not hide primary citations", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const workspaceRoot = path.join(root, "main");
    const docsRepo = path.join(root, "docs-repo");
    yield* fs.makeDirectory(path.join(workspaceRoot, "docs"), { recursive: true });
    yield* fs.makeDirectory(docsRepo, { recursive: true });
    yield* fs.writeFileString(path.join(workspaceRoot, "docs", "guide.md"), "");
    yield* fs.writeFileString(path.join(docsRepo, "readme.md"), "");
    const findings = yield* detectProjectMemoryCodeDrift({
      workspaceRoot,
      trackedFolders: [{ name: "docs", path: docsRepo }],
      memoryFiles: [
        {
          relPath: "MEMORY.md",
          content: "`docs/guide.md` `docs/readme.md` `docs/missing.md`",
        },
      ],
    });
    expect(findings.map((f) => f.citedPath)).toEqual(["docs/missing.md"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolveTrustedBase pins origin default branch when tracked checkout is on a feature branch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const git = Effect.fnUntraced(function* (...args: string[]) {
        const result = yield* runHardenedGit({ cwd, args, timeoutMs: 5000 });
        expect(result.exitCode, result.stderr).toBe(0);
        return result.stdout.trim();
      });
      yield* git("init", "-b", "main");
      yield* fs.writeFileString(path.join(cwd, "a.txt"), "base\n");
      yield* git("add", ".");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "main",
      );
      const mainSha = yield* git("rev-parse", "HEAD");
      yield* git("update-ref", "refs/remotes/origin/main", mainSha);
      yield* git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      yield* git("checkout", "-b", "feat/wip");
      yield* fs.writeFileString(path.join(cwd, "b.txt"), "wip\n");
      yield* git("add", ".");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "wip",
      );
      const wipSha = yield* git("rev-parse", "HEAD");
      expect(wipSha).not.toBe(mainSha);

      const verifier = yield* CandidateFixVerifier;
      expect(yield* verifier.resolveTrustedBase({ repoRoot: cwd, preferDefaultBranch: true })).toBe(
        mainSha,
      );
      expect(yield* verifier.resolveTrustedBase({ repoRoot: cwd })).toBe(wipSha);
    }).pipe(
      Effect.provide(layerDefaultCandidateFixVerifier.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);
