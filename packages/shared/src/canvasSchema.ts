import {
  B3CanvasDocumentV1,
  CANVAS_SCHEMA_VERSION,
  DEFAULT_CANVAS_INSPECT_BODY_MAX_CHARS,
  MAX_CANVAS_ELEMENTS,
  MAX_CANVAS_JSON_BYTES,
  MAX_ELEMENT_TEXT_BYTES,
  MAX_FREEHAND_POINTS,
  type B3CanvasAnnotationElement,
  type B3CanvasAuthorKind,
  type B3CanvasCodeRef,
  type B3CanvasEdgeElement,
  type B3CanvasElement,
  type B3CanvasFieldValue,
  type B3CanvasFrameElement,
  type B3CanvasNodeElement,
  type B3CanvasProposalMeta,
  type B3CanvasStickyElement,
  type B3CanvasTemplate,
  type B3CanvasTrustLevel,
  type CanvasInspectionAnnotation,
  type CanvasInspectionEdge,
  type CanvasInspectionFrame,
  type CanvasInspectionNode,
  type CanvasInspectionProposal,
  type CanvasInspectionResult,
  type CanvasInspectionSticky,
  type CanvasOp,
} from "@t3tools/contracts/projectHubCanvas";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

export { MAX_CANVAS_ELEMENTS, MAX_CANVAS_JSON_BYTES, MAX_ELEMENT_TEXT_BYTES, MAX_FREEHAND_POINTS };

const utf8Encoder = new TextEncoder();
const decodeCanvasDocument = Schema.decodeUnknownExit(B3CanvasDocumentV1);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const DEFAULT_FRAME_W = 480;
const DEFAULT_FRAME_H = 320;
const DEFAULT_NODE_W = 240;
const DEFAULT_NODE_H = 120;
const DEFAULT_STICKY_W = 180;
const DEFAULT_STICKY_H = 120;
const FRAME_PADDING_X = 28;
const FRAME_HEADER_HEIGHT = 48;
const FRAME_PADDING_Y = 24;
const PLACEMENT_GAP = 24;
const ROOT_ORIGIN_X = 40;
const ROOT_ORIGIN_Y = 40;

export type CanvasValidationErrorCode =
  | "invalid_json"
  | "json_too_large"
  | "invalid_schema"
  | "too_many_elements"
  | "id_mismatch"
  | "forbidden_key"
  | "invalid_z_order"
  | "element_text_too_large"
  | "too_many_freehand_points"
  | "invalid_reference"
  | "duplicate_proposal_id";

export type ValidateCanvasDocumentResult =
  | {
      readonly ok: true;
      readonly document: B3CanvasDocumentV1;
      readonly byteLength: number;
    }
  | {
      readonly ok: false;
      readonly code: CanvasValidationErrorCode;
      readonly message: string;
    };

export type CanvasPatchErrorCode =
  | CanvasValidationErrorCode
  | "not_found"
  | "type_mismatch"
  | "invalid_op";

export type ApplyCanvasOpsResult =
  | {
      readonly ok: true;
      readonly document: B3CanvasDocumentV1;
      readonly createdIds: ReadonlyArray<string>;
      readonly updatedIds: ReadonlyArray<string>;
      readonly deletedIds: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly opIndex: number;
      readonly code: CanvasPatchErrorCode;
      readonly message: string;
    };

export interface ApplyCanvasOpsOptions {
  readonly idPrefix?: string;
}

export interface CanvasInspectionOptions {
  readonly frameId?: string | null;
  readonly onlyActionable?: boolean;
  readonly includeAnnotations?: boolean;
  readonly fullBody?: boolean;
  readonly bodyMaxChars?: number;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function proposedPatchTextBytes(patch: B3CanvasProposalMeta["proposedPatch"]): number {
  if (patch === undefined) return 0;
  let bytes = 0;
  if (patch.title !== undefined) bytes += utf8ByteLength(patch.title);
  if (typeof patch.body === "string") bytes += utf8ByteLength(patch.body);
  if (typeof patch.label === "string") bytes += utf8ByteLength(patch.label);
  if (typeof patch.frameId === "string") bytes += utf8ByteLength(patch.frameId);
  if (patch.fromId !== undefined) bytes += utf8ByteLength(patch.fromId);
  if (patch.toId !== undefined) bytes += utf8ByteLength(patch.toId);
  if (patch.fields !== undefined) {
    for (const [k, v] of Object.entries(patch.fields)) {
      bytes += utf8ByteLength(k);
      if (typeof v === "string") bytes += utf8ByteLength(v);
    }
  }
  if (patch.codeRef !== undefined && patch.codeRef !== null) {
    bytes += utf8ByteLength(patch.codeRef.path);
    if (patch.codeRef.symbol !== undefined) bytes += utf8ByteLength(patch.codeRef.symbol);
  }
  return bytes;
}

function elementTextBytes(el: B3CanvasElement): number {
  let bytes = 0;
  switch (el.type) {
    case "frame":
      bytes += utf8ByteLength(el.title);
      if (el.tags !== undefined) {
        for (const tag of el.tags) bytes += utf8ByteLength(tag);
      }
      return bytes;
    case "node":
      bytes += utf8ByteLength(el.title);
      if (el.body !== undefined) bytes += utf8ByteLength(el.body);
      if (el.fields !== undefined) {
        for (const [k, v] of Object.entries(el.fields)) {
          bytes += utf8ByteLength(k);
          if (typeof v === "string") bytes += utf8ByteLength(v);
        }
      }
      if (el.codeRef !== undefined) {
        bytes += utf8ByteLength(el.codeRef.path);
        if (el.codeRef.symbol !== undefined) bytes += utf8ByteLength(el.codeRef.symbol);
      }
      if (el.proposal?.rationale !== undefined) bytes += utf8ByteLength(el.proposal.rationale);
      bytes += proposedPatchTextBytes(el.proposal?.proposedPatch);
      return bytes;
    case "sticky":
      bytes += utf8ByteLength(el.text);
      bytes += utf8ByteLength(el.authorLabel);
      return bytes;
    case "edge":
      if (el.label !== undefined) bytes += utf8ByteLength(el.label);
      if (el.proposal?.rationale !== undefined) bytes += utf8ByteLength(el.proposal.rationale);
      bytes += proposedPatchTextBytes(el.proposal?.proposedPatch);
      return bytes;
    case "annotation":
      if (el.text !== undefined) bytes += utf8ByteLength(el.text);
      return bytes;
  }
}

function canvasTrustLevelForAuthor(authorKind: B3CanvasAuthorKind): B3CanvasTrustLevel {
  return authorKind === "external" ? "untrusted_external" : "trusted_owner";
}

export function validateCanvasDocument(raw: unknown): ValidateCanvasDocumentResult {
  let parsed: unknown = raw;
  let byteLength = 0;

  if (typeof raw === "string") {
    byteLength = utf8ByteLength(raw);
    if (byteLength > MAX_CANVAS_JSON_BYTES) {
      return {
        ok: false,
        code: "json_too_large",
        message: `Canvas JSON exceeds maximum size of ${MAX_CANVAS_JSON_BYTES} bytes (${byteLength} bytes).`,
      };
    }
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return {
        ok: false,
        code: "invalid_json",
        message: `Canvas JSON could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const decoded = decodeCanvasDocument(parsed);
  if (Exit.isFailure(decoded)) {
    return {
      ok: false,
      code: "invalid_schema",
      message: `Canvas document failed schema validation: ${String(decoded.cause)}`,
    };
  }

  const document = decoded.value;
  if (typeof raw !== "string") {
    byteLength = utf8ByteLength(JSON.stringify(document));
    if (byteLength > MAX_CANVAS_JSON_BYTES) {
      return {
        ok: false,
        code: "json_too_large",
        message: `Canvas JSON exceeds maximum size of ${MAX_CANVAS_JSON_BYTES} bytes (${byteLength} bytes).`,
      };
    }
  }

  const entries = Object.entries(document.elements);
  if (entries.length > MAX_CANVAS_ELEMENTS) {
    return {
      ok: false,
      code: "too_many_elements",
      message: `Canvas exceeds maximum of ${MAX_CANVAS_ELEMENTS} elements (${entries.length}).`,
    };
  }

  const seenProposalIds = new Set<string>();
  for (const [key, el] of entries) {
    if (FORBIDDEN_KEYS.has(key) || FORBIDDEN_KEYS.has(el.id)) {
      return {
        ok: false,
        code: "forbidden_key",
        message: `Element id '${key}' is reserved and not permitted.`,
      };
    }
    if (key !== el.id) {
      return {
        ok: false,
        code: "id_mismatch",
        message: `Element map key '${key}' does not match element.id '${el.id}'.`,
      };
    }
    if (el.type === "node" && el.fields !== undefined) {
      for (const fieldKey of Object.keys(el.fields)) {
        if (FORBIDDEN_KEYS.has(fieldKey)) {
          return {
            ok: false,
            code: "forbidden_key",
            message: `Node '${el.id}' contains reserved field key '${fieldKey}'.`,
          };
        }
      }
    }
    if ((el.type === "node" || el.type === "edge") && el.proposal !== undefined) {
      if (seenProposalIds.has(el.proposal.proposalId)) {
        return {
          ok: false,
          code: "duplicate_proposal_id",
          message: `Duplicate proposalId '${el.proposal.proposalId}' on element '${el.id}'.`,
        };
      }
      seenProposalIds.add(el.proposal.proposalId);
    }
    if (
      (el.type === "node" || el.type === "edge") &&
      el.proposal?.proposedPatch?.fields !== undefined
    ) {
      for (const fieldKey of Object.keys(el.proposal.proposedPatch.fields)) {
        if (FORBIDDEN_KEYS.has(fieldKey)) {
          return {
            ok: false,
            code: "forbidden_key",
            message: `Proposal on '${el.id}' contains reserved field key '${fieldKey}'.`,
          };
        }
      }
    }
    const textBytes = elementTextBytes(el);
    if (textBytes > MAX_ELEMENT_TEXT_BYTES) {
      return {
        ok: false,
        code: "element_text_too_large",
        message: `Element '${el.id}' text exceeds maximum of ${MAX_ELEMENT_TEXT_BYTES} bytes (${textBytes} bytes).`,
      };
    }
    if (
      el.type === "annotation" &&
      el.points !== undefined &&
      el.points.length > MAX_FREEHAND_POINTS
    ) {
      return {
        ok: false,
        code: "too_many_freehand_points",
        message: `Annotation '${el.id}' exceeds maximum of ${MAX_FREEHAND_POINTS} freehand points (${el.points.length}).`,
      };
    }
  }

  const seenZ = new Set<string>();
  for (const id of document.zOrder) {
    if (seenZ.has(id)) {
      return {
        ok: false,
        code: "invalid_z_order",
        message: `zOrder contains duplicate element id '${id}'.`,
      };
    }
    if (!Object.hasOwn(document.elements, id)) {
      return {
        ok: false,
        code: "invalid_z_order",
        message: `zOrder references missing element id '${id}'.`,
      };
    }
    seenZ.add(id);
  }
  if (seenZ.size !== entries.length) {
    return {
      ok: false,
      code: "invalid_z_order",
      message: `zOrder length (${seenZ.size}) does not match elements count (${entries.length}).`,
    };
  }

  for (const [, el] of entries) {
    if (el.type === "node" || el.type === "sticky" || el.type === "annotation") {
      if (el.frameId !== undefined && el.frameId !== null) {
        const frame = Object.hasOwn(document.elements, el.frameId)
          ? document.elements[el.frameId]
          : undefined;
        if (frame === undefined || frame.type !== "frame") {
          return {
            ok: false,
            code: "invalid_reference",
            message: `Element '${el.id}' references missing or non-frame frameId '${el.frameId}'.`,
          };
        }
      }
    }
    if (el.type === "sticky" && el.attachedToId !== undefined && el.attachedToId !== null) {
      if (el.attachedToId === el.id || !Object.hasOwn(document.elements, el.attachedToId)) {
        return {
          ok: false,
          code: "invalid_reference",
          message: `Sticky '${el.id}' references invalid attachedToId '${el.attachedToId}'.`,
        };
      }
    }
    if (el.type === "edge") {
      const from = Object.hasOwn(document.elements, el.fromId)
        ? document.elements[el.fromId]
        : undefined;
      const to = Object.hasOwn(document.elements, el.toId) ? document.elements[el.toId] : undefined;
      if (from === undefined || from.type === "edge") {
        return {
          ok: false,
          code: "invalid_reference",
          message: `Edge '${el.id}' references invalid fromId '${el.fromId}'.`,
        };
      }
      if (to === undefined || to.type === "edge") {
        return {
          ok: false,
          code: "invalid_reference",
          message: `Edge '${el.id}' references invalid toId '${el.toId}'.`,
        };
      }
    }
    if (
      (el.type === "node" || el.type === "edge") &&
      el.proposal?.targetElementId !== undefined &&
      el.proposal.targetElementId !== null
    ) {
      if (!Object.hasOwn(document.elements, el.proposal.targetElementId)) {
        return {
          ok: false,
          code: "invalid_reference",
          message: `Proposal on '${el.id}' references missing targetElementId '${el.proposal.targetElementId}'.`,
        };
      }
    }
  }

  return { ok: true, document, byteLength };
}

export type CanvasSubmissionProvenanceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/**
 * Prevents caller-authored publish/patch/extraOps payloads from forging server-owned
 * submission states, linkedAnchorIds, or laundering external authorKind provenance.
 */
export function validateCanvasSubmissionProvenance(
  previousDoc: B3CanvasDocumentV1 | null,
  nextDoc: B3CanvasDocumentV1,
): CanvasSubmissionProvenanceResult {
  const prevExternalProposalIds = new Set<string>();
  if (previousDoc !== null) {
    for (const prevEl of Object.values(previousDoc.elements)) {
      if (
        (prevEl.type === "node" || prevEl.type === "edge") &&
        prevEl.proposal !== undefined &&
        prevEl.proposal.authorKind === "external"
      ) {
        prevExternalProposalIds.add(prevEl.proposal.proposalId);
      }
    }
  }

  for (const el of Object.values(nextDoc.elements)) {
    const prevEl =
      previousDoc !== null && Object.hasOwn(previousDoc.elements, el.id)
        ? previousDoc.elements[el.id]
        : undefined;

    if (el.type === "sticky") {
      const prevSticky = prevEl?.type === "sticky" ? prevEl : undefined;
      if (el.status === "sent_to_agent" && prevSticky?.status !== "sent_to_agent") {
        return {
          ok: false,
          message: `Sticky '${el.id}' cannot transition to status 'sent_to_agent' directly; use submitProposals.`,
        };
      }
      if (
        el.linkedAnchorId !== undefined &&
        el.linkedAnchorId !== null &&
        prevSticky?.linkedAnchorId !== el.linkedAnchorId
      ) {
        return {
          ok: false,
          message: `Sticky '${el.id}' cannot set or reassign server-owned linkedAnchorId '${el.linkedAnchorId}'.`,
        };
      }
      if (prevSticky?.authorKind === "external" && el.authorKind !== "external") {
        return {
          ok: false,
          message: `Sticky '${el.id}' cannot change authorKind from 'external' to '${el.authorKind}'.`,
        };
      }
      continue;
    }

    if ((el.type === "node" || el.type === "edge") && el.proposal !== undefined) {
      const prevCarrier =
        prevEl !== undefined && (prevEl.type === "node" || prevEl.type === "edge")
          ? prevEl
          : undefined;
      const prevSameProposal =
        prevCarrier?.proposal?.proposalId === el.proposal.proposalId
          ? prevCarrier.proposal
          : undefined;

      if (el.proposal.state === "submitted" && prevSameProposal?.state !== "submitted") {
        return {
          ok: false,
          message: `Proposal '${el.proposal.proposalId}' on '${el.id}' cannot transition to state 'submitted' directly; use submitProposals.`,
        };
      }
      if (
        el.proposal.linkedAnchorId !== undefined &&
        el.proposal.linkedAnchorId !== null &&
        prevSameProposal?.linkedAnchorId !== el.proposal.linkedAnchorId
      ) {
        return {
          ok: false,
          message: `Proposal '${el.proposal.proposalId}' on '${el.id}' cannot set or reassign server-owned linkedAnchorId '${el.proposal.linkedAnchorId}'.`,
        };
      }
      if (
        (prevCarrier?.proposal?.authorKind === "external" ||
          prevExternalProposalIds.has(el.proposal.proposalId)) &&
        el.proposal.authorKind !== "external"
      ) {
        return {
          ok: false,
          message: `Proposal '${el.proposal.proposalId}' on '${el.id}' cannot change authorKind from 'external' to '${el.proposal.authorKind}'.`,
        };
      }
    }
  }

  return { ok: true };
}

export function createCanvasTemplate(template: B3CanvasTemplate): B3CanvasDocumentV1 {
  const styleDefaults = { roughness: 0, fontFamily: "sans" } as const;

  if (template === "blank") {
    return {
      schemaVersion: CANVAS_SCHEMA_VERSION,
      preset: "freeform",
      styleDefaults,
      elements: {},
      zOrder: [],
    };
  }

  if (template === "freeform") {
    const elements: Record<string, B3CanvasElement> = {
      "frame-goals": {
        id: "frame-goals",
        type: "frame",
        title: "Goals & Context",
        x: 40,
        y: 40,
        w: 360,
        h: 300,
        color: "#3b82f6",
      },
      "frame-focus": {
        id: "frame-focus",
        type: "frame",
        title: "This Week Focus",
        x: 440,
        y: 40,
        w: 360,
        h: 300,
        color: "#10b981",
      },
      "frame-parking": {
        id: "frame-parking",
        type: "frame",
        title: "Parking Lot",
        x: 840,
        y: 40,
        w: 360,
        h: 300,
        color: "#8b5cf6",
      },
      "node-outcome": {
        id: "node-outcome",
        type: "node",
        shape: "card",
        title: "Primary Objective",
        body: "Summarize key milestone outcomes and owners.",
        status: "planned",
        frameId: "frame-goals",
        x: 68,
        y: 100,
        w: 280,
        h: 120,
      },
      "sticky-prompt": {
        id: "sticky-prompt",
        type: "sticky",
        text: "Drop notes here or tag the Coordinator when ready.",
        color: "yellow",
        attachedToId: "node-outcome",
        frameId: "frame-goals",
        linkedAnchorId: null,
        status: "draft",
        authorLabel: "Template",
        authorKind: "user",
        x: 68,
        y: 236,
        w: 200,
        h: 84,
      },
    };
    return {
      schemaVersion: CANVAS_SCHEMA_VERSION,
      preset: "freeform",
      styleDefaults,
      elements,
      zOrder: Object.keys(elements),
    };
  }

  if (template === "experiment_board") {
    const elements: Record<string, B3CanvasElement> = {
      "frame-inputs": {
        id: "frame-inputs",
        type: "frame",
        title: "Backbone & Data Mix",
        x: 40,
        y: 40,
        w: 320,
        h: 340,
        color: "#3b82f6",
      },
      "frame-recipe": {
        id: "frame-recipe",
        type: "frame",
        title: "Training Recipe",
        x: 400,
        y: 40,
        w: 320,
        h: 340,
        color: "#8b5cf6",
      },
      "frame-runs": {
        id: "frame-runs",
        type: "frame",
        title: "Active Runs & Ablations",
        x: 760,
        y: 40,
        w: 340,
        h: 340,
        color: "#10b981",
      },
      "node-backbone": {
        id: "node-backbone",
        type: "node",
        shape: "card",
        title: "Primary Backbone",
        status: "planned",
        fields: { params: "TBD", ctx_len: 32768 },
        frameId: "frame-inputs",
        x: 68,
        y: 104,
        w: 260,
        h: 112,
      },
      "node-recipe": {
        id: "node-recipe",
        type: "node",
        shape: "card",
        title: "Baseline Recipe",
        status: "planned",
        fields: { lr: "1e-4", batch: 256 },
        frameId: "frame-recipe",
        x: 428,
        y: 104,
        w: 260,
        h: 112,
      },
      "node-run-1": {
        id: "node-run-1",
        type: "node",
        shape: "card",
        title: "Run #1 (Baseline)",
        status: "planned",
        fields: { step: 0, eval_score: "pending" },
        frameId: "frame-runs",
        x: 788,
        y: 104,
        w: 280,
        h: 112,
      },
      "edge-backbone-recipe": {
        id: "edge-backbone-recipe",
        type: "edge",
        fromId: "node-backbone",
        toId: "node-recipe",
        lineStyle: "solid",
        directed: true,
      },
      "edge-recipe-run": {
        id: "edge-recipe-run",
        type: "edge",
        fromId: "node-recipe",
        toId: "node-run-1",
        lineStyle: "solid",
        directed: true,
      },
    };
    return {
      schemaVersion: CANVAS_SCHEMA_VERSION,
      preset: "experiment_board",
      styleDefaults,
      elements,
      zOrder: Object.keys(elements),
    };
  }

  const elements: Record<string, B3CanvasElement> = {
    "frame-ingest": {
      id: "frame-ingest",
      type: "frame",
      title: "1. Input & Extraction",
      x: 40,
      y: 40,
      w: 300,
      h: 260,
      color: "#3b82f6",
    },
    "frame-router": {
      id: "frame-router",
      type: "frame",
      title: "2. Routing & Execution",
      x: 380,
      y: 40,
      w: 300,
      h: 260,
      color: "#f59e0b",
    },
    "frame-eval": {
      id: "frame-eval",
      type: "frame",
      title: "3. Verification & Eval",
      x: 720,
      y: 40,
      w: 300,
      h: 260,
      color: "#10b981",
    },
    "node-extract": {
      id: "node-extract",
      type: "node",
      shape: "rounded",
      title: "Input Parser",
      status: "passed",
      frameId: "frame-ingest",
      x: 68,
      y: 112,
      w: 240,
      h: 110,
    },
    "node-route": {
      id: "node-route",
      type: "node",
      shape: "rounded",
      title: "Domain Router",
      status: "running",
      frameId: "frame-router",
      x: 408,
      y: 112,
      w: 240,
      h: 110,
    },
    "node-judge": {
      id: "node-judge",
      type: "node",
      shape: "rounded",
      title: "Eval Harness",
      status: "planned",
      frameId: "frame-eval",
      x: 748,
      y: 112,
      w: 240,
      h: 110,
    },
    "edge-extract-route": {
      id: "edge-extract-route",
      type: "edge",
      fromId: "node-extract",
      toId: "node-route",
      lineStyle: "solid",
      directed: true,
    },
    "edge-route-judge": {
      id: "edge-route-judge",
      type: "edge",
      fromId: "node-route",
      toId: "node-judge",
      lineStyle: "solid",
      directed: true,
    },
  };
  return {
    schemaVersion: CANVAS_SCHEMA_VERSION,
    preset: "dag",
    styleDefaults,
    elements,
    zOrder: Object.keys(elements),
  };
}

function boxesOverlap(a: Box, b: Box, margin: number): boolean {
  return (
    a.x < b.x + b.w + margin &&
    a.x + a.w + margin > b.x &&
    a.y < b.y + b.h + margin &&
    a.y + a.h + margin > b.y
  );
}

function getPositionedBox(el: B3CanvasElement): Box | null {
  if (el.type === "edge") return null;
  return { x: el.x, y: el.y, w: el.w, h: el.h };
}

function getElementFrameId(el: B3CanvasElement): string | null {
  if (el.type === "node" || el.type === "sticky" || el.type === "annotation") {
    return el.frameId ?? null;
  }
  return null;
}

function findNonOverlappingPosition(
  elements: Record<string, B3CanvasElement>,
  targetFrameId: string | null,
  width: number,
  height: number,
  excludeId?: string,
  preferred?: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } {
  const childObstacles: Array<Box> = [];
  const siblingFrames: Array<Box> = [];
  const rawFrame = targetFrameId !== null ? elements[targetFrameId] : undefined;
  const targetFrame = rawFrame !== undefined && rawFrame.type === "frame" ? rawFrame : undefined;

  for (const el of Object.values(elements)) {
    if (el.id === excludeId || el.type === "edge") continue;
    if (targetFrameId !== null) {
      if (el.type === "frame") {
        if (el.id !== targetFrameId) {
          siblingFrames.push({ x: el.x, y: el.y, w: el.w, h: el.h });
        }
        continue;
      }
      if (getElementFrameId(el) === targetFrameId) {
        childObstacles.push({ x: el.x, y: el.y, w: el.w, h: el.h });
      }
    } else {
      childObstacles.push({ x: el.x, y: el.y, w: el.w, h: el.h });
    }
  }

  const fits = (candidate: Box, checkSiblings: boolean): boolean => {
    if (childObstacles.some((box) => boxesOverlap(candidate, box, PLACEMENT_GAP / 2))) {
      return false;
    }
    if (checkSiblings && targetFrame !== undefined && siblingFrames.length > 0) {
      const grownFrame: Box = {
        x: targetFrame.x,
        y: targetFrame.y,
        w: Math.max(targetFrame.w, candidate.x + candidate.w + FRAME_PADDING_X - targetFrame.x),
        h: Math.max(targetFrame.h, candidate.y + candidate.h + FRAME_PADDING_Y - targetFrame.y),
      };
      if (siblingFrames.some((sib) => boxesOverlap(grownFrame, sib, 0))) {
        return false;
      }
    }
    return true;
  };

  if (preferred !== undefined) {
    for (let step = 0; step < 32; step += 1) {
      const candidate: Box = {
        x: Math.round(preferred.x),
        y: Math.round(preferred.y + step * (height + PLACEMENT_GAP)),
        w: width,
        h: height,
      };
      if (fits(candidate, true)) {
        return { x: candidate.x, y: candidate.y };
      }
    }
  }

  let originX = ROOT_ORIGIN_X;
  let originY = ROOT_ORIGIN_Y;
  let maxRowWidth = 1200;

  if (targetFrame !== undefined) {
    originX = targetFrame.x + FRAME_PADDING_X;
    originY = targetFrame.y + FRAME_HEADER_HEIGHT + FRAME_PADDING_Y;
    // Keep columns inside the target frame's width and grow downward first when clear.
    maxRowWidth = Math.max(width, targetFrame.w - FRAME_PADDING_X * 2);
  }

  const colStep = width + PLACEMENT_GAP;
  const rowStep = height + PLACEMENT_GAP;
  const cols = Math.max(1, Math.floor((maxRowWidth + PLACEMENT_GAP) / colStep));

  // Pass 1: columns within current width, growing downward, ensuring grown frame avoids siblings.
  for (let row = 0; row < 200; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const candidate: Box = {
        x: Math.round(originX + col * colStep),
        y: Math.round(originY + row * rowStep),
        w: width,
        h: height,
      };
      if (fits(candidate, true)) {
        return { x: candidate.x, y: candidate.y };
      }
    }
  }

  // Pass 2: if sibling frames block downward growth (e.g. dag_tb), expand rightward into clear columns.
  if (targetFrame !== undefined) {
    const existingRows = Math.max(
      1,
      Math.floor((targetFrame.h - FRAME_HEADER_HEIGHT - FRAME_PADDING_Y + PLACEMENT_GAP) / rowStep),
    );
    for (let col = cols; col < cols + 16; col += 1) {
      for (let row = 0; row < Math.max(existingRows, 8); row += 1) {
        const candidate: Box = {
          x: Math.round(originX + col * colStep),
          y: Math.round(originY + row * rowStep),
          w: width,
          h: height,
        };
        if (fits(candidate, true)) {
          return { x: candidate.x, y: candidate.y };
        }
      }
    }
  }

  // Pass 3: fallback to nearest slot avoiding child obstacles if siblings surround both below and right.
  for (let row = 0; row < 200; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const candidate: Box = {
        x: Math.round(originX + col * colStep),
        y: Math.round(originY + row * rowStep),
        w: width,
        h: height,
      };
      if (fits(candidate, false)) {
        return { x: candidate.x, y: candidate.y };
      }
    }
  }

  const maxBottom = childObstacles.reduce((acc, box) => Math.max(acc, box.y + box.h), originY);
  return { x: Math.round(originX), y: Math.round(maxBottom + PLACEMENT_GAP) };
}

function expandFrameToContain(
  elements: Record<string, B3CanvasElement>,
  frameId: string | null,
  child: Box,
): void {
  if (frameId === null) return;
  const frame = elements[frameId];
  if (frame === undefined || frame.type !== "frame") return;
  const minRight = child.x + child.w + FRAME_PADDING_X;
  const minBottom = child.y + child.h + FRAME_PADDING_Y;
  const nextW = Math.max(frame.w, minRight - frame.x);
  const nextH = Math.max(frame.h, minBottom - frame.y);
  if (nextW !== frame.w || nextH !== frame.h) {
    elements[frameId] = { ...frame, w: Math.round(nextW), h: Math.round(nextH) };
  }
}

function nextElementId(
  elements: Record<string, B3CanvasElement>,
  prefix: string,
  kind: string,
  counter: { value: number },
): string {
  while (true) {
    counter.value += 1;
    const candidate = `${prefix}-${kind}-${counter.value}`;
    if (!Object.hasOwn(elements, candidate)) {
      return candidate;
    }
  }
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

export function applyCanvasOps(
  doc: B3CanvasDocumentV1,
  ops: ReadonlyArray<CanvasOp>,
  opts?: ApplyCanvasOpsOptions,
): ApplyCanvasOpsResult {
  const prefix = opts?.idPrefix ?? "el";
  const elements: Record<string, B3CanvasElement> = {};
  for (const [key, value] of Object.entries(doc.elements)) {
    elements[key] = value;
  }
  let zOrder: Array<string> = [...doc.zOrder];

  const created = new Set<string>();
  const updated = new Set<string>();
  const deleted = new Set<string>();
  const idCounter = { value: Object.keys(elements).length };

  const recordCreate = (id: string) => {
    deleted.delete(id);
    created.add(id);
    if (!zOrder.includes(id)) {
      zOrder.push(id);
    }
  };
  const recordUpdate = (id: string) => {
    if (!created.has(id)) {
      updated.add(id);
    }
  };
  const recordDelete = (id: string) => {
    delete elements[id];
    zOrder = zOrder.filter((entry) => entry !== id);
    if (created.has(id)) {
      created.delete(id);
    } else {
      updated.delete(id);
      deleted.add(id);
    }
  };

  // Single removal path for delete_element, disconnect, and cascaded edges so no reference is left dangling.
  const removeElements = (initialIds: ReadonlyArray<string>) => {
    const removedSet = new Set<string>(initialIds);
    for (const candidate of Object.values(elements)) {
      if (
        candidate.type === "edge" &&
        (removedSet.has(candidate.fromId) || removedSet.has(candidate.toId))
      ) {
        removedSet.add(candidate.id);
      }
    }
    for (const id of removedSet) {
      if (Object.hasOwn(elements, id)) {
        recordDelete(id);
      }
    }
    for (const candidate of Object.values(elements)) {
      let current: B3CanvasElement = candidate;
      let changed = false;
      if (
        (current.type === "node" || current.type === "sticky" || current.type === "annotation") &&
        current.frameId !== undefined &&
        current.frameId !== null &&
        removedSet.has(current.frameId)
      ) {
        current = { ...current, frameId: null };
        changed = true;
      }
      if (
        current.type === "sticky" &&
        current.attachedToId !== undefined &&
        current.attachedToId !== null &&
        removedSet.has(current.attachedToId)
      ) {
        current = { ...current, attachedToId: null };
        changed = true;
      }
      if (
        (current.type === "node" || current.type === "edge") &&
        current.proposal?.targetElementId !== undefined &&
        current.proposal.targetElementId !== null &&
        removedSet.has(current.proposal.targetElementId)
      ) {
        current = {
          ...current,
          proposal: { ...current.proposal, targetElementId: null },
        };
        changed = true;
      }
      if (changed) {
        elements[current.id] = current;
        recordUpdate(current.id);
      }
    }
  };

  const syncMovedAttachedStickies = (
    targetId: string,
    targetFrameId: string | null,
    dx: number,
    dy: number,
  ) => {
    if (dx === 0 && dy === 0) return;
    for (const candidate of Object.values(elements)) {
      if (candidate.type === "sticky" && candidate.attachedToId === targetId) {
        const movedSticky: B3CanvasStickyElement = {
          ...candidate,
          frameId: targetFrameId,
          x: candidate.x + dx,
          y: candidate.y + dy,
        };
        elements[candidate.id] = movedSticky;
        expandFrameToContain(elements, targetFrameId, {
          x: movedSticky.x,
          y: movedSticky.y,
          w: movedSticky.w,
          h: movedSticky.h,
        });
        recordUpdate(candidate.id);
      }
    }
  };

  for (let opIndex = 0; opIndex < ops.length; opIndex += 1) {
    const op = ops[opIndex]!;

    switch (op.op) {
      case "upsert_frame": {
        const id = op.id ?? nextElementId(elements, prefix, "frame", idCounter);
        if (FORBIDDEN_KEYS.has(id)) {
          return { ok: false, opIndex, code: "forbidden_key", message: `Reserved id '${id}'.` };
        }
        const existing = Object.hasOwn(elements, id) ? elements[id] : undefined;
        if (existing !== undefined && existing.type !== "frame") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `Element '${id}' already exists with type '${existing.type}', expected 'frame'.`,
          };
        }
        const w = op.w ?? existing?.w ?? DEFAULT_FRAME_W;
        const h = op.h ?? existing?.h ?? DEFAULT_FRAME_H;
        let x = op.x ?? existing?.x;
        let y = op.y ?? existing?.y;
        if (x === undefined || y === undefined) {
          const placed = findNonOverlappingPosition(elements, null, w, h, id);
          x = x ?? placed.x;
          y = y ?? placed.y;
        }
        const color = op.color === null ? undefined : (op.color ?? existing?.color);
        const tags = op.tags ?? existing?.tags;
        const nextFrame: B3CanvasFrameElement = stripUndefined({
          id,
          type: "frame" as const,
          title: op.title,
          x,
          y,
          w,
          h,
          color,
          tags,
        });
        elements[id] = nextFrame;
        if (existing === undefined) {
          // Place new frames behind existing nodes/stickies in zOrder so children remain selectable above frames.
          zOrder = [id, ...zOrder.filter((entry) => entry !== id)];
          created.add(id);
          deleted.delete(id);
        } else {
          recordUpdate(id);
        }
        break;
      }

      case "upsert_node": {
        const id = op.id ?? nextElementId(elements, prefix, "node", idCounter);
        if (FORBIDDEN_KEYS.has(id)) {
          return { ok: false, opIndex, code: "forbidden_key", message: `Reserved id '${id}'.` };
        }
        const existing = Object.hasOwn(elements, id) ? elements[id] : undefined;
        if (existing !== undefined && existing.type !== "node") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `Element '${id}' already exists with type '${existing.type}', expected 'node'.`,
          };
        }
        const targetFrameId = op.frameId !== undefined ? op.frameId : (existing?.frameId ?? null);
        if (targetFrameId !== null) {
          const frame = Object.hasOwn(elements, targetFrameId)
            ? elements[targetFrameId]
            : undefined;
          if (frame === undefined || frame.type !== "frame") {
            return {
              ok: false,
              opIndex,
              code: "invalid_reference",
              message: `Node '${id}' references missing or non-frame frameId '${targetFrameId}'.`,
            };
          }
        }
        const w = op.w ?? existing?.w ?? DEFAULT_NODE_W;
        const h = op.h ?? existing?.h ?? DEFAULT_NODE_H;
        const frameChanged =
          existing !== undefined &&
          op.frameId !== undefined &&
          op.frameId !== (existing.frameId ?? null);
        let x = op.x ?? (frameChanged ? undefined : existing?.x);
        let y = op.y ?? (frameChanged ? undefined : existing?.y);
        if (x === undefined || y === undefined) {
          const placed = findNonOverlappingPosition(elements, targetFrameId, w, h, id);
          x = x ?? placed.x;
          y = y ?? placed.y;
        }
        const nextFields: Readonly<Record<string, B3CanvasFieldValue>> | undefined =
          op.fields !== undefined ? op.fields : existing?.fields;
        const body = op.body === null ? undefined : (op.body ?? existing?.body);
        const status = op.status === null ? undefined : (op.status ?? existing?.status);
        const codeRef: B3CanvasCodeRef | undefined =
          op.codeRef === null ? undefined : (op.codeRef ?? existing?.codeRef);
        const color = op.color === null ? undefined : (op.color ?? existing?.color);
        const proposal: B3CanvasProposalMeta | undefined =
          op.proposal === null ? undefined : (op.proposal ?? existing?.proposal);

        const nextNode: B3CanvasNodeElement = stripUndefined({
          id,
          type: "node" as const,
          shape: op.shape ?? existing?.shape ?? "card",
          title: op.title,
          body,
          status,
          fields: nextFields,
          codeRef,
          frameId: targetFrameId,
          x,
          y,
          w,
          h,
          color,
          proposal,
        });
        elements[id] = nextNode;
        expandFrameToContain(elements, targetFrameId, { x, y, w, h });
        if (existing === undefined) {
          recordCreate(id);
        } else {
          recordUpdate(id);
          if (frameChanged) {
            syncMovedAttachedStickies(id, targetFrameId, x - existing.x, y - existing.y);
          }
        }
        break;
      }

      case "update_fields": {
        const existing = Object.hasOwn(elements, op.id) ? elements[op.id] : undefined;
        if (existing === undefined) {
          return {
            ok: false,
            opIndex,
            code: "not_found",
            message: `Element '${op.id}' not found.`,
          };
        }
        if (existing.type !== "node") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `update_fields requires a 'node', but '${op.id}' is '${existing.type}'.`,
          };
        }
        const mergedFields: Record<string, B3CanvasFieldValue> = { ...existing.fields };
        if (op.set !== undefined) {
          for (const [k, v] of Object.entries(op.set)) {
            if (FORBIDDEN_KEYS.has(k)) {
              return {
                ok: false,
                opIndex,
                code: "forbidden_key",
                message: `Reserved field key '${k}'.`,
              };
            }
            mergedFields[k] = v;
          }
        }
        if (op.remove !== undefined) {
          for (const k of op.remove) {
            delete mergedFields[k];
          }
        }
        const hasFields = Object.keys(mergedFields).length > 0;
        const nextNode: B3CanvasNodeElement = stripUndefined({
          ...existing,
          title: op.title ?? existing.title,
          body: op.body === null ? undefined : (op.body ?? existing.body),
          status: op.status === null ? undefined : (op.status ?? existing.status),
          codeRef: op.codeRef === null ? undefined : (op.codeRef ?? existing.codeRef),
          fields: hasFields ? mergedFields : undefined,
        });
        elements[op.id] = nextNode;
        recordUpdate(op.id);
        break;
      }

      case "move_to_frame": {
        const existing = Object.hasOwn(elements, op.id) ? elements[op.id] : undefined;
        if (existing === undefined) {
          return {
            ok: false,
            opIndex,
            code: "not_found",
            message: `Element '${op.id}' not found.`,
          };
        }
        if (existing.type === "frame" || existing.type === "edge") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `Cannot move '${existing.type}' element '${op.id}' into a frame.`,
          };
        }
        if (op.frameId !== null) {
          const frame = Object.hasOwn(elements, op.frameId) ? elements[op.frameId] : undefined;
          if (frame === undefined || frame.type !== "frame") {
            return {
              ok: false,
              opIndex,
              code: "invalid_reference",
              message: `Target frameId '${op.frameId}' does not exist or is not a frame.`,
            };
          }
        }
        let nextX = op.x;
        let nextY = op.y;
        if (nextX === undefined || nextY === undefined) {
          const placed = findNonOverlappingPosition(
            elements,
            op.frameId,
            existing.w,
            existing.h,
            existing.id,
          );
          nextX = nextX ?? placed.x;
          nextY = nextY ?? placed.y;
        }
        const dx = nextX - existing.x;
        const dy = nextY - existing.y;
        elements[op.id] = {
          ...existing,
          frameId: op.frameId,
          x: nextX,
          y: nextY,
        };
        expandFrameToContain(elements, op.frameId, {
          x: nextX,
          y: nextY,
          w: existing.w,
          h: existing.h,
        });
        recordUpdate(op.id);
        syncMovedAttachedStickies(existing.id, op.frameId, dx, dy);
        break;
      }

      case "connect": {
        const from = Object.hasOwn(elements, op.fromId) ? elements[op.fromId] : undefined;
        const to = Object.hasOwn(elements, op.toId) ? elements[op.toId] : undefined;
        if (from === undefined || from.type === "edge") {
          return {
            ok: false,
            opIndex,
            code: "invalid_reference",
            message: `Edge fromId '${op.fromId}' does not reference a valid element.`,
          };
        }
        if (to === undefined || to.type === "edge") {
          return {
            ok: false,
            opIndex,
            code: "invalid_reference",
            message: `Edge toId '${op.toId}' does not reference a valid element.`,
          };
        }
        const id = op.id ?? nextElementId(elements, prefix, "edge", idCounter);
        if (FORBIDDEN_KEYS.has(id)) {
          return { ok: false, opIndex, code: "forbidden_key", message: `Reserved id '${id}'.` };
        }
        const existing = Object.hasOwn(elements, id) ? elements[id] : undefined;
        if (existing !== undefined && existing.type !== "edge") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `Element '${id}' already exists with type '${existing.type}', expected 'edge'.`,
          };
        }
        const label = op.label === null ? undefined : (op.label ?? existing?.label);
        const proposal = op.proposal === null ? undefined : (op.proposal ?? existing?.proposal);
        const nextEdge: B3CanvasEdgeElement = stripUndefined({
          id,
          type: "edge" as const,
          fromId: op.fromId,
          toId: op.toId,
          label,
          lineStyle: op.lineStyle ?? existing?.lineStyle ?? "solid",
          directed: op.directed ?? existing?.directed ?? true,
          waypoints: op.waypoints ?? existing?.waypoints,
          proposal,
        });
        elements[id] = nextEdge;
        if (existing === undefined) {
          recordCreate(id);
        } else {
          recordUpdate(id);
        }
        break;
      }

      case "disconnect": {
        if (op.id !== undefined) {
          const existing = Object.hasOwn(elements, op.id) ? elements[op.id] : undefined;
          if (existing === undefined) {
            return {
              ok: false,
              opIndex,
              code: "not_found",
              message: `Edge '${op.id}' not found.`,
            };
          }
          if (existing.type !== "edge") {
            return {
              ok: false,
              opIndex,
              code: "type_mismatch",
              message: `Element '${op.id}' is '${existing.type}', expected 'edge'.`,
            };
          }
          removeElements([op.id]);
        } else if (op.fromId !== undefined && op.toId !== undefined) {
          const matching = Object.values(elements).filter(
            (el): el is B3CanvasEdgeElement =>
              el.type === "edge" && el.fromId === op.fromId && el.toId === op.toId,
          );
          if (matching.length === 0) {
            return {
              ok: false,
              opIndex,
              code: "not_found",
              message: `No edge connecting '${op.fromId}' -> '${op.toId}' was found.`,
            };
          }
          removeElements(matching.map((edge) => edge.id));
        } else {
          return {
            ok: false,
            opIndex,
            code: "invalid_op",
            message: "disconnect requires either 'id' or both 'fromId' and 'toId'.",
          };
        }
        break;
      }

      case "add_sticky": {
        const id = op.id ?? nextElementId(elements, prefix, "sticky", idCounter);
        if (FORBIDDEN_KEYS.has(id)) {
          return { ok: false, opIndex, code: "forbidden_key", message: `Reserved id '${id}'.` };
        }
        const existing = Object.hasOwn(elements, id) ? elements[id] : undefined;
        if (existing !== undefined && existing.type !== "sticky") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `Element '${id}' already exists with type '${existing.type}', expected 'sticky'.`,
          };
        }
        const attachedToId =
          op.attachedToId !== undefined ? op.attachedToId : (existing?.attachedToId ?? null);
        const attachedTarget =
          attachedToId !== null && Object.hasOwn(elements, attachedToId)
            ? elements[attachedToId]
            : undefined;
        if (attachedToId !== null && (attachedTarget === undefined || attachedToId === id)) {
          return {
            ok: false,
            opIndex,
            code: "invalid_reference",
            message: `Sticky '${id}' references invalid attachedToId '${attachedToId}'.`,
          };
        }
        let targetFrameId = op.frameId !== undefined ? op.frameId : (existing?.frameId ?? null);
        if (op.frameId === undefined && targetFrameId === null && attachedTarget !== undefined) {
          targetFrameId =
            attachedTarget.type === "frame" ? attachedTarget.id : getElementFrameId(attachedTarget);
        }
        if (targetFrameId !== null) {
          const frame = Object.hasOwn(elements, targetFrameId)
            ? elements[targetFrameId]
            : undefined;
          if (frame === undefined || frame.type !== "frame") {
            return {
              ok: false,
              opIndex,
              code: "invalid_reference",
              message: `Sticky '${id}' references invalid frameId '${targetFrameId}'.`,
            };
          }
        }
        const w = op.w ?? existing?.w ?? DEFAULT_STICKY_W;
        const h = op.h ?? existing?.h ?? DEFAULT_STICKY_H;
        let x = op.x ?? existing?.x;
        let y = op.y ?? existing?.y;
        if (x === undefined || y === undefined) {
          const targetBox = attachedTarget !== undefined ? getPositionedBox(attachedTarget) : null;
          let preferred: { readonly x: number; readonly y: number } | undefined;
          if (targetBox !== null) {
            const rightCandidateX = targetBox.x + targetBox.w + 16;
            const targetFrame = targetFrameId !== null ? elements[targetFrameId] : undefined;
            const fitsRightInsideFrame =
              targetFrame === undefined ||
              targetFrame.type !== "frame" ||
              rightCandidateX + w + FRAME_PADDING_X <= targetFrame.x + targetFrame.w;
            preferred = fitsRightInsideFrame
              ? { x: rightCandidateX, y: targetBox.y }
              : { x: targetBox.x, y: targetBox.y + targetBox.h + 16 };
          }
          const placed = findNonOverlappingPosition(elements, targetFrameId, w, h, id, preferred);
          x = x ?? placed.x;
          y = y ?? placed.y;
        }
        const nextSticky: B3CanvasStickyElement = {
          id,
          type: "sticky",
          text: op.text,
          color: op.color ?? existing?.color ?? "yellow",
          attachedToId,
          frameId: targetFrameId,
          linkedAnchorId:
            op.linkedAnchorId !== undefined
              ? op.linkedAnchorId
              : (existing?.linkedAnchorId ?? null),
          status: op.status ?? existing?.status ?? "draft",
          authorLabel: op.authorLabel ?? existing?.authorLabel ?? "User",
          authorKind: op.authorKind ?? existing?.authorKind ?? "user",
          x,
          y,
          w,
          h,
        };
        elements[id] = nextSticky;
        expandFrameToContain(elements, targetFrameId, { x, y, w, h });
        if (existing === undefined) {
          recordCreate(id);
        } else {
          recordUpdate(id);
        }
        break;
      }

      case "delete_element": {
        if (!Object.hasOwn(elements, op.id)) {
          return {
            ok: false,
            opIndex,
            code: "not_found",
            message: `Element '${op.id}' not found.`,
          };
        }
        removeElements([op.id]);
        break;
      }

      case "set_proposal": {
        const existing = Object.hasOwn(elements, op.id) ? elements[op.id] : undefined;
        if (existing === undefined) {
          return {
            ok: false,
            opIndex,
            code: "not_found",
            message: `Element '${op.id}' not found.`,
          };
        }
        if (existing.type !== "node" && existing.type !== "edge") {
          return {
            ok: false,
            opIndex,
            code: "type_mismatch",
            message: `set_proposal is only supported on 'node' and 'edge', not '${existing.type}'.`,
          };
        }
        if (
          op.proposal !== null &&
          op.proposal.targetElementId !== undefined &&
          op.proposal.targetElementId !== null &&
          !Object.hasOwn(elements, op.proposal.targetElementId)
        ) {
          return {
            ok: false,
            opIndex,
            code: "invalid_reference",
            message: `Proposal targetElementId '${op.proposal.targetElementId}' does not exist.`,
          };
        }
        const nextElement = stripUndefined({
          ...existing,
          proposal: op.proposal === null ? undefined : op.proposal,
        });
        elements[op.id] = nextElement;
        recordUpdate(op.id);
        break;
      }
    }
  }

  const nextDoc: B3CanvasDocumentV1 = {
    schemaVersion: doc.schemaVersion,
    preset: doc.preset,
    styleDefaults: doc.styleDefaults,
    elements,
    zOrder,
  };

  const validated = validateCanvasDocument(nextDoc);
  if (!validated.ok) {
    return {
      ok: false,
      opIndex: Math.max(0, ops.length - 1),
      code: validated.code,
      message: validated.message,
    };
  }

  return {
    ok: true,
    document: validated.document,
    createdIds: Array.from(created).sort(),
    updatedIds: Array.from(updated).sort(),
    deletedIds: Array.from(deleted).sort(),
  };
}

function orderedElements(doc: B3CanvasDocumentV1): ReadonlyArray<B3CanvasElement> {
  const result: Array<B3CanvasElement> = [];
  const seen = new Set<string>();
  for (const id of doc.zOrder) {
    if (Object.hasOwn(doc.elements, id) && !seen.has(id)) {
      result.push(doc.elements[id]!);
      seen.add(id);
    }
  }
  for (const id of Object.keys(doc.elements).sort()) {
    if (!seen.has(id)) {
      result.push(doc.elements[id]!);
    }
  }
  return result;
}

export function extractCanvasSearchableText(doc: B3CanvasDocumentV1): string {
  const lines: Array<string> = [];
  const push = (value: string | undefined | null) => {
    if (value !== undefined && value !== null && value.length > 0) {
      lines.push(value);
    }
  };

  const pushProposal = (proposal: B3CanvasProposalMeta | undefined) => {
    if (proposal === undefined) return;
    push(proposal.authorLabel);
    push(proposal.rationale);
    const patch = proposal.proposedPatch;
    if (patch === undefined) return;
    push(patch.title);
    push(patch.body);
    push(patch.label);
    push(patch.frameId);
    push(patch.fromId);
    push(patch.toId);
    if (patch.fields !== undefined) {
      for (const key of Object.keys(patch.fields).sort()) {
        const val = patch.fields[key];
        if (typeof val === "string") {
          push(`${key}: ${val}`);
        } else if (val !== undefined && val !== null) {
          push(`${key}: ${String(val)}`);
        }
      }
    }
    if (patch.codeRef !== undefined && patch.codeRef !== null) {
      push(patch.codeRef.path);
      push(patch.codeRef.symbol);
    }
  };

  for (const el of orderedElements(doc)) {
    switch (el.type) {
      case "frame":
        push(el.title);
        if (el.tags !== undefined) {
          for (const tag of el.tags) push(tag);
        }
        break;
      case "node":
        push(el.title);
        push(el.body);
        if (el.fields !== undefined) {
          for (const key of Object.keys(el.fields).sort()) {
            const val = el.fields[key];
            if (typeof val === "string") {
              push(`${key}: ${val}`);
            } else if (val !== undefined) {
              push(`${key}: ${String(val)}`);
            }
          }
        }
        if (el.codeRef !== undefined) {
          push(el.codeRef.path);
          push(el.codeRef.symbol);
        }
        pushProposal(el.proposal);
        break;
      case "sticky":
        push(el.text);
        push(el.authorLabel);
        break;
      case "edge":
        push(el.label);
        pushProposal(el.proposal);
        break;
      case "annotation":
        push(el.text);
        break;
    }
  }

  return lines.join("\n");
}

function isActionableSticky(el: B3CanvasStickyElement): boolean {
  return el.status === "draft" || el.status === "sent_to_agent";
}

function isActionableProposal(proposal: B3CanvasProposalMeta | undefined): boolean {
  return proposal !== undefined && (proposal.state === "draft" || proposal.state === "submitted");
}

export function buildCanvasInspection(
  doc: B3CanvasDocumentV1,
  opts?: CanvasInspectionOptions,
): CanvasInspectionResult {
  const filteredFrameId = opts?.frameId ?? null;
  const onlyActionable = opts?.onlyActionable ?? false;
  const includeAnnotations = opts?.includeAnnotations ?? false;
  const fullBody = opts?.fullBody ?? false;
  const bodyMaxChars = opts?.bodyMaxChars ?? DEFAULT_CANVAS_INSPECT_BODY_MAX_CHARS;

  const all = orderedElements(doc);
  let totalFrames = 0;
  let totalNodes = 0;
  let totalEdges = 0;
  let totalStickies = 0;
  let totalAnnotations = 0;
  let totalProposals = 0;
  let actionableStickies = 0;
  let actionableProposals = 0;

  const frameNodeCounts = new Map<string, number>();
  const frameStickyCounts = new Map<string, number>();

  for (const el of all) {
    switch (el.type) {
      case "frame":
        totalFrames += 1;
        break;
      case "node":
        totalNodes += 1;
        if (el.frameId) {
          frameNodeCounts.set(el.frameId, (frameNodeCounts.get(el.frameId) ?? 0) + 1);
        }
        if (el.proposal !== undefined) {
          totalProposals += 1;
          if (isActionableProposal(el.proposal)) actionableProposals += 1;
        }
        break;
      case "edge":
        totalEdges += 1;
        if (el.proposal !== undefined) {
          totalProposals += 1;
          if (isActionableProposal(el.proposal)) actionableProposals += 1;
        }
        break;
      case "sticky":
        totalStickies += 1;
        if (el.frameId) {
          frameStickyCounts.set(el.frameId, (frameStickyCounts.get(el.frameId) ?? 0) + 1);
        }
        if (isActionableSticky(el)) actionableStickies += 1;
        break;
      case "annotation":
        totalAnnotations += 1;
        break;
    }
  }

  const matchesFrame = (el: B3CanvasElement): boolean => {
    if (filteredFrameId === null) return true;
    if (el.type === "frame") return el.id === filteredFrameId;
    if (el.type === "edge") return false;
    return (el.frameId ?? null) === filteredFrameId;
  };

  const baseIncludedIds = new Set<string>();
  for (const el of all) {
    if (el.type !== "edge" && matchesFrame(el)) {
      baseIncludedIds.add(el.id);
    }
  }
  for (const el of all) {
    if (
      el.type === "edge" &&
      (filteredFrameId === null || baseIncludedIds.has(el.fromId) || baseIncludedIds.has(el.toId))
    ) {
      baseIncludedIds.add(el.id);
    }
  }

  let includedIds = baseIncludedIds;
  if (onlyActionable) {
    const actionableIds = new Set<string>();
    const referencedFrames = new Set<string>();
    for (const el of all) {
      if (!baseIncludedIds.has(el.id)) continue;
      if (el.type === "sticky" && isActionableSticky(el)) {
        actionableIds.add(el.id);
        if (el.attachedToId) actionableIds.add(el.attachedToId);
        if (el.frameId) referencedFrames.add(el.frameId);
      } else if ((el.type === "node" || el.type === "edge") && isActionableProposal(el.proposal)) {
        actionableIds.add(el.id);
        if (el.proposal?.targetElementId) actionableIds.add(el.proposal.targetElementId);
        if (el.type === "node" && el.frameId) referencedFrames.add(el.frameId);
        if (el.type === "edge") {
          actionableIds.add(el.fromId);
          actionableIds.add(el.toId);
        }
      }
    }
    for (const id of Array.from(actionableIds)) {
      const target = doc.elements[id];
      if (target !== undefined) {
        const fid = getElementFrameId(target);
        if (fid !== null) referencedFrames.add(fid);
      }
    }
    for (const fid of referencedFrames) {
      actionableIds.add(fid);
    }
    includedIds = actionableIds;
  }

  const frames: Array<CanvasInspectionFrame> = [];
  const nodes: Array<CanvasInspectionNode> = [];
  const edges: Array<CanvasInspectionEdge> = [];
  const stickies: Array<CanvasInspectionSticky> = [];
  const proposals: Array<CanvasInspectionProposal> = [];
  const annotations: Array<CanvasInspectionAnnotation> = [];
  let truncatedBodies = 0;

  const truncateText = (text: string | undefined): string | undefined => {
    if (fullBody || text === undefined || text.length <= bodyMaxChars) return text;
    return `${text.slice(0, Math.max(0, bodyMaxChars - 1))}…`;
  };

  const boundProposalForInspection = (
    proposal: B3CanvasProposalMeta | undefined,
  ): B3CanvasProposalMeta | undefined => {
    if (proposal === undefined) return undefined;
    const rationale = truncateText(proposal.rationale);
    const patch = proposal.proposedPatch;
    let boundedPatch = patch;
    if (patch !== undefined && !fullBody) {
      const nextBody = typeof patch.body === "string" ? truncateText(patch.body) : patch.body;
      const nextFields =
        patch.fields !== undefined
          ? Object.fromEntries(
              Object.entries(patch.fields).map(([k, v]) => [
                k,
                typeof v === "string" ? truncateText(v)! : v,
              ]),
            )
          : undefined;
      boundedPatch = stripUndefined({
        ...patch,
        body: nextBody,
        fields: nextFields,
      });
    }
    return stripUndefined({
      ...proposal,
      rationale,
      proposedPatch: boundedPatch,
    });
  };

  for (const el of all) {
    if (!includedIds.has(el.id)) continue;

    switch (el.type) {
      case "frame":
        frames.push(
          stripUndefined({
            id: el.id,
            title: el.title,
            color: el.color,
            tags: el.tags,
            nodeCount: frameNodeCounts.get(el.id) ?? 0,
            stickyCount: frameStickyCounts.get(el.id) ?? 0,
          }),
        );
        break;
      case "node": {
        let body = el.body;
        let bodyTruncated: boolean | undefined;
        if (!fullBody && body !== undefined && body.length > bodyMaxChars) {
          body = `${body.slice(0, Math.max(0, bodyMaxChars - 1))}…`;
          bodyTruncated = true;
          truncatedBodies += 1;
        }
        const boundedProposal = boundProposalForInspection(el.proposal);
        const trustLevel =
          boundedProposal !== undefined
            ? canvasTrustLevelForAuthor(boundedProposal.authorKind)
            : undefined;
        nodes.push(
          stripUndefined({
            id: el.id,
            shape: el.shape,
            title: el.title,
            body,
            bodyTruncated,
            status: el.status,
            fields: el.fields,
            codeRef: el.codeRef,
            frameId: el.frameId ?? null,
            proposal: boundedProposal,
            trustLevel,
          }),
        );
        if (
          boundedProposal !== undefined &&
          (!onlyActionable || isActionableProposal(boundedProposal))
        ) {
          proposals.push(
            stripUndefined({
              proposalId: boundedProposal.proposalId,
              elementId: el.id,
              elementType: "node" as const,
              state: boundedProposal.state,
              action: boundedProposal.action,
              targetElementId: boundedProposal.targetElementId ?? null,
              rationale: boundedProposal.rationale,
              linkedAnchorId: boundedProposal.linkedAnchorId ?? null,
              authorLabel: boundedProposal.authorLabel,
              authorKind: boundedProposal.authorKind,
              trustLevel: canvasTrustLevelForAuthor(boundedProposal.authorKind),
              createdAt: boundedProposal.createdAt,
            }),
          );
        }
        break;
      }
      case "edge": {
        const boundedProposal = boundProposalForInspection(el.proposal);
        const trustLevel =
          boundedProposal !== undefined
            ? canvasTrustLevelForAuthor(boundedProposal.authorKind)
            : undefined;
        edges.push(
          stripUndefined({
            id: el.id,
            fromId: el.fromId,
            toId: el.toId,
            label: el.label,
            lineStyle: el.lineStyle,
            directed: el.directed,
            proposal: boundedProposal,
            trustLevel,
          }),
        );
        if (
          boundedProposal !== undefined &&
          (!onlyActionable || isActionableProposal(boundedProposal))
        ) {
          proposals.push(
            stripUndefined({
              proposalId: boundedProposal.proposalId,
              elementId: el.id,
              elementType: "edge" as const,
              state: boundedProposal.state,
              action: boundedProposal.action,
              targetElementId: boundedProposal.targetElementId ?? null,
              rationale: boundedProposal.rationale,
              linkedAnchorId: boundedProposal.linkedAnchorId ?? null,
              authorLabel: boundedProposal.authorLabel,
              authorKind: boundedProposal.authorKind,
              trustLevel: canvasTrustLevelForAuthor(boundedProposal.authorKind),
              createdAt: boundedProposal.createdAt,
            }),
          );
        }
        break;
      }
      case "sticky":
        stickies.push({
          id: el.id,
          text: el.text,
          color: el.color,
          status: el.status,
          attachedToId: el.attachedToId ?? null,
          frameId: el.frameId ?? null,
          linkedAnchorId: el.linkedAnchorId ?? null,
          authorLabel: el.authorLabel,
          authorKind: el.authorKind,
          trustLevel: canvasTrustLevelForAuthor(el.authorKind),
        });
        break;
      case "annotation":
        if (includeAnnotations) {
          const ann: B3CanvasAnnotationElement = el;
          annotations.push(
            stripUndefined({
              id: ann.id,
              subtype: ann.subtype,
              frameId: ann.frameId ?? null,
              text: ann.text,
            }),
          );
        }
        break;
    }
  }

  return {
    meta: {
      schemaVersion: doc.schemaVersion,
      preset: doc.preset,
      styleDefaults: doc.styleDefaults,
      elementCounts: {
        total: all.length,
        frames: totalFrames,
        nodes: totalNodes,
        edges: totalEdges,
        stickies: totalStickies,
        annotations: totalAnnotations,
        proposals: totalProposals,
        actionableStickies,
        actionableProposals,
      },
      filteredFrameId,
      onlyActionable,
      truncatedBodies,
    },
    frames,
    nodes,
    edges,
    stickies,
    proposals,
    annotations,
  };
}
