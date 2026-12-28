import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";

const layerGitWorkflow = (vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>) =>
  GitWorkflow.layer.pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(vcsProcess ?? VcsProcess.layer))),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
  );

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

const layerRealGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

interface HarnessOptions {
  readonly vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>;
  readonly git?: typeof layerRealGit;
  readonly projects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
}

const layer = (baseDir: string, options?: HarnessOptions) =>
  ManagedProjectFolders.layer.pipe(
    Layer.provide(
      options?.projects === undefined
        ? Layer.empty
        : Layer.effect(
            ProjectService.ProjectService,
            ProjectService.ProjectService.pipe(Effect.map(options.projects)),
          ),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGitWorkflow(options?.vcsProcess)),
    Layer.provideMerge(options?.git ?? layerRealGit),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withScratch = <A, E>(
  body: (input: {
    readonly baseDir: string;
  }) => Effect.Effect<
    A,
    E,
    | ManagedProjectFolders.ManagedProjectFolders
    | ProjectService.ProjectService
    | NodeServices.NodeServices
    | Scope.Scope
  >,
  options?: HarnessOptions,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-managed-folders-" });
    return yield* body({ baseDir }).pipe(Effect.provide(layer(baseDir, options)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const requireRoot = Effect.gen(function* () {
  const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
  return Option.getOrThrow(yield* scratch.scratchRoot);
});

it.effect("reserves the managed scratch folder against ordinary project creates and moves", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* requireRoot;
      const { projectId: scratchId } = yield* scratch.ensureScratchProject;

      // Ordinary create targeting the managed scratch root is rejected.
      const createError = yield* Effect.flip(
        projects.create({
          commandId: CommandId.make("command:ordinary-scratch-create"),
          projectId: ProjectId.make("project:ordinary-scratch"),
          title: "Duplicate Scratch",
          workspaceRoot: root,
        }),
      );
      assert.instanceOf(createError, ProjectService.ProjectInvalidError);
      assert.include(createError.detail, "reserved");

      // Clone-style unique creates without allowScratchWorkspace are also rejected (not ProjectConflictError).
      const cloneCreateError = yield* Effect.flip(
        projects.create({
          commandId: CommandId.make("command:clone-scratch-create"),
          projectId: ProjectId.make("project:clone-scratch"),
          title: "Clone Into Scratch",
          workspaceRoot: root,
          createWorkspaceRootIfMissing: true,
          requireUniqueWorkspace: true,
        }),
      );
      assert.instanceOf(cloneCreateError, ProjectService.ProjectInvalidError);
      assert.include(cloneCreateError.detail, "reserved");

      // Ordinary project cannot be moved onto the managed scratch root.
      const otherDir = path.join(baseDir, "other-repo");
      yield* fileSystem.makeDirectory(otherDir, { recursive: true });
      const other = yield* projects.create({
        commandId: CommandId.make("command:other-project-create"),
        projectId: ProjectId.make("project:other-non-scratch"),
        title: "Other",
        workspaceRoot: otherDir,
      });
      const moveError = yield* Effect.flip(
        projects.update({
          commandId: CommandId.make("command:other-project-move-scratch"),
          projectId: other.id,
          workspaceRoot: root,
        }),
      );
      assert.instanceOf(moveError, ProjectService.ProjectInvalidError);
      assert.include(moveError.detail, "reserved");

      // ensureScratchProject keeps returning the single scratch owner.
      assert.equal((yield* scratch.ensureScratchProject).projectId, scratchId);
      const snapshot = yield* projects.snapshot;
      const scratchOwners = snapshot.projects.filter((project) => project.workspaceRoot === root);
      assert.deepEqual(
        scratchOwners.map((project) => project.id),
        [scratchId],
      );
    }),
  ),
);

it.effect("rejects clone creates targeting the scratch root before scratch initialization", () =>
  withScratch(() =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const root = yield* requireRoot;

      const preInitError = yield* Effect.flip(
        projects.create({
          commandId: CommandId.make("command:pre-init-clone-scratch"),
          projectId: ProjectId.make("project:pre-init-clone"),
          title: "Clone Before Scratch",
          workspaceRoot: root,
          createWorkspaceRootIfMissing: true,
          requireUniqueWorkspace: true,
        }),
      );
      assert.instanceOf(preInitError, ProjectService.ProjectInvalidError);
      assert.include(preInitError.detail, "reserved");

      const { projectId: scratchId } = yield* scratch.ensureScratchProject;
      assert.notEqual(scratchId, ProjectId.make("project:pre-init-clone"));
    }),
  ),
);
