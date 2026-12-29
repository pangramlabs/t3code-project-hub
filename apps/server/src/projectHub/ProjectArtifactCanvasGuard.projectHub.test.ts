import * as Digest from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_CANVAS_JSON_BYTES,
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
  type B3CanvasDocumentV1,
} from "@t3tools/contracts/projectHubCanvas";
import { createCanvasTemplate } from "@t3tools/shared/canvasSchema";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProjectArtifactShareService from "./ProjectArtifactShareService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubCoordinatorDispatcher } from "./ProjectHubRuntime.ts";
import { ProjectHubService } from "./ProjectHubService.ts";

const projectId = ProjectId.make("canvas-guard");

const fakeGithubToken = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");

function testLayer(root: string) {
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- ArtifactShareRelayTransport is an external Cloudflare Relay network boundary; only isConnected is needed because secret_warning returns before relay publish.
  const relayStub = Layer.mock(ProjectArtifactShareService.ArtifactShareRelayTransport)({
    isConnected: () => Effect.succeed(true),
  });

  return ProjectHubLayer.layerTest(
    root,
    Layer.succeed(ProjectHubCoordinatorDispatcher, {
      wakeCoordinator: () => Effect.succeed({ runId: RunId.make("coordinator") }),
      notifyWorker: () => Effect.succeed({ delivered: true, runId: RunId.make("worker") }),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    relayStub,
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, Digest.layer)));
}

it.effect("publishes a valid canonical canvas artifact with default canvas MIME type", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canvas-valid-" });
    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, goal: "Valid canvas publish" });
      const doc = createCanvasTemplate("dag");
      const published = yield* hub.publishArtifact({
        projectId,
        slug: "verify-dag",
        title: "Verify DAG",
        kind: "canvas",
        content: JSON.stringify(doc),
        sourceThreadId: ThreadId.make("author"),
      });

      expect(published.artifact.kind).toBe("canvas");
      expect(published.artifact.mimeType).toBe(PROJECT_ARTIFACT_CANVAS_MIME_TYPE);
      expect(published.version.version).toBe(1);
      expect(JSON.parse(published.content)).toEqual(doc);
    }).pipe(Effect.provide(testLayer(root)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects malformed or oversized canvas documents on publish", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canvas-invalid-" });
    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, goal: "Invalid canvas rejection" });

      const malformedExit = yield* hub
        .publishArtifact({
          projectId,
          slug: "bad-canvas",
          title: "Bad Canvas",
          kind: "canvas",
          content: "{}",
          sourceThreadId: ThreadId.make("author"),
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(malformedExit)).toBe(true);
      if (Exit.isFailure(malformedExit)) {
        const reason = malformedExit.cause.reasons[0];
        expect(reason?._tag).toBe("Fail");
        if (reason?._tag === "Fail") {
          expect(reason.error._tag).toBe("ProjectHubValidationError");
          if (reason.error._tag === "ProjectHubValidationError") {
            expect(reason.error.field).toBe("content");
          }
        }
      }

      const oversized = JSON.stringify({
        ...createCanvasTemplate("blank"),
        padding: "x".repeat(MAX_CANVAS_JSON_BYTES + 128),
      });
      const oversizedExit = yield* hub
        .publishArtifact({
          projectId,
          slug: "oversized-canvas",
          title: "Oversized Canvas",
          kind: "canvas",
          content: oversized,
          sourceThreadId: ThreadId.make("author"),
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(oversizedExit)).toBe(true);
    }).pipe(Effect.provide(testLayer(root)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "scans extracted canvas searchable text (including sticky text and proposedPatch) before share_publish",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canvas-secrets-" });
      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;
        yield* hub.enable({ projectId, goal: "Canvas share secret scan" });

        const doc: B3CanvasDocumentV1 = {
          schemaVersion: 1,
          preset: "dag",
          styleDefaults: { roughness: 0, fontFamily: "sans" },
          elements: {
            "node-1": {
              id: "node-1",
              type: "node",
              shape: "card",
              title: "Auth Stage",
              x: 40,
              y: 40,
              w: 240,
              h: 120,
              proposal: {
                proposalId: "prop-secret",
                state: "draft",
                action: "modify",
                targetElementId: "node-1",
                rationale: "Update token config",
                proposedPatch: {
                  fields: { apiKey: fakeGithubToken },
                },
                authorLabel: "Ben",
                authorKind: "user",
                createdAt: "2026-12-29T16:00:00.000Z",
              },
            },
          },
          zOrder: ["node-1"],
        };

        const published = yield* hub.publishArtifact({
          projectId,
          slug: "secret-canvas",
          title: "Secret Canvas",
          kind: "canvas",
          content: JSON.stringify(doc),
          sourceThreadId: ThreadId.make("author"),
        });

        const shareResult = yield* shares.publishShare({
          projectId,
          artifactId: published.artifact.id,
          accessMode: "email_list",
          defaultRole: "viewer",
          grants: [{ grantType: "email", principal: "teammate@pangram.com", role: "viewer" }],
          showOwnerName: false,
        });

        expect(shareResult.status).toBe("secret_warning");
        if (shareResult.status === "secret_warning") {
          expect(shareResult.warnings.some((w) => w.ruleId === "github_token")).toBe(true);
        }
      }).pipe(Effect.provide(testLayer(root)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "scans proposal.authorLabel for secrets and fails closed if stored canvas JSON is malformed on share_publish",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canvas-share-failclosed-" });
      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;
        yield* hub.enable({ projectId, goal: "Canvas share fail-closed" });

        const doc: B3CanvasDocumentV1 = {
          schemaVersion: 1,
          preset: "dag",
          styleDefaults: { roughness: 0, fontFamily: "sans" },
          elements: {
            "node-1": {
              id: "node-1",
              type: "node",
              shape: "card",
              title: "Stage",
              x: 40,
              y: 40,
              w: 220,
              h: 100,
              proposal: {
                proposalId: "prop-author-secret",
                state: "draft",
                action: "add",
                authorLabel: fakeGithubToken,
                authorKind: "user",
                createdAt: "2026-12-29T16:00:00.000Z",
              },
            },
          },
          zOrder: ["node-1"],
        };

        const published = yield* hub.publishArtifact({
          projectId,
          slug: "author-secret-canvas",
          title: "Author Secret Canvas",
          kind: "canvas",
          content: JSON.stringify(doc),
          sourceThreadId: ThreadId.make("author"),
        });

        const warning = yield* shares.publishShare({
          projectId,
          artifactId: published.artifact.id,
          accessMode: "email_list",
          defaultRole: "viewer",
          grants: [{ grantType: "email", principal: "teammate@pangram.com", role: "viewer" }],
          showOwnerName: false,
        });
        expect(warning.status).toBe("secret_warning");

        // Corrupt the stored canvas blob on disk and verify share_publish fails closed.
        const versionRows = yield* db.sql<{ readonly storage_rel_path: string }>`
          SELECT storage_rel_path FROM hub_artifact_versions
          WHERE artifact_id = ${published.artifact.id} AND version = 1
        `;
        const blobPath = path.join(db.artifactsDir(projectId), versionRows[0]!.storage_rel_path);
        yield* fs.writeFileString(blobPath, "{not valid canvas json");

        const err = yield* Effect.flip(
          shares.publishShare({
            projectId,
            artifactId: published.artifact.id,
            accessMode: "email_list",
            defaultRole: "viewer",
            grants: [{ grantType: "email", principal: "teammate@pangram.com", role: "viewer" }],
            showOwnerName: false,
          }),
        );
        expect(err._tag).toBe("ProjectHubValidationError");
      }).pipe(Effect.provide(testLayer(root)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProjectArtifactService.publish enforces expectedVersion atomically in SQLite transaction",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canvas-expected-ver-" });
      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService;
        yield* hub.enable({ projectId, goal: "Expected version atomicity" });
        const content = JSON.stringify(createCanvasTemplate("blank"));

        yield* hub.publishArtifact({
          projectId,
          slug: "atomic-canvas",
          title: "Atomic Canvas",
          kind: "canvas",
          content,
        });
        yield* hub.publishArtifact({
          projectId,
          slug: "atomic-canvas",
          title: "Atomic Canvas",
          kind: "canvas",
          content,
          expectedVersion: 1,
        });

        const conflict = yield* Effect.flip(
          hub.publishArtifact({
            projectId,
            slug: "atomic-canvas",
            title: "Atomic Canvas",
            kind: "canvas",
            content,
            expectedVersion: 1,
          }),
        );
        expect(conflict._tag).toBe("ProjectHubConflictError");
      }).pipe(Effect.provide(testLayer(root)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
