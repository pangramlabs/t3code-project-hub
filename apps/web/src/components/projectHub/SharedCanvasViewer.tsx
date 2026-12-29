import type { B3CanvasDocumentV1, B3CanvasElement } from "@t3tools/contracts/projectHubCanvas";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import { T, useGT, Var } from "gt-react";
import { MaximizeIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useTheme } from "../../hooks/useTheme";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import type { ElementComments } from "./artifactElementComments";
import { parseCanvasAnchorSelector } from "./canvasExcalidrawAdapter";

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

export interface SharedCanvasViewerProps {
  readonly content: string;
  readonly title: string;
  readonly comments?: ElementComments | undefined;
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

export default function SharedCanvasViewer({ content, title, comments }: SharedCanvasViewerProps) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "light" ? "light" : "dark";
  const [zoom, setZoom] = useState(1);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);

  const validated = validateCanvasDocument(content);
  if (!validated.ok) {
    return (
      <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive-foreground">
        <T>
          Unable to render canvas artifact (<Var>{validated.message}</Var>).
        </T>
      </div>
    );
  }

  const doc = validated.document;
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
  const commentMode = comments?.mode === "commenting";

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

  return (
    <div
      role="region"
      aria-label={gt`Canvas viewer for ${{ title }}`}
      className="flex min-h-0 flex-1 flex-col bg-background"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 px-3 py-1.5 text-xs">
        <div className="flex items-center gap-2">
          <Badge variant="outline" size="sm">
            <T>Read-only canvas</T>
          </Badge>
          {commentMode ? (
            <span className="text-primary">
              <T>Click any card, frame, or sticky note to attach a comment.</T>
            </span>
          ) : selectedElement ? (
            <span className="truncate text-muted-foreground">
              {describeCanvasElementQuote(selectedElement)}
            </span>
          ) : null}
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
