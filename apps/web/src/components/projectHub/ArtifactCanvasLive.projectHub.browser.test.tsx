import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { CanvasRoomWebSocketLike } from "@t3tools/client-runtime/project-hub-canvas-live";
import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import type { ProjectArtifactContent, ProjectArtifactMeta } from "@t3tools/contracts/projectHub";
import {
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
  type B3CanvasDocumentV1,
  type B3CanvasNodeElement,
} from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX,
  CANVAS_ROOM_WS_SUBPROTOCOL,
} from "@t3tools/contracts/projectHubCanvasLive";
import { createCanvasTemplate } from "@t3tools/shared/canvasSchema";
import {
  applyCanvasDocumentDiffCapturingUpdate,
  createCanvasYDoc,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  encodeCanvasYDocState,
} from "@t3tools/shared/canvasYjs";
import type * as Context from "effect/Context";
import { type ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import "../../index.css";
import { ArtifactCanvasEditor } from "./ArtifactCanvasEditor";
import { ArtifactSharePopover } from "./ArtifactSharePopover";
import { CanvasPresenceViewportOverlay } from "./CanvasPresenceOverlay";
import ExcalidrawCanvasSurface, {
  type ExcalidrawCanvasSurfaceProps,
} from "./ExcalidrawCanvasSurface";
import SharedCanvasViewer from "./SharedCanvasViewer";

const publishShareMockCalls: Array<Record<string, unknown>> = [];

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

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Intercepts only artifact-share commands for isolated ArtifactSharePopover Editor-gating test.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      registry: unknown,
      command: { readonly label?: string },
      payload: { readonly input?: Record<string, unknown> },
      options?: unknown,
    ) => {
      const label = command?.label ?? "";
      const input = payload?.input ?? {};
      if (label.endsWith("artifact-share-get")) {
        return { _tag: "Success", value: { share: null, relayConnected: true } };
      }
      if (label.endsWith("artifact-share-publish")) {
        publishShareMockCalls.push(input);
        const share: ArtifactShareSummary = {
          shareId: "share-canvas-1",
          artifactId: String(input.artifactId ?? "art-canvas-1"),
          shareUrl: "https://app.b3hub.dev/s/tok-canvas-1",
          accessMode: (input.accessMode as "email_list" | "public") ?? "email_list",
          defaultRole: (input.defaultRole as "viewer" | "commenter" | "editor") ?? "viewer",
          grants: (input.grants as ArtifactShareSummary["grants"]) ?? [],
          publishedVersion: 1,
          snapshotSeq: 1,
          notifyMode: "digest",
          showOwnerName: Boolean(input.showOwnerName),
          createdAt: "2026-12-29T22:00:00.000Z",
          updatedAt: "2026-12-29T22:00:00.000Z",
        };
        return { _tag: "Success", value: { status: "published", share } };
      }
      return (actual.runAtomCommand as (...args: ReadonlyArray<unknown>) => unknown)(
        registry,
        command,
        payload,
        options,
      );
    }) as typeof actual.runAtomCommand,
  };
});

const NOW = "2026-12-29T22:00:00.000Z";

class BrowserFakeCanvasSocket implements CanvasRoomWebSocketLike {
  binaryType = "arraybuffer";
  readyState = 1;
  readonly sent: Array<Uint8Array> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;

  send(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitFrame(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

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

function makeCanvasDoc(): B3CanvasDocumentV1 {
  const base = createCanvasTemplate("freeform");
  return {
    ...base,
    elements: {
      "node-a": {
        id: "node-a",
        type: "node",
        shape: "card",
        title: "Card A",
        x: 40,
        y: 40,
        w: 220,
        h: 110,
      },
      "node-b": {
        id: "node-b",
        type: "node",
        shape: "card",
        title: "Card B",
        x: 320,
        y: 40,
        w: 220,
        h: 110,
      },
    },
    zOrder: ["node-a", "node-b"],
  };
}

function makeLoaded(doc: B3CanvasDocumentV1): ProjectArtifactContent {
  const content = JSON.stringify(doc);
  return {
    artifact: {
      id: "art-canvas-live-1",
      projectId: PROJECT_ID,
      slug: "live-board",
      title: "Live Board",
      kind: "canvas",
      mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
      summary: "Live multiplayer canvas",
      tags: ["canvas"],
      pinned: false,
      currentVersion: 1,
      sourceThreadId: null,
      sourceRunId: null,
      sourcePath: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
    version: {
      id: "ver-1",
      artifactId: "art-canvas-live-1",
      version: 1,
      sha256: "sha-1",
      byteSize: content.length,
      changeNote: "Initial",
      createdByThreadId: null,
      createdByRunId: null,
      createdAt: NOW,
    },
    content,
  };
}

function LiveTestSurface({
  document,
  peers = [],
  readOnly,
  onDocumentChange,
}: ExcalidrawCanvasSurfaceProps) {
  return (
    <div
      data-testid="live-test-surface"
      data-readonly={String(readOnly)}
      className="relative flex-1"
    >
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
          <div key={id} data-surface-el={id}>
            <span>{label}</span>
            {el.type === "sticky" ? (
              <span data-sticky-author-kind={el.authorKind}>{el.authorKind}</span>
            ) : null}
          </div>
        );
      })}
      <button
        type="button"
        disabled={readOnly}
        onClick={() => {
          const prevA = document.elements["node-a"] as B3CanvasNodeElement;
          onDocumentChange(
            {
              ...document,
              elements: {
                ...document.elements,
                "node-a": { ...prevA, title: "Human Edited A" },
              },
            },
            document,
          );
        }}
      >
        Edit Card A Locally
      </button>
      <CanvasPresenceViewportOverlay
        peers={peers}
        document={document}
        viewport={{ scrollX: 0, scrollY: 0, zoom: 1 }}
      />
    </div>
  );
}

describe("R-80 Phase 2C Web Live Co-Editing, Presence & Editor Share Gating", () => {
  it("stays in SnapshotOnly with zero WebSockets when supportsCanvasLive is false (older server)", async () => {
    using _env = installFakeEnvironment([]);
    const createWs = vi.fn();
    const doc = makeCanvasDoc();

    await using screen = await render(
      withRegistry(
        <div className="flex h-[560px] w-[960px] flex-col">
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot="/tmp/repo"
            loaded={makeLoaded(doc)}
            versions={[makeLoaded(doc).version]}
            supportsCanvas={true}
            supportsCanvasLive={false}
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
            SurfaceComponent={LiveTestSurface}
            createLiveWebSocket={createWs}
          />
        </div>,
      ),
    );

    await expect.element(screen.getByTestId("live-test-surface")).toBeVisible();
    expect(createWs).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="canvas-presence-strip"]')).toBeNull();
  });

  it("renders live peer cursors, 'Agent is editing...' strictly while active, and isolates per-actor Cmd+Z undo", async () => {
    using _env = installFakeEnvironment([]);
    const baseDoc = makeCanvasDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new BrowserFakeCanvasSocket();

    await using screen = await render(
      withRegistry(
        <div className="flex h-[600px] w-[980px] flex-col">
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot="/tmp/repo"
            loaded={makeLoaded(baseDoc)}
            versions={[makeLoaded(baseDoc).version]}
            supportsCanvas={true}
            supportsCanvasLive={true}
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
            SurfaceComponent={LiveTestSurface}
            resolveLiveRoomConnection={async () => ({
              ok: true,
              authority: "local",
              url: "wss://hub.test/api/project-hub/canvas-room",
              canWrite: true,
              role: "local_owner",
            })}
            createLiveWebSocket={() => socket}
          />
        </div>,
      ),
    );

    await expect.element(screen.getByTestId("live-test-surface")).toBeVisible();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );

    // Solo connected: no normal-state "Connected" pill or presence strip rendered.
    expect(document.querySelector('[data-testid="canvas-presence-strip"]')).toBeNull();

    // Broadcast peer cursor + active agent presence.
    socket.emitFrame(
      encodeCanvasRoomFrame({
        type: "awareness",
        snapshot: {
          actors: [
            {
              actorId: "peer-alice",
              actorKind: "human",
              label: "Alice",
              color: "#10b981",
              trustLevel: "untrusted_external",
              cursor: { x: 140, y: 80 },
              selectedElementId: "node-b",
              updatedAt: NOW,
            },
            {
              actorId: "agent-coord",
              actorKind: "agent",
              label: "Coordinator",
              color: "#8b5cf6",
              trustLevel: "trusted_owner",
              selectedElementId: "node-a",
              statusLabel: "Updating DAG",
              updatedAt: NOW,
            },
          ],
        },
      }),
    );

    await expect.element(screen.getByTestId("canvas-agent-editing-badge")).toBeVisible();
    await expect.element(screen.getByText("Agent is editing...")).toBeVisible();
    expect(document.querySelector('[data-canvas-peer-cursor="peer-alice"]')).not.toBeNull();
    expect(document.querySelector('[data-canvas-peer-selection="node-a"]')).not.toBeNull();

    // Local human edits Card A, then remote agent edits Card B.
    await userEvent.click(screen.getByRole("button", { name: "Edit Card A Locally" }));
    await expect.element(screen.getByText("Human Edited A")).toBeVisible();

    const agentDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-b": {
          ...(baseDoc.elements["node-b"] as B3CanvasNodeElement),
          title: "Agent Updated B",
        },
      },
    };
    const agentDelta = applyCanvasDocumentDiffCapturingUpdate(
      serverYDoc,
      agentDoc,
      "agent:coordinator",
    );
    socket.emitFrame(encodeCanvasRoomFrame({ type: "update", update: agentDelta! }));
    await expect.element(screen.getByText("Agent Updated B")).toBeVisible();

    // Press Ctrl+Z -> reverts ONLY local human edit on Card A; Agent Updated B stays intact!
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    await expect.element(screen.getByText("Card A")).toBeVisible();
    await expect.element(screen.getByText("Agent Updated B")).toBeVisible();

    // Clearing agent from awareness hides the "Agent is editing..." badge.
    socket.emitFrame(encodeCanvasRoomFrame({ type: "awareness", snapshot: { actors: [] } }));
    await expect
      .poll(() => document.querySelector('[data-testid="canvas-agent-editing-badge"]'))
      .toBeNull();

    serverYDoc.destroy();
  });

  it("fail-closed gates Editor role in ArtifactSharePopover to canvas + email_list only and downgrades on switch to public", async () => {
    using _env = installFakeEnvironment([]);
    publishShareMockCalls.length = 0;
    const envId = ENVIRONMENT_ID;
    const projId = PROJECT_ID;

    const markdownArtifact: ProjectArtifactMeta = {
      id: "art-md-1",
      projectId: projId,
      slug: "notes",
      title: "Notes",
      kind: "markdown",
      mimeType: "text/markdown",
      summary: "Markdown doc",
      tags: [],
      pinned: false,
      currentVersion: 1,
      sourceThreadId: null,
      sourceRunId: null,
      sourcePath: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };

    const canvasArtifact: ProjectArtifactMeta = {
      ...markdownArtifact,
      id: "art-canvas-share-1",
      slug: "roadmap-canvas",
      title: "Roadmap Canvas",
      kind: "canvas",
      mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
    };

    function ShareHarness({ artifact }: { readonly artifact: ProjectArtifactMeta }) {
      const [share, setShare] = useState<ArtifactShareSummary | null>(null);
      return withRegistry(
        <ArtifactSharePopover
          environmentId={envId}
          projectId={projId}
          artifact={artifact}
          share={share}
          relayConnected={true}
          onShareChanged={(_id, next) => setShare(next)}
        />,
      );
    }

    // 1. Markdown artifact: Editor must NOT be offered.
    {
      await using mdScreen = await render(<ShareHarness artifact={markdownArtifact} />);
      await userEvent.click(mdScreen.getByRole("button", { name: "Share" }));
      await userEvent.click(page.getByRole("combobox", { name: "Default share role" }));
      await expect.element(page.getByRole("option", { name: "Commenter" })).toBeVisible();
      expect(document.querySelector('[role="option"][data-value="editor"]')).toBeNull();
      expect(
        Array.from(document.querySelectorAll('[role="option"]')).some(
          (el) => el.textContent?.trim() === "Editor",
        ),
      ).toBe(false);
    }

    // 2. Canvas artifact with Invited emails: Editor IS offered + Decision 3A copy shown.
    {
      await using canvasScreen = await render(<ShareHarness artifact={canvasArtifact} />);
      await userEvent.click(canvasScreen.getByRole("button", { name: "Share" }));
      await expect
        .element(page.getByText(/never automatically wake the Coordinator/i))
        .toBeVisible();

      await userEvent.click(page.getByRole("combobox", { name: "Default share role" }));
      const editorOpt = page.getByRole("option", { name: "Editor" });
      await expect.element(editorOpt).toBeVisible();
      await editorOpt.click();
      await expect
        .element(page.getByRole("combobox", { name: "Default share role" }))
        .toHaveTextContent("Editor");

      // Switching to Anyone with link (public) immediately downgrades Editor -> Commenter and hides Editor!
      await userEvent.click(page.getByRole("combobox", { name: "Share access mode" }));
      const publicOpt = page.getByRole("option", { name: "Anyone with link" });
      await expect.element(publicOpt).toBeVisible();
      await publicOpt.click();
      await expect
        .element(page.getByRole("combobox", { name: "Default share role" }))
        .toHaveTextContent("Commenter");
      await expect
        .element(page.getByText(/Switch to Invited emails to grant live Editor access/i))
        .toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "Create share link" }));
      await expect.poll(() => publishShareMockCalls.length).toBe(1);
      expect(publishShareMockCalls[0]).toMatchObject({
        accessMode: "public",
        defaultRole: "commenter",
      });
    }
  });

  it("upgrades SharedCanvasViewer to live co-editing via subprotocol ticket and downgrades to read-only on eviction without reconnecting", async () => {
    const baseDoc = makeCanvasDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new BrowserFakeCanvasSocket();
    const wsCalls: Array<{
      readonly url: string;
      readonly protocols?: ReadonlyArray<string> | undefined;
    }> = [];
    const ticketFetchCalls: Array<string> = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      ticketFetchCalls.push(url);
      if (url.endsWith("/v1/shares/tok-live/canvas-room/ticket")) {
        return new Response(
          JSON.stringify({
            shareId: "share-live-1",
            ticket: "signed-room-ticket-xyz",
            wsUrl: "wss://relay.example.test/v1/shares/tok-live/canvas-room/ws",
            role: "editor",
            grantEpoch: 1,
            expiresAt: "2026-12-29T23:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    await using screen = await render(
      <div className="flex h-[560px] w-[960px] flex-col">
        <SharedCanvasViewer
          content={JSON.stringify(baseDoc)}
          title="Shared Architecture"
          shareId="share-live-1"
          shareToken="tok-live"
          relayUrl="https://relay.example.test"
          effectiveRole="editor"
          auth={{
            isSignedIn: true,
            sessionKey: "user-ext-1",
            getToken: async () => "clerk-jwt-1",
          }}
          fetchImpl={fetchImpl}
          createWebSocket={(url, protocols) => {
            wsCalls.push({ url, protocols });
            return socket;
          }}
          SurfaceComponent={LiveTestSurface}
        />
      </div>,
    );

    await expect.poll(() => wsCalls.length).toBe(1);
    // Ticket MUST be sent via Sec-WebSocket-Protocol, NEVER query string.
    expect(wsCalls[0]!.url).toBe("wss://relay.example.test/v1/shares/tok-live/canvas-room/ws");
    expect(wsCalls[0]!.url).not.toContain("ticket=");
    expect(wsCalls[0]!.protocols).toEqual([
      CANVAS_ROOM_WS_SUBPROTOCOL,
      `${CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX}signed-room-ticket-xyz`,
    ]);

    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    await expect
      .element(screen.getByTestId("live-test-surface"))
      .toHaveAttribute("data-readonly", "false");

    // External editor adds a quick sticky -> stamped authorKind: "external" (Decision 3A).
    await userEvent.click(screen.getByRole("button", { name: "Sticky" }));
    await expect.element(screen.getByText("external")).toBeVisible();

    // Relay revokes editor share -> sends error + closes with 4003.
    socket.emitFrame(
      encodeCanvasRoomFrame({
        type: "error",
        payload: {
          code: "role_downgraded",
          message: "Live editing was disabled for this shared canvas.",
          fatal: true,
        },
      }),
    );
    socket.emitClose(CANVAS_ROOM_CLOSE_CODES.REVOKED, "Live editing disabled");

    // Immediately downgrades to read-only SVG viewer + shows actionable banner, zero reconnect attempts.
    await expect.element(screen.getByTestId("shared-canvas-downgraded-banner")).toBeVisible();
    await expect
      .element(screen.getByText(/Live editing access ended: viewing read-only snapshot/i))
      .toBeVisible();
    expect(document.querySelector('[data-testid="live-test-surface"]')).toBeNull();
    expect(wsCalls).toHaveLength(1);
    expect(ticketFetchCalls).toHaveLength(1);

    serverYDoc.destroy();
  });

  it("P1-1: signed-in owner and viewer on non-Editor share (403 ticket) render full snapshot SVG with no false eviction banner", async () => {
    const baseDoc = makeCanvasDoc();
    const fetch403 = vi.fn(async () => new Response("Forbidden", { status: 403 }));

    for (const role of ["owner", "viewer"] as const) {
      await using _screen = await render(
        <div className="flex h-[560px] w-[960px] flex-col">
          <SharedCanvasViewer
            content={JSON.stringify(baseDoc)}
            title="Non-Editor Canvas"
            shareId="share-readonly-1"
            shareToken="tok-readonly"
            relayUrl="https://relay.example.test"
            effectiveRole={role}
            auth={{
              isSignedIn: true,
              userId: "user-1",
              sessionKey: "user-1:sess-1",
              getToken: async () => "clerk-jwt",
            }}
            fetchImpl={fetch403}
          />
        </div>,
      );

      await expect.poll(() => fetch403.mock.calls.length).toBeGreaterThanOrEqual(1);
      await expect
        .poll(() => document.querySelectorAll('g[data-id="node-a"], g[data-id="node-b"]').length)
        .toBe(2);
      expect(document.querySelector('[data-testid="shared-canvas-downgraded-banner"]')).toBeNull();
    }
  });

  it("P1-5 & P2-B: hides Excalidraw built-in undo/redo buttons on both wide and narrow (520px) canvases while live", async () => {
    const baseDoc = makeCanvasDoc();
    const onUndo = vi.fn(() => true);
    const onRedo = vi.fn(() => true);

    for (const widthClass of ["w-[960px]", "w-[520px]"] as const) {
      await using _screen = await render(
        <div className={`flex h-[560px] ${widthClass} flex-col`}>
          <ExcalidrawCanvasSurface
            document={baseDoc}
            externalSyncKey={0}
            theme="dark"
            mode="edit"
            readOnly={false}
            onDocumentChange={() => {}}
            onSelectElement={() => {}}
            onUndoRequest={onUndo}
            onRedoRequest={onRedo}
          />
        </div>,
      );

      await expect
        .poll(() => document.querySelector(".excalidraw [data-testid='button-undo']"))
        .not.toBeNull();
      for (const el of document.querySelectorAll(
        ".excalidraw .undo-redo-buttons, .excalidraw [data-testid='button-undo'], .excalidraw [data-testid='button-redo']",
      )) {
        expect(getComputedStyle(el).display).toBe("none");
      }
    }
  });

  it("P1-A: keeps ArtifactCanvasEditor surface read-only during unhydrated reconnecting until first sync completes", async () => {
    using _env = installFakeEnvironment([]);
    const baseDoc = makeCanvasDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new BrowserFakeCanvasSocket();
    let attempt = 0;

    await using screen = await render(
      withRegistry(
        <div className="flex h-[560px] w-[960px] flex-col">
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot="/tmp/repo"
            loaded={makeLoaded(baseDoc)}
            versions={[makeLoaded(baseDoc).version]}
            supportsCanvas={true}
            supportsCanvasLive={true}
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
            SurfaceComponent={LiveTestSurface}
            resolveLiveRoomConnection={async () => {
              attempt += 1;
              if (attempt === 1) {
                return {
                  ok: false,
                  terminal: false,
                  reason: "room_closed",
                  message: "http_503",
                };
              }
              return {
                ok: true,
                authority: "local",
                url: "wss://hub.test/api/project-hub/canvas-room",
                canWrite: true,
                role: "local_owner",
              };
            }}
            createLiveWebSocket={() => socket}
          />
        </div>,
      ),
    );

    // First attempt fails -> enters Reconnecting... while staying strictly readOnly until hydrated.
    await expect.element(screen.getByTestId("canvas-reconnecting-badge")).toBeVisible();
    await expect
      .element(screen.getByTestId("live-test-surface"))
      .toHaveAttribute("data-readonly", "true");

    // Once retry opens and completes first sync, surface becomes editable.
    await expect.poll(() => attempt, { timeout: 3_000 }).toBeGreaterThanOrEqual(2);
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    await expect
      .element(screen.getByTestId("live-test-surface"))
      .toHaveAttribute("data-readonly", "false");

    serverYDoc.destroy();
  });

  it("P1-6: advancing artifact version from room checkpoint while synced_live does not raise a false conflict banner", async () => {
    using _env = installFakeEnvironment([]);
    const baseDoc = makeCanvasDoc();
    const editedDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-a": {
          ...(baseDoc.elements["node-a"] as B3CanvasNodeElement),
          title: "Human Edited A",
        },
      },
    };
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new BrowserFakeCanvasSocket();

    function CheckpointHarness() {
      const [loaded, setLoaded] = useState<ProjectArtifactContent>(() => makeLoaded(baseDoc));
      return withRegistry(
        <div className="flex h-[600px] w-[980px] flex-col">
          <button
            type="button"
            onClick={() => {
              const v2Content = JSON.stringify(editedDoc);
              setLoaded((prev) => ({
                artifact: { ...prev.artifact, currentVersion: 2 },
                version: {
                  ...prev.version,
                  id: "ver-2",
                  version: 2,
                  sha256: "sha-2",
                  byteSize: v2Content.length,
                  changeNote: "Live checkpoint",
                },
                content: v2Content,
              }));
            }}
          >
            Simulate Room Checkpoint v2
          </button>
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot="/tmp/repo"
            loaded={loaded}
            versions={[loaded.version]}
            supportsCanvas={true}
            supportsCanvasLive={true}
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
            SurfaceComponent={LiveTestSurface}
            resolveLiveRoomConnection={async () => ({
              ok: true,
              authority: "local",
              url: "wss://hub.test/api/project-hub/canvas-room",
              canWrite: true,
              role: "local_owner",
            })}
            createLiveWebSocket={() => socket}
          />
        </div>,
      );
    }

    await using screen = await render(<CheckpointHarness />);
    await expect.element(screen.getByTestId("live-test-surface")).toBeVisible();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    await expect
      .element(screen.getByTestId("live-test-surface"))
      .toHaveAttribute("data-readonly", "false");

    await userEvent.click(screen.getByRole("button", { name: "Edit Card A Locally" }));
    await expect.element(screen.getByText("Human Edited A")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Simulate Room Checkpoint v2" }));
    expect(document.body.textContent).not.toContain("Version conflict");
    expect(document.body.textContent).not.toContain("Updated to v2 while you had unsaved edits");
    await expect.element(screen.getByText("Human Edited A")).toBeVisible();

    serverYDoc.destroy();
  });

  it("P2-2: filters out external editor self by userId and preserves Relay verified label instead of 'Collaborator'", async () => {
    const baseDoc = makeCanvasDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new BrowserFakeCanvasSocket();

    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            shareId: "share-live-2",
            ticket: "signed-room-ticket-2",
            wsUrl: "wss://relay.example.test/v1/shares/tok-2/canvas-room/ws",
            role: "editor",
            grantEpoch: 1,
            expiresAt: "2026-12-29T23:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    function PointerSurface(props: ExcalidrawCanvasSurfaceProps) {
      return (
        <div data-testid="pointer-surface">
          <button type="button" onClick={() => props.onPointerMoveCanvas?.({ x: 55, y: 75 })}>
            Move Pointer
          </button>
        </div>
      );
    }

    await using screen = await render(
      <div className="flex h-[560px] w-[960px] flex-col">
        <SharedCanvasViewer
          content={JSON.stringify(baseDoc)}
          title="Shared Architecture"
          shareId="share-live-2"
          shareToken="tok-2"
          relayUrl="https://relay.example.test"
          effectiveRole="editor"
          auth={{
            isSignedIn: true,
            userId: "user-alice",
            sessionKey: "user-alice:sess-99",
            getToken: async () => "clerk-jwt-1",
          }}
          fetchImpl={fetchImpl}
          createWebSocket={() => socket}
          SurfaceComponent={PointerSurface}
        />
      </div>,
    );

    await expect.element(screen.getByTestId("pointer-surface")).toBeVisible();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    // Relay broadcasts initial awareness using userId alone + Clerk-verified label.
    socket.emitFrame(
      encodeCanvasRoomFrame({
        type: "awareness",
        snapshot: {
          actors: [
            {
              actorId: "user-alice",
              actorKind: "human",
              label: "Alice Verified",
              color: "#10b981",
              trustLevel: "untrusted_external",
              updatedAt: NOW,
            },
          ],
        },
      }),
    );

    // Alone in room: must NOT show self as collaborator.
    expect(document.querySelector('[data-testid="canvas-presence-strip"]')).toBeNull();

    // Moving pointer sends awareness using Relay's verified label, NOT hardcoded "Collaborator".
    await userEvent.click(screen.getByRole("button", { name: "Move Pointer" }));
    const sentAwareness = socket.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .find((r) => r.ok && r.frame.type === "awareness");
    expect(sentAwareness?.ok && sentAwareness.frame.type === "awareness").toBe(true);
    if (sentAwareness?.ok && sentAwareness.frame.type === "awareness") {
      expect(sentAwareness.frame.snapshot.actors[0]?.actorId).toBe("user-alice");
      expect(sentAwareness.frame.snapshot.actors[0]?.label).toBe("Alice Verified");
    }

    serverYDoc.destroy();
  });

  it("R-83: transient currentVersion advance (v15 -> v16 -> v17) never tears down live room, flaps canEdit, raises Version conflict, or causes self-echo syncs", async () => {
    using _env = installFakeEnvironment([]);
    const baseDoc = makeCanvasDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const createdSockets: Array<BrowserFakeCanvasSocket> = [];
    const seenSyncKeys: Array<number> = [];
    let surfaceMountCount = 0;

    function InstrumentedSurface(props: ExcalidrawCanvasSurfaceProps) {
      if (seenSyncKeys[seenSyncKeys.length - 1] !== props.externalSyncKey) {
        seenSyncKeys.push(props.externalSyncKey);
      }
      const [mounted] = useState(() => {
        surfaceMountCount += 1;
        return surfaceMountCount;
      });
      return (
        <div
          data-testid="r83-surface"
          data-mount-id={String(mounted)}
          data-readonly={String(props.readOnly)}
          data-sync-key={String(props.externalSyncKey)}
        >
          <span data-testid="r83-node-a-title">
            {(props.document.elements["node-a"] as B3CanvasNodeElement).title}
          </span>
          <button
            type="button"
            disabled={props.readOnly}
            onClick={() => {
              const prevA = props.document.elements["node-a"] as B3CanvasNodeElement;
              props.onDocumentChange(
                {
                  ...props.document,
                  elements: {
                    ...props.document.elements,
                    "node-a": { ...prevA, title: "Ben Moved & Edited A", x: prevA.x + 80 },
                  },
                },
                props.document,
              );
            }}
          >
            Drag & Edit A
          </button>
        </div>
      );
    }

    function makeVersionedLoaded(
      doc: B3CanvasDocumentV1,
      version: number,
      currentVersion: number,
    ): ProjectArtifactContent {
      const base = makeLoaded(doc);
      const content = JSON.stringify(doc);
      return {
        artifact: { ...base.artifact, currentVersion },
        version: {
          ...base.version,
          id: `ver-${version}`,
          version,
          sha256: `sha-${version}`,
          byteSize: content.length,
        },
        content,
      };
    }

    function R83Harness() {
      const [loaded, setLoaded] = useState<ProjectArtifactContent>(() =>
        makeVersionedLoaded(baseDoc, 15, 15),
      );
      const [isFollowingLatest, setIsFollowingLatest] = useState(true);
      const editedDoc: B3CanvasDocumentV1 = {
        ...baseDoc,
        elements: {
          ...baseDoc.elements,
          "node-a": {
            ...(baseDoc.elements["node-a"] as B3CanvasNodeElement),
            title: "Ben Moved & Edited A",
            x: 120,
          },
        },
      };
      return withRegistry(
        <div className="flex h-[600px] w-[980px] flex-col">
          <button type="button" onClick={() => setLoaded(makeVersionedLoaded(baseDoc, 15, 16))}>
            Transient v15/cur16
          </button>
          <button type="button" onClick={() => setLoaded(makeVersionedLoaded(editedDoc, 16, 16))}>
            Arrive v16/cur16
          </button>
          <button type="button" onClick={() => setLoaded(makeVersionedLoaded(editedDoc, 16, 17))}>
            Transient v16/cur17
          </button>
          <button type="button" onClick={() => setLoaded(makeVersionedLoaded(editedDoc, 17, 17))}>
            Arrive v17/cur17
          </button>
          <button
            type="button"
            onClick={() => {
              setIsFollowingLatest(false);
              setLoaded(makeVersionedLoaded(baseDoc, 14, 17));
            }}
          >
            Open Historical v14
          </button>
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot="/tmp/repo"
            loaded={loaded}
            isFollowingLatest={isFollowingLatest}
            versions={[loaded.version]}
            supportsCanvas={true}
            supportsCanvasLive={true}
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
            SurfaceComponent={InstrumentedSurface}
            resolveLiveRoomConnection={async () => ({
              ok: true,
              authority: "local",
              url: "wss://hub.test/api/project-hub/canvas-room",
              canWrite: true,
              role: "local_owner",
            })}
            createLiveWebSocket={() => {
              const ws = new BrowserFakeCanvasSocket();
              createdSockets.push(ws);
              return ws;
            }}
          />
        </div>,
      );
    }

    await using screen = await render(<R83Harness />);
    await expect.poll(() => createdSockets.length).toBe(1);
    createdSockets[0]!.emitOpen();
    createdSockets[0]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    await expect
      .element(screen.getByTestId("r83-surface"))
      .toHaveAttribute("data-readonly", "false");
    // Initial matching sync_step_2 must NOT bump externalSyncKey (zero self-echo).
    expect(seenSyncKeys).toEqual([0]);

    // Local edit -> zero self-echo externalSyncKey bump.
    await userEvent.click(screen.getByRole("button", { name: "Drag & Edit A" }));
    await expect
      .element(screen.getByTestId("r83-node-a-title"))
      .toHaveTextContent("Ben Moved & Edited A");
    expect(seenSyncKeys).toEqual([0]);

    // Simulate v15 -> v16 -> v17 with transient currentVersion > version frames.
    await userEvent.click(screen.getByRole("button", { name: "Transient v15/cur16" }));
    await expect
      .element(screen.getByTestId("r83-surface"))
      .toHaveAttribute("data-readonly", "false");
    expect(createdSockets).toHaveLength(1);
    expect(createdSockets[0]!.readyState).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "Arrive v16/cur16" }));
    await userEvent.click(screen.getByRole("button", { name: "Transient v16/cur17" }));
    await userEvent.click(screen.getByRole("button", { name: "Arrive v17/cur17" }));

    expect(createdSockets).toHaveLength(1);
    expect(createdSockets[0]!.readyState).toBe(1);
    expect(surfaceMountCount).toBe(1);
    expect(seenSyncKeys).toEqual([0]);
    expect(document.body.textContent).not.toContain("Version conflict");
    await expect
      .element(screen.getByTestId("r83-surface"))
      .toHaveAttribute("data-readonly", "false");
    await expect
      .element(screen.getByTestId("r83-node-a-title"))
      .toHaveTextContent("Ben Moved & Edited A");

    // Explicit historical version selection cleanly enters read-only and closes the live room.
    await userEvent.click(screen.getByRole("button", { name: "Open Historical v14" }));
    await expect
      .element(screen.getByTestId("r83-surface"))
      .toHaveAttribute("data-readonly", "true");
    await expect.element(screen.getByText(/Read-only · v14/)).toBeVisible();
    expect(createdSockets[0]!.readyState).toBe(3);

    serverYDoc.destroy();
  });

  it("R-83 R1 P1-1: real ExcalidrawCanvasSurface applies idle remote move and deferred remote add during pointer gesture without reverting", async () => {
    const baseDoc = makeCanvasDoc();
    let api: ExcalidrawImperativeAPI | null = null;
    const emittedDocs: Array<B3CanvasDocumentV1> = [];

    function RealSurfaceHarness() {
      const [doc, setDoc] = useState<B3CanvasDocumentV1>(baseDoc);
      const [sync, setSync] = useState<{
        readonly key: number;
        readonly source: "remote" | "explicit";
      }>({ key: 0, source: "explicit" });

      return (
        <div className="flex h-[560px] w-[960px] flex-col">
          <button
            type="button"
            onClick={() => {
              setDoc((prev) => ({
                ...prev,
                elements: {
                  ...prev.elements,
                  "node-a": {
                    ...(prev.elements["node-a"] as B3CanvasNodeElement),
                    x: 400,
                  },
                },
              }));
              setSync((prev) => ({ key: prev.key + 1, source: "remote" }));
            }}
          >
            Push Remote Move
          </button>
          <button
            type="button"
            onClick={() => {
              setDoc((prev) => ({
                ...prev,
                elements: {
                  ...prev.elements,
                  "node-c": {
                    id: "node-c",
                    type: "node",
                    shape: "card",
                    title: "Peer Added C",
                    x: 620,
                    y: 40,
                    w: 220,
                    h: 110,
                  },
                },
                zOrder: [...prev.zOrder, "node-c"],
              }));
              setSync((prev) => ({ key: prev.key + 1, source: "remote" }));
            }}
          >
            Push Remote Add
          </button>
          <ExcalidrawCanvasSurface
            document={doc}
            externalSyncKey={sync.key}
            externalSyncSource={sync.source}
            theme="dark"
            mode="edit"
            readOnly={false}
            onApiReady={(readyApi) => {
              api = readyApi;
            }}
            onDocumentChange={(nextDoc) => {
              emittedDocs.push(nextDoc);
              setDoc(nextDoc);
            }}
            onSelectElement={() => {}}
          />
        </div>
      );
    }

    await using screen = await render(<RealSurfaceHarness />);
    await expect.poll(() => api !== null).toBe(true);
    await expect.poll(() => api!.getSceneElements().find((el) => el.id === "node-a")?.x).toBe(40);

    // 1. Idle remote move: node-a moves from x=40 -> x=400 and never reverts.
    await userEvent.click(screen.getByRole("button", { name: "Push Remote Move" }));
    await expect.poll(() => api!.getSceneElements().find((el) => el.id === "node-a")?.x).toBe(400);
    for (const emitted of emittedDocs) {
      expect((emitted.elements["node-a"] as B3CanvasNodeElement).x).toBe(400);
    }

    // 2. Remote add during active pointer gesture: deferred while pointer is down, drawn and kept on release.
    api!.updateScene({ appState: { cursorButton: "down" } });
    await userEvent.click(screen.getByRole("button", { name: "Push Remote Add" }));
    // Still deferred while cursorButton is down.
    expect(api!.getSceneElements().find((el) => el.id === "node-c")).toBeUndefined();

    // Release pointer -> deferred remote add draws node-c and never deletes it.
    api!.updateScene({ appState: { cursorButton: "up" } });
    const canvasEl = document.querySelector(".excalidraw");
    canvasEl?.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));

    await expect
      .poll(() => api!.getSceneElements().find((el) => el.id === "node-c" && !el.isDeleted))
      .toBeDefined();
    expect(api!.getSceneElements().find((el) => el.id === "node-a")?.x).toBe(400);
    for (const emitted of emittedDocs) {
      if ("node-c" in emitted.elements) {
        expect(emitted.elements["node-c"]).toBeDefined();
      }
    }
  });

  it("R-83 R1 P1-2: real ExcalidrawCanvasSurface snaps back moved canonical node in Propose mode without infinite update loop", async () => {
    const baseDoc = makeCanvasDoc();
    let api: ExcalidrawImperativeAPI | null = null;
    const onDocumentChange = vi.fn();

    await using _screen = await render(
      <div className="flex h-[560px] w-[960px] flex-col">
        <ExcalidrawCanvasSurface
          document={baseDoc}
          externalSyncKey={0}
          theme="dark"
          mode="propose"
          readOnly={false}
          onApiReady={(readyApi) => {
            api = readyApi;
          }}
          onDocumentChange={onDocumentChange}
          onSelectElement={() => {}}
        />
      </div>,
    );

    await expect.poll(() => api !== null).toBe(true);
    await expect.poll(() => api!.getSceneElements().find((el) => el.id === "node-a")?.x).toBe(40);

    // Move canonical node-a on the real Excalidraw scene in Propose mode -> must snap back to x=40 cleanly without looping.
    const movedElements = api!
      .getSceneElements()
      .map((el) =>
        el.id === "node-a"
          ? { ...el, x: 260, version: el.version + 1, versionNonce: el.versionNonce + 7 }
          : el,
      );
    api!.updateScene({ elements: movedElements });

    await expect.poll(() => api!.getSceneElements().find((el) => el.id === "node-a")?.x).toBe(40);
    expect(onDocumentChange).not.toHaveBeenCalled();
  });

  it("R-83: fresh onRequestReload closure on parent re-render never tears down or reconnects the live Yjs room", async () => {
    using _env = installFakeEnvironment([]);
    const baseDoc = makeCanvasDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const createdSockets: BrowserFakeCanvasSocket[] = [];
    const stableCreateWs = () => {
      const ws = new BrowserFakeCanvasSocket();
      createdSockets.push(ws);
      return ws;
    };
    const stableResolveConnection = async () => ({
      ok: true as const,
      authority: "local" as const,
      url: "wss://hub.test/api/project-hub/canvas-room",
      canWrite: true,
      role: "local_owner" as const,
    });
    const stableLoaded = makeLoaded(baseDoc);
    const noop = () => {};
    const noopAsyncBool = async () => true;
    const noopAsyncVoid = async () => {};
    const emptyAnchors = new Map();
    const reloadTicks: number[] = [];
    const StaticSurface = () => <div data-testid="rerender-surface" />;

    function ParentRerenderHarness() {
      const [tick, setTick] = useState(0);
      return withRegistry(
        <div className="flex h-[560px] w-[960px] flex-col">
          <button type="button" onClick={() => setTick((t) => t + 1)}>
            Parent Rerender
          </button>
          <ArtifactCanvasEditor
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            workspaceRoot="/tmp/repo"
            loaded={stableLoaded}
            isFollowingLatest={true}
            versions={[stableLoaded.version]}
            supportsCanvas={true}
            supportsCanvasLive={true}
            commentThreads={[]}
            resolvedAnchors={emptyAnchors}
            loadingComments={false}
            showResolvedComments={false}
            onToggleShowResolvedComments={noop}
            activeCommentId={null}
            onSelectCommentThread={noop}
            pendingDraftAnchor={null}
            submittingDraft={false}
            onStartElementComment={noop}
            onCancelDraft={noop}
            onSubmitDraft={noopAsyncBool}
            onSubmitDocumentComment={noopAsyncBool}
            submittingReplyAnchorId={null}
            resolvingAnchorId={null}
            canCreateComment={true}
            canReplyComment={true}
            canResolveComment={true}
            onSubmitReply={noopAsyncBool}
            onToggleResolveComment={noopAsyncVoid}
            onArtifactUpdated={noop}
            onRequestReload={() => {
              reloadTicks.push(tick);
            }}
            SurfaceComponent={StaticSurface}
            resolveLiveRoomConnection={stableResolveConnection}
            createLiveWebSocket={stableCreateWs}
          />
        </div>,
      );
    }

    await using screen = await render(<ParentRerenderHarness />);
    await expect.poll(() => createdSockets.length).toBe(1);
    const socket = createdSockets[0]!;
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    await expect.poll(() => socket.readyState).toBe(1);

    // Trigger multiple parent re-renders (each passing a brand-new onRequestReload closure).
    await userEvent.click(screen.getByRole("button", { name: "Parent Rerender" }));
    await userEvent.click(screen.getByRole("button", { name: "Parent Rerender" }));

    expect(createdSockets).toHaveLength(1);
    expect(socket.readyState).toBe(1);
    expect(reloadTicks).toEqual([]);
    serverYDoc.destroy();
  });
});
