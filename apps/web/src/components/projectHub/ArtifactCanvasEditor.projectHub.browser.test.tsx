import type { ProjectArtifactContent, ProjectArtifactVersion } from "@t3tools/contracts/projectHub";
import {
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
  type B3CanvasDocumentV1,
} from "@t3tools/contracts/projectHubCanvas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { computeCanvasDiff } from "@t3tools/shared/canvasDiff";
import { createCanvasTemplate, validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import "../../index.css";
import { ArtifactCanvasEditor } from "./ArtifactCanvasEditor";
import { ArtifactCanvasTemplateDialog } from "./ArtifactCanvasTemplateDialog";
import type { ExcalidrawCanvasSurfaceProps } from "./ExcalidrawCanvasSurface";
import SharedCanvasViewer from "./SharedCanvasViewer";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Replaces only the WebSocket ConnectionDriver layer with fakeEnvironment's in-process driver so real client-runtime RPC commands and permissions run end-to-end.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const NOW = "2026-12-29T16:00:00.000Z";

class TransientNetworkError extends Schema.TaggedError<TransientNetworkError>()(
  "TransientNetworkError",
  { message: Schema.String },
) {}

function ConnectedCanvasHarness({ children }: { readonly children: ReactNode }) {
  useEnvironments();
  return <>{children}</>;
}

function withRegistry(ui: ReactNode) {
  return (
    <AppAtomRegistryProvider>
      <ConnectedCanvasHarness>{ui}</ConnectedCanvasHarness>
    </AppAtomRegistryProvider>
  );
}

function makeLoadedArtifact(
  content: string,
  version: number,
  slug = "exp-board",
  title = "Experiment Board",
): ProjectArtifactContent {
  return {
    artifact: {
      id: "art-canvas-1",
      projectId: PROJECT_ID,
      slug,
      title,
      kind: "canvas",
      mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
      summary: "Canvas summary",
      tags: ["canvas"],
      pinned: false,
      currentVersion: version,
      sourceThreadId: null,
      sourceRunId: null,
      sourcePath: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
    version: {
      id: `ver-canvas-${version}`,
      artifactId: "art-canvas-1",
      version,
      sha256: `sha-${version}`,
      byteSize: content.length,
      changeNote: version === 1 ? "Initial board" : "Agent update",
      createdByThreadId: null,
      createdByRunId: null,
      createdAt: NOW,
    },
    content,
  };
}

function FakeCanvasSurface({ document, mode, onSelectElement }: ExcalidrawCanvasSurfaceProps) {
  return (
    <div data-testid="fake-canvas-surface" data-mode={mode}>
      {document.zOrder.map((id) => {
        const el = document.elements[id];
        if (!el) return null;
        const label =
          el.type === "node" || el.type === "frame"
            ? el.title
            : el.type === "sticky"
              ? el.text
              : el.id;
        return (
          <button
            key={id}
            type="button"
            data-testid={`fake-el-${id}`}
            onClick={() => onSelectElement(id)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

describe("ArtifactCanvasEditor & Canvas UI", () => {
  it("keeps external drafts unselected by default and submits only owner-selected sticky/proposal namespaces", async () => {
    using _env = installFakeEnvironment([]);
    const submittedInputs: Array<Record<string, unknown>> = [];
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-1": {
          id: "node-1",
          type: "node",
          shape: "card",
          title: "Router",
          x: 40,
          y: 40,
          w: 220,
          h: 100,
        },
        "sticky-owner": {
          id: "sticky-owner",
          type: "sticky",
          text: "Tune temperature",
          color: "yellow",
          attachedToId: "node-1",
          frameId: null,
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "You",
          authorKind: "user",
          x: 280,
          y: 40,
          w: 180,
          h: 100,
        },
        "sticky-external": {
          id: "sticky-external",
          type: "sticky",
          text: "External coworker note",
          color: "pink",
          attachedToId: null,
          frameId: null,
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "Coworker",
          authorKind: "external",
          x: 280,
          y: 160,
          w: 180,
          h: 100,
        },
        "node-prop": {
          id: "node-prop",
          type: "node",
          shape: "rounded",
          title: "Proposed Cache",
          x: 40,
          y: 180,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "prop-cache-1",
            state: "draft",
            action: "add",
            targetElementId: null,
            authorLabel: "You",
            authorKind: "user",
            createdAt: NOW,
          },
        },
      },
      zOrder: ["node-1", "sticky-owner", "sticky-external", "node-prop"],
    };
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 1);

    using _submitRpc = answerRpc(WS_METHODS.projectHubCanvasSubmitProposals, (input) => {
      const payload = input as {
        readonly stickyIds?: ReadonlyArray<string>;
        readonly proposalIds?: ReadonlyArray<string>;
        readonly expectedVersion?: number;
      };
      submittedInputs.push(payload);
      return Effect.succeed({
        artifact: loaded.artifact,
        version: loaded.version,
        submittedStickyIds: payload.stickyIds ?? [],
        submittedProposalIds: payload.proposalIds ?? [],
        anchorIds: ["anchor-1"],
      });
    });

    const onReload = vi.fn();

    await using screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loaded}
          versions={[loaded.version]}
          supportsCanvas={true}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={onReload}
          SurfaceComponent={FakeCanvasSurface}
        />,
      ),
    );

    // Wait for fake environment permissions to resolve and show the draft action pill.
    const sendBtn = screen.getByRole("button", { name: "Send to Coordinator" });
    await expect.element(sendBtn).toBeVisible();
    // Clean state omits normal-state telemetry pill.
    expect(screen.getByText("Unsaved changes").query()).toBeNull();
    await expect.element(screen.getByText(/2 draft stickies/)).toBeVisible();

    await userEvent.click(sendBtn);

    await vi.waitFor(() => expect(submittedInputs).toHaveLength(1));
    // Strict namespace separation & Decision 3A: external sticky excluded unless explicitly checked.
    expect(submittedInputs[0]?.stickyIds).toEqual(["sticky-owner"]);
    expect(submittedInputs[0]?.proposalIds).toEqual(["prop-cache-1"]);
    expect(submittedInputs[0]?.expectedVersion).toBe(1);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("edits structured fields and resolves a submitted proposal in the B3 Inspector", async () => {
    using _env = installFakeEnvironment([]);
    const publishedInputs: Array<Record<string, unknown>> = [];
    const resolvedInputs: Array<Record<string, unknown>> = [];

    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "experiment_board",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-run": {
          id: "node-run",
          type: "node",
          shape: "card",
          title: "Run #1",
          status: "running",
          fields: { lr: "1e-4" },
          x: 40,
          y: 40,
          w: 240,
          h: 120,
          proposal: {
            proposalId: "prop-run-2",
            state: "submitted",
            action: "modify",
            targetElementId: "node-run",
            rationale: "Bump batch size to 512",
            linkedAnchorId: "anchor-prop",
            authorLabel: "You",
            authorKind: "user",
            createdAt: NOW,
          },
        },
      },
      zOrder: ["node-run"],
    };
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 2);

    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly content: string;
        readonly expectedVersion?: number;
        readonly slug: string;
        readonly title: string;
      };
      publishedInputs.push(payload);
      return Effect.succeed(
        makeLoadedArtifact(
          payload.content,
          (payload.expectedVersion ?? 2) + 1,
          payload.slug,
          payload.title,
        ),
      );
    });

    using _resolveRpc = answerRpc(WS_METHODS.projectHubCanvasResolveProposal, (input) => {
      const payload = input as {
        readonly proposalId: string;
        readonly decision: "accept" | "reject";
      };
      resolvedInputs.push(payload);
      return Effect.succeed({
        artifact: loaded.artifact,
        version: loaded.version,
        proposalId: payload.proposalId,
        decision: payload.decision,
        resolvedAnchorId: "anchor-prop",
      });
    });

    await using screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loaded}
          versions={[loaded.version]}
          supportsCanvas={true}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={() => {}}
          SurfaceComponent={FakeCanvasSurface}
        />,
      ),
    );

    await expect.element(screen.getByRole("button", { name: "Save Version" })).toBeVisible();
    await userEvent.click(screen.getByTestId("fake-el-node-run"));
    await userEvent.click(screen.getByRole("button", { name: /^Inspector/ }));

    // Add a new structured field and verify dirty indicator appears.
    await userEvent.type(screen.getByLabelText("New field key"), "batch");
    await userEvent.type(screen.getByLabelText("New field value"), "512");
    await userEvent.click(screen.getByRole("button", { name: "Add field" }));
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();

    // Accept the submitted proposal; dirty edits are saved first, then resolveProposal runs.
    await userEvent.click(screen.getByRole("button", { name: "Accept" }));
    await vi.waitFor(() => expect(resolvedInputs).toHaveLength(1));
    expect(publishedInputs).toHaveLength(1);
    expect(resolvedInputs[0]).toEqual(
      expect.objectContaining({
        proposalId: "prop-run-2",
        decision: "accept",
      }),
    );
  });

  it("defaults Hide layout-only moves ON in Diff mode and restores an earlier version non-destructively", async () => {
    using _env = installFakeEnvironment([]);
    const diffInputs: Array<Record<string, unknown>> = [];
    const publishedInputs: Array<Record<string, unknown>> = [];

    const docV1 = createCanvasTemplate("dag");
    const nodeExtract = docV1.elements["node-extract"]!;
    const docV2: B3CanvasDocumentV1 = {
      ...docV1,
      elements: {
        ...docV1.elements,
        "node-extract":
          nodeExtract.type === "node" ? { ...nodeExtract, x: nodeExtract.x + 120 } : nodeExtract,
      },
    };
    const loadedV1 = makeLoadedArtifact(JSON.stringify(docV1), 1);
    const loadedV2 = makeLoadedArtifact(JSON.stringify(docV2), 2);
    const byVersion = new Map<number, ProjectArtifactContent>([
      [1, loadedV1],
      [2, loadedV2],
    ]);

    using _readRpc = answerRpc(WS_METHODS.projectHubArtifactRead, (input) => {
      const payload = input as { readonly version?: number };
      const found = payload.version !== undefined ? byVersion.get(payload.version) : loadedV2;
      return Effect.succeed(found ?? loadedV2);
    });

    using _diffRpc = answerRpc(WS_METHODS.projectHubCanvasDiff, (input) => {
      const payload = input as {
        readonly artifactId: string;
        readonly fromVersion: number;
        readonly toVersion: number;
        readonly hideGeometryOnly?: boolean;
      };
      diffInputs.push(payload);
      return Effect.succeed({
        artifactId: payload.artifactId,
        fromVersion: payload.fromVersion,
        toVersion: payload.toVersion,
        diff: computeCanvasDiff(
          docV1,
          docV2,
          payload.hideGeometryOnly !== undefined
            ? { hideGeometryOnly: payload.hideGeometryOnly }
            : undefined,
        ),
      });
    });

    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly content: string;
        readonly expectedVersion?: number;
        readonly slug: string;
        readonly title: string;
        readonly changeNote?: string;
      };
      publishedInputs.push(payload);
      return Effect.succeed(makeLoadedArtifact(payload.content, 3, payload.slug, payload.title));
    });

    const versions: ReadonlyArray<ProjectArtifactVersion> = [loadedV2.version, loadedV1.version];

    await using screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loadedV2}
          versions={versions}
          supportsCanvas={true}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={() => {}}
          SurfaceComponent={FakeCanvasSurface}
        />,
      ),
    );

    await expect.element(screen.getByRole("button", { name: "Save Version" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Diff" }));

    // Hide layout-only moves is ON by default, so geometry-only shift reports 1 hidden move.
    await expect.element(screen.getByText(/1 layout-only move\(s\) hidden/)).toBeVisible();
    expect(diffInputs[0]).toEqual(
      expect.objectContaining({ fromVersion: 1, toVersion: 2, hideGeometryOnly: true }),
    );

    // Non-destructive Restore publishes a new version from v1.
    await userEvent.click(screen.getByRole("button", { name: "Restore v1" }));
    await vi.waitFor(() => expect(publishedInputs).toHaveLength(1));
    expect(publishedInputs[0]).toEqual(
      expect.objectContaining({
        kind: "canvas",
        changeNote: "Restored from v1",
      }),
    );
  });

  it("shows a clean mixed-version upgrade notice when host lacks capabilities.projectHubCanvas", async () => {
    using _env = installFakeEnvironment([]);
    const doc = createCanvasTemplate("freeform");
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 1);

    await using screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loaded}
          versions={[loaded.version]}
          supportsCanvas={false}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={() => {}}
          SurfaceComponent={FakeCanvasSurface}
        />,
      ),
    );

    await expect
      .element(screen.getByText(/older server version without interactive Canvas support/i))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Save Version" }).query()).toBeNull();
  });

  it("creates a new canvas from starter templates and renders shared canvas with element comment picking", async () => {
    using _env = installFakeEnvironment([]);
    const publishedInputs: Array<Record<string, unknown>> = [];
    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly content: string;
        readonly slug: string;
        readonly title: string;
      };
      publishedInputs.push(payload);
      return Effect.succeed(makeLoadedArtifact(payload.content, 1, payload.slug, payload.title));
    });
    const onCreated = vi.fn();

    await using dialogScreen = await render(
      withRegistry(
        <ArtifactCanvasTemplateDialog
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          existingArtifacts={[]}
          supportsCanvas={true}
          onCreated={onCreated}
        />,
      ),
    );

    const newCanvasBtn = dialogScreen.getByRole("button", { name: "New Canvas" });
    await expect.element(newCanvasBtn).toBeVisible();
    await userEvent.click(newCanvasBtn);
    await userEvent.click(dialogScreen.getByRole("radio", { name: /Experiment Board/ }));
    await userEvent.click(dialogScreen.getByRole("button", { name: "Create Canvas" }));

    await vi.waitFor(() => expect(publishedInputs).toHaveLength(1));
    expect(publishedInputs[0]).toEqual(
      expect.objectContaining({
        kind: "canvas",
        mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
      }),
    );
    const publishedContent = publishedInputs[0]?.content as string;
    expect(validateCanvasDocument(publishedContent).ok).toBe(true);
    expect(onCreated).toHaveBeenCalledTimes(1);

    // SharedCanvasViewer renders read-only canvas and picks canvas:el:<id> in comment mode.
    const onPick = vi.fn();
    await using sharedScreen = await render(
      <SharedCanvasViewer
        content={publishedContent}
        title="Experiment Board"
        comments={{
          mode: "commenting",
          pins: [],
          focused: null,
          scrollTarget: null,
          onPick,
          onSelect: () => {},
          onCancel: () => {},
          onMissing: () => {},
        }}
      />,
    );

    // Normal-state "Read-only canvas" pill is omitted per Promoted Law; picking works in comment mode.
    expect(sharedScreen.getByText("Read-only canvas").query()).toBeNull();
    await userEvent.click(
      sharedScreen.getByRole("button", { name: /Comment on Primary Backbone/ }),
    );
    expect(onPick).toHaveBeenCalledWith("canvas:el:node-backbone", "Primary Backbone");
  });

  it("P1-1 + P2-4: preserves unsaved edits, Propose Mode, and Inspector across background version bump and flushes after prior save error", async () => {
    using _env = installFakeEnvironment([]);
    const publishedInputs: Array<{
      readonly content: string;
      readonly expectedVersion?: number;
      readonly changeNote?: string;
    }> = [];
    let failFirstSave = true;

    const docV1 = createCanvasTemplate("dag");
    const docV2: B3CanvasDocumentV1 = {
      ...docV1,
      elements: {
        ...docV1.elements,
        "node-plan": {
          id: "node-plan",
          type: "node",
          shape: "card",
          title: "Coordinator Added Node",
          x: 720,
          y: 120,
          w: 220,
          h: 100,
        },
      },
      zOrder: [...docV1.zOrder, "node-plan"],
    };
    const loadedV1 = makeLoadedArtifact(JSON.stringify(docV1), 1);
    const loadedV2 = makeLoadedArtifact(JSON.stringify(docV2), 2);

    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly content: string;
        readonly expectedVersion?: number;
        readonly slug: string;
        readonly title: string;
        readonly changeNote?: string;
      };
      publishedInputs.push(payload);
      if (failFirstSave) {
        failFirstSave = false;
        return Effect.fail(new TransientNetworkError({ message: "Transient network failure" }));
      }
      return Effect.succeed(
        makeLoadedArtifact(
          payload.content,
          (payload.expectedVersion ?? 2) + 1,
          payload.slug,
          payload.title,
        ),
      );
    });

    const layoutInputs: Array<Record<string, unknown>> = [];
    using _layoutRpc = answerRpc(WS_METHODS.projectHubCanvasLayout, (input) => {
      layoutInputs.push(input as Record<string, unknown>);
      return Effect.succeed({
        artifact: loadedV2.artifact,
        version: loadedV2.version,
      });
    });

    function BumpHarness() {
      const [currentLoaded, setCurrentLoaded] = useState(loadedV1);
      return (
        <>
          <button
            type="button"
            data-testid="simulate-remote-v2"
            onClick={() => setCurrentLoaded(loadedV2)}
          >
            Push remote v2
          </button>
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot={undefined}
            loaded={currentLoaded}
            versions={[currentLoaded.version]}
            supportsCanvas={true}
            commentThreads={[]}
            resolvedAnchors={new Map()}
            loadingComments={false}
            showResolvedComments={false}
            onToggleShowResolvedComments={() => {}}
            activeCommentId={null}
            onSelectCommentThread={() => {}}
            pendingDraftAnchor={null}
            submittingDraft={false}
            onStartElementComment={() => {}}
            onCancelDraft={() => {}}
            onSubmitDraft={async () => true}
            onSubmitDocumentComment={async () => true}
            submittingReplyAnchorId={null}
            resolvingAnchorId={null}
            canCreateComment={true}
            canReplyComment={true}
            canResolveComment={true}
            onSubmitReply={async () => true}
            onToggleResolveComment={async () => {}}
            onArtifactUpdated={setCurrentLoaded}
            onRequestReload={() => {}}
            SurfaceComponent={FakeCanvasSurface}
          />
        </>
      );
    }

    await using screen = await render(withRegistry(<BumpHarness />));

    await expect.element(screen.getByRole("button", { name: "Save Version" })).toBeVisible();
    // Switch to Propose Mode, open Inspector, and edit a canonical node title -> writes proposedPatch.
    await userEvent.click(screen.getByRole("button", { name: "Propose" }));
    await userEvent.click(screen.getByTestId("fake-el-node-extract"));
    await userEvent.click(screen.getByRole("button", { name: /^Inspector/ }));
    const titleInput = screen.getByLabelText("Element title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "Extract Refined");
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();

    // Background Coordinator pushes v2 while user has unsaved edits.
    await userEvent.click(screen.getByTestId("simulate-remote-v2"));
    await expect.element(screen.getByText("Version conflict")).toBeVisible();
    // Propose Mode, Inspector, and unsaved title edit all survive intact!
    await expect
      .element(screen.getByRole("button", { name: "Propose" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByLabelText("Element title")).toHaveValue("Extract Refined");

    // Clicking "Keep mine & save" fails once (error phase), then Auto-Layout flushes dirty edits anyway (P2-4).
    await userEvent.click(screen.getByRole("button", { name: "Keep mine & save" }));
    await expect.element(screen.getByText("Save failed")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Auto-Layout" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Grid" }));
    await vi.waitFor(() => expect(layoutInputs).toHaveLength(1));
    expect(publishedInputs).toHaveLength(2);
    // Verify P1-4: canonical node.title stayed "Input Parser" while proposal.proposedPatch.title holds "Extract Refined".
    const savedDoc = JSON.parse(publishedInputs[1]!.content) as B3CanvasDocumentV1;
    const node = savedDoc.elements["node-extract"];
    expect(node?.type === "node" ? node.title : null).toBe("Input Parser");
    expect(node?.type === "node" ? node.proposal?.proposedPatch?.title : null).toBe(
      "Extract Refined",
    );
  });

  it("P1-2: flushes dirty canvas edits on unmount without losing work", async () => {
    using _env = installFakeEnvironment([]);
    const publishedInputs: Array<{
      readonly slug: string;
      readonly expectedVersion?: number;
      readonly changeNote?: string;
    }> = [];
    const doc = createCanvasTemplate("freeform");
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 1, "planning-board", "Planning Board");

    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly slug: string;
        readonly title: string;
        readonly content: string;
        readonly expectedVersion?: number;
        readonly changeNote?: string;
      };
      publishedInputs.push(payload);
      return Effect.succeed(makeLoadedArtifact(payload.content, 2, payload.slug, payload.title));
    });

    function ToggleMountHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button type="button" data-testid="unmount-canvas" onClick={() => setMounted(false)}>
            Leave canvas
          </button>
          {mounted ? (
            <ArtifactCanvasEditor
              environmentId={ENVIRONMENT_ID}
              projectId={PROJECT_ID}
              workspaceRoot={undefined}
              loaded={loaded}
              versions={[loaded.version]}
              supportsCanvas={true}
              commentThreads={[]}
              resolvedAnchors={new Map()}
              loadingComments={false}
              showResolvedComments={false}
              onToggleShowResolvedComments={() => {}}
              activeCommentId={null}
              onSelectCommentThread={() => {}}
              pendingDraftAnchor={null}
              submittingDraft={false}
              onStartElementComment={() => {}}
              onCancelDraft={() => {}}
              onSubmitDraft={async () => true}
              onSubmitDocumentComment={async () => true}
              submittingReplyAnchorId={null}
              resolvingAnchorId={null}
              canCreateComment={true}
              canReplyComment={true}
              canResolveComment={true}
              onSubmitReply={async () => true}
              onToggleResolveComment={async () => {}}
              onArtifactUpdated={() => {}}
              onRequestReload={() => {}}
              SurfaceComponent={FakeCanvasSurface}
            />
          ) : null}
        </>
      );
    }

    await using screen = await render(withRegistry(<ToggleMountHarness />));
    await expect.element(screen.getByRole("button", { name: "Sticky" })).toBeVisible();
    // Create a quick sticky to mark the canvas dirty, then unmount without saving manually.
    await userEvent.click(screen.getByRole("button", { name: "Sticky" }));
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();

    await userEvent.click(screen.getByTestId("unmount-canvas"));
    await vi.waitFor(() => expect(publishedInputs).toHaveLength(1));
    expect(publishedInputs[0]).toEqual(
      expect.objectContaining({
        slug: "planning-board",
        expectedVersion: 1,
        changeNote: "Auto-checkpoint on leave",
      }),
    );
  });

  it("P2-2: restores an older version cleanly while viewing historical v1 by fetching live v2 first", async () => {
    using _env = installFakeEnvironment([]);
    const readVersionsRequested: Array<number | undefined> = [];
    const publishedInputs: Array<Record<string, unknown>> = [];

    const docV1 = createCanvasTemplate("dag");
    const docV2: B3CanvasDocumentV1 = {
      ...docV1,
      elements: {
        ...docV1.elements,
        "sticky-live": {
          id: "sticky-live",
          type: "sticky",
          text: "Live note",
          color: "yellow",
          attachedToId: null,
          frameId: null,
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "You",
          authorKind: "user",
          x: 40,
          y: 340,
          w: 180,
          h: 90,
        },
      },
      zOrder: [...docV1.zOrder, "sticky-live"],
    };
    // Viewing historical v1 while artifact.currentVersion is 2!
    const loadedV1 = {
      ...makeLoadedArtifact(JSON.stringify(docV1), 1),
      artifact: {
        ...makeLoadedArtifact(JSON.stringify(docV1), 1).artifact,
        currentVersion: 2,
      },
    };
    const loadedV2 = makeLoadedArtifact(JSON.stringify(docV2), 2);

    using _readRpc = answerRpc(WS_METHODS.projectHubArtifactRead, (input) => {
      const payload = input as { readonly version?: number };
      readVersionsRequested.push(payload.version);
      if (payload.version === 1) return Effect.succeed(loadedV1);
      return Effect.succeed(loadedV2);
    });
    using _diffRpc = answerRpc(WS_METHODS.projectHubCanvasDiff, (input) => {
      const payload = input as {
        readonly artifactId: string;
        readonly fromVersion: number;
        readonly toVersion: number;
      };
      return Effect.succeed({
        artifactId: payload.artifactId,
        fromVersion: payload.fromVersion,
        toVersion: payload.toVersion,
        diff: computeCanvasDiff(docV1, docV2),
      });
    });
    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly content: string;
        readonly expectedVersion?: number;
        readonly slug: string;
        readonly title: string;
        readonly changeNote?: string;
      };
      publishedInputs.push(payload);
      return Effect.succeed(makeLoadedArtifact(payload.content, 3, payload.slug, payload.title));
    });

    await using screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loadedV1}
          versions={[loadedV2.version, loadedV1.version]}
          supportsCanvas={true}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={() => {}}
          SurfaceComponent={FakeCanvasSurface}
        />,
      ),
    );

    await expect.element(screen.getByText("Read-only · v1")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Diff" }));
    await userEvent.click(screen.getByRole("button", { name: "Restore v1" }));

    await vi.waitFor(() => expect(publishedInputs).toHaveLength(1));
    // Fetched latest live version (version: undefined) before publishing with expectedVersion: 2.
    expect(readVersionsRequested).toContain(undefined);
    expect(publishedInputs[0]).toEqual(
      expect.objectContaining({
        expectedVersion: 2,
        changeNote: "Restored from v1",
      }),
    );
  });

  it("mounts real ExcalidrawCanvasSurface cleanly (P2-1 no phantom dirty, P2-3 P toggles Propose on focused canvas, P2-5 plain localized labels)", async () => {
    using _env = installFakeEnvironment([]);
    // Agent-authored canvas where a node appears AFTER an edge in zOrder (P2-1 regression).
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-1": {
          id: "n-1",
          type: "node",
          shape: "card",
          title: "Distributed Training Pipeline Controller",
          x: 40,
          y: 40,
          w: 220,
          h: 100,
        },
        "n-2": {
          id: "n-2",
          type: "node",
          shape: "card",
          title: "Evaluation Gate",
          x: 340,
          y: 40,
          w: 220,
          h: 100,
        },
        "e-1": {
          id: "e-1",
          type: "edge",
          fromId: "n-1",
          toId: "n-2",
          lineStyle: "solid",
          directed: true,
        },
        "n-3": {
          id: "n-3",
          type: "node",
          shape: "card",
          title: "Release Summary",
          x: 640,
          y: 40,
          w: 220,
          h: 100,
        },
        "s-1": {
          id: "s-1",
          type: "sticky",
          text: "Double check latency",
          color: "yellow",
          attachedToId: null,
          frameId: null,
          linkedAnchorId: null,
          status: "sent_to_agent",
          authorLabel: "You",
          authorKind: "user",
          x: 40,
          y: 200,
          w: 180,
          h: 100,
        },
      },
      zOrder: ["n-1", "n-2", "e-1", "n-3", "s-1"],
    };
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 1);

    await using screen = await render(
      withRegistry(
        <div className="flex h-[700px] w-[1100px] flex-col">
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot={undefined}
            loaded={loaded}
            versions={[loaded.version]}
            supportsCanvas={true}
            commentThreads={[]}
            resolvedAnchors={new Map()}
            loadingComments={false}
            showResolvedComments={false}
            onToggleShowResolvedComments={() => {}}
            activeCommentId={null}
            onSelectCommentThread={() => {}}
            pendingDraftAnchor={null}
            submittingDraft={false}
            onStartElementComment={() => {}}
            onCancelDraft={() => {}}
            onSubmitDraft={async () => true}
            onSubmitDocumentComment={async () => true}
            submittingReplyAnchorId={null}
            resolvingAnchorId={null}
            canCreateComment={true}
            canReplyComment={true}
            canResolveComment={true}
            onSubmitReply={async () => true}
            onToggleResolveComment={async () => {}}
            onArtifactUpdated={() => {}}
            onRequestReload={() => {}}
          />
        </div>,
      ),
    );

    // Wait for the real lazy-loaded Excalidraw canvas surface and its rendered <canvas> to mount.
    await vi.waitFor(
      () => {
        expect(document.querySelector(".excalidraw canvas")).not.toBeNull();
      },
      { timeout: 10_000 },
    );
    await expect.element(screen.getByRole("button", { name: "Save Version" })).toBeVisible();

    // P2-1: Editor must stay clean once Excalidraw finishes mounting and syncing initial elements.
    expect(screen.getByText("Unsaved changes").query()).toBeNull();

    // P2-3: Focus inside the real Excalidraw surface and press `p` -> Propose Mode activates!
    const excalidrawContainer = document.querySelector<HTMLElement>(".excalidraw")!;
    excalidrawContainer.tabIndex = 0;
    excalidrawContainer.focus();
    await userEvent.keyboard("p");
    await expect
      .element(screen.getByRole("button", { name: "Propose" }))
      .toHaveAttribute("aria-pressed", "true");

    // Pressing `n` while Excalidraw is focused drops a quick sticky, opens Inspector with plain localized labels (P2-5).
    await userEvent.keyboard("n");
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();
    await expect.element(screen.getByText("Sticky note").first()).toBeVisible();
    await expect.element(screen.getByText("Draft")).toBeVisible();
    // Never leaks raw enum tokens like "sent_to_agent" or "sticky".
    expect(screen.getByText("sent_to_agent").query()).toBeNull();
  });

  it("P1-1: keeps dirty state when a new edit happens while a save is already in flight", async () => {
    using _env = installFakeEnvironment([]);
    let resolveFirstSave!: (value: ProjectArtifactContent) => void;
    let firstSavedContent = "";
    let publishCount = 0;

    const doc = createCanvasTemplate("freeform");
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 1);

    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      const payload = input as {
        readonly content: string;
        readonly slug: string;
        readonly title: string;
      };
      publishCount += 1;
      if (publishCount === 1) {
        firstSavedContent = payload.content;
        return Effect.promise(
          () =>
            new Promise<ProjectArtifactContent>((resolve) => {
              resolveFirstSave = resolve;
            }),
        );
      }
      return Effect.succeed(makeLoadedArtifact(payload.content, 3, payload.slug, payload.title));
    });

    await using screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loaded}
          versions={[loaded.version]}
          supportsCanvas={true}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={() => {}}
          SurfaceComponent={FakeCanvasSurface}
        />,
      ),
    );

    await expect.element(screen.getByRole("button", { name: "Sticky" })).toBeVisible();
    // Edit #1 -> start Save Version (held in flight).
    await userEvent.click(screen.getByRole("button", { name: "Sticky" }));
    await userEvent.click(screen.getByRole("button", { name: "Save Version" }));
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await expect.element(screen.getByText("Saving...")).toBeVisible();

    // Edit #2 while Save #1 is still in flight.
    await userEvent.click(screen.getByRole("button", { name: "Sticky" }));

    // Resolve Save #1 -> editor advances baseVersion to v2, yet stays dirty because Edit #2 was not in v2!
    resolveFirstSave(makeLoadedArtifact(firstSavedContent, 2));
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();
    await expect.element(screen.getByText(/3 draft stickies/)).toBeVisible();
  });

  it("R2 P1 + P2-A: opening and leaving a real Excalidraw board with submitted title & edge delete proposals publishes nothing", async () => {
    using _env = installFakeEnvironment([]);
    let publishCount = 0;

    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-old": {
          id: "n-old",
          type: "node",
          shape: "card",
          title: "OLD",
          x: 60,
          y: 60,
          w: 220,
          h: 110,
          proposal: {
            proposalId: "prop-title-sub",
            state: "submitted",
            action: "modify",
            targetElementId: "n-old",
            proposedPatch: { title: "NEW" },
            linkedAnchorId: "anc-1",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
        "n-dst": {
          id: "n-dst",
          type: "node",
          shape: "card",
          title: "Target",
          x: 360,
          y: 60,
          w: 200,
          h: 100,
        },
        "e-solid": {
          id: "e-solid",
          type: "edge",
          fromId: "n-old",
          toId: "n-dst",
          lineStyle: "solid",
          directed: true,
          proposal: {
            proposalId: "prop-edge-del",
            state: "draft",
            action: "delete",
            targetElementId: "e-solid",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
      },
      zOrder: ["n-old", "n-dst", "e-solid"],
    };
    const loaded = makeLoadedArtifact(JSON.stringify(doc), 1);

    using _publishRpc = answerRpc(WS_METHODS.projectHubArtifactPublish, (input) => {
      publishCount += 1;
      const payload = input as {
        readonly content: string;
        readonly slug: string;
        readonly title: string;
      };
      return Effect.succeed(makeLoadedArtifact(payload.content, 2, payload.slug, payload.title));
    });

    const screen = await render(
      withRegistry(
        <ArtifactCanvasEditor
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          workspaceRoot={undefined}
          loaded={loaded}
          versions={[loaded.version]}
          supportsCanvas={true}
          commentThreads={[]}
          resolvedAnchors={new Map()}
          loadingComments={false}
          showResolvedComments={false}
          onToggleShowResolvedComments={() => {}}
          activeCommentId={null}
          onSelectCommentThread={() => {}}
          pendingDraftAnchor={null}
          submittingDraft={false}
          onStartElementComment={() => {}}
          onCancelDraft={() => {}}
          onSubmitDraft={async () => true}
          onSubmitDocumentComment={async () => true}
          submittingReplyAnchorId={null}
          resolvingAnchorId={null}
          canCreateComment={true}
          canReplyComment={true}
          canResolveComment={true}
          onSubmitReply={async () => true}
          onToggleResolveComment={async () => {}}
          onArtifactUpdated={() => {}}
          onRequestReload={() => {}}
        />,
      ),
    );

    await vi.waitFor(
      () => {
        expect(document.querySelector(".excalidraw canvas")).not.toBeNull();
      },
      { timeout: 10_000 },
    );
    await expect.element(screen.getByRole("button", { name: "Save Version" })).toBeVisible();
    expect(screen.getByText("Unsaved changes").query()).toBeNull();

    // Unmount (leave the canvas) -> must NOT flush-publish any phantom version.
    await screen.unmount();
    expect(publishCount).toBe(0);
  });
});
