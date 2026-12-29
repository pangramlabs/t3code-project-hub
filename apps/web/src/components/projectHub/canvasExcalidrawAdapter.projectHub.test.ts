import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import {
  createCanvasTemplate,
  validateCanvasDocument,
  validateCanvasSubmissionProvenance,
} from "@t3tools/shared/canvasSchema";
import { describe, expect, it } from "vite-plus/test";

import {
  b3DocumentToExcalidrawElements,
  createQuickStickyInDocument,
  excalidrawElementsToB3Document,
  getSelectedB3ElementId,
  parseCanvasAnchorSelector,
  prepareRestoredCanvasDocument,
  type ExcalidrawElementLike,
} from "./canvasExcalidrawAdapter";

describe("canvasExcalidrawAdapter", () => {
  it("round-trips structured experiment board preserving fields, status, frames, and edges", () => {
    const original = createCanvasTemplate("experiment_board");
    const exElements = b3DocumentToExcalidrawElements(original, { theme: "dark" });

    // Every node produces shape + bound text; crisp FigJam default roughness is 0.
    const backboneShape = exElements.find((el) => el.id === "node-backbone");
    expect(backboneShape).toBeDefined();
    expect(backboneShape?.roughness).toBe(0);
    expect(backboneShape?.frameId).toBe("frame-inputs");

    const roundTripped = excalidrawElementsToB3Document(exElements, original, {
      mode: "edit",
      nowIso: "2026-12-29T12:00:00.000Z",
    });
    const validated = validateCanvasDocument(roundTripped);
    expect(validated.ok).toBe(true);

    const node = roundTripped.elements["node-backbone"];
    expect(node?.type).toBe("node");
    if (node?.type === "node") {
      expect(node.title).toBe("Primary Backbone");
      expect(node.status).toBe("planned");
      expect(node.fields).toEqual({ params: "TBD", ctx_len: 32768 });
      expect(node.frameId).toBe("frame-inputs");
    }

    const edge = roundTripped.elements["edge-backbone-recipe"];
    expect(edge?.type).toBe("edge");
    if (edge?.type === "edge") {
      expect(edge.fromId).toBe("node-backbone");
      expect(edge.toId).toBe("node-recipe");
      expect(edge.directed).toBe(true);
    }
  });

  it("styles active proposals distinctly and hides inactive rejected add proposals", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-add": {
          id: "n-add",
          type: "node",
          shape: "rounded",
          title: "Proposed Cache",
          x: 40,
          y: 40,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "prop-add",
            state: "draft",
            action: "add",
            targetElementId: null,
            authorLabel: "You",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
        "n-del": {
          id: "n-del",
          type: "node",
          shape: "rounded",
          title: "Legacy Step",
          x: 320,
          y: 40,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "prop-del",
            state: "submitted",
            action: "delete",
            targetElementId: "n-del",
            linkedAnchorId: "anchor-1",
            authorLabel: "You",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
        "n-rejected": {
          id: "n-rejected",
          type: "node",
          shape: "rounded",
          title: "Rejected Add",
          x: 600,
          y: 40,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "prop-rej",
            state: "rejected",
            action: "add",
            targetElementId: null,
            authorLabel: "You",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
      },
      zOrder: ["n-add", "n-del", "n-rejected"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" });
    const added = ex.find((el) => el.id === "n-add");
    const deleted = ex.find((el) => el.id === "n-del");
    const deletedText = ex.find((el) => el.containerId === "n-del");
    const rejected = ex.find((el) => el.id === "n-rejected");

    expect(added?.strokeStyle).toBe("dashed");
    expect(deleted?.strokeStyle).toBe("dashed");
    expect(deleted?.opacity).toBeLessThan(80);
    expect(deletedText?.text).toContain("[DELETE]");
    expect(rejected).toBeUndefined();
  });

  it("tags newly drawn elements as draft proposals in propose mode and normalizes unbound arrows", () => {
    const base = createCanvasTemplate("blank");
    let seq = 0;
    const drawn: ReadonlyArray<ExcalidrawElementLike> = [
      {
        id: "new-node-1",
        type: "rectangle",
        x: 100,
        y: 120,
        width: 200,
        height: 90,
        angle: 0,
        strokeColor: "#38bdf8",
        backgroundColor: "#171c28",
        fillStyle: "solid",
        strokeWidth: 1.5,
        strokeStyle: "solid",
        roundness: { type: 3 },
        roughness: 0,
        opacity: 100,
        seed: 1,
        version: 1,
        versionNonce: 1,
        index: null,
        isDeleted: false,
        groupIds: [],
        frameId: null,
        boundElements: [{ id: "new-node-1-text", type: "text" }],
        updated: 1,
        link: null,
        locked: false,
      },
      {
        id: "new-node-1-text",
        type: "text",
        x: 108,
        y: 128,
        width: 180,
        height: 40,
        angle: 0,
        strokeColor: "#f8fafc",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 1.5,
        strokeStyle: "solid",
        roundness: null,
        roughness: 0,
        opacity: 100,
        seed: 2,
        version: 1,
        versionNonce: 2,
        index: null,
        isDeleted: false,
        groupIds: [],
        frameId: null,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
        containerId: "new-node-1",
        text: "Guardrail Gate",
      },
      {
        id: "unbound-arrow",
        type: "arrow",
        x: 10,
        y: 10,
        width: 80,
        height: 20,
        angle: 0,
        strokeColor: "#94a3b8",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 1.5,
        strokeStyle: "solid",
        roundness: null,
        roughness: 0,
        opacity: 100,
        seed: 3,
        version: 1,
        versionNonce: 3,
        index: null,
        isDeleted: false,
        groupIds: [],
        frameId: null,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
        points: [
          [0, 0],
          [80, 20],
        ],
        startBinding: null,
        endBinding: null,
      },
    ];

    const nextDoc = excalidrawElementsToB3Document(drawn, base, {
      mode: "propose",
      nowIso: "2026-12-29T12:00:00.000Z",
      nextProposalId: () => `prop-${++seq}`,
    });

    expect(validateCanvasDocument(nextDoc).ok).toBe(true);
    const node = nextDoc.elements["new-node-1"];
    expect(node?.type).toBe("node");
    if (node?.type === "node") {
      expect(node.title).toBe("Guardrail Gate");
      expect(node.proposal?.proposalId).toBe("prop-1");
      expect(node.proposal?.state).toBe("draft");
      expect(node.proposal?.action).toBe("add");
    }
    // Unbound arrow safely degrades to a freehand annotation.
    expect(nextDoc.elements["unbound-arrow"]?.type).toBe("annotation");
    // Bound text selection resolves to its owning element id.
    expect(getSelectedB3ElementId(drawn, { "new-node-1-text": true })).toBe("new-node-1");
  });

  it("preserves external authorKind and server-owned fields and prepares restored snapshots for provenance", () => {
    const previousDoc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "sticky-ext": {
          id: "sticky-ext",
          type: "sticky",
          text: "External reviewer feedback",
          color: "pink",
          attachedToId: null,
          frameId: null,
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "Coworker",
          authorKind: "external",
          x: 40,
          y: 40,
          w: 180,
          h: 110,
        },
      },
      zOrder: ["sticky-ext"],
    };

    const ex = b3DocumentToExcalidrawElements(previousDoc, { theme: "dark" }).map((el) =>
      el.id === "sticky-ext"
        ? {
            ...el,
            customData: {
              b3: {
                ...(el.customData?.b3 as Record<string, unknown>),
                authorKind: "user",
                status: "sent_to_agent",
                linkedAnchorId: "forged-anchor",
              },
            },
          }
        : el,
    );

    const synced = excalidrawElementsToB3Document(ex, previousDoc, {
      nowIso: "2026-12-29T12:00:00.000Z",
    });
    expect(validateCanvasDocument(synced).ok).toBe(true);
    expect(validateCanvasSubmissionProvenance(previousDoc, synced).ok).toBe(true);
    const sticky = synced.elements["sticky-ext"];
    expect(sticky?.type).toBe("sticky");
    if (sticky?.type === "sticky") {
      expect(sticky.authorKind).toBe("external");
      expect(sticky.status).toBe("draft");
      expect(sticky.linkedAnchorId).toBeNull();
    }

    // Historical snapshot with a sent_to_agent sticky that no longer exists in currentDoc must restore cleanly.
    const historicalWithSentSticky: B3CanvasDocumentV1 = {
      ...previousDoc,
      elements: {
        "sticky-old": {
          id: "sticky-old",
          type: "sticky",
          text: "Old submitted note",
          color: "yellow",
          attachedToId: null,
          frameId: null,
          linkedAnchorId: "anchor-old",
          status: "sent_to_agent",
          authorLabel: "You",
          authorKind: "user",
          x: 10,
          y: 10,
          w: 180,
          h: 100,
        },
      },
      zOrder: ["sticky-old"],
    };
    const restored = prepareRestoredCanvasDocument(historicalWithSentSticky, previousDoc);
    expect(validateCanvasDocument(restored).ok).toBe(true);
    expect(validateCanvasSubmissionProvenance(previousDoc, restored).ok).toBe(true);
  });

  it("parses canvas element and proposal anchor selectors and creates attached stickies", () => {
    expect(parseCanvasAnchorSelector("canvas:el:node-1")).toEqual({
      kind: "element",
      elementId: "node-1",
    });
    expect(parseCanvasAnchorSelector("canvas:proposal:node-1:prop-abc")).toEqual({
      kind: "proposal",
      carrierId: "node-1",
      proposalId: "prop-abc",
    });
    expect(parseCanvasAnchorSelector("div > span")).toBeNull();

    const doc = createCanvasTemplate("dag");
    const { document: nextDoc, stickyId } = createQuickStickyInDocument(doc, {
      id: "sticky-quick-1",
      attachedToId: "node-extract",
      text: "Check timeout",
    });
    expect(validateCanvasDocument(nextDoc).ok).toBe(true);
    const created = nextDoc.elements[stickyId];
    expect(created?.type).toBe("sticky");
    if (created?.type === "sticky") {
      expect(created.attachedToId).toBe("node-extract");
      expect(created.frameId).toBe("frame-ingest");
      expect(created.status).toBe("draft");
    }
  });
});
