import type {
  ProjectArtifactCommentThread,
  ProjectArtifactVersion,
} from "@t3tools/contracts/projectHub";
import type {
  B3CanvasCodeRef,
  B3CanvasDocumentV1,
  B3CanvasElement,
  B3CanvasNodeElement,
  B3CanvasNodeStatus,
  B3CanvasProposalAction,
  B3CanvasProposalMeta,
  B3CanvasProposalState,
  B3CanvasStickyColor,
  B3CanvasStickyElement,
  B3CanvasStickyStatus,
  CanvasDiffBucket,
  CanvasDiffResult,
} from "@t3tools/contracts/projectHubCanvas";
import {
  validateCanvasDocument,
  type ValidateCanvasDocumentResult,
} from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import { diffWordsWithSpace } from "diff";
import { msg, type Msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { StatusTone } from "../StatusPill";

export const CANVAS_ELEMENT_SELECTOR_PREFIX = "canvas:el:";
export const CANVAS_PROPOSAL_SELECTOR_PREFIX = "canvas:proposal:";

export function canvasElementAnchorSelector(elementId: string): string {
  return `${CANVAS_ELEMENT_SELECTOR_PREFIX}${elementId}`;
}

export function canvasProposalAnchorSelector(carrierId: string, proposalId: string): string {
  return `${CANVAS_PROPOSAL_SELECTOR_PREFIX}${carrierId}:${proposalId}`;
}

export function parseCanvasDocumentContent(raw: string): ValidateCanvasDocumentResult {
  return validateCanvasDocument(raw);
}

export interface CanvasDraftActionSummary {
  readonly ownerDraftStickies: ReadonlyArray<B3CanvasStickyElement>;
  readonly externalDraftStickies: ReadonlyArray<B3CanvasStickyElement>;
  readonly ownerDraftProposals: ReadonlyArray<{
    readonly elementId: string;
    readonly proposal: B3CanvasProposalMeta;
  }>;
  readonly externalDraftProposals: ReadonlyArray<{
    readonly elementId: string;
    readonly proposal: B3CanvasProposalMeta;
  }>;
  readonly ownerDraftCount: number;
  readonly externalDraftCount: number;
}

/**
 * Partitions draft stickies and proposals by author provenance so Decision 3A holds:
 * external items never auto-enter the default owner "Send to Coordinator" batch.
 */
export function summarizeCanvasDraftActions(doc: B3CanvasDocumentV1): CanvasDraftActionSummary {
  const ownerDraftStickies: Array<B3CanvasStickyElement> = [];
  const externalDraftStickies: Array<B3CanvasStickyElement> = [];
  const ownerDraftProposals: Array<{
    readonly elementId: string;
    readonly proposal: B3CanvasProposalMeta;
  }> = [];
  const externalDraftProposals: Array<{
    readonly elementId: string;
    readonly proposal: B3CanvasProposalMeta;
  }> = [];

  for (const id of doc.zOrder) {
    const el = doc.elements[id];
    if (el === undefined) continue;
    if (el.type === "sticky" && el.status === "draft") {
      if (el.authorKind === "external") {
        externalDraftStickies.push(el);
      } else {
        ownerDraftStickies.push(el);
      }
      continue;
    }
    if ((el.type === "node" || el.type === "edge") && el.proposal?.state === "draft") {
      if (el.proposal.authorKind === "external") {
        externalDraftProposals.push({ elementId: el.id, proposal: el.proposal });
      } else {
        ownerDraftProposals.push({ elementId: el.id, proposal: el.proposal });
      }
    }
  }

  return {
    ownerDraftStickies,
    externalDraftStickies,
    ownerDraftProposals,
    externalDraftProposals,
    ownerDraftCount: ownerDraftStickies.length + ownerDraftProposals.length,
    externalDraftCount: externalDraftStickies.length + externalDraftProposals.length,
  };
}

export function buildOwnerBatchSubmissionIds(summary: CanvasDraftActionSummary): {
  readonly stickyIds: ReadonlyArray<string>;
  readonly proposalIds: ReadonlyArray<string>;
} {
  return {
    stickyIds: summary.ownerDraftStickies.map((sticky) => sticky.id),
    proposalIds: summary.ownerDraftProposals.map((item) => item.proposal.proposalId),
  };
}

export function matchCommentsForCanvasElement(
  element: B3CanvasElement,
  threads: ReadonlyArray<ProjectArtifactCommentThread>,
): ReadonlyArray<ProjectArtifactCommentThread> {
  const expectedSelectors = new Set<string>([canvasElementAnchorSelector(element.id)]);
  const expectedAnchorIds = new Set<string>();

  if (element.type === "sticky" && element.linkedAnchorId) {
    expectedAnchorIds.add(element.linkedAnchorId);
  }
  if ((element.type === "node" || element.type === "edge") && element.proposal !== undefined) {
    expectedSelectors.add(canvasProposalAnchorSelector(element.id, element.proposal.proposalId));
    if (element.proposal.linkedAnchorId) {
      expectedAnchorIds.add(element.proposal.linkedAnchorId);
    }
  }

  return threads.filter((thread) => {
    if (expectedAnchorIds.has(thread.anchor.id)) return true;
    const selector = thread.anchor.elementSelector;
    return (
      thread.anchor.anchorKind === "element" &&
      selector !== undefined &&
      expectedSelectors.has(selector)
    );
  });
}

export function getAttachedStickies(
  doc: B3CanvasDocumentV1,
  elementId: string,
): ReadonlyArray<B3CanvasStickyElement> {
  const result: Array<B3CanvasStickyElement> = [];
  for (const id of doc.zOrder) {
    const el = doc.elements[id];
    if (el?.type === "sticky" && el.attachedToId === elementId) {
      result.push(el);
    }
  }
  return result;
}

export function describeCanvasElementTitle(
  doc: B3CanvasDocumentV1 | null,
  element: B3CanvasElement,
): string {
  switch (element.type) {
    case "frame":
    case "node":
      return element.title.trim() || element.id;
    case "sticky": {
      const trimmed = element.text.trim();
      if (trimmed.length === 0) return element.id;
      return trimmed.length > 64 ? `${trimmed.slice(0, 63)}…` : trimmed;
    }
    case "edge": {
      if (element.label && element.label.trim().length > 0) return element.label.trim();
      const fromEl = doc?.elements[element.fromId];
      const toEl = doc?.elements[element.toId];
      const fromLabel =
        fromEl && (fromEl.type === "node" || fromEl.type === "frame") && fromEl.title.trim()
          ? fromEl.title.trim()
          : element.fromId;
      const toLabel =
        toEl && (toEl.type === "node" || toEl.type === "frame") && toEl.title.trim()
          ? toEl.title.trim()
          : element.toId;
      return `${fromLabel} → ${toLabel}`;
    }
    case "annotation":
      return element.text?.trim() || element.id;
  }
}

export function formatCanvasCodeRef(codeRef: B3CanvasCodeRef): string {
  const symbolPart = codeRef.symbol ? `#${codeRef.symbol}` : "";
  const linePart = codeRef.line !== undefined ? `:${codeRef.line}` : "";
  return `${codeRef.path}${symbolPart}${linePart}`;
}

export function targetFrameIdForStickyAttachment(element: B3CanvasElement): string | null {
  switch (element.type) {
    case "frame":
      return element.id;
    case "node":
    case "sticky":
    case "annotation":
      return element.frameId ?? null;
    case "edge":
      return null;
  }
}

export interface CanvasDiffShortcutTarget {
  readonly fromVersion: number;
  readonly toVersion: number;
}

export interface CanvasDiffShortcuts {
  readonly defaultPair: CanvasDiffShortcutTarget | null;
  readonly sinceLastNamedVersion: CanvasDiffShortcutTarget | null;
  readonly beforeLastAgentEdit: CanvasDiffShortcutTarget | null;
}

function isAutoOrGeneratedChangeNote(changeNote: string): boolean {
  const trimmed = changeNote.trim();
  if (trimmed.length === 0) return true;
  return /^(auto-checkpoint|submitted \d+ sticky|dropped sticky note)/i.test(trimmed);
}

function isAgentAuthoredVersion(version: ProjectArtifactVersion): boolean {
  if (version.createdByThreadId !== null || version.createdByRunId !== null) return true;
  return /^agent\b/i.test(version.changeNote.trim());
}

export function resolveCanvasDiffShortcuts(
  versions: ReadonlyArray<ProjectArtifactVersion>,
  activeVersion: number,
): CanvasDiffShortcuts {
  const sortedDesc = [...versions].sort((a, b) => b.version - a.version);
  if (sortedDesc.length < 2) {
    return {
      defaultPair: null,
      sinceLastNamedVersion: null,
      beforeLastAgentEdit: null,
    };
  }

  const targetVersion =
    sortedDesc.find((ver) => ver.version === activeVersion)?.version ?? sortedDesc[0]!.version;
  const olderVersions = sortedDesc.filter((ver) => ver.version < targetVersion);
  const immediatePrevious = olderVersions[0] ?? null;
  const defaultPair =
    immediatePrevious !== null
      ? { fromVersion: immediatePrevious.version, toVersion: targetVersion }
      : { fromVersion: sortedDesc[1]!.version, toVersion: sortedDesc[0]!.version };

  const manualNamedPrior =
    olderVersions.find(
      (ver) => !isAgentAuthoredVersion(ver) && !isAutoOrGeneratedChangeNote(ver.changeNote),
    ) ??
    olderVersions.find((ver) => !isAutoOrGeneratedChangeNote(ver.changeNote)) ??
    null;

  const sinceLastNamedVersion =
    manualNamedPrior !== null
      ? { fromVersion: manualNamedPrior.version, toVersion: targetVersion }
      : null;

  const latestAgentVersion =
    sortedDesc.find((ver) => ver.version <= targetVersion && isAgentAuthoredVersion(ver)) ?? null;
  const beforeAgentVersion =
    latestAgentVersion !== null
      ? (sortedDesc.find((ver) => ver.version < latestAgentVersion.version) ?? null)
      : null;
  const beforeLastAgentEdit =
    beforeAgentVersion !== null
      ? { fromVersion: beforeAgentVersion.version, toVersion: targetVersion }
      : null;

  return {
    defaultPair,
    sinceLastNamedVersion,
    beforeLastAgentEdit,
  };
}

export interface WordDiffPart {
  readonly kind: "unchanged" | "added" | "removed";
  readonly value: string;
  readonly offset: number;
}

export function computeInlineWordDiff(before: string, after: string): ReadonlyArray<WordDiffPart> {
  let offset = 0;
  return diffWordsWithSpace(before, after).map((part) => {
    const currentOffset = offset;
    offset += part.value.length;
    return {
      kind: part.added ? "added" : part.removed ? "removed" : "unchanged",
      value: part.value,
      offset: currentOffset,
    };
  });
}

export function isWordDiffableField(field: string): boolean {
  return field === "title" || field === "body" || field === "text" || field === "label";
}

export function formatCanvasFieldValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => formatCanvasFieldValue(item)).join(", ");
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.path === "string") {
      const symbol = typeof rec.symbol === "string" ? `#${rec.symbol}` : "";
      const line = typeof rec.line === "number" ? `:${rec.line}` : "";
      return `${rec.path}${symbol}${line}`;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

const FIELD_CHANGE_LABELS: Readonly<Record<string, string | Msg>> = {
  title: msg({ context: "canvas element field name" })`Title`,
  body: msg({ context: "canvas element field name" })`Body`,
  text: msg({ context: "canvas element field name" })`Note text`,
  status: msg({ context: "canvas element field name" })`Status`,
  shape: msg({ context: "canvas element field name" })`Shape`,
  color: msg({ context: "canvas element field name" })`Color`,
  codeRef: msg({ context: "canvas element field name" })`Code link`,
  frameId: msg({ context: "canvas element field name" })`Frame`,
  fromId: msg({ context: "canvas element field name" })`From`,
  toId: msg({ context: "canvas element field name" })`To`,
  label: msg({ context: "canvas element field name" })`Label`,
  lineStyle: msg({ context: "canvas element field name" })`Line style`,
  directed: msg({ context: "canvas element field name" })`Arrow`,
  attachedToId: msg({ context: "canvas element field name" })`Attached to`,
  tags: msg({ context: "canvas element field name" })`Tags`,
  proposal: msg({ context: "canvas element field name" })`Proposal`,
  "proposal.state": msg({ context: "canvas element field name" })`Proposal state`,
  "proposal.action": msg({ context: "canvas element field name" })`Proposal action`,
  "proposal.rationale": msg({ context: "canvas element field name" })`Proposal rationale`,
};

export function formatCanvasFieldChangeLabel(field: string, resolve: MessageResolver = m): string {
  if (field.startsWith("fields.")) {
    return field.slice("fields.".length);
  }
  const known = FIELD_CHANGE_LABELS[field];
  return known !== undefined ? resolve(known) : field;
}

const ELEMENT_TYPE_LABELS: Readonly<Record<B3CanvasElement["type"], string | Msg>> = {
  frame: msg({ context: "canvas element type" })`Frame`,
  node: msg({ context: "canvas element type" })`Card`,
  sticky: msg({ context: "canvas element type" })`Sticky note`,
  edge: msg({ context: "canvas element type" })`Connector`,
  annotation: msg({ context: "canvas element type" })`Annotation`,
};

export function canvasElementTypeLabel(
  type: B3CanvasElement["type"],
  resolve: MessageResolver = m,
): string {
  return resolve(ELEMENT_TYPE_LABELS[type]);
}

const PROPOSAL_ACTION_LABELS: Readonly<Record<B3CanvasProposalAction, string | Msg>> = {
  add: msg({ context: "canvas proposal action" })`Add`,
  modify: msg({ context: "canvas proposal action" })`Modify`,
  delete: msg({ context: "canvas proposal action" })`Remove`,
  rewire: msg({ context: "canvas proposal action" })`Reconnect`,
};

export function canvasProposalActionLabel(
  action: B3CanvasProposalAction,
  resolve: MessageResolver = m,
): string {
  return resolve(PROPOSAL_ACTION_LABELS[action]);
}

export function canvasNodeStatusTone(
  status: B3CanvasNodeStatus,
  resolve: MessageResolver = m,
): StatusTone {
  switch (status) {
    case "planned":
      return {
        label: resolve(msg({ context: "canvas node status" })`Planned`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
    case "running":
      return {
        label: resolve(msg({ context: "canvas node status" })`Running`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "passed":
      return {
        label: resolve(msg({ context: "canvas node status" })`Passed`),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "failed":
      return {
        label: resolve(msg({ context: "canvas node status" })`Failed`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "blocked":
      return {
        label: resolve(msg({ context: "canvas node status" })`Blocked`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "paused":
      return {
        label: resolve(msg({ context: "canvas node status" })`Paused`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

export function canvasStickyStatusTone(
  status: B3CanvasStickyStatus,
  resolve: MessageResolver = m,
): StatusTone {
  switch (status) {
    case "draft":
      return {
        label: resolve(msg({ context: "canvas sticky status" })`Draft`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "sent_to_agent":
      return {
        label: resolve(msg({ context: "canvas sticky status" })`Sent to Coordinator`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "resolved":
      return {
        label: resolve(msg({ context: "canvas sticky status" })`Resolved`),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
  }
}

export function canvasProposalStateTone(
  state: B3CanvasProposalState,
  resolve: MessageResolver = m,
): StatusTone {
  switch (state) {
    case "draft":
      return {
        label: resolve(msg({ context: "canvas proposal state" })`Draft proposal`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "submitted":
      return {
        label: resolve(msg({ context: "canvas proposal state" })`Proposed`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "accepted":
      return {
        label: resolve(msg({ context: "canvas proposal state" })`Accepted`),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "rejected":
      return {
        label: resolve(msg({ context: "canvas proposal state" })`Rejected`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
  }
}

export function canvasDiffBucketTone(
  bucket: CanvasDiffBucket,
  resolve: MessageResolver = m,
): StatusTone {
  switch (bucket) {
    case "added":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Added`),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "removed":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Removed`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "content_changed":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Edited`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "reconnected":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Reconnected`),
        pillClassName: "bg-adaptive-violet-500-a12-a16",
        textClassName: "text-adaptive-violet-600-400",
      };
    case "frame_changed":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Moved frame`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "geometry_only":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Layout move`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
    case "unchanged":
      return {
        label: resolve(msg({ context: "canvas diff bucket" })`Unchanged`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

export const STICKY_COLOR_OPTIONS: ReadonlyArray<{
  readonly value: B3CanvasStickyColor;
  readonly swatchHex: string;
  readonly label: string | Msg;
}> = [
  { value: "yellow", swatchHex: "#eab308", label: msg({ context: "sticky note color" })`Yellow` },
  { value: "amber", swatchHex: "#f59e0b", label: msg({ context: "sticky note color" })`Amber` },
  { value: "blue", swatchHex: "#3b82f6", label: msg({ context: "sticky note color" })`Blue` },
  { value: "green", swatchHex: "#10b981", label: msg({ context: "sticky note color" })`Green` },
  { value: "pink", swatchHex: "#ec4899", label: msg({ context: "sticky note color" })`Pink` },
  { value: "violet", swatchHex: "#8b5cf6", label: msg({ context: "sticky note color" })`Violet` },
];

export type CanvasWebViewMessage =
  | { readonly type: "select"; readonly elementId: string; readonly removed: boolean }
  | { readonly type: "backgroundTap" }
  | { readonly type: "zoomChange"; readonly scale: number };

export function parseCanvasWebViewMessage(raw: string): CanvasWebViewMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.type === "select" &&
      typeof record.elementId === "string" &&
      record.elementId.length > 0
    ) {
      return {
        type: "select",
        elementId: record.elementId,
        removed: record.removed === true,
      };
    }
    if (record.type === "backgroundTap") {
      return { type: "backgroundTap" };
    }
    if (
      record.type === "zoomChange" &&
      typeof record.scale === "number" &&
      Number.isFinite(record.scale)
    ) {
      return { type: "zoomChange", scale: record.scale };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildCanvasInteractiveSvgMarkup(options: {
  readonly document: B3CanvasDocumentV1;
  readonly theme: "dark" | "light";
  readonly diff?: CanvasDiffResult | undefined;
}): string {
  const rawSvg = renderCanvasToSvg(options.document, {
    theme: options.theme,
    ...(options.diff !== undefined ? { diff: options.diff } : {}),
  });
  // Align dark canvas backdrop with pure-black OLED surfaces while preserving card contrast.
  const oledSvg =
    options.theme === "dark" ? rawSvg.replace('fill="#0b0d12"', 'fill="#000000"') : rawSvg;
  // Also annotate data-canvas-id alongside data-id so any selector inspecting either attribute succeeds.
  return oledSvg.replace(/\bdata-id="([^"]+)"/g, 'data-id="$1" data-canvas-id="$1"');
}

export function buildCanvasWebViewHtml(options: {
  readonly document: B3CanvasDocumentV1;
  readonly theme: "dark" | "light";
  readonly diff?: CanvasDiffResult | undefined;
  readonly selectedElementId?: string | null | undefined;
}): string {
  const interactiveSvg = buildCanvasInteractiveSvgMarkup(options);
  const bg = options.theme === "dark" ? "#000000" : "#f8fafc";
  const initialSelected = JSON.stringify(options.selectedElementId ?? null);

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">',
    "<style>",
    `html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${bg};touch-action:none;-webkit-user-select:none;user-select:none;}`,
    "#stage{position:fixed;inset:0;overflow:hidden;}",
    "#viewport{transform-origin:0 0;will-change:transform;display:inline-block;}",
    "#viewport svg{display:block;overflow:visible;}",
    "[data-canvas-id],[data-removed-id],[data-removed-edge-id]{cursor:pointer;}",
    ".t3-selected>rect:first-of-type,.t3-selected>ellipse:first-of-type,.t3-selected>polygon:first-of-type{stroke:#38bdf8!important;stroke-width:3px!important;}",
    "</style>",
    "</head>",
    "<body>",
    `<div id="stage"><div id="viewport">${interactiveSvg}</div></div>`,
    "<script>",
    "(function(){",
    "var stage=document.getElementById('stage');",
    "var viewport=document.getElementById('viewport');",
    "var svg=viewport.querySelector('svg');",
    "if(!svg)return;",
    "var svgW=parseFloat(svg.getAttribute('width'))||800;",
    "var svgH=parseFloat(svg.getAttribute('height'))||600;",
    "var tx=0,ty=0,scale=1,minScale=0.2,maxScale=4;",
    "var selectedId=" + initialSelected + ";",
    "function post(msg){if(window.ReactNativeWebView&&window.ReactNativeWebView.postMessage){window.ReactNativeWebView.postMessage(JSON.stringify(msg));}}",
    "function apply(){viewport.style.transform='translate3d('+tx+'px,'+ty+'px,0) scale('+scale+')';}",
    "function clampScale(s){return Math.max(minScale,Math.min(maxScale,s));}",
    "function fitToScreen(){var rw=stage.clientWidth||window.innerWidth||360;var rh=stage.clientHeight||window.innerHeight||480;var pad=16;var rawFit=Math.max(0.02,Math.min((rw-pad*2)/svgW,(rh-pad*2)/svgH,1.2));minScale=Math.min(0.2,rawFit);var s=clampScale(rawFit);scale=s;tx=(rw-svgW*s)/2;ty=(rh-svgH*s)/2;apply();post({type:'zoomChange',scale:scale});}",
    "function zoomAround(factor,cx,cy){var next=clampScale(scale*factor);var ratio=next/scale;tx=cx-(cx-tx)*ratio;ty=cy-(cy-ty)*ratio;scale=next;apply();post({type:'zoomChange',scale:scale});}",
    "function setSelected(id){selectedId=id||null;var prev=svg.querySelectorAll('.t3-selected');for(var i=0;i<prev.length;i++){prev[i].classList.remove('t3-selected');}if(!selectedId)return;var groups=svg.querySelectorAll('[data-canvas-id],[data-removed-id],[data-removed-edge-id]');for(var j=0;j<groups.length;j++){var g=groups[j];var gid=g.getAttribute('data-canvas-id')||g.getAttribute('data-removed-id')||g.getAttribute('data-removed-edge-id');if(gid===selectedId){g.classList.add('t3-selected');}}}",
    "var mode='idle',startX=0,startY=0,startTx=0,startTy=0,moved=false,pinchDist=0,pinchScale=1,pinchMidX=0,pinchMidY=0,downTarget=null;",
    "function findTarget(node){while(node&&node!==svg){if(node.getAttribute){var id=node.getAttribute('data-canvas-id')||node.getAttribute('data-id');if(id)return{id:id,removed:false};var rid=node.getAttribute('data-removed-id')||node.getAttribute('data-removed-edge-id');if(rid)return{id:rid,removed:true};}node=node.parentNode;}return null;}",
    "function dist(t0,t1){return Math.hypot(t1.clientX-t0.clientX,t1.clientY-t0.clientY);}",
    "stage.addEventListener('touchstart',function(e){if(e.touches.length===1){mode='pan';moved=false;startX=e.touches[0].clientX;startY=e.touches[0].clientY;startTx=tx;startTy=ty;downTarget=e.target;}else if(e.touches.length>=2){mode='pinch';moved=true;pinchDist=Math.max(1,dist(e.touches[0],e.touches[1]));pinchScale=scale;pinchMidX=(e.touches[0].clientX+e.touches[1].clientX)/2;pinchMidY=(e.touches[0].clientY+e.touches[1].clientY)/2;startTx=tx;startTy=ty;}},{passive:false});",
    "stage.addEventListener('touchmove',function(e){e.preventDefault();if(mode==='pan'&&e.touches.length===1){var dx=e.touches[0].clientX-startX;var dy=e.touches[0].clientY-startY;if(Math.hypot(dx,dy)>6)moved=true;tx=startTx+dx;ty=startTy+dy;apply();}else if(mode==='pinch'&&e.touches.length>=2){var d=dist(e.touches[0],e.touches[1]);var next=clampScale(pinchScale*(d/pinchDist));var midX=(e.touches[0].clientX+e.touches[1].clientX)/2;var midY=(e.touches[0].clientY+e.touches[1].clientY)/2;var ratio=next/pinchScale;tx=midX-(pinchMidX-startTx)*ratio;ty=midY-(pinchMidY-startTy)*ratio;scale=next;apply();}},{passive:false});",
    "stage.addEventListener('touchend',function(e){if(mode==='pan'&&!moved&&e.touches.length===0){var hit=findTarget(downTarget);if(hit){setSelected(hit.id);post({type:'select',elementId:hit.id,removed:hit.removed});}else{setSelected(null);post({type:'backgroundTap'});}}if(mode==='pinch'&&e.touches.length<2){post({type:'zoomChange',scale:scale});}if(e.touches.length===0){mode='idle';downTarget=null;}});",
    "stage.addEventListener('click',function(e){if(e.detail===0)return;var hit=findTarget(e.target);if(hit){setSelected(hit.id);post({type:'select',elementId:hit.id,removed:hit.removed});}});",
    "stage.addEventListener('wheel',function(e){e.preventDefault();var factor=e.deltaY<0?1.15:1/1.15;zoomAround(factor,e.clientX,e.clientY);},{passive:false});",
    "function updateSvg(svgMarkup){try{var doc=new DOMParser().parseFromString(svgMarkup,'image/svg+xml');var nextSvg=doc.documentElement;if(!nextSvg||nextSvg.nodeName.toLowerCase()!=='svg')return;var imported=document.importNode(nextSvg,true);viewport.replaceChildren(imported);svg=imported;svgW=parseFloat(svg.getAttribute('width'))||svgW;svgH=parseFloat(svg.getAttribute('height'))||svgH;setSelected(selectedId);}catch(_e){}}",
    "window.__t3Canvas={fitToScreen:fitToScreen,zoomIn:function(){zoomAround(1.25,(stage.clientWidth||360)/2,(stage.clientHeight||480)/2);},zoomOut:function(){zoomAround(0.8,(stage.clientWidth||360)/2,(stage.clientHeight||480)/2);},setSelected:setSelected,updateSvg:updateSvg};",
    "fitToScreen();setSelected(selectedId);",
    "window.addEventListener('resize',fitToScreen);",
    "})();",
    "</script>",
    "</body>",
    "</html>",
  ].join("");
}

export function buildCanvasControlScript(
  action:
    | { readonly kind: "fit" }
    | { readonly kind: "zoomIn" }
    | { readonly kind: "zoomOut" }
    | { readonly kind: "setSelected"; readonly elementId: string | null }
    | { readonly kind: "updateSvg"; readonly svgMarkup: string },
): string {
  switch (action.kind) {
    case "fit":
      return "window.__t3Canvas&&window.__t3Canvas.fitToScreen();true;";
    case "zoomIn":
      return "window.__t3Canvas&&window.__t3Canvas.zoomIn();true;";
    case "zoomOut":
      return "window.__t3Canvas&&window.__t3Canvas.zoomOut();true;";
    case "setSelected":
      return `window.__t3Canvas&&window.__t3Canvas.setSelected(${JSON.stringify(action.elementId)});true;`;
    case "updateSvg":
      return `window.__t3Canvas&&window.__t3Canvas.updateSvg(${JSON.stringify(action.svgMarkup)});true;`;
  }
}

export function sortedNodeFields(
  node: B3CanvasNodeElement,
): ReadonlyArray<readonly [string, string]> {
  if (node.fields === undefined) return [];
  return Object.entries(node.fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [key, String(value)] as const);
}
