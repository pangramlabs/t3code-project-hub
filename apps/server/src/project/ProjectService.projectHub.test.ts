import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

class EnrichmentCompletions extends Context.Service<EnrichmentCompletions, Queue.Queue<void>>()(
  "t3/project/ProjectService.projectHub.test/EnrichmentCompletions",
) {}

const layerEnrichmentCompletions = Layer.effectContext(
  Effect.gen(function* () {
    const completions = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ProjectEnrichmentService.resolveRepositoryIdentity" ||
            span.name === "ProjectEnrichmentService.resolveFavicon"
          ) {
            Queue.offerUnsafe(completions, undefined);
          }
        };
        return span;
      },
    });
    return Context.make(EnrichmentCompletions, completions).pipe(
      Context.add(Tracer.Tracer, tracer),
    );
  }),
);

const layerTestFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const layerTest = layerTestFor(layerMetadata);

const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-race-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const waitForProject = Effect.fn("ProjectServiceTest.waitForProject")(function* (
  service: ProjectService.ProjectService["Service"],
  projectId: ProjectId,
  predicate: (project: Project) => boolean,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const completions = yield* EnrichmentCompletions;
      for (;;) {
        const project = Option.getOrThrow(yield* service.getById(projectId));
        if (predicate(project)) return project;
        yield* Queue.take(completions);
      }
    }),
  );
});

it.layer(layerTest)("ProjectService", (it) => {
  it.effect("allows multiple active projects on the same workspace root", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const firstId = ProjectId.make("project:shared:first");
      const secondId = ProjectId.make("project:shared:second");
      const moverId = ProjectId.make("project:shared:mover");
      const first = yield* service.create({
        commandId: CommandId.make("command:shared:first"),
        projectId: firstId,
        title: "Pangram Internal",
        workspaceRoot: "/work/shared",
      });
      const second = yield* service.create({
        commandId: CommandId.make("command:shared:second"),
        projectId: secondId,
        title: "Pangram Verify",
        workspaceRoot: "/work/shared",
      });
      assert.equal(first.workspaceRoot, "/work/shared");
      assert.equal(second.workspaceRoot, "/work/shared");
      assert.notEqual(first.id, second.id);
      assert.equal(second.title, "Pangram Verify");

      yield* service.create({
        commandId: CommandId.make("command:shared:mover"),
        projectId: moverId,
        title: "Mover",
        workspaceRoot: "/work/shared-mover",
      });
      const moved = yield* service.update({
        commandId: CommandId.make("command:shared:move"),
        projectId: moverId,
        workspaceRoot: "/work/shared",
      });
      assert.equal(moved.workspaceRoot, "/work/shared");
      assert.equal(
        Option.getOrThrow(yield* service.getById(moverId)).workspaceRoot,
        "/work/shared",
      );

      const uniqueConflict = yield* service
        .create({
          commandId: CommandId.make("command:shared:unique"),
          projectId: ProjectId.make("project:shared:unique"),
          title: "Unique",
          workspaceRoot: "/work/shared",
          requireUniqueWorkspace: true,
        })
        .pipe(Effect.flip);
      assert.equal(uniqueConflict._tag, "ProjectConflictError");
    }),
  );

  it.effect("replays a workspace conflict after the workspace frees up", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const holderId = ProjectId.make("project:freed:holder");
      yield* service.create({
        commandId: CommandId.make("command:freed:holder"),
        projectId: holderId,
        title: "Holder",
        workspaceRoot: "/work/freed",
      });
      const claim = {
        commandId: CommandId.make("command:freed:claim"),
        projectId: ProjectId.make("project:freed:claim"),
        title: "Claim",
        workspaceRoot: "/work/freed",
        requireUniqueWorkspace: true,
      };
      const first = yield* service.create(claim).pipe(Effect.flip);
      yield* service.delete({
        commandId: CommandId.make("command:freed:delete"),
        projectId: holderId,
      });
      const replayed = yield* service.create(claim).pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      assert.instanceOf(replayed, ProjectService.ProjectConflictError);
      assert.isTrue(
        Option.isNone(yield* service.getById(claim.projectId, { includeDeleted: true })),
      );
    }),
  );
});

it.effect("serializes two projects claiming the same workspace root", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const firstReachedCommit = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.projectId === "project:race:first"
          ? Deferred.succeed(firstReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const claim = (name: string) =>
      service.create({
        commandId: CommandId.make(`command:race:${name}`),
        projectId: ProjectId.make(`project:race:${name}`),
        title: name,
        workspaceRoot: "/work/race",
        requireUniqueWorkspace: true,
      });
    const first = yield* claim("first").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(firstReachedCommit);
    const second = yield* claim("second").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.isUndefined(second.pollUnsafe());
    yield* Deferred.succeed(releaseFirst, undefined);
    assert.equal((yield* Fiber.join(first)).id, "project:race:first");
    assert.equal((yield* Fiber.join(second))._tag, "ProjectConflictError");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("rejects creating or moving another project onto a running clone destination", () =>
  Effect.gen(function* () {
    const cloningProjectId = ProjectId.make("project:cloning");
    const destination = "/work/active-clone";
    const cloneTracker = ProjectCloneTracker.ProjectCloneTracker.of({
      start: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
      retry: () => Effect.die("unused"),
      discard: () => Effect.void,
      get: () => Effect.succeed(null),
      getByDestinationPath: (target) =>
        Effect.succeed(
          target === destination
            ? {
                projectId: cloningProjectId,
                remoteUrl: "https://github.com/octocat/t3code.git",
                destinationPath: destination,
                repository: null,
                phase: "running",
                stage: "receiving",
                percent: 50,
                detail: null,
                stalled: false,
                error: null,
                startedAt: "2026-01-01T00:00:00.000Z",
                endedAt: null,
                sequence: 1,
              }
            : null,
        ),
      withDestinationLock: (_target, effect) => effect,
      stream: undefined as never,
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ProjectCloneTracker.ProjectCloneTracker, cloneTracker),
    );

    // The clone's own project registration is allowed.
    const ownProject = yield* service.create({
      commandId: CommandId.make("command:clone-own:create"),
      projectId: cloningProjectId,
      title: "Clone Owner",
      workspaceRoot: destination,
      requireUniqueWorkspace: true,
    });
    assert.equal(ownProject.workspaceRoot, destination);

    // A sibling cannot create on the running clone's destination.
    const createError = yield* Effect.flip(
      service.create({
        commandId: CommandId.make("command:clone-sibling:create"),
        projectId: ProjectId.make("project:sibling"),
        title: "Sibling",
        workspaceRoot: destination,
      }),
    );
    assert.instanceOf(createError, ProjectService.ProjectInvalidError);
    assert.include(createError.detail, "currently being cloned");

    // Another project cannot move onto the running clone's destination.
    const other = yield* service.create({
      commandId: CommandId.make("command:clone-other:create"),
      projectId: ProjectId.make("project:other"),
      title: "Other",
      workspaceRoot: "/work/other-repo",
    });
    const moveError = yield* Effect.flip(
      service.update({
        commandId: CommandId.make("command:clone-other:move"),
        projectId: other.id,
        workspaceRoot: destination,
      }),
    );
    assert.instanceOf(moveError, ProjectService.ProjectInvalidError);
    assert.include(moveError.detail, "currently being cloned");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "keeps a surviving sibling's enrichment cache warm when another registration is deleted",
  () =>
    Effect.gen(function* () {
      const invalidated: Array<ReadonlyArray<string>> = [];
      const baseEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const spyEnrichment = ProjectEnrichmentService.ProjectEnrichmentService.of({
        ...baseEnrichment,
        invalidate: (roots) =>
          Effect.sync(() => {
            invalidated.push([...roots]);
          }).pipe(Effect.andThen(baseEnrichment.invalidate(roots))),
      });
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ProjectEnrichmentService.ProjectEnrichmentService, spyEnrichment),
      );

      const workspaceRoot = "/work/shared-enrichment";
      const firstId = ProjectId.make("project:shared-enrich-1");
      const secondId = ProjectId.make("project:shared-enrich-2");
      yield* service.create({
        commandId: CommandId.make("command:shared-enrich:create-1"),
        projectId: firstId,
        title: "Shared One",
        workspaceRoot,
      });
      yield* service.create({
        commandId: CommandId.make("command:shared-enrich:create-2"),
        projectId: secondId,
        title: "Shared Two",
        workspaceRoot,
      });

      const warmed = yield* waitForProject(
        service,
        firstId,
        (project) => project.repositoryIdentity !== null,
      );
      assert.equal(warmed.repositoryIdentity?.canonicalKey, "github.com/t3tools/shared-enrichment");

      invalidated.length = 0;
      yield* service.delete({
        commandId: CommandId.make("command:shared-enrich:delete-2"),
        projectId: secondId,
      });

      // Survivor still exists, so enrichment cache stays warm without invalidation.
      assert.deepEqual(invalidated, []);
      const survivor = Option.getOrThrow(yield* service.getById(firstId));
      assert.equal(
        survivor.repositoryIdentity?.canonicalKey,
        "github.com/t3tools/shared-enrichment",
      );

      // Deleting the last active project at that workspace invalidates the cache.
      yield* service.delete({
        commandId: CommandId.make("command:shared-enrich:delete-1"),
        projectId: firstId,
      });
      assert.deepEqual(invalidated, [[workspaceRoot]]);
    }).pipe(
      Effect.provide(
        layerProjectServiceDependencies.pipe(Layer.provideMerge(layerEnrichmentCompletions)),
      ),
    ),
);

it.effect(
  "serializes clone retry cleanup with concurrent sibling project creation on the same destination",
  () =>
    Effect.gen(function* () {
      const destination = "/work/race-clone";
      const cloneProjectId = ProjectId.make("project:race-clone");
      const siblingProjectId = ProjectId.make("project:race-sibling");
      const discardEntered = yield* Deferred.make<void>();
      const allowDiscardFinish = yield* Deferred.make<void>();
      const discarded: Array<string> = [];
      let attempts = 0;

      const repoLayer = Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        prepareClone: (input) =>
          Effect.succeed({
            destinationPath: input.destinationPath,
            remoteUrl: input.remoteUrl ?? "",
            cloneUrl: input.remoteUrl ?? "",
            repository: null,
          }),
        cloneRepository: () =>
          Effect.suspend(() => {
            attempts += 1;
            return attempts === 1
              ? Effect.fail(new Error("initial clone failure") as never)
              : Effect.never;
          }),
        discardClone: (target) =>
          Effect.gen(function* () {
            discarded.push(target);
            yield* Deferred.succeed(discardEntered, undefined);
            yield* Deferred.await(allowDiscardFinish);
          }),
      });

      const tracker = yield* ProjectCloneTracker.make.pipe(Effect.provide(repoLayer));
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ProjectCloneTracker.ProjectCloneTracker, tracker),
      );

      yield* tracker.start(
        {
          projectId: cloneProjectId,
          title: "Clone Owner",
          createdAt: "2026-01-01T00:00:00.000Z",
          remoteUrl: "https://github.com/octocat/t3code.git",
          destinationPath: destination,
        },
        {
          createProject: (input) =>
            service
              .create({
                commandId: CommandId.make(`command:race-clone:${input.projectId}`),
                projectId: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                requireUniqueWorkspace: true,
              })
              .pipe(Effect.asVoid, Effect.orDie),
          onCloned: () => Effect.void,
        },
      );
      yield* Effect.yieldNow;
      assert.equal((yield* tracker.get(cloneProjectId))?.phase, "failed");

      // Start retry and pause mid-cleanup while it holds the shared destination lock.
      const retryFiber = yield* Effect.forkChild(tracker.retry(cloneProjectId));
      yield* Deferred.await(discardEntered);

      // A concurrent sibling create on the same destination must wait for retry to mark the
      // clone running and then fail rather than attaching before recursive removal completes.
      const createFiber = yield* Effect.forkChild(
        Effect.flip(
          service.create({
            commandId: CommandId.make("command:race-sibling:create"),
            projectId: siblingProjectId,
            title: "Racing Sibling",
            workspaceRoot: destination,
          }),
        ),
      );
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* service.getById(siblingProjectId)));

      yield* Deferred.succeed(allowDiscardFinish, undefined);
      assert.equal(yield* Fiber.join(retryFiber), true);
      const createError = yield* Fiber.join(createFiber);
      assert.instanceOf(createError, ProjectService.ProjectInvalidError);
      assert.include(createError.detail, "currently being cloned");
      assert.deepEqual(discarded, [destination]);
      assert.isTrue(Option.isNone(yield* service.getById(siblingProjectId)));
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);
