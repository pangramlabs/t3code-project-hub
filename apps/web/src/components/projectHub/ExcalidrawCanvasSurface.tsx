import "@excalidraw/excalidraw/index.css";

import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import { useEffect, useRef } from "react";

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

const EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";

function ensureExcalidrawAssetPath(): void {
  if (typeof window === "undefined") return;
  const win = window as unknown as { EXCALIDRAW_ASSET_PATH?: string };
  if (!win.EXCALIDRAW_ASSET_PATH) {
    win.EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_PATH;
  }
}

export interface ExcalidrawCanvasSurfaceProps {
  readonly document: B3CanvasDocumentV1;
  readonly externalSyncKey: number;
  readonly theme: CanvasThemeMode;
  readonly mode: "edit" | "propose";
  readonly readOnly: boolean;
  readonly focusElementRequest?: { readonly elementId: string; readonly nonce: number } | null;
  readonly onDocumentChange: (nextDoc: B3CanvasDocumentV1) => void;
  readonly onSelectElement: (elementId: string | null) => void;
}

export default function ExcalidrawCanvasSurface({
  document,
  externalSyncKey,
  theme,
  mode,
  readOnly,
  focusElementRequest = null,
  onDocumentChange,
  onSelectElement,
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

  const fitCanvasToViewport = useStableCallback((api: ExcalidrawImperativeAPI | null) => {
    if (!api) return;
    const elements = api.getSceneElements();
    if (elements.length === 0) return;
    api.scrollToContent(elements, {
      fitToViewport: true,
      viewportZoomFactor: 0.82,
      animate: false,
    });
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

  const initialElements = b3DocumentToExcalidrawElements(document, { theme });
  const backgroundColor = theme === "dark" ? "#0b0d12" : "#f8fafc";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes external scene mutations (Inspector edits, Auto-Layout, Quick Sticky, version switch, theme) into Excalidraw's imperative scene store without looping on local pointer edits.
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    if (appliedSyncRef.current.key === externalSyncKey && appliedSyncRef.current.theme === theme) {
      return;
    }
    appliedSyncRef.current = { key: externalSyncKey, theme };
    latestDocRef.current = document;
    const nextElements = b3DocumentToExcalidrawElements(document, { theme });
    api.updateScene({
      elements: nextElements as never,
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
        appState: {
          selectedElementIds: { [target.id]: true },
        },
      });
    }
  }, [focusElementRequest]);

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
        },
      );
      if (requiresSurfaceResync && apiRef.current) {
        latestDocRef.current = nextDoc;
        const syncedElements = b3DocumentToExcalidrawElements(nextDoc, { theme });
        apiRef.current.updateScene({
          elements: syncedElements as never,
        });
      }
      if (!areB3CanvasDocumentsEqual(prevDoc, nextDoc)) {
        latestDocRef.current = nextDoc;
        onDocumentChange(nextDoc);
      }
    },
  );

  return (
    <div
      ref={containerRef}
      className="relative h-full min-h-0 w-full flex-1"
      onPointerDown={() => {
        userViewportEditedRef.current = true;
      }}
      onWheel={() => {
        userViewportEditedRef.current = true;
      }}
    >
      <Excalidraw
        excalidrawAPI={(api) => {
          apiRef.current = api;
          requestAnimationFrame(() => {
            if (!userViewportEditedRef.current) {
              fitCanvasToViewport(api);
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
        onChange={(elements, appState) =>
          handleChange(elements as ReadonlyArray<ExcalidrawElementLike>, appState)
        }
      />
    </div>
  );
}
