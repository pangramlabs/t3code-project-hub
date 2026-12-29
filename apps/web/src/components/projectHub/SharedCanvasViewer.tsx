import {
  buildRelayCanvasRoomSubprotocols,
  createCanvasLiveRoomController,
  fetchRelayCanvasRoomTicket,
  type CanvasLiveConnectionDescriptor,
  type CanvasLiveRoomController,
  type CanvasLiveSyncMachineState,
  type CanvasRoomWebSocketLike,
} from "@t3tools/client-runtime/project-hub-canvas-live";
import type { ShareEffectiveRole } from "@t3tools/contracts/artifactShares";
import type { B3CanvasDocumentV1, B3CanvasElement } from "@t3tools/contracts/projectHubCanvas";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import { msg, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CopyIcon,
  GitBranchIcon,
  MaximizeIcon,
  PencilIcon,
  Redo2Icon,
  RefreshCwIcon,
  StickyNoteIcon,
  Undo2Icon,
  WifiOffIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useTheme } from "../../hooks/useTheme";
import { randomUUID } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ElementComments } from "./artifactElementComments";
import {
  areB3CanvasDocumentsEqual,
  createQuickStickyInDocument,
  parseCanvasAnchorSelector,
} from "./canvasExcalidrawAdapter";
import { CanvasPresenceToolbarStrip, CanvasPresenceViewportOverlay } from "./CanvasPresenceOverlay";
import type { ExcalidrawCanvasSurfaceProps } from "./ExcalidrawCanvasSurface";

const LazyExcalidrawCanvasSurface = lazy(() => import("./ExcalidrawCanvasSurface"));

function describeCanvasElementQuote(el: B3CanvasElement): string {
  switch (el.type) {
    case "frame":
    case "node":
      return el.title.trim() || el.id;
    case "sticky":
      return el.text.trim().slice(0, 120) || el.id;
    case "edge":
      return el.label?.trim() || `${el.fromId} → ${el.toId}`;
    case "annotation":
      return el.text?.trim() || el.id;
  }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  ) {
    return true;
  }
  return target.closest(".excalidraw-wysiwyg, [contenteditable='true']") !== null;
}

function computeCanvasSvgMetrics(doc: B3CanvasDocumentV1): {
  readonly vbX: number;
  readonly vbY: number;
  readonly vbW: number;
  readonly vbH: number;
  readonly outW: number;
  readonly outH: number;
  readonly scale: number;
} {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const el of Object.values(doc.elements)) {
    if (el.type === "edge") continue;
    if (el.x < minX) minX = el.x;
    if (el.y < minY) minY = el.y;
    if (el.x + el.w > maxX) maxX = el.x + el.w;
    if (el.y + el.h > maxY) maxY = el.y + el.h;
  }
  const pad = 40;
  const hasContent = Number.isFinite(minX) && Number.isFinite(maxX);
  const vbX = hasContent ? Math.floor(minX - pad) : 0;
  const vbY = hasContent ? Math.floor(minY - pad) : 0;
  const vbW = hasContent ? Math.max(200, Math.ceil(maxX - minX + pad * 2)) : 480;
  const vbH = hasContent ? Math.max(140, Math.ceil(maxY - minY + pad * 2)) : 240;
  const maxWidthPx = 1400;
  const scale = vbW > maxWidthPx ? maxWidthPx / vbW : 1;
  return {
    vbX,
    vbY,
    vbW,
    vbH,
    outW: Math.max(1, Math.round(vbW * scale)),
    outH: Math.max(1, Math.round(vbH * scale)),
    scale,
  };
}

export interface SharedCanvasLiveAuth {
  readonly isSignedIn: boolean;
  readonly userId?: string | null | undefined;
  readonly displayName?: string | null | undefined;
  readonly sessionKey?: string | null | undefined;
  readonly getToken: () => Promise<string | null>;
}

export interface SharedCanvasViewerProps {
  readonly content: string;
  readonly title: string;
  readonly comments?: ElementComments | undefined;
  readonly shareId?: string | undefined;
  readonly shareToken?: string | undefined;
  readonly relayUrl?: string | undefined;
  readonly effectiveRole?: ShareEffectiveRole | undefined;
  readonly auth?: SharedCanvasLiveAuth | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly createWebSocket?:
    | ((url: string, protocols?: ReadonlyArray<string>) => CanvasRoomWebSocketLike)
    | undefined;
  readonly SurfaceComponent?: React.ComponentType<ExcalidrawCanvasSurfaceProps> | undefined;
  readonly onRequestReloadShare?: (() => void) | undefined;
}

function SharedCanvasSvgMount({
  svgMarkup,
  scrollTargetElementId,
}: {
  readonly svgMarkup: string;
  readonly scrollTargetElementId: string | null;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Safely renders deterministic SVG produced by renderCanvasToSvg without dangerouslySetInnerHTML.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const parsed = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
    const svgEl = parsed.documentElement;
    if (svgEl && svgEl.nodeName.toLowerCase() === "svg") {
      host.replaceChildren(document.importNode(svgEl, true));
    }
  }, [svgMarkup]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scrolls focused comment anchor's canvas element into view when selected from the Comments rail.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !scrollTargetElementId) return;
    const target = host.querySelector<SVGGElement>(
      `g[data-id="${CSS.escape(scrollTargetElementId)}"]`,
    );
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    }
  }, [scrollTargetElementId]);

  return <div ref={hostRef} className="pointer-events-none" />;
}

export default function SharedCanvasViewer({
  content,
  title,
  comments,
  shareId,
  shareToken,
  relayUrl,
  effectiveRole = "viewer",
  auth,
  fetchImpl = globalThis.fetch.bind(globalThis),
  createWebSocket,
  SurfaceComponent,
  onRequestReloadShare,
}: SharedCanvasViewerProps) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "light" ? "light" : "dark";
  const { copyToClipboard: copyCanvasJson } = useCopyToClipboard({
    target: {
      target: "shared-canvas-json",
      unavailableMessage: msg("Clipboard API is unavailable while copying canvas JSON."),
      failureMessage: msg("Failed to copy canvas JSON to the clipboard."),
    },
  });

  const [zoom, setZoom] = useState(1);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<"edit" | "propose">("edit");
  const [externalSyncKey, setExternalSyncKey] = useState(0);
  const [localActorId] = useState(() => `ext-${randomUUID().slice(0, 8)}`);
  const [rejectedEditNotice, setRejectedEditNotice] = useState<string | null>(null);

  const validated = validateCanvasDocument(content);
  const snapshotDoc = validated.ok ? validated.document : null;

  const [liveDocState, setLiveDocState] = useState<{
    readonly sourceContent: string;
    readonly doc: B3CanvasDocumentV1 | null;
  }>(() => ({ sourceContent: content, doc: snapshotDoc }));

  if (liveDocState.sourceContent !== content) {
    setLiveDocState({ sourceContent: content, doc: snapshotDoc });
    setExternalSyncKey((prev) => prev + 1);
  }

  const isEditorCapable = effectiveRole === "editor" || effectiveRole === "owner";
  const canAttemptLiveRoom = Boolean(
    snapshotDoc !== null && shareToken && relayUrl && auth?.isSignedIn,
  );
  const authSessionKey = auth?.isSignedIn
    ? (auth.sessionKey ?? auth.userId ?? "signed-in")
    : "anon";
  const resolvedActorId = auth?.userId?.trim() || localActorId;
  const resolvedControllerLabel =
    auth?.displayName?.trim() || (effectiveRole === "owner" ? gt`Owner` : undefined);
  const authorDisplayLabel =
    auth?.displayName?.trim() || (effectiveRole === "owner" ? gt`Owner` : gt`Collaborator`);
  const undoConflictNotice = gt`Undo could not be applied cleanly because another collaborator linked to that element. Resynced with the room.`;
  const editRejectedNotice = gt`That edit could not be applied and the canvas was resynced with the room.`;
  const liveSessionKey = canAttemptLiveRoom
    ? `${relayUrl ?? ""}:${shareId ?? ""}:${shareToken ?? ""}:${authSessionKey}:${effectiveRole}`
    : null;

  const [liveSyncEntry, setLiveSyncEntry] = useState<{
    readonly sessionKey: string;
    readonly state: CanvasLiveSyncMachineState;
  } | null>(null);
  const liveSyncState: CanvasLiveSyncMachineState =
    liveSessionKey !== null && liveSyncEntry !== null && liveSyncEntry.sessionKey === liveSessionKey
      ? liveSyncEntry.state
      : { kind: "snapshot_only", reason: "inactive" };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<CanvasLiveRoomController | null>(null);
  const liveSyncStateRef = useRef(liveSyncState);
  const activeDocRef = useRef<B3CanvasDocumentV1 | null>(liveDocState.doc ?? snapshotDoc);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps latest document and live sync state readable from callbacks and keyboard shortcuts.
  useEffect(() => {
    liveSyncStateRef.current = liveSyncState;
    activeDocRef.current = liveDocState.doc ?? snapshotDoc;
  }, [liveDocState.doc, liveSyncState, snapshotDoc]);

  const resolveRelayConnection = useStableCallback(
    async (): Promise<CanvasLiveConnectionDescriptor> => {
      if (!relayUrl || !shareToken || !auth?.isSignedIn) {
        return {
          ok: false,
          terminal: true,
          reason: "revoked",
          message: gt`Sign in to join the live canvas session.`,
          downgradedToReadOnly: true,
        };
      }
      const bearerToken = await auth.getToken().catch(() => null);
      const ticketRes = await fetchRelayCanvasRoomTicket({
        relayUrl,
        shareToken,
        bearerToken,
        fetchImpl,
      });
      if (!ticketRes.ok) {
        return {
          ok: false,
          terminal: ticketRes.terminal,
          reason: ticketRes.reason,
          message: ticketRes.message,
          downgradedToReadOnly: true,
        };
      }
      const canWrite = ticketRes.ticket.role === "editor" || ticketRes.ticket.role === "owner";
      return {
        ok: true,
        authority: "relay",
        url: ticketRes.ticket.wsUrl,
        protocols: buildRelayCanvasRoomSubprotocols(ticketRes.ticket.ticket),
        canWrite,
        role: ticketRes.ticket.role,
        localActorId: resolvedActorId,
      };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Connects signed-in shared canvas sessions to Relay CanvasRoomObject over subprotocol-authenticated WebSockets.
  useEffect(() => {
    if (liveSessionKey === null) {
      controllerRef.current?.stop("inactive");
      controllerRef.current = null;
      return;
    }

    const seedDoc = activeDocRef.current;
    if (seedDoc === null) return;

    const controller = createCanvasLiveRoomController({
      authority: "relay",
      initialDocument: seedDoc,
      localActorId: resolvedActorId,
      localLabel: resolvedControllerLabel,
      localColor: effectiveRole === "owner" ? "#3b82f6" : "#10b981",
      localTrustLevel: effectiveRole === "owner" ? "trusted_owner" : "untrusted_external",
      resolveConnection: resolveRelayConnection,
      createWebSocket,
      onStateChange: (next) => {
        // Non-editor viewer/commenter sessions silently stay on static snapshot if no live room is active.
        if (
          !isEditorCapable &&
          next.kind === "conflict_fallback" &&
          (next.reason === "room_closed" ||
            next.reason === "role_downgraded" ||
            next.reason === "revoked")
        ) {
          setLiveSyncEntry({
            sessionKey: liveSessionKey,
            state: { kind: "snapshot_only", reason: "read_only_fallback" },
          });
          return;
        }
        setLiveSyncEntry({ sessionKey: liveSessionKey, state: next });
      },
      onDocumentSync: (syncedDoc) => {
        setLiveDocState((prev) => {
          if (prev.doc && areB3CanvasDocumentsEqual(prev.doc, syncedDoc)) {
            return prev;
          }
          return { ...prev, doc: syncedDoc };
        });
        setExternalSyncKey((prev) => prev + 1);
      },
      onEditRejected: ({ code }) => {
        setRejectedEditNotice(
          code === "undo_conflict" || code === "redo_conflict"
            ? undoConflictNotice
            : editRejectedNotice,
        );
      },
    });
    controllerRef.current = controller;
    controller.start();

    return () => {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      controller.stop("inactive");
    };
  }, [
    createWebSocket,
    editRejectedNotice,
    effectiveRole,
    isEditorCapable,
    liveSessionKey,
    resolveRelayConnection,
    resolvedActorId,
    resolvedControllerLabel,
    undoConflictNotice,
  ]);

  const handleLiveUndo = useStableCallback((): boolean => {
    const controller = controllerRef.current;
    const current = liveSyncStateRef.current;
    const writable =
      (current.kind === "synced_live" && current.canWrite) ||
      current.kind === "reconnecting" ||
      (current.kind === "connecting" && current.hydrated);
    if (!controller || !writable) {
      return false;
    }
    return controller.undo();
  });

  const handleLiveRedo = useStableCallback((): boolean => {
    const controller = controllerRef.current;
    const current = liveSyncStateRef.current;
    const writable =
      (current.kind === "synced_live" && current.canWrite) ||
      current.kind === "reconnecting" ||
      (current.kind === "connecting" && current.hydrated);
    if (!controller || !writable) {
      return false;
    }
    return controller.redo();
  });

  const applyLocalEditorDoc = useStableCallback(
    (nextDoc: B3CanvasDocumentV1, syncToSurface: boolean, baseDoc?: B3CanvasDocumentV1) => {
      setRejectedEditNotice(null);
      const controller = controllerRef.current;
      const current = liveSyncStateRef.current;
      const writable =
        (current.kind === "synced_live" && current.canWrite) ||
        current.kind === "reconnecting" ||
        (current.kind === "connecting" && current.hydrated);
      let resolvedDoc = nextDoc;
      let needsResyncFromMerge = false;
      if (controller && writable) {
        const effectiveBase = baseDoc ?? activeDocRef.current ?? undefined;
        if (controller.applyLocalDocument(nextDoc, effectiveBase)) {
          resolvedDoc = controller.getDocument();
          needsResyncFromMerge = !areB3CanvasDocumentsEqual(resolvedDoc, nextDoc);
        }
      }
      setLiveDocState((prev) => ({ ...prev, doc: resolvedDoc }));
      if (syncToSurface || needsResyncFromMerge) {
        setExternalSyncKey((prev) => prev + 1);
      }
    },
  );

  const isLiveEditingActive =
    isEditorCapable &&
    (liveSyncState.kind === "connecting" ||
      liveSyncState.kind === "synced_live" ||
      liveSyncState.kind === "reconnecting");
  const isLiveSurfaceWritable =
    isEditorCapable &&
    ((liveSyncState.kind === "synced_live" && liveSyncState.canWrite) ||
      liveSyncState.kind === "reconnecting" ||
      (liveSyncState.kind === "connecting" && liveSyncState.hydrated));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Intercepts Cmd/Ctrl+Z and Cmd/Ctrl+Shift+Z on the shared editor container for per-actor Y.UndoManager isolation.
  useEffect(() => {
    if (!isLiveSurfaceWritable) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || (!event.metaKey && !event.ctrlKey)) return;
      if (isEditableKeyboardTarget(event.target)) return;
      const container = containerRef.current;
      if (!container) return;
      if (
        event.target instanceof Node &&
        event.target !== document.body &&
        event.target !== document.documentElement &&
        !container.contains(event.target)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        handleLiveUndo();
      } else if ((key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        handleLiveRedo();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleLiveRedo, handleLiveUndo, isLiveSurfaceWritable]);

  if (!validated.ok || snapshotDoc === null) {
    return (
      <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive-foreground">
        <T>
          Unable to render canvas artifact (<Var>{validated.ok ? "" : validated.message}</Var>).
        </T>
      </div>
    );
  }

  const doc =
    liveSyncState.kind === "conflict_fallback" && liveSyncState.frozenDoc !== null
      ? liveSyncState.frozenDoc
      : (liveDocState.doc ?? snapshotDoc);
  const livePeers = liveSyncState.kind === "synced_live" ? liveSyncState.peers : [];
  const commentMode = comments?.mode === "commenting";

  const handleQuickAddExternalSticky = () => {
    if (!isLiveSurfaceWritable) return;
    const { document: nextDoc, stickyId } = createQuickStickyInDocument(doc, {
      attachedToId: selectedElementId,
      // Decision 3A: external editors always create draft external stickies.
      authorKind: effectiveRole === "owner" ? "user" : "external",
      authorLabel: authorDisplayLabel,
    });
    applyLocalEditorDoc(nextDoc, true, doc);
    setSelectedElementId(stickyId);
  };

  if (isLiveEditingActive && !commentMode) {
    const CanvasSurface = SurfaceComponent ?? LazyExcalidrawCanvasSurface;
    return (
      <div
        ref={containerRef}
        role="region"
        aria-label={gt`Canvas editor for ${{ title }}`}
        className="flex min-h-0 flex-1 flex-col bg-background"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 px-3 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-0.5" role="group" aria-label={gt`Canvas mode`}>
              <Button
                size="xs"
                variant={editorMode === "edit" ? "secondary" : "ghost"}
                aria-pressed={editorMode === "edit"}
                disabled={!isLiveSurfaceWritable}
                onClick={() => setEditorMode("edit")}
              >
                <PencilIcon />
                <T>Edit</T>
              </Button>
              <Button
                size="xs"
                variant={editorMode === "propose" ? "secondary" : "ghost"}
                aria-pressed={editorMode === "propose"}
                disabled={!isLiveSurfaceWritable}
                onClick={() => setEditorMode("propose")}
              >
                <GitBranchIcon />
                <T>Propose</T>
              </Button>
            </div>

            <Button
              size="xs"
              variant="ghost"
              disabled={!isLiveSurfaceWritable}
              onClick={handleQuickAddExternalSticky}
            >
              <StickyNoteIcon />
              <T>Sticky</T>
            </Button>

            {isLiveSurfaceWritable ? (
              <div className="flex items-center gap-0.5" role="group" aria-label={gt`History`}>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Undo`}
                  data-testid="shared-canvas-live-undo-button"
                  onClick={() => handleLiveUndo()}
                >
                  <Undo2Icon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Redo`}
                  data-testid="shared-canvas-live-redo-button"
                  onClick={() => handleLiveRedo()}
                >
                  <Redo2Icon />
                </Button>
              </div>
            ) : null}

            {liveSyncState.kind === "connecting" ? (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Spinner size="sm" />
                <T>Syncing...</T>
              </span>
            ) : liveSyncState.kind === "reconnecting" ? (
              <Badge variant="warning" size="sm" data-testid="shared-canvas-reconnecting-badge">
                <WifiOffIcon className="size-3" />
                <T>Reconnecting...</T>
              </Badge>
            ) : null}

            <CanvasPresenceToolbarStrip peers={livePeers} />
          </div>

          {effectiveRole === "editor" ? (
            <span className="text-2xs text-muted-foreground">
              <T>
                External edits &amp; draft proposals require owner review before notifying agents.
              </T>
            </span>
          ) : null}
        </div>

        {rejectedEditNotice !== null ? (
          <div
            role="status"
            data-testid="canvas-edit-rejected-notice"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-warning/15 px-3 py-1.5 text-xs text-foreground"
          >
            <span>{rejectedEditNotice}</span>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Dismiss`}
              onClick={() => setRejectedEditNotice(null)}
            >
              <XIcon />
            </Button>
          </div>
        ) : null}

        <div className="relative flex min-h-0 flex-1 flex-col">
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner size="sm" />
                <T>Loading canvas editor...</T>
              </div>
            }
          >
            <CanvasSurface
              document={doc}
              externalSyncKey={externalSyncKey}
              theme={theme}
              mode={editorMode}
              readOnly={!isLiveSurfaceWritable}
              authorKind={effectiveRole === "owner" ? "user" : "external"}
              authorLabel={authorDisplayLabel}
              peers={livePeers}
              onDocumentChange={(nextDoc, baseDoc) => {
                applyLocalEditorDoc(nextDoc, false, baseDoc);
              }}
              onSelectElement={(elementId) => {
                setSelectedElementId(elementId);
                controllerRef.current?.publishPresence({ selectedElementId: elementId });
              }}
              onPointerMoveCanvas={
                liveSyncState.kind === "synced_live"
                  ? (cursor) => {
                      controllerRef.current?.publishPresence({ cursor });
                    }
                  : undefined
              }
              onUndoRequest={isLiveSurfaceWritable ? handleLiveUndo : undefined}
              onRedoRequest={isLiveSurfaceWritable ? handleLiveRedo : undefined}
            />
          </Suspense>
        </div>
      </div>
    );
  }

  const svgMarkup = renderCanvasToSvg(doc, { theme, maxWidthPx: 1400 });

  const focusedElementId = (() => {
    if (!comments?.focused) return null;
    const pin = comments.pins.find((p) => p.id === comments.focused);
    const parsed = parseCanvasAnchorSelector(pin?.selector);
    if (!parsed) return null;
    return parsed.kind === "element" ? parsed.elementId : parsed.carrierId;
  })();

  const scrollTargetElementId = (() => {
    if (!comments?.scrollTarget) return null;
    const pin = comments.pins.find((p) => p.id === comments.scrollTarget?.threadId);
    const parsed = parseCanvasAnchorSelector(pin?.selector);
    if (!parsed) return null;
    return parsed.kind === "element" ? parsed.elementId : parsed.carrierId;
  })();

  const metrics = computeCanvasSvgMetrics(doc);

  const pinsByElementId = new Map<
    string,
    Array<{ readonly id: string; readonly number: number | null }>
  >();
  for (const pin of comments?.pins ?? []) {
    const parsed = parseCanvasAnchorSelector(pin.selector);
    if (!parsed) continue;
    const elId = parsed.kind === "element" ? parsed.elementId : parsed.carrierId;
    if (!Object.hasOwn(doc.elements, elId)) continue;
    const list = pinsByElementId.get(elId) ?? [];
    list.push({ id: pin.id, number: pin.number });
    pinsByElementId.set(elId, list);
  }

  const interactiveElements = doc.zOrder
    .map((id) => doc.elements[id])
    .filter(
      (el): el is Exclude<B3CanvasElement, { readonly type: "edge" }> =>
        el !== undefined && el.type !== "edge",
    );

  const selectedElement =
    selectedElementId && Object.hasOwn(doc.elements, selectedElementId)
      ? doc.elements[selectedElementId]!
      : null;

  const isDowngradedToReadOnly = liveSyncState.kind === "conflict_fallback" && isEditorCapable;

  return (
    <div
      role="region"
      aria-label={gt`Canvas viewer for ${{ title }}`}
      className="flex min-h-0 flex-1 flex-col bg-background"
    >
      {isDowngradedToReadOnly ? (
        <div
          role="alert"
          data-testid="shared-canvas-downgraded-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-warning/15 px-3 py-2 text-xs text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangleIcon className="size-4 shrink-0 text-warning" />
            <span>
              <T>
                Live editing access ended: viewing read-only snapshot (
                <Var>{liveSyncState.message}</Var>).
              </T>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void copyCanvasJson(JSON.stringify(doc, null, 2));
              }}
            >
              <CopyIcon />
              <T>Copy JSON</T>
            </Button>
            {onRequestReloadShare ? (
              <Button size="xs" variant="default" onClick={onRequestReloadShare}>
                <RefreshCwIcon />
                <T>Reload</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {commentMode ? (
            <span className="text-primary">
              <T>Click any card, frame, or sticky note to attach a comment.</T>
            </span>
          ) : selectedElement ? (
            <span className="truncate text-muted-foreground">
              {describeCanvasElementQuote(selectedElement)}
            </span>
          ) : null}
          <CanvasPresenceToolbarStrip peers={livePeers} />
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom out`}
            onClick={() => setZoom((prev) => Math.max(0.4, Math.round((prev - 0.15) * 100) / 100))}
          >
            <ZoomOutIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Reset zoom`}
            onClick={() => setZoom(1)}
          >
            <MaximizeIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom in`}
            onClick={() => setZoom((prev) => Math.min(2.5, Math.round((prev + 0.15) * 100) / 100))}
          >
            <ZoomInIcon />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div
          className="relative inline-block origin-top-left"
          style={{
            width: `${metrics.outW}px`,
            height: `${metrics.outH}px`,
            transform: `scale(${zoom})`,
          }}
        >
          <SharedCanvasSvgMount
            svgMarkup={svgMarkup}
            scrollTargetElementId={scrollTargetElementId}
          />

          <CanvasPresenceViewportOverlay
            peers={livePeers}
            document={doc}
            viewport={{
              scrollX: -metrics.vbX,
              scrollY: -metrics.vbY,
              zoom: metrics.scale,
            }}
          />

          {/* Interactive hit targets + comment pins aligned to SVG viewBox coordinates */}
          {interactiveElements.map((el) => {
            const left = (el.x - metrics.vbX) * metrics.scale;
            const top = (el.y - metrics.vbY) * metrics.scale;
            const width = Math.max(16, el.w * metrics.scale);
            const height = Math.max(16, el.h * metrics.scale);
            const elementPinList = pinsByElementId.get(el.id) ?? [];
            const isHighlighted = selectedElementId === el.id || focusedElementId === el.id;
            const quote = describeCanvasElementQuote(el);

            return (
              <div
                key={el.id}
                style={{
                  left: `${left}px`,
                  top: `${top}px`,
                  width: `${width}px`,
                  height: `${height}px`,
                }}
                className="pointer-events-none absolute"
              >
                <button
                  type="button"
                  data-shared-canvas-element={el.id}
                  aria-label={
                    commentMode
                      ? gt`Comment on ${{ label: quote }}`
                      : gt`Select ${{ label: quote }}`
                  }
                  onClick={() => {
                    setSelectedElementId(el.id);
                    if (commentMode && comments) {
                      comments.onPick(`canvas:el:${el.id}`, quote);
                    }
                  }}
                  className={`pointer-events-auto h-full w-full cursor-pointer rounded-md border transition-colors ${
                    isHighlighted
                      ? "border-primary bg-primary/10"
                      : commentMode
                        ? "border-transparent hover:border-primary/80 hover:bg-primary/10"
                        : "border-transparent hover:border-border/60"
                  }`}
                />
                {elementPinList.length > 0 ? (
                  <div className="pointer-events-auto absolute -top-2 -right-2 flex items-center gap-0.5">
                    {elementPinList.map((pin) => (
                      <button
                        key={pin.id}
                        type="button"
                        data-shared-canvas-pin={pin.id}
                        aria-label={gt`Open comment thread on ${{ label: quote }}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          comments?.onSelect(pin.id);
                        }}
                        className="flex size-5 cursor-pointer items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground shadow-sm"
                      >
                        {pin.number ?? "✓"}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
