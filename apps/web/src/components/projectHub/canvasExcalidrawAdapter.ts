import {
  CANVAS_SCHEMA_VERSION,
  MAX_CANVAS_COORDINATE,
  MAX_CANVAS_DIMENSION,
  MAX_FREEHAND_POINTS,
  type B3CanvasAnnotationElement,
  type B3CanvasAuthorKind,
  type B3CanvasCodeRef,
  type B3CanvasDocumentV1,
  type B3CanvasEdgeElement,
  type B3CanvasEdgeLineStyle,
  type B3CanvasElement,
  type B3CanvasFieldValue,
  type B3CanvasFontFamily,
  type B3CanvasFrameElement,
  type B3CanvasNodeElement,
  type B3CanvasNodeShape,
  type B3CanvasNodeStatus,
  type B3CanvasPoint,
  type B3CanvasProposalMeta,
  type B3CanvasStickyColor,
  type B3CanvasStickyElement,
  type B3CanvasStickyStatus,
} from "@t3tools/contracts/projectHubCanvas";

import { randomUUID } from "../../lib/utils";

export const EXCALIDRAW_FONT_FAMILY = {
  sans: 2, // Helvetica / crisp system sans
  mono: 3, // Cascadia
  hand: 5, // Excalifont
} as const satisfies Record<B3CanvasFontFamily, number>;

export interface ExcalidrawBoundElementLike {
  readonly id: string;
  readonly type: "arrow" | "text";
}

export interface ExcalidrawPointBindingLike {
  readonly elementId: string;
  readonly focus: number;
  readonly gap: number;
  readonly fixedPoint?: readonly [number, number] | null | undefined;
}

export interface ExcalidrawElementLike {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly angle: number;
  readonly strokeColor: string;
  readonly backgroundColor: string;
  readonly fillStyle: "hachure" | "cross-hatch" | "solid" | "zigzag";
  readonly strokeWidth: number;
  readonly strokeStyle: "solid" | "dashed" | "dotted";
  readonly roundness: null | { readonly type: number; readonly value?: number };
  readonly roughness: number;
  readonly opacity: number;
  readonly seed: number;
  readonly version: number;
  readonly versionNonce: number;
  readonly index: string | null;
  readonly isDeleted: boolean;
  readonly groupIds: ReadonlyArray<string>;
  readonly frameId: string | null;
  readonly boundElements: ReadonlyArray<ExcalidrawBoundElementLike> | null;
  readonly updated: number;
  readonly link: string | null;
  readonly locked: boolean;
  readonly customData?: Readonly<Record<string, unknown>> | undefined;
  readonly name?: string | null | undefined;
  readonly text?: string | undefined;
  readonly originalText?: string | undefined;
  readonly fontSize?: number | undefined;
  readonly fontFamily?: number | undefined;
  readonly textAlign?: "left" | "center" | "right" | undefined;
  readonly verticalAlign?: "top" | "middle" | "bottom" | undefined;
  readonly containerId?: string | null | undefined;
  readonly autoResize?: boolean | undefined;
  readonly lineHeight?: number | undefined;
  readonly points?: ReadonlyArray<readonly [number, number]> | undefined;
  readonly startBinding?: ExcalidrawPointBindingLike | null | undefined;
  readonly endBinding?: ExcalidrawPointBindingLike | null | undefined;
  readonly startArrowhead?: string | null | undefined;
  readonly endArrowhead?: string | null | undefined;
  readonly pressures?: ReadonlyArray<number> | undefined;
  readonly simulatePressure?: boolean | undefined;
}

export type CanvasThemeMode = "dark" | "light";

export interface B3CustomDataPayload {
  readonly id: string;
  readonly type: B3CanvasElement["type"];
  readonly shape?: B3CanvasNodeShape | undefined;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly status?: B3CanvasNodeStatus | B3CanvasStickyStatus | undefined;
  readonly fields?: Readonly<Record<string, B3CanvasFieldValue>> | undefined;
  readonly codeRef?: B3CanvasCodeRef | undefined;
  readonly color?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly attachedToId?: string | null | undefined;
  readonly linkedAnchorId?: string | null | undefined;
  readonly authorLabel?: string | undefined;
  readonly authorKind?: B3CanvasAuthorKind | undefined;
  readonly fromId?: string | undefined;
  readonly toId?: string | undefined;
  readonly label?: string | undefined;
  readonly lineStyle?: B3CanvasEdgeLineStyle | undefined;
  readonly directed?: boolean | undefined;
  readonly proposal?: B3CanvasProposalMeta | undefined;
  readonly subtype?: B3CanvasAnnotationElement["subtype"] | undefined;
  readonly strokeWidth?: number | undefined;
}

interface Palette {
  readonly frameStroke: string;
  readonly cardFill: string;
  readonly cardStroke: string;
  readonly textPrimary: string;
  readonly edgeStroke: string;
}

const DARK_PALETTE: Palette = {
  frameStroke: "#3b4760",
  cardFill: "#171c28",
  cardStroke: "#475569",
  textPrimary: "#f8fafc",
  edgeStroke: "#94a3b8",
};

const LIGHT_PALETTE: Palette = {
  frameStroke: "#94a3b8",
  cardFill: "#ffffff",
  cardStroke: "#94a3b8",
  textPrimary: "#0f172a",
  edgeStroke: "#475569",
};

const STICKY_COLORS_DARK: Readonly<
  Record<
    B3CanvasStickyColor,
    { readonly fill: string; readonly stroke: string; readonly text: string }
  >
> = {
  yellow: { fill: "#3b3214", stroke: "#eab308", text: "#fef08a" },
  amber: { fill: "#3d2712", stroke: "#f59e0b", text: "#fde68a" },
  blue: { fill: "#162942", stroke: "#3b82f6", text: "#bfdbfe" },
  green: { fill: "#133324", stroke: "#10b981", text: "#a7f3d0" },
  pink: { fill: "#3d182d", stroke: "#ec4899", text: "#fbcfe8" },
  violet: { fill: "#2a1b47", stroke: "#8b5cf6", text: "#ddd6fe" },
};

const STICKY_COLORS_LIGHT: Readonly<
  Record<
    B3CanvasStickyColor,
    { readonly fill: string; readonly stroke: string; readonly text: string }
  >
> = {
  yellow: { fill: "#fef9c3", stroke: "#ca8a04", text: "#422006" },
  amber: { fill: "#ffedd5", stroke: "#d97706", text: "#451a03" },
  blue: { fill: "#dbeafe", stroke: "#2563eb", text: "#1e3a8a" },
  green: { fill: "#d1fae5", stroke: "#059669", text: "#064e3b" },
  pink: { fill: "#fce7f3", stroke: "#db2777", text: "#831843" },
  violet: { fill: "#ede9fe", stroke: "#7c3aed", text: "#4c1d95" },
};

const STICKY_COLOR_SET: ReadonlySet<string> = new Set<B3CanvasStickyColor>([
  "yellow",
  "amber",
  "blue",
  "green",
  "pink",
  "violet",
]);

const BOUND_TEXT_SUFFIX = "__b3text";
const DELETE_PREFIX = "[DELETE] ";
const PROPOSED_PREFIX = "[PROPOSED] ";
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function deterministicSeed(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 2_000_000_000 || 1;
}

function clampCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(-MAX_CANVAS_COORDINATE, Math.min(MAX_CANVAS_COORDINATE, value)));
}

function clampDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.min(MAX_CANVAS_DIMENSION, Math.round(value)));
}

function isActiveProposal(proposal: B3CanvasProposalMeta | undefined): boolean {
  return proposal !== undefined && (proposal.state === "draft" || proposal.state === "submitted");
}

function isHiddenInactiveProposalElement(el: B3CanvasElement): boolean {
  if (el.type !== "node" && el.type !== "edge") return false;
  if (el.proposal === undefined) return false;
  return (
    (el.proposal.state === "rejected" || el.proposal.state === "accepted") &&
    el.proposal.action === "add"
  );
}

function clipNodeDisplayBody(body: string): string {
  const trimmed = body.trim();
  return trimmed.length > 84 ? `${trimmed.slice(0, 83)}…` : trimmed;
}

function getEffectiveNodeFields(
  node: B3CanvasNodeElement,
): Readonly<Record<string, B3CanvasFieldValue>> {
  const activeProposal = isActiveProposal(node.proposal) ? node.proposal : undefined;
  const proposedPatch = activeProposal?.proposedPatch;
  const effectiveFields: Record<string, B3CanvasFieldValue> = { ...node.fields };
  if (activeProposal?.action === "modify" && proposedPatch?.fields !== undefined) {
    for (const [k, v] of Object.entries(proposedPatch.fields)) {
      if (v === null) {
        delete effectiveFields[k];
      } else {
        effectiveFields[k] = v;
      }
    }
  }
  return effectiveFields;
}

function buildNodeDisplayText(node: B3CanvasNodeElement): string {
  const activeProposal = isActiveProposal(node.proposal) ? node.proposal : undefined;
  const proposedPatch = activeProposal?.proposedPatch;
  const effectiveTitle =
    activeProposal?.action === "modify" && proposedPatch?.title !== undefined
      ? proposedPatch.title
      : node.title;
  const titlePrefix =
    activeProposal?.action === "delete"
      ? DELETE_PREFIX
      : activeProposal?.action === "modify" && proposedPatch !== undefined
        ? PROPOSED_PREFIX
        : "";
  const lines: Array<string> = [`${titlePrefix}${effectiveTitle || "Untitled"}`];
  const effectiveStatus =
    activeProposal?.action === "modify" && proposedPatch?.status !== undefined
      ? (proposedPatch.status ?? undefined)
      : node.status;
  if (effectiveStatus) {
    lines.push(`[${effectiveStatus}]`);
  }
  const effectiveBody =
    activeProposal?.action === "modify" && proposedPatch?.body !== undefined
      ? (proposedPatch.body ?? undefined)
      : node.body;
  if (effectiveBody && effectiveBody.trim().length > 0) {
    lines.push(clipNodeDisplayBody(effectiveBody));
  }
  const entries = Object.entries(getEffectiveNodeFields(node)).slice(0, 3);
  for (const [k, v] of entries) {
    lines.push(`${k}: ${String(v)}`);
  }
  return lines.join("\n");
}

function extractEditedNodeText(
  boundText: string | undefined,
  previousNode: B3CanvasNodeElement | undefined,
  customData: B3CustomDataPayload | null,
  mode: "edit" | "propose",
): { readonly title: string; readonly body: string | undefined } {
  const fallbackBody = previousNode?.body ?? customData?.body;
  if (boundText === undefined) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical fallback title stored in b3.canvas.v1 document JSON.
    return { title: previousNode?.title ?? customData?.title ?? "Untitled", body: fallbackBody };
  }
  const activeProposal =
    previousNode !== undefined && isActiveProposal(previousNode.proposal)
      ? previousNode.proposal
      : undefined;
  const displayedTitle =
    activeProposal?.action === "modify" && activeProposal.proposedPatch?.title !== undefined
      ? activeProposal.proposedPatch.title
      : previousNode?.title;
  if (previousNode !== undefined && boundText === buildNodeDisplayText(previousNode)) {
    return {
      title:
        mode === "propose" && displayedTitle !== undefined ? displayedTitle : previousNode.title,
      body: previousNode.body,
    };
  }
  const rawLines = boundText.split(/\r?\n/);
  const firstLine = rawLines[0] ?? "";
  const cleaned = firstLine.startsWith(DELETE_PREFIX)
    ? firstLine.slice(DELETE_PREFIX.length)
    : firstLine.startsWith(PROPOSED_PREFIX)
      ? firstLine.slice(PROPOSED_PREFIX.length)
      : firstLine;
  const trimmedTitle = cleaned.trim();
  const title =
    mode === "edit" &&
    previousNode !== undefined &&
    displayedTitle !== undefined &&
    trimmedTitle === displayedTitle.trim()
      ? previousNode.title
      : trimmedTitle;

  const rest = rawLines.slice(1);
  const expectedStatus =
    previousNode !== undefined
      ? activeProposal?.action === "modify" && activeProposal.proposedPatch?.status !== undefined
        ? (activeProposal.proposedPatch.status ?? undefined)
        : previousNode.status
      : customData?.status !== undefined &&
          customData.status !== "draft" &&
          customData.status !== "sent_to_agent" &&
          customData.status !== "resolved"
        ? customData.status
        : undefined;
  if (expectedStatus !== undefined && rest.length > 0 && /^\[[^\n]*\]$/u.test(rest[0]!.trim())) {
    rest.shift();
  }

  const expectedFieldEntries = Object.entries(
    previousNode !== undefined ? getEffectiveNodeFields(previousNode) : (customData?.fields ?? {}),
  ).slice(0, 3);
  const expectedFieldKeys = new Set(expectedFieldEntries.map(([k]) => k));
  while (rest.length > 0) {
    const lastTrimmed = rest[rest.length - 1]!.trim();
    const colonIdx = lastTrimmed.indexOf(":");
    if (colonIdx <= 0) break;
    const candidateKey = lastTrimmed.slice(0, colonIdx).trim();
    if (!expectedFieldKeys.has(candidateKey)) break;
    rest.pop();
  }

  const candidateBody = rest.join("\n").trim();
  const prevDisplayedBody =
    previousNode !== undefined
      ? activeProposal?.action === "modify" && activeProposal.proposedPatch?.body !== undefined
        ? (activeProposal.proposedPatch.body ?? undefined)
        : previousNode.body
      : customData?.body;

  const isPrevBodyClipped = prevDisplayedBody !== undefined && prevDisplayedBody.trim().length > 84;
  const body: string | undefined = isPrevBodyClipped
    ? fallbackBody
    : candidateBody.length > 0
      ? candidateBody
      : undefined;

  return { title, body };
}

function anchorPoint(
  from: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  to: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number } {
  const fcX = from.x + from.w / 2;
  const fcY = from.y + from.h / 2;
  const tcX = to.x + to.w / 2;
  const tcY = to.y + to.h / 2;
  const dx = tcX - fcX;
  const dy = tcY - fcY;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const x1 = dx >= 0 ? from.x + from.w : from.x;
    const x2 = dx >= 0 ? to.x : to.x + to.w;
    return { x1, y1: fcY, x2, y2: tcY };
  }
  const y1 = dy >= 0 ? from.y + from.h : from.y;
  const y2 = dy >= 0 ? to.y : to.y + to.h;
  return { x1: fcX, y1, x2: tcX, y2 };
}

function readB3CustomData(el: ExcalidrawElementLike): B3CustomDataPayload | null {
  const b3 = el.customData?.b3;
  if (!b3 || typeof b3 !== "object") return null;
  const candidate = b3 as Partial<B3CustomDataPayload>;
  if (typeof candidate.id !== "string" || typeof candidate.type !== "string") return null;
  return candidate as B3CustomDataPayload;
}

function baseExcalidrawElement(params: {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly strokeColor: string;
  readonly backgroundColor: string;
  readonly strokeStyle: "solid" | "dashed" | "dotted";
  readonly roughness: number;
  readonly opacity: number;
  readonly roundness: null | { readonly type: number };
  readonly frameId: string | null;
  readonly boundElements: ReadonlyArray<ExcalidrawBoundElementLike> | null;
  readonly customData?: Readonly<Record<string, unknown>> | undefined;
}): ExcalidrawElementLike {
  const seed = deterministicSeed(params.id);
  return {
    id: params.id,
    type: params.type,
    x: params.x,
    y: params.y,
    width: params.width,
    height: params.height,
    angle: 0,
    strokeColor: params.strokeColor,
    backgroundColor: params.backgroundColor,
    fillStyle: "solid",
    strokeWidth: 1.5,
    strokeStyle: params.strokeStyle,
    roundness: params.roundness,
    roughness: params.roughness,
    opacity: params.opacity,
    seed,
    version: 1,
    versionNonce: seed,
    index: null,
    isDeleted: false,
    groupIds: [],
    frameId: params.frameId,
    boundElements: params.boundElements,
    updated: 1,
    link: null,
    locked: false,
    ...(params.customData ? { customData: params.customData } : {}),
  };
}

function makeBoundTextElement(params: {
  readonly containerId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly text: string;
  readonly strokeColor: string;
  readonly fontSize: number;
  readonly fontFamily: number;
  readonly frameId: string | null;
  readonly opacity: number;
}): ExcalidrawElementLike {
  const id = `${params.containerId}${BOUND_TEXT_SUFFIX}`;
  return {
    ...baseExcalidrawElement({
      id,
      type: "text",
      x: params.x + 8,
      y: params.y + 8,
      width: Math.max(20, params.width - 16),
      height: Math.max(20, params.height - 16),
      strokeColor: params.strokeColor,
      backgroundColor: "transparent",
      strokeStyle: "solid",
      roughness: 0,
      opacity: params.opacity,
      roundness: null,
      frameId: params.frameId,
      boundElements: null,
    }),
    text: params.text,
    originalText: params.text,
    fontSize: params.fontSize,
    fontFamily: params.fontFamily,
    textAlign: "left",
    verticalAlign: "middle",
    containerId: params.containerId,
    autoResize: true,
    lineHeight: 1.25,
  };
}

export function b3DocumentToExcalidrawElements(
  doc: B3CanvasDocumentV1,
  opts?: { readonly theme?: CanvasThemeMode | undefined },
): ReadonlyArray<ExcalidrawElementLike> {
  const theme = opts?.theme ?? "dark";
  const palette = theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  const stickyPalette = theme === "dark" ? STICKY_COLORS_DARK : STICKY_COLORS_LIGHT;
  const roughness = doc.styleDefaults.roughness;
  const fontFamily = EXCALIDRAW_FONT_FAMILY[doc.styleDefaults.fontFamily];

  const orderedElements: Array<B3CanvasElement> = [];
  for (const id of doc.zOrder) {
    const el = doc.elements[id];
    if (el && !isHiddenInactiveProposalElement(el)) {
      orderedElements.push(el);
    }
  }

  // Collect bound arrow references per node/sticky/frame so Excalidraw keeps arrows attached on drag.
  const boundArrowsByTarget = new Map<string, Array<ExcalidrawBoundElementLike>>();
  for (const el of orderedElements) {
    if (el.type !== "edge") continue;
    const fromList = boundArrowsByTarget.get(el.fromId) ?? [];
    fromList.push({ id: el.id, type: "arrow" });
    boundArrowsByTarget.set(el.fromId, fromList);
    const toList = boundArrowsByTarget.get(el.toId) ?? [];
    toList.push({ id: el.id, type: "arrow" });
    boundArrowsByTarget.set(el.toId, toList);
  }

  const out: Array<ExcalidrawElementLike> = [];

  for (const el of orderedElements) {
    const arrows = boundArrowsByTarget.get(el.id) ?? [];

    if (el.type === "frame") {
      const payload: B3CustomDataPayload = {
        id: el.id,
        type: "frame",
        color: el.color,
        tags: el.tags,
      };
      out.push({
        ...baseExcalidrawElement({
          id: el.id,
          type: "frame",
          x: el.x,
          y: el.y,
          width: el.w,
          height: el.h,
          strokeColor: el.color ?? palette.frameStroke,
          backgroundColor: "transparent",
          strokeStyle: "solid",
          roughness: 0,
          opacity: 100,
          roundness: null,
          frameId: null,
          boundElements: arrows.length > 0 ? arrows : null,
          customData: { b3: payload },
        }),
        name: el.title,
      });
      continue;
    }

    if (el.type === "node") {
      const activeProposal = isActiveProposal(el.proposal) ? el.proposal : undefined;
      const isProposedDelete = activeProposal?.action === "delete";
      const exType =
        el.shape === "diamond" ? "diamond" : el.shape === "ellipse" ? "ellipse" : "rectangle";
      const roundness = el.shape === "rect" ? null : { type: 3 };
      const strokeColor = isProposedDelete
        ? "#ef4444"
        : activeProposal
          ? "#38bdf8"
          : (el.color ?? palette.cardStroke);
      const strokeStyle: "solid" | "dashed" = activeProposal ? "dashed" : "solid";
      const opacity = isProposedDelete ? 55 : activeProposal ? 90 : 100;
      const textId = `${el.id}${BOUND_TEXT_SUFFIX}`;
      const boundElements: Array<ExcalidrawBoundElementLike> = [
        { id: textId, type: "text" },
        ...arrows,
      ];
      const payload: B3CustomDataPayload = {
        id: el.id,
        type: "node",
        shape: el.shape,
        title: el.title,
        body: el.body,
        status: el.status,
        fields: el.fields,
        codeRef: el.codeRef,
        color: el.color,
        proposal: el.proposal,
      };

      out.push(
        baseExcalidrawElement({
          id: el.id,
          type: exType,
          x: el.x,
          y: el.y,
          width: el.w,
          height: el.h,
          strokeColor,
          backgroundColor: palette.cardFill,
          strokeStyle,
          roughness,
          opacity,
          roundness,
          frameId: el.frameId ?? null,
          boundElements,
          customData: { b3: payload },
        }),
      );
      out.push(
        makeBoundTextElement({
          containerId: el.id,
          x: el.x,
          y: el.y,
          width: el.w,
          height: el.h,
          text: buildNodeDisplayText(el),
          strokeColor: isProposedDelete ? "#ef4444" : palette.textPrimary,
          fontSize: 14,
          fontFamily,
          frameId: el.frameId ?? null,
          opacity,
        }),
      );
      continue;
    }

    if (el.type === "sticky") {
      const colors = stickyPalette[el.color];
      const textId = `${el.id}${BOUND_TEXT_SUFFIX}`;
      const boundElements: Array<ExcalidrawBoundElementLike> = [
        { id: textId, type: "text" },
        ...arrows,
      ];
      const payload: B3CustomDataPayload = {
        id: el.id,
        type: "sticky",
        color: el.color,
        attachedToId: el.attachedToId ?? null,
        linkedAnchorId: el.linkedAnchorId ?? null,
        status: el.status,
        authorLabel: el.authorLabel,
        authorKind: el.authorKind,
      };

      out.push(
        baseExcalidrawElement({
          id: el.id,
          type: "rectangle",
          x: el.x,
          y: el.y,
          width: el.w,
          height: el.h,
          strokeColor: colors.stroke,
          backgroundColor: colors.fill,
          strokeStyle: el.status === "sent_to_agent" ? "dashed" : "solid",
          roughness: 0,
          opacity: el.status === "resolved" ? 65 : 100,
          roundness: { type: 3 },
          frameId: el.frameId ?? null,
          boundElements,
          customData: { b3: payload },
        }),
      );
      out.push(
        makeBoundTextElement({
          containerId: el.id,
          x: el.x,
          y: el.y,
          width: el.w,
          height: el.h,
          text: el.text,
          strokeColor: colors.text,
          fontSize: 13,
          fontFamily,
          frameId: el.frameId ?? null,
          opacity: el.status === "resolved" ? 65 : 100,
        }),
      );
      continue;
    }

    if (el.type === "edge") {
      const from = doc.elements[el.fromId];
      const to = doc.elements[el.toId];
      if (!from || !to || from.type === "edge" || to.type === "edge") continue;
      const anchor = anchorPoint(from, to);
      const absPoints: Array<readonly [number, number]> = [
        [anchor.x1, anchor.y1],
        ...(el.waypoints ?? []),
        [anchor.x2, anchor.y2],
      ];
      const originX = absPoints[0]![0];
      const originY = absPoints[0]![1];
      const relPoints = absPoints.map(([px, py]) => [px - originX, py - originY] as const);
      let minX = 0;
      let maxX = 0;
      let minY = 0;
      let maxY = 0;
      for (const [rx, ry] of relPoints) {
        if (rx < minX) minX = rx;
        if (rx > maxX) maxX = rx;
        if (ry < minY) minY = ry;
        if (ry > maxY) maxY = ry;
      }

      const activeProposal = isActiveProposal(el.proposal) ? el.proposal : undefined;
      const isProposedDelete = activeProposal?.action === "delete";
      const strokeColor = isProposedDelete
        ? "#ef4444"
        : activeProposal
          ? "#38bdf8"
          : palette.edgeStroke;
      const strokeStyle: "solid" | "dashed" | "dotted" = activeProposal ? "dashed" : el.lineStyle;
      const opacity = isProposedDelete ? 50 : activeProposal ? 90 : 100;
      const textId = el.label ? `${el.id}${BOUND_TEXT_SUFFIX}` : null;
      const payload: B3CustomDataPayload = {
        id: el.id,
        type: "edge",
        fromId: el.fromId,
        toId: el.toId,
        label: el.label,
        lineStyle: el.lineStyle,
        directed: el.directed,
        proposal: el.proposal,
      };

      out.push({
        ...baseExcalidrawElement({
          id: el.id,
          type: el.directed ? "arrow" : "line",
          x: originX,
          y: originY,
          width: Math.max(1, maxX - minX),
          height: Math.max(1, maxY - minY),
          strokeColor,
          backgroundColor: "transparent",
          strokeStyle,
          roughness,
          opacity,
          roundness: { type: 2 },
          frameId: null,
          boundElements: textId ? [{ id: textId, type: "text" }] : null,
          customData: { b3: payload },
        }),
        points: relPoints,
        startBinding: { elementId: el.fromId, focus: 0, gap: 4 },
        endBinding: { elementId: el.toId, focus: 0, gap: 4 },
        startArrowhead: null,
        endArrowhead: el.directed ? "arrow" : null,
      });

      if (textId && el.label) {
        out.push(
          makeBoundTextElement({
            containerId: el.id,
            x: originX + (minX + maxX) / 2 - 60,
            y: originY + (minY + maxY) / 2 - 14,
            width: 120,
            height: 28,
            text: el.label,
            strokeColor: palette.textPrimary,
            fontSize: 12,
            fontFamily,
            frameId: null,
            opacity,
          }),
        );
      }
      continue;
    }

    if (el.type === "annotation") {
      const payload: B3CustomDataPayload = {
        id: el.id,
        type: "annotation",
        subtype: el.subtype,
        color: el.color,
        strokeWidth: el.strokeWidth,
      };
      if (el.subtype === "text") {
        out.push({
          ...baseExcalidrawElement({
            id: el.id,
            type: "text",
            x: el.x,
            y: el.y,
            width: el.w,
            height: el.h,
            strokeColor: el.color ?? palette.textPrimary,
            backgroundColor: "transparent",
            strokeStyle: "solid",
            roughness: 0,
            opacity: 100,
            roundness: null,
            frameId: el.frameId ?? null,
            boundElements: arrows.length > 0 ? arrows : null,
            customData: { b3: payload },
          }),
          text: el.text ?? "",
          originalText: el.text ?? "",
          fontSize: 16,
          fontFamily,
          textAlign: "left",
          verticalAlign: "top",
          containerId: null,
          autoResize: true,
          lineHeight: 1.25,
        });
      } else if (el.subtype === "freehand") {
        out.push({
          ...baseExcalidrawElement({
            id: el.id,
            type: "freedraw",
            x: el.x,
            y: el.y,
            width: el.w,
            height: el.h,
            strokeColor: el.color ?? palette.textPrimary,
            backgroundColor: "transparent",
            strokeStyle: "solid",
            roughness: 0,
            opacity: 100,
            roundness: null,
            frameId: el.frameId ?? null,
            boundElements: null,
            customData: { b3: payload },
          }),
          points: el.points ?? [
            [0, 0],
            [el.w, el.h],
          ],
          pressures: [],
          simulatePressure: true,
        });
      } else {
        out.push(
          baseExcalidrawElement({
            id: el.id,
            type: "rectangle",
            x: el.x,
            y: el.y,
            width: el.w,
            height: el.h,
            strokeColor: el.color ?? palette.cardStroke,
            backgroundColor: "transparent",
            strokeStyle: "solid",
            roughness,
            opacity: 100,
            roundness: { type: 3 },
            frameId: el.frameId ?? null,
            boundElements: arrows.length > 0 ? arrows : null,
            customData: { b3: payload },
          }),
        );
      }
    }
  }

  return out;
}

export interface ExcalidrawToB3Options {
  readonly mode?: "edit" | "propose" | undefined;
  readonly authorLabel?: string | undefined;
  readonly authorKind?: B3CanvasAuthorKind | undefined;
  readonly nowIso?: string | undefined;
  readonly nextProposalId?: (() => string) | undefined;
}

export interface ExcalidrawToB3Result {
  readonly document: B3CanvasDocumentV1;
  readonly requiresSurfaceResync: boolean;
}

function defaultProposalId(): string {
  return `prop-${randomUUID()}`;
}

function isCanonicalProtectedElement(
  el: B3CanvasElement | undefined,
): el is B3CanvasNodeElement | B3CanvasEdgeElement {
  if (el === undefined) return false;
  if (el.type !== "node" && el.type !== "edge") return false;
  return el.proposal?.action !== "add";
}

function sanitizeProposalForCanvasSync(params: {
  readonly candidate: B3CanvasProposalMeta | undefined;
  readonly previousElement: B3CanvasElement | undefined;
  readonly seenProposalIds: Set<string>;
  readonly prevExternalProposalIds: ReadonlySet<string>;
  readonly nextProposalId: () => string;
  readonly nowIso: string;
}): B3CanvasProposalMeta | undefined {
  const {
    candidate,
    previousElement,
    seenProposalIds,
    prevExternalProposalIds,
    nextProposalId,
    nowIso,
  } = params;
  if (candidate === undefined) return undefined;

  const prevCarrier =
    previousElement !== undefined &&
    (previousElement.type === "node" || previousElement.type === "edge")
      ? previousElement
      : undefined;
  const prevSameProposal =
    prevCarrier?.proposal?.proposalId === candidate.proposalId ? prevCarrier.proposal : undefined;
  const isExternalOrigin =
    candidate.authorKind === "external" ||
    prevCarrier?.proposal?.authorKind === "external" ||
    prevExternalProposalIds.has(candidate.proposalId);

  // Duplicate/pasted proposalId (e.g. copy/paste in Excalidraw): never launder external proposals into user proposals.
  if (
    seenProposalIds.has(candidate.proposalId) ||
    (prevCarrier === undefined && isExternalOrigin)
  ) {
    if (isExternalOrigin) {
      return undefined;
    }
    const freshId = nextProposalId();
    seenProposalIds.add(freshId);
    return {
      ...candidate,
      proposalId: freshId,
      state: "draft",
      linkedAnchorId: null,
      authorKind: "user",
      createdAt: nowIso,
    };
  }

  seenProposalIds.add(candidate.proposalId);

  // Never allow client-side Excalidraw sync to forge server-owned submission state or launder external provenance.
  const preservedState =
    candidate.state === "submitted" && prevSameProposal?.state !== "submitted"
      ? "draft"
      : candidate.state;
  const preservedLinkedAnchorId =
    prevSameProposal !== undefined ? prevSameProposal.linkedAnchorId : undefined;
  const preservedAuthorKind = isExternalOrigin ? "external" : candidate.authorKind;

  const { linkedAnchorId: _ignoredAnchor, ...candidateWithoutAnchor } = candidate;
  return {
    ...candidateWithoutAnchor,
    state: preservedState,
    ...(preservedLinkedAnchorId !== undefined ? { linkedAnchorId: preservedLinkedAnchorId } : {}),
    authorKind: preservedAuthorKind,
  };
}

function shapeFromExcalidraw(
  el: ExcalidrawElementLike,
  fallback?: B3CanvasNodeShape,
): B3CanvasNodeShape {
  if (el.type === "diamond") return "diamond";
  if (el.type === "ellipse") return "ellipse";
  if (fallback === "card" || fallback === "rounded" || fallback === "rect") return fallback;
  return el.roundness === null ? "rect" : "rounded";
}

function stickyColorFromString(raw: string | undefined): B3CanvasStickyColor {
  if (raw && STICKY_COLOR_SET.has(raw)) return raw as B3CanvasStickyColor;
  return "yellow";
}

export function excalidrawElementsToB3DocumentWithMeta(
  excalidrawElements: ReadonlyArray<ExcalidrawElementLike>,
  previousDoc: B3CanvasDocumentV1,
  opts?: ExcalidrawToB3Options,
): ExcalidrawToB3Result {
  const mode = opts?.mode ?? "edit";
  const authorLabel = opts?.authorLabel?.trim() || "You";
  const defaultAuthorKind: B3CanvasAuthorKind = opts?.authorKind ?? "user";
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const nextProposalId = opts?.nextProposalId ?? defaultProposalId;

  const live = excalidrawElements.filter((el) => !el.isDeleted && el.type !== "selection");

  const prevExternalProposalIds = new Set<string>();
  for (const prevEl of Object.values(previousDoc.elements)) {
    if (
      (prevEl.type === "node" || prevEl.type === "edge") &&
      prevEl.proposal?.authorKind === "external"
    ) {
      prevExternalProposalIds.add(prevEl.proposal.proposalId);
    }
  }

  // Prefer Excalidraw's unwrapped originalText over visually wrapped text so resizing never truncates titles or stickies.
  const boundTextByContainer = new Map<string, string>();
  for (const el of live) {
    if (el.type === "text" && el.containerId) {
      boundTextByContainer.set(el.containerId, el.originalText ?? el.text ?? "");
    }
  }

  const nextElements: Record<string, B3CanvasElement> = {};
  const sceneOrder: Array<string> = [];
  const seenIds = new Set<string>();
  const seenProposalIds = new Set<string>();
  let requiresSurfaceResync = false;
  const pendingEdges: Array<{
    readonly raw: ExcalidrawElementLike;
    readonly b3: B3CustomDataPayload | null;
    readonly prev: B3CanvasElement | undefined;
  }> = [];

  for (const el of live) {
    // Skip bound text elements — they belong to their container.
    if (el.type === "text" && el.containerId) continue;

    const b3 = readB3CustomData(el);
    const id = el.id.trim();
    if (!id || FORBIDDEN_KEYS.has(id) || seenIds.has(id)) continue;

    const prev = Object.hasOwn(previousDoc.elements, id) ? previousDoc.elements[id] : undefined;

    if (el.type === "arrow" || el.type === "line") {
      pendingEdges.push({ raw: el, b3, prev });
      continue;
    }

    seenIds.add(id);

    if (el.type === "frame" || el.type === "magicframe") {
      const prevFrame = prev?.type === "frame" ? prev : undefined;
      const frame: B3CanvasFrameElement = {
        id,
        type: "frame",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical fallback frame title stored in b3.canvas.v1 document JSON.
        title: (el.name ?? prevFrame?.title ?? "Frame").trim() || "Frame",
        x: clampCoordinate(el.x),
        y: clampCoordinate(el.y),
        w: clampDimension(el.width, prevFrame?.w ?? 360),
        h: clampDimension(el.height, prevFrame?.h ?? 260),
        ...((b3?.color ?? prevFrame?.color) ? { color: b3?.color ?? prevFrame?.color } : {}),
        ...(prevFrame?.tags
          ? { tags: [...prevFrame.tags] }
          : b3?.tags
            ? { tags: [...b3.tags] }
            : {}),
      };
      nextElements[id] = frame;
      sceneOrder.push(id);
      continue;
    }

    if (b3?.type === "sticky" || prev?.type === "sticky") {
      const prevSticky = prev?.type === "sticky" ? prev : undefined;
      const text = boundTextByContainer.get(id) ?? prevSticky?.text ?? "";
      const candidateStatus: B3CanvasStickyStatus =
        prevSticky?.status ??
        (b3?.status === "draft" || b3?.status === "resolved" ? b3.status : "draft");
      const sticky: B3CanvasStickyElement = {
        id,
        type: "sticky",
        text,
        color: stickyColorFromString(b3?.color ?? prevSticky?.color),
        ...(prevSticky?.attachedToId !== undefined
          ? { attachedToId: prevSticky.attachedToId }
          : b3?.attachedToId !== undefined
            ? { attachedToId: b3.attachedToId }
            : {}),
        ...((el.frameId ?? null) !== null
          ? { frameId: el.frameId! }
          : prevSticky?.frameId === null
            ? { frameId: null }
            : {}),
        ...(prevSticky?.linkedAnchorId !== undefined
          ? { linkedAnchorId: prevSticky.linkedAnchorId }
          : {}),
        status: candidateStatus,
        authorLabel: prevSticky?.authorLabel ?? b3?.authorLabel ?? authorLabel,
        authorKind:
          defaultAuthorKind === "external" ||
          prevSticky?.authorKind === "external" ||
          b3?.authorKind === "external"
            ? "external"
            : (prevSticky?.authorKind ?? b3?.authorKind ?? defaultAuthorKind),
        x: clampCoordinate(el.x),
        y: clampCoordinate(el.y),
        w: clampDimension(el.width, prevSticky?.w ?? 180),
        h: clampDimension(el.height, prevSticky?.h ?? 120),
      };
      nextElements[id] = sticky;
      sceneOrder.push(id);
      continue;
    }

    if (el.type === "text" || el.type === "freedraw" || b3?.type === "annotation") {
      const prevAnn = prev?.type === "annotation" ? prev : undefined;
      const subtype: B3CanvasAnnotationElement["subtype"] =
        el.type === "text"
          ? "text"
          : el.type === "freedraw"
            ? "freehand"
            : (b3?.subtype ?? prevAnn?.subtype ?? "shape");
      const points: ReadonlyArray<B3CanvasPoint> | undefined =
        subtype === "freehand" && el.points && el.points.length > 0
          ? el.points
              .slice(0, MAX_FREEHAND_POINTS)
              .map(([px, py]) => [clampCoordinate(px), clampCoordinate(py)] as const)
          : prevAnn?.points;
      const color =
        prevAnn !== undefined && prevAnn.color === undefined && b3?.color === undefined
          ? undefined
          : (b3?.color ?? prevAnn?.color ?? el.strokeColor);
      const strokeWidth =
        prevAnn !== undefined && prevAnn.strokeWidth === undefined && el.strokeWidth === 1.5
          ? undefined
          : (prevAnn?.strokeWidth ??
            (Number.isFinite(el.strokeWidth) && el.strokeWidth > 0
              ? Math.min(100, el.strokeWidth)
              : undefined));
      const ann: B3CanvasAnnotationElement = {
        id,
        type: "annotation",
        subtype,
        ...((el.frameId ?? null) !== null
          ? { frameId: el.frameId! }
          : prevAnn?.frameId === null
            ? { frameId: null }
            : {}),
        x: clampCoordinate(el.x),
        y: clampCoordinate(el.y),
        w: clampDimension(el.width, prevAnn?.w ?? 120),
        h: clampDimension(el.height, prevAnn?.h ?? 36),
        ...(subtype === "text"
          ? { text: el.originalText ?? el.text ?? prevAnn?.text ?? "" }
          : prevAnn?.text !== undefined
            ? { text: prevAnn.text }
            : {}),
        ...(points ? { points } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(strokeWidth !== undefined ? { strokeWidth } : {}),
      };
      nextElements[id] = ann;
      sceneOrder.push(id);
      continue;
    }

    // Default rectangle/diamond/ellipse → B3CanvasNodeElement
    const prevNode = prev?.type === "node" ? prev : undefined;
    const isBrandNew = prevNode === undefined;
    const boundText = boundTextByContainer.get(id);
    const { title: editedTitle, body: editedBody } = extractEditedNodeText(
      boundText,
      prevNode,
      b3,
      mode,
    );

    // P1-4: In Propose Mode, canonical nodes stay intact; geometry moves/resizes revert and text edits become proposedPatch.
    if (mode === "propose" && isCanonicalProtectedElement(prevNode)) {
      const nextX = clampCoordinate(el.x);
      const nextY = clampCoordinate(el.y);
      const nextW = clampDimension(el.width, prevNode.w);
      const nextH = clampDimension(el.height, prevNode.h);
      const nextFrameId = el.frameId ?? null;
      const prevFrameId = prevNode.frameId ?? null;
      const geometryOrFrameChanged =
        nextX !== prevNode.x ||
        nextY !== prevNode.y ||
        nextW !== prevNode.w ||
        nextH !== prevNode.h ||
        nextFrameId !== prevFrameId;

      const activePrevProposal = isActiveProposal(prevNode.proposal)
        ? prevNode.proposal
        : undefined;
      const draftPrevProposal =
        activePrevProposal?.state === "draft" ? activePrevProposal : undefined;
      const currentEffectiveTitle =
        activePrevProposal?.action === "modify" &&
        activePrevProposal.proposedPatch?.title !== undefined
          ? activePrevProposal.proposedPatch.title
          : prevNode.title;
      const titleEdited =
        boundText !== undefined && editedTitle.length > 0 && editedTitle !== currentEffectiveTitle;

      let nextProposal = prevNode.proposal;
      if (titleEdited) {
        nextProposal = {
          proposalId: draftPrevProposal?.proposalId ?? nextProposalId(),
          state: "draft",
          action: "modify",
          targetElementId: prevNode.id,
          rationale: draftPrevProposal?.rationale ?? "",
          proposedPatch: {
            ...draftPrevProposal?.proposedPatch,
            title: editedTitle,
          },
          ...(draftPrevProposal?.linkedAnchorId !== undefined
            ? { linkedAnchorId: draftPrevProposal.linkedAnchorId }
            : {}),
          authorLabel: draftPrevProposal?.authorLabel ?? authorLabel,
          authorKind:
            defaultAuthorKind === "external" || prevNode.proposal?.authorKind === "external"
              ? "external"
              : defaultAuthorKind,
          createdAt: draftPrevProposal?.createdAt ?? nowIso,
        };
      }

      const sanitizedProposal = sanitizeProposalForCanvasSync({
        candidate: nextProposal,
        previousElement: prevNode,
        seenProposalIds,
        prevExternalProposalIds,
        nextProposalId,
        nowIso,
      });

      if (geometryOrFrameChanged || titleEdited) {
        requiresSurfaceResync = true;
      }

      nextElements[id] = {
        ...prevNode,
        ...(sanitizedProposal !== undefined ? { proposal: sanitizedProposal } : {}),
      };
      sceneOrder.push(id);
      continue;
    }

    const rawProposal: B3CanvasProposalMeta | undefined =
      prevNode?.proposal ??
      b3?.proposal ??
      (isBrandNew && mode === "propose"
        ? {
            proposalId: nextProposalId(),
            state: "draft",
            action: "add",
            targetElementId: null,
            authorLabel,
            authorKind: defaultAuthorKind,
            createdAt: nowIso,
          }
        : undefined);
    const proposal = sanitizeProposalForCanvasSync({
      candidate: rawProposal,
      previousElement: prevNode,
      seenProposalIds,
      prevExternalProposalIds,
      nextProposalId,
      nowIso,
    });
    const rawFields = prevNode?.fields ?? b3?.fields;
    const normalizedFields =
      rawFields !== undefined && Object.keys(rawFields).length > 0 ? { ...rawFields } : undefined;
    const node: B3CanvasNodeElement = {
      id,
      type: "node",
      shape: shapeFromExcalidraw(el, prevNode?.shape ?? b3?.shape),
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical fallback node title stored in b3.canvas.v1 document JSON.
      title: editedTitle || prevNode?.title || "Untitled",
      ...(editedBody !== undefined ? { body: editedBody } : {}),
      ...(prevNode?.status !== undefined
        ? { status: prevNode.status }
        : b3?.status !== undefined &&
            b3.status !== "draft" &&
            b3.status !== "sent_to_agent" &&
            b3.status !== "resolved"
          ? { status: b3.status }
          : {}),
      ...(normalizedFields !== undefined ? { fields: normalizedFields } : {}),
      ...(prevNode?.codeRef !== undefined
        ? { codeRef: { ...prevNode.codeRef } }
        : b3?.codeRef !== undefined
          ? { codeRef: { ...b3.codeRef } }
          : {}),
      ...((el.frameId ?? null) !== null
        ? { frameId: el.frameId! }
        : prevNode?.frameId === null
          ? { frameId: null }
          : {}),
      x: clampCoordinate(el.x),
      y: clampCoordinate(el.y),
      w: clampDimension(el.width, prevNode?.w ?? 220),
      h: clampDimension(el.height, prevNode?.h ?? 110),
      ...(prevNode?.color !== undefined
        ? { color: prevNode.color }
        : b3?.color !== undefined
          ? { color: b3.color }
          : {}),
      ...(proposal !== undefined ? { proposal } : {}),
    };
    nextElements[id] = node;
    sceneOrder.push(id);
  }

  // P1-4: In Propose Mode, deleting a canonical node preserves it on the board with a draft delete proposal.
  if (mode === "propose") {
    for (const prevId of previousDoc.zOrder) {
      if (seenIds.has(prevId)) continue;
      const prevEl = previousDoc.elements[prevId];
      if (prevEl?.type !== "node" || !isCanonicalProtectedElement(prevEl)) continue;
      seenIds.add(prevId);
      const deleteProposal: B3CanvasProposalMeta =
        prevEl.proposal !== undefined && isActiveProposal(prevEl.proposal)
          ? prevEl.proposal
          : {
              proposalId: nextProposalId(),
              state: "draft",
              action: "delete",
              targetElementId: prevEl.id,
              rationale: "",
              authorLabel,
              authorKind: defaultAuthorKind,
              createdAt: nowIso,
            };
      const sanitized = sanitizeProposalForCanvasSync({
        candidate: deleteProposal,
        previousElement: prevEl,
        seenProposalIds,
        prevExternalProposalIds,
        nextProposalId,
        nowIso,
      });
      nextElements[prevId] = {
        ...prevEl,
        ...(sanitized !== undefined ? { proposal: sanitized } : {}),
      };
      sceneOrder.push(prevId);
      requiresSurfaceResync = true;
    }
  }

  // Process edges after non-edge elements so endpoint validity is known.
  for (const { raw: el, b3, prev } of pendingEdges) {
    const id = el.id.trim();
    if (!id || FORBIDDEN_KEYS.has(id) || seenIds.has(id)) continue;
    const prevEdge = prev?.type === "edge" ? prev : undefined;
    const fromId = el.startBinding?.elementId ?? prevEdge?.fromId ?? b3?.fromId;
    const toId = el.endBinding?.elementId ?? prevEdge?.toId ?? b3?.toId;
    const fromEl = fromId ? nextElements[fromId] : undefined;
    const toEl = toId ? nextElements[toId] : undefined;

    if (!fromId || !toId || !fromEl || !toEl || fromEl.type === "edge" || toEl.type === "edge") {
      // Unbound arrow/line becomes a freehand annotation so schema validation never fails.
      const pts: Array<B3CanvasPoint> = (
        el.points ?? [
          [0, 0],
          [el.width || 60, el.height || 20],
        ]
      )
        .slice(0, MAX_FREEHAND_POINTS)
        .map(([px, py]) => [clampCoordinate(px), clampCoordinate(py)] as const);
      seenIds.add(id);
      nextElements[id] = {
        id,
        type: "annotation",
        subtype: "freehand",
        frameId: el.frameId ?? null,
        x: clampCoordinate(el.x),
        y: clampCoordinate(el.y),
        w: clampDimension(el.width, 60),
        h: clampDimension(el.height, 20),
        points: pts,
        color: el.strokeColor,
        strokeWidth: el.strokeWidth > 0 ? el.strokeWidth : 1.5,
      };
      sceneOrder.push(id);
      continue;
    }

    seenIds.add(id);
    const boundLabel = boundTextByContainer.get(id);

    // P1-4: In Propose Mode, canonical edges stay intact; rewires/label edits become draft proposals.
    if (mode === "propose" && isCanonicalProtectedElement(prevEdge)) {
      const activePrevProposal = isActiveProposal(prevEdge.proposal)
        ? prevEdge.proposal
        : undefined;
      const draftPrevProposal =
        activePrevProposal?.state === "draft" ? activePrevProposal : undefined;
      const endpointsChanged = fromId !== prevEdge.fromId || toId !== prevEdge.toId;
      const trimmedLabel = boundLabel?.trim();
      const labelChanged = boundLabel !== undefined && trimmedLabel !== (prevEdge.label ?? "");
      let nextProposal = prevEdge.proposal;
      if (endpointsChanged || labelChanged) {
        nextProposal = {
          proposalId: draftPrevProposal?.proposalId ?? nextProposalId(),
          state: "draft",
          action: endpointsChanged ? "rewire" : "modify",
          targetElementId: prevEdge.id,
          rationale: draftPrevProposal?.rationale ?? "",
          proposedPatch: {
            ...draftPrevProposal?.proposedPatch,
            ...(endpointsChanged ? { fromId, toId } : {}),
            ...(labelChanged ? { label: trimmedLabel || null } : {}),
          },
          ...(draftPrevProposal?.linkedAnchorId !== undefined
            ? { linkedAnchorId: draftPrevProposal.linkedAnchorId }
            : {}),
          authorLabel: draftPrevProposal?.authorLabel ?? authorLabel,
          authorKind:
            defaultAuthorKind === "external" || prevEdge.proposal?.authorKind === "external"
              ? "external"
              : defaultAuthorKind,
          createdAt: draftPrevProposal?.createdAt ?? nowIso,
        };
        requiresSurfaceResync = true;
      }
      const sanitized = sanitizeProposalForCanvasSync({
        candidate: nextProposal,
        previousElement: prevEdge,
        seenProposalIds,
        prevExternalProposalIds,
        nextProposalId,
        nowIso,
      });
      nextElements[id] = {
        ...prevEdge,
        ...(sanitized !== undefined ? { proposal: sanitized } : {}),
      };
      sceneOrder.push(id);
      continue;
    }

    const isBrandNew = prevEdge === undefined;
    const label = boundLabel !== undefined ? boundLabel.trim() : prevEdge?.label;
    const rawProposal: B3CanvasProposalMeta | undefined =
      prevEdge?.proposal ??
      b3?.proposal ??
      (isBrandNew && mode === "propose"
        ? {
            proposalId: nextProposalId(),
            state: "draft",
            action: "add",
            targetElementId: null,
            authorLabel,
            authorKind: defaultAuthorKind,
            createdAt: nowIso,
          }
        : undefined);
    const proposal = sanitizeProposalForCanvasSync({
      candidate: rawProposal,
      previousElement: prevEdge,
      seenProposalIds,
      prevExternalProposalIds,
      nextProposalId,
      nowIso,
    });
    const lineStyle: B3CanvasEdgeLineStyle =
      prevEdge !== undefined && isActiveProposal(prevEdge.proposal) && el.strokeStyle === "dashed"
        ? prevEdge.lineStyle
        : el.strokeStyle === "dashed" || el.strokeStyle === "dotted"
          ? el.strokeStyle
          : (prevEdge?.lineStyle ?? "solid");

    // Preserve intermediate waypoints if the user created a multi-segment arrow.
    const waypoints: Array<B3CanvasPoint> = [];
    if (el.points && el.points.length > 2) {
      for (let i = 1; i < el.points.length - 1; i += 1) {
        const pt = el.points[i]!;
        waypoints.push([clampCoordinate(el.x + pt[0]), clampCoordinate(el.y + pt[1])]);
      }
    }

    const edge: B3CanvasEdgeElement = {
      id,
      type: "edge",
      fromId,
      toId,
      ...(label && label.length > 0 ? { label } : {}),
      lineStyle: proposal && isBrandNew ? "dashed" : lineStyle,
      directed: el.type === "arrow" ? el.endArrowhead !== null : false,
      ...(waypoints.length > 0 ? { waypoints } : {}),
      ...(proposal !== undefined ? { proposal } : {}),
    };
    nextElements[id] = edge;
    sceneOrder.push(id);
  }

  // P1-4: In Propose Mode, deleting a canonical edge preserves it with a draft delete proposal (if endpoints still exist).
  if (mode === "propose") {
    for (const prevId of previousDoc.zOrder) {
      if (seenIds.has(prevId)) continue;
      const prevEl = previousDoc.elements[prevId];
      if (prevEl?.type !== "edge" || !isCanonicalProtectedElement(prevEl)) continue;
      if (
        !Object.hasOwn(nextElements, prevEl.fromId) ||
        !Object.hasOwn(nextElements, prevEl.toId)
      ) {
        continue;
      }
      seenIds.add(prevId);
      const deleteProposal: B3CanvasProposalMeta =
        prevEl.proposal !== undefined && isActiveProposal(prevEl.proposal)
          ? prevEl.proposal
          : {
              proposalId: nextProposalId(),
              state: "draft",
              action: "delete",
              targetElementId: prevEl.id,
              rationale: "",
              authorLabel,
              authorKind: defaultAuthorKind,
              createdAt: nowIso,
            };
      const sanitized = sanitizeProposalForCanvasSync({
        candidate: deleteProposal,
        previousElement: prevEl,
        seenProposalIds,
        prevExternalProposalIds,
        nextProposalId,
        nowIso,
      });
      nextElements[prevId] = {
        ...prevEl,
        ...(sanitized !== undefined ? { proposal: sanitized } : {}),
      };
      sceneOrder.push(prevId);
      requiresSurfaceResync = true;
    }
  }

  // P2-1: Preserve original zOrder for existing elements so opening an agent-authored canvas never triggers phantom dirty state.
  const zOrder: Array<string> = [];
  const placedInZOrder = new Set<string>();
  for (const prevId of previousDoc.zOrder) {
    if (Object.hasOwn(nextElements, prevId) && !placedInZOrder.has(prevId)) {
      zOrder.push(prevId);
      placedInZOrder.add(prevId);
    }
  }
  for (const id of sceneOrder) {
    if (Object.hasOwn(nextElements, id) && !placedInZOrder.has(id)) {
      zOrder.push(id);
      placedInZOrder.add(id);
    }
  }

  // Final referential integrity pass: clean dangling frameId, attachedToId, and proposal.targetElementId.
  for (const id of zOrder) {
    const el = nextElements[id]!;
    if (el.type === "node" || el.type === "sticky" || el.type === "annotation") {
      if (el.frameId) {
        const frame = nextElements[el.frameId];
        if (!frame || frame.type !== "frame") {
          nextElements[id] = { ...el, frameId: null };
        }
      }
    }
    const updated = nextElements[id]!;
    if (updated.type === "sticky" && updated.attachedToId) {
      if (
        updated.attachedToId === updated.id ||
        !Object.hasOwn(nextElements, updated.attachedToId)
      ) {
        nextElements[id] = { ...updated, attachedToId: null };
      }
    }
    const updated2 = nextElements[id]!;
    if (
      (updated2.type === "node" || updated2.type === "edge") &&
      updated2.proposal?.targetElementId
    ) {
      if (!Object.hasOwn(nextElements, updated2.proposal.targetElementId)) {
        nextElements[id] = {
          ...updated2,
          proposal: { ...updated2.proposal, targetElementId: null },
        };
      }
    }
  }

  return {
    document: {
      schemaVersion: CANVAS_SCHEMA_VERSION,
      preset: previousDoc.preset,
      styleDefaults: previousDoc.styleDefaults,
      elements: nextElements,
      zOrder,
    },
    requiresSurfaceResync,
  };
}

export function excalidrawElementsToB3Document(
  excalidrawElements: ReadonlyArray<ExcalidrawElementLike>,
  previousDoc: B3CanvasDocumentV1,
  opts?: ExcalidrawToB3Options,
): B3CanvasDocumentV1 {
  return excalidrawElementsToB3DocumentWithMeta(excalidrawElements, previousDoc, opts).document;
}

export function getSelectedB3ElementId(
  excalidrawElements: ReadonlyArray<ExcalidrawElementLike>,
  selectedElementIds: Readonly<Record<string, boolean>>,
): string | null {
  const selectedKeys = Object.keys(selectedElementIds).filter((key) => selectedElementIds[key]);
  if (selectedKeys.length === 0) return null;
  const firstId = selectedKeys[0]!;
  const el = excalidrawElements.find((item) => item.id === firstId && !item.isDeleted);
  if (!el) return null;
  if (el.type === "text" && el.containerId) {
    return el.containerId;
  }
  return el.id;
}

function deepEqualCanonical(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualCanonical(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(recB, k)) return false;
      if (!deepEqualCanonical(recA[k], recB[k])) return false;
    }
    return true;
  }
  return false;
}

export function areB3CanvasDocumentsEqual(a: B3CanvasDocumentV1, b: B3CanvasDocumentV1): boolean {
  return deepEqualCanonical(a, b);
}

function areBoundElementsEqual(
  a: ReadonlyArray<ExcalidrawBoundElementLike> | null,
  b: ReadonlyArray<ExcalidrawBoundElementLike> | null,
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    if (listA[i]!.id !== listB[i]!.id || listA[i]!.type !== listB[i]!.type) {
      return false;
    }
  }
  return true;
}

function isCanvasElementGeometryEqual(
  a: B3CanvasElement | undefined,
  b: B3CanvasElement | undefined,
): boolean {
  if (!a || !b || a.type === "edge" || b.type === "edge") return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function isB3ElementRenderUnchanged(
  id: string,
  prevDoc: B3CanvasDocumentV1,
  nextDoc: B3CanvasDocumentV1,
): boolean {
  if (!Object.hasOwn(prevDoc.elements, id) || !Object.hasOwn(nextDoc.elements, id)) {
    return false;
  }
  const prevEl = prevDoc.elements[id]!;
  const nextEl = nextDoc.elements[id]!;
  if (!deepEqualCanonical(prevEl, nextEl)) return false;
  if (nextEl.type === "edge") {
    return (
      isCanvasElementGeometryEqual(
        prevDoc.elements[nextEl.fromId],
        nextDoc.elements[nextEl.fromId],
      ) &&
      isCanvasElementGeometryEqual(prevDoc.elements[nextEl.toId], nextDoc.elements[nextEl.toId])
    );
  }
  return true;
}

/**
 * Reconciles newly generated Excalidraw elements against the live scene so untouched elements keep
 * their measured text wrapping, version, and object identity while changed elements advance version
 * monotonically (preventing visual bounce or dropped repaints during remote/external syncs).
 */
export function reconcileExcalidrawSceneElements(params: {
  readonly currentElements: ReadonlyArray<ExcalidrawElementLike>;
  readonly nextElements: ReadonlyArray<ExcalidrawElementLike>;
  readonly prevDoc: B3CanvasDocumentV1 | null;
  readonly nextDoc: B3CanvasDocumentV1;
  readonly themeChanged: boolean;
  readonly nowMs?: number | undefined;
}): ReadonlyArray<ExcalidrawElementLike> {
  const { currentElements, nextElements, prevDoc, nextDoc, themeChanged } = params;
  const nowMs = params.nowMs ?? Date.now();
  const currentById = new Map<string, ExcalidrawElementLike>();
  for (const el of currentElements) {
    if (!el.isDeleted) {
      currentById.set(el.id, el);
    }
  }
  const styleDefaultsUnchanged =
    prevDoc !== null && deepEqualCanonical(prevDoc.styleDefaults, nextDoc.styleDefaults);

  return nextElements.map((nextEl) => {
    const existing = currentById.get(nextEl.id);
    if (!themeChanged && styleDefaultsUnchanged && existing !== undefined && prevDoc !== null) {
      const canKeepExisting =
        existing.type === nextEl.type &&
        (nextEl.type === "text" && nextEl.containerId
          ? existing.containerId === nextEl.containerId &&
            (existing.originalText ?? existing.text ?? "") ===
              (nextEl.originalText ?? nextEl.text ?? "") &&
            isB3ElementRenderUnchanged(nextEl.containerId, prevDoc, nextDoc)
          : isB3ElementRenderUnchanged(nextEl.id, prevDoc, nextDoc) &&
            areBoundElementsEqual(existing.boundElements, nextEl.boundElements));
      if (canKeepExisting) {
        return existing;
      }
    }

    const nextVersion = (existing?.version ?? 0) + 1;
    const nextNonce = existing
      ? (existing.versionNonce + 1) % 2_000_000_000 || 1
      : nextEl.versionNonce;
    return {
      ...nextEl,
      version: nextVersion,
      versionNonce: nextNonce,
      updated: nowMs,
    };
  });
}

/**
 * Prepares a historical canvas snapshot for non-destructive Restore so it always passes
 * server-side submission provenance checks (validateCanvasSubmissionProvenance) against currentDoc.
 */
export function prepareRestoredCanvasDocument(
  historicalDoc: B3CanvasDocumentV1,
  currentDoc: B3CanvasDocumentV1,
): B3CanvasDocumentV1 {
  const nextElements: Record<string, B3CanvasElement> = {};
  for (const [id, el] of Object.entries(historicalDoc.elements)) {
    const currentEl = Object.hasOwn(currentDoc.elements, id) ? currentDoc.elements[id] : undefined;

    if (el.type === "sticky") {
      const currSticky = currentEl?.type === "sticky" ? currentEl : undefined;
      const keepSent = el.status === "sent_to_agent" && currSticky?.status === "sent_to_agent";
      const keepAnchor =
        el.linkedAnchorId !== undefined &&
        el.linkedAnchorId !== null &&
        currSticky?.linkedAnchorId === el.linkedAnchorId;
      nextElements[id] = {
        ...el,
        status: el.status === "sent_to_agent" && !keepSent ? "draft" : el.status,
        linkedAnchorId: keepAnchor ? el.linkedAnchorId : null,
        authorKind: currSticky?.authorKind === "external" ? "external" : el.authorKind,
      };
      continue;
    }

    if ((el.type === "node" || el.type === "edge") && el.proposal !== undefined) {
      const currCarrier =
        currentEl !== undefined && (currentEl.type === "node" || currentEl.type === "edge")
          ? currentEl
          : undefined;
      const currSame =
        currCarrier?.proposal?.proposalId === el.proposal.proposalId
          ? currCarrier.proposal
          : undefined;
      const keepSubmitted = el.proposal.state === "submitted" && currSame?.state === "submitted";
      const keepAnchor =
        el.proposal.linkedAnchorId !== undefined &&
        el.proposal.linkedAnchorId !== null &&
        currSame?.linkedAnchorId === el.proposal.linkedAnchorId;
      nextElements[id] = {
        ...el,
        proposal: {
          ...el.proposal,
          state: el.proposal.state === "submitted" && !keepSubmitted ? "draft" : el.proposal.state,
          linkedAnchorId: keepAnchor ? el.proposal.linkedAnchorId : null,
          authorKind:
            currCarrier?.proposal?.authorKind === "external" ? "external" : el.proposal.authorKind,
        },
      };
      continue;
    }

    nextElements[id] = el;
  }

  return {
    schemaVersion: historicalDoc.schemaVersion,
    preset: historicalDoc.preset,
    styleDefaults: historicalDoc.styleDefaults,
    elements: nextElements,
    zOrder: [...historicalDoc.zOrder],
  };
}

export type ParsedCanvasAnchorSelector =
  | { readonly kind: "element"; readonly elementId: string }
  | { readonly kind: "proposal"; readonly carrierId: string; readonly proposalId: string };

export function parseCanvasAnchorSelector(
  selector: string | null | undefined,
): ParsedCanvasAnchorSelector | null {
  if (!selector) return null;
  if (selector.startsWith("canvas:el:")) {
    const elementId = selector.slice("canvas:el:".length);
    return elementId.length > 0 ? { kind: "element", elementId } : null;
  }
  if (selector.startsWith("canvas:proposal:")) {
    const rest = selector.slice("canvas:proposal:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep === rest.length - 1) return null;
    return {
      kind: "proposal",
      carrierId: rest.slice(0, sep),
      proposalId: rest.slice(sep + 1),
    };
  }
  return null;
}

export function createQuickStickyInDocument(
  doc: B3CanvasDocumentV1,
  params?: {
    readonly id?: string | undefined;
    readonly text?: string | undefined;
    readonly color?: B3CanvasStickyColor | undefined;
    readonly attachedToId?: string | null | undefined;
    readonly authorLabel?: string | undefined;
    readonly authorKind?: B3CanvasAuthorKind | undefined;
  },
): { readonly document: B3CanvasDocumentV1; readonly stickyId: string } {
  const stickyId = params?.id ?? `sticky-${randomUUID().slice(0, 8)}`;
  const target =
    params?.attachedToId && Object.hasOwn(doc.elements, params.attachedToId)
      ? doc.elements[params.attachedToId]
      : undefined;

  let x = 80;
  let y = 80;
  let frameId: string | null = null;
  if (target && target.type !== "edge") {
    x = clampCoordinate(target.x + target.w + 20);
    y = clampCoordinate(target.y);
    frameId = target.type === "frame" ? target.id : (target.frameId ?? null);
  } else {
    let maxY = 40;
    for (const el of Object.values(doc.elements)) {
      if (el.type !== "edge") {
        maxY = Math.max(maxY, el.y + el.h + 24);
      }
    }
    y = clampCoordinate(maxY);
  }

  const sticky: B3CanvasStickyElement = {
    id: stickyId,
    type: "sticky",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical placeholder text stored in b3.canvas.v1 sticky JSON.
    text: params?.text ?? "New note...",
    color: params?.color ?? "yellow",
    attachedToId: target ? target.id : null,
    frameId,
    linkedAnchorId: null,
    status: "draft",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical authorLabel stored in b3.canvas.v1 sticky JSON.
    authorLabel: params?.authorLabel?.trim() || "You",
    authorKind: params?.authorKind ?? "user",
    x,
    y,
    w: 190,
    h: 112,
  };

  return {
    stickyId,
    document: {
      ...doc,
      elements: {
        ...doc.elements,
        [stickyId]: sticky,
      },
      zOrder: [...doc.zOrder, stickyId],
    },
  };
}
