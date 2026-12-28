import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "./TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "./TaskFolders.testkit.ts";

const layerFor = (state: TaskFoldersTestState, policy?: ManagedPolicyDocument) =>
  layerTaskFoldersWithGit(state, policy).pipe(
    Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    Layer.provideMerge(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-folders-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-folders-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "task-folders-test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const repository = Effect.fnUntraced(function* (relative: string) {
    const folder = path.join(tmp, relative);
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "task-folders@example.test");
    yield* run(folder, "config", "user.name", "Task folders");
    yield* fileSystem.writeFileString(path.join(folder, "README.md"), `${relative}\n`);
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
    return folder;
  });
  return { fileSystem, path, tmp, run, repository };
});

const tracked = (...folders: ReadonlyArray<string>): ReadonlyArray<ProjectTrackedFolder> =>
  folders.map((folder) => ({ path: folder, name: folder.split(/[\\/]/).at(-1)! }));

it.live(
  "uses the requested projectId's tracked folders and start-from-origin setting when siblings share a workspace",
  () => {
    const siblingProjectId = ProjectId.make("project:task-folders-sibling");
    const state: TaskFoldersTestState = {
      workspaceRoot: "/unset",
      trackedFolders: [],
      extraProjects: [],
      settings: {
        newWorktreesStartFromOrigin: false,
        projectSettingsOverrides: {
          [projectId]: { newWorktreesStartFromOrigin: false },
          [siblingProjectId]: { newWorktreesStartFromOrigin: true },
        },
      },
      thread: null,
    };
    return Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const shop = yield* repository("shop");
      const api = yield* repository("api");
      const web = yield* repository("web");

      // Advance origin/main ahead of local main on `web` (sibling's tracked repository)
      // so sibling's `newWorktreesStartFromOrigin: true` override is observable.
      const bareOrigin = path.join(tmp, "web-origin.git");
      yield* run(tmp, "init", "--bare", bareOrigin);
      yield* run(web, "remote", "add", "origin", bareOrigin);
      yield* run(web, "push", "-u", "origin", "main");
      const localHead = yield* run(web, "rev-parse", "HEAD");
      const upstreamClone = path.join(tmp, "web-upstream");
      yield* run(tmp, "clone", bareOrigin, upstreamClone);
      yield* run(upstreamClone, "config", "user.email", "task-folders@example.test");
      yield* run(upstreamClone, "config", "user.name", "Task folders");
      yield* fileSystem.writeFileString(path.join(upstreamClone, "UPSTREAM.md"), "from origin\n");
      yield* run(upstreamClone, "add", ".");
      yield* run(upstreamClone, "commit", "-m", "upstream commit");
      yield* run(upstreamClone, "push", "origin", "main");
      const originHead = yield* run(upstreamClone, "rev-parse", "HEAD");
      assert.notEqual(originHead, localHead);

      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api);
      state.extraProjects = [
        {
          projectId: siblingProjectId,
          workspaceRoot: shop,
          trackedFolders: tracked(web),
        },
      ];

      const taskFolders = yield* TaskFolders.TaskFolders;
      const created = yield* taskFolders.createForProjectFolder(
        {
          cwd: shop,
          projectId: siblingProjectId,
          refName: "main",
          newRefName: "feature-sibling",
          path: null,
        },
        { projectCommands: "permitted" },
      );

      assert.isNotNull(created);
      const taskFolder = yield* taskFolders.find(created!.worktree.path);
      assert.equal(taskFolder?.projectId, siblingProjectId);
      assert.deepEqual(
        taskFolder?.repositories.map((entry) => entry.repositoryPath),
        [web],
      );
      assert.equal(
        yield* run(taskFolder!.repositories[0]!.worktreePath, "rev-parse", "HEAD"),
        originHead,
      );
    }).pipe(Effect.provide(layerFor(state)), Effect.scoped);
  },
);
