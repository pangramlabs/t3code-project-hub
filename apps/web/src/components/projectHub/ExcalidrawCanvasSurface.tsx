import "@excalidraw/excalidraw/index.css";

import { CaptureUpdateAction, Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { B3CanvasAuthorKind, B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import type {
  CanvasPresenceActor,
  CanvasPresenceCursor,
} from "@t3tools/contracts/projectHubCanvasLive";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import {
  areB3CanvasDocumentsEqual,
  b3DocumentToExcalidrawElements,
  EXCALIDRAW_FONT_FAMILY,
  excalidrawElementsToB3DocumentWithMeta,
  getSelectedB3ElementId,
  type CanvasThemeMode,
  type ExcalidrawElementLike,
} from "./canvasExcalidrawAdapter";
import {
  CanvasPresenceViewportOverlay,
  type CanvasPresenceViewportTransform,
} from "./CanvasPresenceOverlay";

const EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";

function ensureExcalidrawAssetPath(): void {
  if (typeof window === "undefined") return;
  const win = window as unknown as { EXCALIDRAW_ASSET_PATH?: string };
  if (!win.EXCALIDRAW_ASSET_PATH) {
    win.EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_PATH;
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

export interface ExcalidrawCanvasSurfaceProps {
  readonly document: B3CanvasDocumentV1;
  readonly externalSyncKey: number;
  readonly theme: CanvasThemeMode;
  readonly mode: "edit" | "propose";
  readonly readOnly: boolean;
  readonly authorKind?: B3CanvasAuthorKind | undefined;
  readonly authorLabel?: string | undefined;
  readonly peers?: ReadonlyArray<CanvasPresenceActor> | undefined;
  readonly focusElementRequest?: { readonly elementId: string; readonly nonce: number } | null;
  readonly onDocumentChange: (nextDoc: B3CanvasDocumentV1, baseDoc: B3CanvasDocumentV1) => void;
  readonly onSelectElement: (elementId: string | null) => void;
  readonly onPointerMoveCanvas?: ((cursor: CanvasPresenceCursor | null) => void) | undefined;
  readonly onUndoRequest?: (() => boolean) | undefined;
  readonly onRedoRequest?: (() => boolean) | undefined;
}

export default function ExcalidrawCanvasSurface({
  document,
  externalSyncKey,
  theme,
  mode,
  readOnly,
  authorKind,
  authorLabel,
  peers = [],
  focusElementRequest = null,
  onDocumentChange,
  onSelectElement,
  onPointerMoveCanvas,
  onUndoRequest,
  onRedoRequest,
}: ExcalidrawCanvasSurfaceProps) {
  ensureExcalidrawAssetPath();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const latestDocRef = useRef<B3CanvasDocumentV1>(document);
  const modeRef = useRef<"edit" | "propose">(mode);
  const lastSelectedIdRef = useRef<string | null>(null);
  const userViewportEditedRef = useRef(false);
  const lastFittedSizeRef = useRef<{ readonly width: number; readonly height: number } | null>(
    null,
  );
  const appliedSyncRef = useRef<{ readonly key: number; readonly theme: CanvasThemeMode }>({
    key: externalSyncKey,
    theme,
  });
  const [viewport, setViewport] = useState<CanvasPresenceViewportTransform>({
    scrollX: 0,
    scrollY: 0,
    zoom: 1,
  });

  const syncViewportFromApi = useStableCallback((api: ExcalidrawImperativeAPI | null) => {
    if (!api) return;
    const appState = api.getAppState();
    const scrollX = typeof appState.scrollX === "number" ? appState.scrollX : 0;
    const scrollY = typeof appState.scrollY === "number" ? appState.scrollY : 0;
    const zoom = typeof appState.zoom?.value === "number" ? appState.zoom.value : 1;
    setViewport((prev) =>
      prev.scrollX === scrollX && prev.scrollY === scrollY && prev.zoom === zoom
        ? prev
        : { scrollX, scrollY, zoom },
    );
  });

  const fitCanvasToViewport = useStableCallback((api: ExcalidrawImperativeAPI | null) => {
    if (!api) return;
    const elements = api.getSceneElements();
    if (elements.length === 0) return;
    api.scrollToContent(elements, {
      fitToViewport: true,
      viewportZoomFactor: 0.82,
      animate: false,
    });
    syncViewportFromApi(api);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fits the canvas into the visible viewport on mount and on large layout transitions (e.g., expanding from the inline split pane to fullscreen) until the user manually pans or zooms.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let rafId = 0;
    const stopObserving = observeResize(container, (entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width < 80 || rect.height < 80) return;
      if (userViewportEditedRef.current) return;
      const prev = lastFittedSizeRef.current;
      if (
        prev !== null &&
        Math.abs(prev.width - rect.width) < 80 &&
        Math.abs(prev.height - rect.height) < 80
      ) {
        return;
      }
      lastFittedSizeRef.current = { width: rect.width, height: rect.height };
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        fitCanvasToViewport(apiRef.current);
      });
    });
    return () => {
      cancelAnimationFrame(rafId);
      stopObserving();
    };
  }, [fitCanvasToViewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps latest canonical document and mode readable from Excalidraw's imperative onChange callback.
  useEffect(() => {
    latestDocRef.current = document;
    modeRef.current = mode;
  }, [document, mode]);

  // Intercept Cmd/Ctrl+Z and Cmd/Ctrl+Shift+Z / Ctrl+Y in capture phase when per-actor Y.UndoManager is active so undo never reverts peer or agent CRDT ops.
  const handleUndoKey = useStableCallback((event: KeyboardEvent) => {
    if (readOnly || (!onUndoRequest && !onRedoRequest)) return;
    if (event.defaultPrevented || event.altKey) return;
    if (!event.metaKey && !event.ctrlKey) return;
    if (isEditableKeyboardTarget(event.target)) return;
    const key = event.key.toLowerCase();
    if (key === "z" && !event.shiftKey && onUndoRequest) {
      event.preventDefault();
      event.stopPropagation();
      onUndoRequest();
    } else if (
      ((key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey)) &&
      onRedoRequest
    ) {
      event.preventDefault();
      event.stopPropagation();
      onRedoRequest();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Attaches capture-phase undo/redo listener on the canvas container before Excalidraw's global scene history consumes Cmd/Ctrl+Z.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || readOnly || (!onUndoRequest && !onRedoRequest)) return;
    container.addEventListener("keydown", handleUndoKey, true);
    return () => container.removeEventListener("keydown", handleUndoKey, true);
  }, [handleUndoKey, onRedoRequest, onUndoRequest, readOnly]);

  // Excalidraw implements theme="dark" via CSS `filter: invert(93%) hue-rotate(180deg)` on its
  // canvas, so scene elements and viewBackgroundColor must stay in Excalidraw's light-space palette.
  const sceneTheme: CanvasThemeMode = "light";
  const initialElements = b3DocumentToExcalidrawElements(document, { theme: sceneTheme });
  const backgroundColor = theme === "dark" ? "#ffffff" : "#f8fafc";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes external scene mutations (Inspector edits, Auto-Layout, Quick Sticky, live Yjs peer/agent updates, version switch, theme) into Excalidraw's imperative scene store without looping on local pointer edits.
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    if (appliedSyncRef.current.key === externalSyncKey && appliedSyncRef.current.theme === theme) {
      return;
    }
    appliedSyncRef.current = { key: externalSyncKey, theme };
    latestDocRef.current = document;
    const nextElements = b3DocumentToExcalidrawElements(document, { theme: sceneTheme });
    api.updateScene({
      elements: nextElements as never,
      captureUpdate: CaptureUpdateAction.NEVER,
      appState: {
        viewBackgroundColor: backgroundColor,
        currentItemRoughness: document.styleDefaults.roughness,
        currentItemFontFamily: EXCALIDRAW_FONT_FAMILY[document.styleDefaults.fontFamily],
      },
    });
  }, [externalSyncKey, theme, backgroundColor, document]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Imperatively pans Excalidraw's viewport when the user selects an element from the Inspector or Comments rail.
  useEffect(() => {
    if (!focusElementRequest || !apiRef.current) return;
    const api = apiRef.current;
    const sceneElements = api.getSceneElements();
    const target = sceneElements.find(
      (el) => el.id === focusElementRequest.elementId && !el.isDeleted,
    );
    if (target) {
      api.scrollToContent(target, { fitToContent: false, animate: true });
      api.updateScene({
        captureUpdate: CaptureUpdateAction.NEVER,
        appState: {
          selectedElementIds: { [target.id]: true },
        },
      });
      syncViewportFromApi(api);
    }
  }, [focusElementRequest, syncViewportFromApi]);

  const handleChange = useStableCallback(
    (
      elements: ReadonlyArray<ExcalidrawElementLike>,
      appState: { readonly selectedElementIds?: Readonly<Record<string, boolean>> },
    ) => {
      const selectedId = appState.selectedElementIds
        ? getSelectedB3ElementId(elements, appState.selectedElementIds)
        : null;
      if (selectedId !== lastSelectedIdRef.current) {
        lastSelectedIdRef.current = selectedId;
        onSelectElement(selectedId);
      }

      if (readOnly) return;

      const prevDoc = latestDocRef.current;
      const { document: nextDoc, requiresSurfaceResync } = excalidrawElementsToB3DocumentWithMeta(
        elements,
        prevDoc,
        {
          mode: modeRef.current,
          authorKind,
          authorLabel,
        },
      );
      if (requiresSurfaceResync && apiRef.current) {
        latestDocRef.current = nextDoc;
        const syncedElements = b3DocumentToExcalidrawElements(nextDoc, { theme: sceneTheme });
        apiRef.current.updateScene({
          elements: syncedElements as never,
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      }
      if (!areB3CanvasDocumentsEqual(prevDoc, nextDoc)) {
        latestDocRef.current = nextDoc;
        onDocumentChange(nextDoc, prevDoc);
      }
    },
  );

  const hideBuiltInUndoRedo = !readOnly && Boolean(onUndoRequest || onRedoRequest);

  return (
    <div
      ref={containerRef}
      className={
        hideBuiltInUndoRedo
          ? "relative h-full min-h-0 w-full flex-1 [&_.excalidraw_.undo-redo-buttons]:hidden! [&_.excalidraw_[data-testid='button-undo']]:hidden! [&_.excalidraw_[data-testid='button-redo']]:hidden!"
          : "relative h-full min-h-0 w-full flex-1"
      }
      onPointerDown={() => {
        userViewportEditedRef.current = true;
      }}
      onWheel={() => {
        userViewportEditedRef.current = true;
      }}
      onPointerLeave={() => {
        onPointerMoveCanvas?.(null);
      }}
    >
      <Excalidraw
        excalidrawAPI={(api) => {
          apiRef.current = api;
          requestAnimationFrame(() => {
            if (!userViewportEditedRef.current) {
              fitCanvasToViewport(api);
            } else {
              syncViewportFromApi(api);
            }
          });
        }}
        theme={theme}
        viewModeEnabled={readOnly}
        initialData={{
          elements: initialElements as never,
          appState: {
            viewBackgroundColor: backgroundColor,
            currentItemRoughness: document.styleDefaults.roughness,
            currentItemFontFamily: EXCALIDRAW_FONT_FAMILY[document.styleDefaults.fontFamily],
            currentItemStrokeWidth: 1.5,
            currentItemFillStyle: "solid",
          },
          scrollToContent: true,
        }}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            saveAsImage: true,
            export: false,
            toggleTheme: false,
            clearCanvas: false,
            changeViewBackgroundColor: false,
          },
        }}
        {...(onPointerMoveCanvas
          ? {
              onPointerUpdate: (payload: {
                readonly pointer: { readonly x: number; readonly y: number };
              }) => {
                const { x, y } = payload.pointer;
                if (Number.isFinite(x) && Number.isFinite(y)) {
                  onPointerMoveCanvas({ x: Math.round(x), y: Math.round(y) });
                }
              },
            }
          : {})}
        onScrollChange={(scrollX, scrollY, zoom) => {
          const nextZoom = zoom.value;
          setViewport((prev) =>
            prev.scrollX === scrollX && prev.scrollY === scrollY && prev.zoom === nextZoom
              ? prev
              : { scrollX, scrollY, zoom: nextZoom },
          );
        }}
        onChange={(elements, appState) =>
          handleChange(elements as ReadonlyArray<ExcalidrawElementLike>, appState)
        }
      />
      <CanvasPresenceViewportOverlay peers={peers} document={document} viewport={viewport} />
    </div>
  );
}
