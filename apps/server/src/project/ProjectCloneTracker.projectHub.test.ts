import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlRepositoryError } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";

const projectId = ProjectId.make("project-1");
const startInput = {
  projectId,
  title: "t3code",
  createdAt: "2026-01-01T00:00:00.000Z",
  remoteUrl: "git@github.com:octocat/t3code.git",
  destinationPath: "/workspace/t3code",
};

function makeHarness(options?: {
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
  readonly omitProjectStore?: boolean;
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  const discarded: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
  };
  const repoLayer = Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
    prepareClone: (input) =>
      Effect.succeed({
        destinationPath: input.destinationPath,
        remoteUrl: input.remoteUrl ?? "",
        cloneUrl: input.remoteUrl ?? "",
        repository: null,
      }),
    cloneRepository:
      options?.clone ??
      ((input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          repository: null,
        })),
    discardClone: (destination) => Effect.sync(() => void discarded.push(destination)),
  });
  const baseLayer = ProjectCloneTracker.layer.pipe(Layer.provide(repoLayer));
  const layer =
    options?.omitProjectStore === true
      ? baseLayer
      : baseLayer.pipe(
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listActiveByWorkspaceRoot: () => Effect.succeed([]),
            }),
          ),
        );
  return { layer, hooks, created, cloned, discarded };
}

describe("ProjectCloneTracker", () => {
  it.effect(
    "preserves a shared checkout on disk when discarding a failed or cancelled clone with a sibling owner",
    () => {
      const siblingId = ProjectId.make("project-sibling");
      const harness = makeHarness({
        omitProjectStore: true,
        clone: () =>
          Effect.fail(
            new SourceControlRepositoryError({
              operation: "cloneRepository",
              provider: SourceControlProviderKind.make("unknown"),
              detail: "fatal: remote hung up",
            }),
          ),
      });
      const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
        listActiveByWorkspaceRoot: () =>
          Effect.succeed([
            {
              projectId: siblingId,
              title: "Sibling",
              hasCustomTitle: false,
              workspaceRoot: "/workspace/t3code",
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            },
          ]),
      });
      const layer = harness.layer.pipe(Layer.provide(projectStoreLayer));

      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        expect((yield* tracker.get(projectId))?.phase).toBe("failed");

        // Retrying must not wipe the sibling's checkout either.
        const retryError = yield* Effect.flip(tracker.retry(projectId));
        expect(retryError.detail).toContain("Another project already uses this destination");
        expect(harness.discarded).toEqual([]);

        // Discarding the failed clone project removes the clone entry without erasing disk files.
        yield* tracker.discard(projectId);
        expect(yield* tracker.get(projectId)).toBeNull();
        expect(harness.discarded).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("preserves files on disk when ProjectStoreV2 is unavailable", () => {
    const harness = makeHarness({
      omitProjectStore: true,
      clone: () => Effect.never,
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect(harness.discarded).toEqual([]);

      const retryError = yield* Effect.flip(tracker.retry(projectId));
      expect(retryError.detail).toContain("Another project already uses this destination");
      expect(harness.discarded).toEqual([]);

      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports running clones by destination path", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      expect(yield* tracker.getByDestinationPath("/workspace/t3code")).toBeNull();
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(yield* tracker.getByDestinationPath("/workspace/t3code")).toMatchObject({
        projectId,
        destinationPath: "/workspace/t3code",
        phase: "running",
      });
      yield* tracker.discard(projectId);
      expect(yield* tracker.getByDestinationPath("/workspace/t3code")).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });
});
