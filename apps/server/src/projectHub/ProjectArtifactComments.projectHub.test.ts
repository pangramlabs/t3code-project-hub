import * as Digest from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectArtifactCommentAnchor } from "@t3tools/contracts/projectHub";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { projectCommentThreadForAgent } from "../mcp/toolkits/projectHub/handlers.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubRuntime, ProjectHubCoordinatorDispatcher } from "./ProjectHubRuntime.ts";
import { ProjectHubService } from "./ProjectHubService.ts";

const decodeAnchor = Schema.decodeUnknownSync(ProjectArtifactCommentAnchor);
const projectId = ProjectId.make("comments");
const element = {
  anchorKind: "element",
  elementSelector: "#standup",
  quote: "button “Start standup”",
  startOffset: 0,
  endOffset: 0,
} as const;
const user = { authorKind: "user", authorLabel: "You" } as const;
function layer(root: string, prompts: string[] = []) {
  return ProjectHubLayer.layerTest(
    root,
    Layer.succeed(ProjectHubCoordinatorDispatcher, {
      wakeCoordinator: ({ prompt }) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return { runId: RunId.make("coordinator") };
        }),
      notifyWorker: ({ prompt }) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return { delivered: true, runId: RunId.make("worker") };
        }),
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, Digest.layer)));
}
const seed = Effect.gen(function* () {
  const hub = yield* ProjectHubService;
  yield* hub.enable({ projectId, goal: "Review prototype" });
  const { artifact } = yield* hub.publishArtifact({
    projectId,
    slug: "prototype",
    title: "Prototype",
    kind: "html",
    content: '<button id="standup">Start standup</button>',
    sourceThreadId: ThreadId.make("author"),
  });
  return {
    hub,
    input: { ...user, projectId, artifactId: artifact.id, artifactVersion: 1, body: "Review this" },
  };
});

it.effect("stores element comments as valid document anchors for .35 readers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* Effect.gen(function* () {
      const { hub, input } = yield* seed;
      const db = yield* ProjectHubDb.ProjectHubDb;
      yield* hub.createArtifactComment({ ...input, ...element });
      const [row] = yield* db.sql<{ anchor_kind: string; element_selector: string }>`
        SELECT anchor_kind, element_selector FROM hub_artifact_comment_anchors
      `;
      expect(row).toEqual({ anchor_kind: "document", element_selector: element.elementSelector });
      const [thread] = yield* hub.listArtifactComments(projectId, input.artifactId);
      expect(thread?.anchor).toMatchObject(element);
      const { elementSelector, ...legacy } = thread!.anchor;
      expect(elementSelector).toBe(row!.element_selector);
      expect(
        decodeAnchor({
          ...legacy,
          anchorKind: row!.anchor_kind === "document" ? "document" : "text_range",
        }).anchorKind,
      ).toBe("document");
    }).pipe(Effect.provide(layer(root)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects element comments before publishing or handing off a v12 or v13 bundle", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* Effect.gen(function* () {
      const { hub, input } = yield* seed;
      yield* hub.createArtifactComment({ ...input, ...element });
      for (const targetSchemaVersion of [12, 13] as const) {
        const path = root + "/export.json";
        const error = yield* Effect.flip(
          hub.transfer.exportProjectHubBundleToFile(projectId, path, {
            targetSchemaVersion,
            handoffTo: "other",
          }),
        );
        expect(error).toMatchObject({
          _tag: "ProjectHubValidationError",
          field: "targetSchemaVersion",
          reason: expect.stringContaining("element"),
        });
        expect(yield* fs.exists(path)).toBe(false);
        expect((yield* hub.getConfig(projectId))?.handoffTombstone).toBeNull();
      }
    }).pipe(Effect.provide(layer(root)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("downgrades element threads to document comments only with explicit consent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped();
    const { bundle, artifactId } = yield* Effect.gen(function* () {
      const { hub, input } = yield* seed;
      const { anchor } = yield* hub.createArtifactComment({ ...input, ...element });
      yield* hub.replyArtifactComment({ projectId, anchorId: anchor.id, ...user, body: "Agreed" });
      return { bundle: yield* hub.exportBundle(projectId), artifactId: input.artifactId };
    }).pipe(Effect.provide(layer(base + "/src")));
    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      const db = yield* ProjectHubDb.ProjectHubDb;
      yield* db.sql`ALTER TABLE hub_artifact_comment_anchors DROP COLUMN element_selector`;
      expect(yield* Effect.flip(hub.importBundle(projectId, bundle))).toMatchObject({
        reason: expect.stringContaining("element_selector"),
      });
      yield* hub.importBundle(projectId, bundle, { allowLossyDowngrade: true });
      const [thread] = yield* hub.listArtifactComments(projectId, artifactId);
      expect(thread).toMatchObject({
        anchor: { anchorKind: "document", startOffset: 0, endOffset: 0 },
        rootPost: { body: "Review this" },
        replies: [{ body: "Agreed" }],
      });
      expect(thread?.anchor).not.toHaveProperty("elementSelector");
    }).pipe(Effect.provide(layer(base + "/dst")));
    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      const db = yield* ProjectHubDb.ProjectHubDb;
      yield* db.sql`ALTER TABLE hub_artifact_comment_anchors DROP COLUMN element_selector`;
      yield* db.sql`ALTER TABLE hub_artifact_comment_anchors DROP COLUMN anchor_kind`;
      expect(
        yield* Effect.flip(hub.importBundle(projectId, bundle, { allowLossyDowngrade: true })),
      ).toMatchObject({
        _tag: "ProjectHubValidationError",
        field: "schema",
        reason: expect.stringContaining("anchor_kind"),
      });
    }).pipe(Effect.provide(layer(base + "/dst-pre-v21")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves element and document anchors, replies and resolution across Hub transfer",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped();
      const { bundle, artifactId } = yield* Effect.gen(function* () {
        const { hub, input } = yield* seed;
        for (const anchor of [
          element,
          { anchorKind: "document", quote: "", startOffset: 0, endOffset: 0 } as const,
        ]) {
          const created = yield* hub.createArtifactComment({ ...input, ...anchor });
          const anchorId = created.anchor.id;
          yield* hub.replyArtifactComment({ projectId, anchorId, ...user, body: "Acknowledged" });
          yield* hub.resolveArtifactComment({
            projectId,
            anchorId,
            resolved: true,
            resolvedBy: "You",
          });
        }
        expect(yield* hub.listArtifactComments(projectId, input.artifactId)).toHaveLength(0);
        return { bundle: yield* hub.exportBundle(projectId), artifactId: input.artifactId };
      }).pipe(Effect.provide(layer(base + "/src")));
      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService;
        yield* hub.importBundle(projectId, bundle);
        const threads = yield* hub.listArtifactComments(projectId, artifactId, {
          includeResolved: true,
        });
        expect(threads.map((t) => projectCommentThreadForAgent(t).anchor)).toEqual(
          expect.arrayContaining([
            expect.objectContaining(element),
            expect.objectContaining({ anchorKind: "document", quote: "" }),
          ]),
        );
        for (const { anchor, replies } of threads) {
          expect(replies[0]?.body).toBe("Acknowledged");
          expect(anchor.resolvedBy).toBe("You");
          yield* hub.resolveArtifactComment({
            projectId,
            anchorId: anchor.id,
            resolved: false,
            resolvedBy: "You",
          });
        }
        expect(yield* hub.listArtifactComments(projectId, artifactId)).toHaveLength(2);
      }).pipe(Effect.provide(layer(base + "/dst")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("routes element context to the author and an explicitly mentioned coordinator", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const prompts: string[] = [];
    yield* Effect.gen(function* () {
      const { hub, input } = yield* seed;
      const runtime = yield* ProjectHubRuntime;
      yield* hub.updateConfig({ projectId, coordinatorThreadId: ThreadId.make("coord") });
      const { rootPost } = yield* hub.createArtifactComment({
        ...input,
        ...element,
        body: "Move this @coordinator",
      });
      yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: rootPost });
      yield* runtime.drainProjectNow(projectId);
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts) {
        expect(prompt).toContain(element.elementSelector);
        expect(prompt).toContain(element.quote);
      }
    }).pipe(Effect.provide(layer(root, prompts)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects element anchors on Markdown and keeps text-only bundles compatible with older importers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const { hub, input } = yield* seed;
        const { artifact } = yield* hub.publishArtifact({
          projectId,
          slug: "plan",
          kind: "markdown",
          title: "Plan",
          content: "Review",
        });
        const markdown = { ...input, artifactId: artifact.id };
        const error = yield* Effect.flip(hub.createArtifactComment({ ...markdown, ...element }));
        expect(error._tag).toBe("ProjectHubValidationError");
        yield* hub.createArtifactComment({
          ...markdown,
          quote: "Review",
          startOffset: 0,
          endOffset: 6,
        });
        const { payload } = yield* hub.exportBundle(projectId, { targetSchemaVersion: 12 });
        expect(payload.artifactCommentAnchors).toHaveLength(1);
        expect(payload.artifactCommentAnchors?.[0]).not.toHaveProperty("anchorKind");
      }).pipe(Effect.provide(layer(root)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
