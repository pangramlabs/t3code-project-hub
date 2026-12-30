import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import {
  createCanvasTemplate,
  validateCanvasDocument,
  validateCanvasSubmissionProvenance,
} from "@t3tools/shared/canvasSchema";
import { describe, expect, it } from "vite-plus/test";

import {
  areB3CanvasDocumentsEqual,
  b3DocumentToExcalidrawElements,
  createQuickStickyInDocument,
  excalidrawElementsToB3Document,
  excalidrawElementsToB3DocumentWithMeta,
  getSelectedB3ElementId,
  parseCanvasAnchorSelector,
  prepareRestoredCanvasDocument,
  reconcileExcalidrawSceneElements,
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

  it("P1-3: prefers originalText over Excalidraw word-wrapped text so card titles and stickies never truncate", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-long": {
          id: "node-long",
          type: "node",
          shape: "card",
          title: "Distributed Training Pipeline Controller",
          body: "Keep batch size stable",
          x: 40,
          y: 40,
          w: 220,
          h: 110,
        },
        "sticky-long": {
          id: "sticky-long",
          type: "sticky",
          text: "Check memory spikes across all four workers before shipping",
          color: "yellow",
          attachedToId: null,
          frameId: null,
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "You",
          authorKind: "user",
          x: 300,
          y: 40,
          w: 180,
          h: 100,
        },
      },
      zOrder: ["node-long", "sticky-long"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" }).map((el) => {
      if (el.containerId === "node-long") {
        // Simulate Excalidraw wrapping text across lines on card resize while keeping originalText intact.
        return {
          ...el,
          text: "Distributed\nTraining\nPipeline\nController\nKeep batch\nsize stable",
          originalText: "Distributed Training Pipeline Controller\nKeep batch size stable",
        };
      }
      if (el.containerId === "sticky-long") {
        return {
          ...el,
          text: "Check memory\nspikes across\nall four workers\nbefore shipping",
          originalText: "Check memory spikes across all four workers before shipping",
        };
      }
      return el;
    });

    const synced = excalidrawElementsToB3Document(ex, doc, { mode: "edit" });
    const node = synced.elements["node-long"];
    const sticky = synced.elements["sticky-long"];
    expect(node?.type === "node" ? node.title : null).toBe(
      "Distributed Training Pipeline Controller",
    );
    expect(sticky?.type === "sticky" ? sticky.text : null).toBe(
      "Check memory spikes across all four workers before shipping",
    );
    expect(areB3CanvasDocumentsEqual(doc, synced)).toBe(true);
  });

  it("P1-4: protects canonical nodes and edges in Propose Mode (delete -> proposal, drag reverts, text edit -> proposedPatch)", () => {
    const doc = createCanvasTemplate("dag");
    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" });

    // 1) Deleting canonical node-extract in Propose Mode keeps it intact with a draft delete proposal.
    const afterDelete = ex.map((el) =>
      el.id === "node-extract" || el.containerId === "node-extract"
        ? { ...el, isDeleted: true }
        : el,
    );
    const deleteRes = excalidrawElementsToB3DocumentWithMeta(afterDelete, doc, {
      mode: "propose",
      nowIso: "2026-12-29T12:00:00.000Z",
      nextProposalId: () => "prop-del-1",
    });
    expect(deleteRes.requiresSurfaceResync).toBe(true);
    const deletedNode = deleteRes.document.elements["node-extract"];
    expect(deletedNode?.type).toBe("node");
    if (deletedNode?.type === "node") {
      expect(deletedNode.title).toBe("Input Parser");
      expect(deletedNode.proposal).toEqual(
        expect.objectContaining({
          proposalId: "prop-del-1",
          state: "draft",
          action: "delete",
          targetElementId: "node-extract",
        }),
      );
    }

    // 2) Dragging/resizing canonical node-extract in Propose Mode reverts geometry and requests surface resync.
    const origNode = doc.elements["node-extract"]!;
    const afterDrag = ex.map((el) =>
      el.id === "node-extract" ? { ...el, x: el.x + 150, width: el.width + 40 } : el,
    );
    const dragRes = excalidrawElementsToB3DocumentWithMeta(afterDrag, doc, {
      mode: "propose",
      nowIso: "2026-12-29T12:00:00.000Z",
    });
    expect(dragRes.requiresSurfaceResync).toBe(true);
    const draggedNode = dragRes.document.elements["node-extract"];
    if (draggedNode?.type === "node" && origNode.type === "node") {
      expect(draggedNode.x).toBe(origNode.x);
      expect(draggedNode.w).toBe(origNode.w);
    }

    // 3) Editing canonical node text in Propose Mode writes proposedPatch.title without mutating canonical title.
    const afterTextEdit = ex.map((el) =>
      el.containerId === "node-extract"
        ? { ...el, text: "Extract v2", originalText: "Extract v2" }
        : el,
    );
    const editRes = excalidrawElementsToB3DocumentWithMeta(afterTextEdit, doc, {
      mode: "propose",
      nowIso: "2026-12-29T12:00:00.000Z",
      nextProposalId: () => "prop-mod-1",
    });
    const editedNode = editRes.document.elements["node-extract"];
    if (editedNode?.type === "node") {
      expect(editedNode.title).toBe("Input Parser");
      expect(editedNode.proposal?.action).toBe("modify");
      expect(editedNode.proposal?.proposedPatch?.title).toBe("Extract v2");
    }
  });

  it("P2-1: preserves original zOrder when a node appears after an edge so opening an agent canvas stays clean", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-1": {
          id: "n-1",
          type: "node",
          shape: "card",
          title: "Step 1",
          x: 40,
          y: 40,
          w: 200,
          h: 90,
        },
        "n-2": {
          id: "n-2",
          type: "node",
          shape: "card",
          title: "Step 2",
          x: 320,
          y: 40,
          w: 200,
          h: 90,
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
          title: "Agent Added Later",
          x: 600,
          y: 40,
          w: 200,
          h: 90,
        },
      },
      // Node added after an edge in zOrder (common for agent canvas_patch appends).
      zOrder: ["n-1", "n-2", "e-1", "n-3"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" });
    const roundTripped = excalidrawElementsToB3Document(ex, doc, { mode: "edit" });
    expect(roundTripped.zOrder).toEqual(["n-1", "n-2", "e-1", "n-3"]);
    expect(areB3CanvasDocumentsEqual(doc, roundTripped)).toBe(true);
  });

  it("strips proposal metadata when an external proposal element is pasted or duplicated (no authorKind laundering)", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-ext": {
          id: "node-ext",
          type: "node",
          shape: "rounded",
          title: "External Idea",
          x: 40,
          y: 40,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "prop-ext-1",
            state: "draft",
            action: "add",
            targetElementId: null,
            authorLabel: "Guest",
            authorKind: "external",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
      },
      zOrder: ["node-ext"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" });
    const origShape = ex.find((el) => el.id === "node-ext")!;
    const pastedCopy: ExcalidrawElementLike = {
      ...origShape,
      id: "node-ext-copy",
      x: origShape.x + 260,
      boundElements: null,
    };

    const synced = excalidrawElementsToB3Document([...ex, pastedCopy], doc, {
      mode: "edit",
      nowIso: "2026-12-29T12:00:00.000Z",
    });
    expect(validateCanvasDocument(synced).ok).toBe(true);
    expect(validateCanvasSubmissionProvenance(doc, synced).ok).toBe(true);

    // Original keeps external provenance; pasted duplicate never launders external proposal into user.
    const orig = synced.elements["node-ext"];
    const copy = synced.elements["node-ext-copy"];
    expect(orig?.type === "node" ? orig.proposal?.authorKind : null).toBe("external");
    expect(copy?.type === "node" ? copy.proposal : "missing").toBeUndefined();
  });

  it.each([
    {
      label: "draft add node",
      state: "draft" as const,
      action: "add" as const,
      carrier: "node" as const,
    },
    {
      label: "submitted add node",
      state: "submitted" as const,
      action: "add" as const,
      carrier: "node" as const,
    },
    {
      label: "draft modify node title",
      state: "draft" as const,
      action: "modify" as const,
      carrier: "node" as const,
    },
    {
      label: "submitted modify node title",
      state: "submitted" as const,
      action: "modify" as const,
      carrier: "node" as const,
    },
    {
      label: "rejected modify node title",
      state: "rejected" as const,
      action: "modify" as const,
      carrier: "node" as const,
    },
    {
      label: "draft delete node",
      state: "draft" as const,
      action: "delete" as const,
      carrier: "node" as const,
    },
    {
      label: "submitted delete node",
      state: "submitted" as const,
      action: "delete" as const,
      carrier: "node" as const,
    },
    {
      label: "draft delete solid edge",
      state: "draft" as const,
      action: "delete" as const,
      carrier: "edge" as const,
    },
    {
      label: "submitted rewire solid edge",
      state: "submitted" as const,
      action: "rewire" as const,
      carrier: "edge" as const,
    },
    {
      label: "rejected modify solid edge",
      state: "rejected" as const,
      action: "modify" as const,
      carrier: "edge" as const,
    },
  ])(
    "round-trips untouched board with $label cleanly in both Edit and Propose modes (R2 P1 + P2-A + P2-B)",
    ({ state, action, carrier }) => {
      const nodeProposal =
        carrier === "node"
          ? {
              proposalId: `prop-node-${state}-${action}`,
              state,
              action,
              targetElementId: action === "add" ? null : "n-a",
              ...(action === "modify"
                ? { proposedPatch: { title: "PROPOSED NEW TITLE", body: "Proposed body" } }
                : {}),
              ...(state === "submitted" ? { linkedAnchorId: "anc-1" } : {}),
              authorLabel: "Ben",
              authorKind: "user" as const,
              createdAt: "2026-12-29T12:00:00.000Z",
            }
          : undefined;
      const edgeProposal =
        carrier === "edge"
          ? {
              proposalId: `prop-edge-${state}-${action}`,
              state,
              action,
              targetElementId: "e-ab",
              ...(action === "rewire"
                ? { proposedPatch: { fromId: "n-a", toId: "n-c" } }
                : action === "modify"
                  ? { proposedPatch: { label: "proposed-edge-label" } }
                  : {}),
              ...(state === "submitted" ? { linkedAnchorId: "anc-edge-1" } : {}),
              authorLabel: "Ben",
              authorKind: "user" as const,
              createdAt: "2026-12-29T12:00:00.000Z",
            }
          : undefined;

      const doc: B3CanvasDocumentV1 = {
        schemaVersion: 1,
        preset: "dag",
        styleDefaults: { roughness: 0, fontFamily: "sans" },
        elements: {
          "n-a": {
            id: "n-a",
            type: "node",
            shape: "card",
            title: "OLD CANONICAL TITLE",
            body: "Canonical body",
            x: 40,
            y: 40,
            w: 220,
            h: 110,
            ...(nodeProposal !== undefined ? { proposal: nodeProposal } : {}),
          },
          "n-b": {
            id: "n-b",
            type: "node",
            shape: "card",
            title: "Target B",
            x: 340,
            y: 40,
            w: 200,
            h: 100,
          },
          "n-c": {
            id: "n-c",
            type: "node",
            shape: "card",
            title: "Target C",
            x: 340,
            y: 200,
            w: 200,
            h: 100,
          },
          "e-ab": {
            id: "e-ab",
            type: "edge",
            fromId: "n-a",
            toId: "n-b",
            label: "runs",
            lineStyle: "solid",
            directed: true,
            ...(edgeProposal !== undefined ? { proposal: edgeProposal } : {}),
          },
        },
        zOrder: ["n-a", "n-b", "n-c", "e-ab"],
      };

      for (const mode of ["edit", "propose"] as const) {
        const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" });
        const synced = excalidrawElementsToB3Document(ex, doc, {
          mode,
          nowIso: "2026-12-29T12:00:00.000Z",
        });

        expect(areB3CanvasDocumentsEqual(doc, synced), `mode=${mode}`).toBe(true);
        expect(validateCanvasDocument(synced).ok).toBe(true);
        expect(validateCanvasSubmissionProvenance(doc, synced).ok).toBe(true);

        const syncedNode = synced.elements["n-a"];
        expect(syncedNode?.type === "node" ? syncedNode.title : null).toBe("OLD CANONICAL TITLE");
        const syncedEdge = synced.elements["e-ab"];
        expect(syncedEdge?.type === "edge" ? syncedEdge.lineStyle : null).toBe("solid");
      }
    },
  );

  it("never revives rejected node or edge proposals in Propose Mode and starts a fresh proposalId on new edits (R2 P2-B)", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-a": {
          id: "n-a",
          type: "node",
          shape: "card",
          title: "Canonical Node",
          x: 40,
          y: 40,
          w: 220,
          h: 110,
          proposal: {
            proposalId: "prop-rejected-node",
            state: "rejected",
            action: "modify",
            targetElementId: "n-a",
            rationale: "Old rejected rationale",
            proposedPatch: { title: "Rejected Title", body: "Rejected body" },
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
        "n-b": {
          id: "n-b",
          type: "node",
          shape: "card",
          title: "Target B",
          x: 340,
          y: 40,
          w: 200,
          h: 100,
        },
        "e-ab": {
          id: "e-ab",
          type: "edge",
          fromId: "n-a",
          toId: "n-b",
          label: "calls",
          lineStyle: "solid",
          directed: true,
          proposal: {
            proposalId: "prop-rejected-edge",
            state: "rejected",
            action: "modify",
            targetElementId: "e-ab",
            rationale: "Old edge rationale",
            proposedPatch: { label: "rejected-label" },
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T12:00:00.000Z",
          },
        },
      },
      zOrder: ["n-a", "n-b", "e-ab"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" });
    // Edit node title & edge label in Propose Mode -> must create NEW draft proposalIds with clean proposedPatch
    const editedEx = ex.map((el) => {
      if (el.containerId === "n-a" && el.type === "text") {
        return { ...el, text: "Fresh Proposed Title", originalText: "Fresh Proposed Title" };
      }
      if (el.containerId === "e-ab" && el.type === "text") {
        return { ...el, text: "fresh-edge-label", originalText: "fresh-edge-label" };
      }
      return el;
    });

    const synced = excalidrawElementsToB3Document(editedEx, doc, {
      mode: "propose",
      nowIso: "2026-12-29T13:00:00.000Z",
    });

    const syncedNode = synced.elements["n-a"];
    expect(syncedNode?.type).toBe("node");
    if (syncedNode?.type === "node") {
      expect(syncedNode.title).toBe("Canonical Node");
      expect(syncedNode.proposal?.state).toBe("draft");
      expect(syncedNode.proposal?.proposalId).not.toBe("prop-rejected-node");
      expect(syncedNode.proposal?.proposedPatch).toEqual({ title: "Fresh Proposed Title" });
      expect(syncedNode.proposal?.rationale).toBe("");
    }

    const syncedEdge = synced.elements["e-ab"];
    expect(syncedEdge?.type).toBe("edge");
    if (syncedEdge?.type === "edge") {
      expect(syncedEdge.label).toBe("calls");
      expect(syncedEdge.proposal?.state).toBe("draft");
      expect(syncedEdge.proposal?.proposalId).not.toBe("prop-rejected-edge");
      expect(syncedEdge.proposal?.proposedPatch).toEqual({ label: "fresh-edge-label" });
    }
  });

  it("R-83: preserves multi-line box text edits, duplicates Experiment Board cards cleanly without duplicating metadata, and normalizes empty fields", () => {
    const base = createCanvasTemplate("experiment_board");
    const ex = b3DocumentToExcalidrawElements(base, { theme: "dark" });

    // 1. User duplicates node-backbone (which carries status: "planned" and fields: { params, ctx_len }).
    const origShape = ex.find((el) => el.id === "node-backbone")!;
    const origText = ex.find((el) => el.containerId === "node-backbone")!;
    const dupShape: ExcalidrawElementLike = {
      ...origShape,
      id: "node-backbone-dup",
      x: origShape.x + 40,
      y: origShape.y + 140,
      boundElements: [{ id: "node-backbone-dup-text", type: "text" }],
    };
    const dupText: ExcalidrawElementLike = {
      ...origText,
      id: "node-backbone-dup-text",
      containerId: "node-backbone-dup",
    };

    // 2. User draws a new box and types multi-line text (title + body).
    const newBox: ExcalidrawElementLike = {
      ...origShape,
      id: "node-dataset",
      x: 80,
      y: 260,
      width: 240,
      height: 110,
      customData: undefined,
      boundElements: [{ id: "node-dataset-text", type: "text" }],
    };
    const newBoxText: ExcalidrawElementLike = {
      ...origText,
      id: "node-dataset-text",
      containerId: "node-dataset",
      text: "Base dataset\n100k curated rows\nfiltered v2",
      originalText: "Base dataset\n100k curated rows\nfiltered v2",
    };

    // 3. Empty fields on a previous node normalize to omitted (matching Yjs readNodeFieldsMap).
    const withEmptyFields: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "node-run-1": {
          ...(base.elements["node-run-1"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { readonly type: "node" }
          >),
          fields: {},
        },
      },
    };

    const synced = excalidrawElementsToB3Document(
      [...ex, dupShape, dupText, newBox, newBoxText],
      withEmptyFields,
      { mode: "edit" },
    );
    expect(validateCanvasDocument(synced).ok).toBe(true);

    const dupNode = synced.elements["node-backbone-dup"];
    expect(dupNode?.type).toBe("node");
    if (dupNode?.type === "node") {
      expect(dupNode.title).toBe("Primary Backbone");
      expect(dupNode.status).toBe("planned");
      expect(dupNode.fields).toEqual({ params: "TBD", ctx_len: 32768 });
      expect(dupNode.body).toBeUndefined();
    }

    const datasetNode = synced.elements["node-dataset"];
    expect(datasetNode?.type).toBe("node");
    if (datasetNode?.type === "node") {
      expect(datasetNode.title).toBe("Base dataset");
      expect(datasetNode.body).toBe("100k curated rows\nfiltered v2");
    }

    const runNode = synced.elements["node-run-1"];
    expect(runNode?.type === "node" ? runNode.fields : "wrong").toBeUndefined();

    // Round-tripping back to Excalidraw and back to B3 is 100% lossless.
    const exAgain = b3DocumentToExcalidrawElements(synced, { theme: "dark" });
    const roundTripped = excalidrawElementsToB3Document(exAgain, synced, { mode: "edit" });
    expect(areB3CanvasDocumentsEqual(synced, roundTripped)).toBe(true);
  });

  it("R-83: reconcileExcalidrawSceneElements keeps untouched elements verbatim while monotonically bumping changed elements", () => {
    const doc1 = createCanvasTemplate("dag");
    const liveElements = b3DocumentToExcalidrawElements(doc1, { theme: "light" }).map((el) => ({
      ...el,
      version: 5,
      versionNonce: 1000,
    }));

    const doc2: B3CanvasDocumentV1 = {
      ...doc1,
      elements: {
        ...doc1.elements,
        "node-judge": {
          ...(doc1.elements["node-judge"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { readonly type: "node" }
          >),
          title: "Eval Harness v2",
        },
      },
    };
    const rawNext = b3DocumentToExcalidrawElements(doc2, { theme: "light" });
    const reconciled = reconcileExcalidrawSceneElements({
      currentElements: liveElements,
      nextElements: rawNext,
      prevDoc: doc1,
      nextDoc: doc2,
      themeChanged: false,
      nowMs: 123456,
    });

    // Untouched node-extract and its bound text keep exact live object identity & version 5.
    const origExtract = liveElements.find((el) => el.id === "node-extract");
    const nextExtract = reconciled.find((el) => el.id === "node-extract");
    expect(nextExtract).toBe(origExtract);
    expect(nextExtract?.version).toBe(5);

    // Changed node-judge and its bound text advance version monotonically past 5.
    const nextJudge = reconciled.find((el) => el.id === "node-judge");
    const nextJudgeText = reconciled.find((el) => el.containerId === "node-judge");
    expect(nextJudge?.version).toBe(6);
    expect(nextJudgeText?.version).toBe(6);
    expect(nextJudgeText?.originalText).toContain("Eval Harness v2");
  });

  it("R-83 R1 P2-1: preserves full clipped long body on title edit and never leaks edited [status] or field lines into body", () => {
    const longBody =
      "This is a detailed experiment description exceeding eighty-four characters so the card displays a truncated preview snippet.";
    expect(longBody.length).toBeGreaterThan(84);

    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "experiment_board",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-clipped": {
          id: "node-clipped",
          type: "node",
          shape: "card",
          title: "Long Card",
          status: "planned",
          body: longBody,
          fields: { params: "TBD" },
          x: 40,
          y: 40,
          w: 240,
          h: 120,
        },
        "node-meta": {
          id: "node-meta",
          type: "node",
          shape: "card",
          title: "Backbone",
          status: "planned",
          fields: { params: "TBD", ctx_len: 32768 },
          x: 340,
          y: 40,
          w: 240,
          h: 120,
        },
      },
      zOrder: ["node-clipped", "node-meta"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" }).map((el) => {
      if (el.containerId === "node-clipped" && el.type === "text") {
        // User renames title while the clipped preview line remains displayed.
        const edited = (el.originalText ?? "").replace("Long Card", "Long Card Renamed");
        return { ...el, text: edited, originalText: edited };
      }
      if (el.containerId === "node-meta" && el.type === "text") {
        // User edits display-only [status] and field values directly in Excalidraw.
        const edited = "Backbone\n[running]\nparams: 7B\nctx_len: 65536";
        return { ...el, text: edited, originalText: edited };
      }
      return el;
    });

    const synced = excalidrawElementsToB3Document(ex, doc, { mode: "edit" });
    const clippedNode = synced.elements["node-clipped"];
    expect(clippedNode?.type).toBe("node");
    if (clippedNode?.type === "node") {
      expect(clippedNode.title).toBe("Long Card Renamed");
      expect(clippedNode.body).toBe(longBody);
    }

    const metaNode = synced.elements["node-meta"];
    expect(metaNode?.type).toBe("node");
    if (metaNode?.type === "node") {
      expect(metaNode.title).toBe("Backbone");
      expect(metaNode.body).toBeUndefined();
    }
  });

  it("R-83 R1 P2-2: deleting an unclipped card body clears node.body instead of restoring the old body", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "experiment_board",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-plain": {
          id: "node-plain",
          type: "node",
          shape: "card",
          title: "Dataset",
          body: "Short unclipped note",
          x: 40,
          y: 40,
          w: 220,
          h: 110,
        },
        "node-with-meta": {
          id: "node-with-meta",
          type: "node",
          shape: "card",
          title: "Recipe",
          status: "planned",
          body: "Short recipe note",
          fields: { lr: "1e-4" },
          x: 300,
          y: 40,
          w: 220,
          h: 110,
        },
      },
      zOrder: ["node-plain", "node-with-meta"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" }).map((el) => {
      if (el.containerId === "node-plain" && el.type === "text") {
        return { ...el, text: "Dataset", originalText: "Dataset" };
      }
      if (el.containerId === "node-with-meta" && el.type === "text") {
        const edited = "Recipe\n[planned]\nlr: 1e-4";
        return { ...el, text: edited, originalText: edited };
      }
      return el;
    });

    const synced = excalidrawElementsToB3Document(ex, doc, { mode: "edit" });
    const plainNode = synced.elements["node-plain"];
    const metaNode = synced.elements["node-with-meta"];
    expect(plainNode?.type === "node" ? plainNode.body : "wrong").toBeUndefined();
    expect(metaNode?.type === "node" ? metaNode.body : "wrong").toBeUndefined();
  });

  it("R-83 R2 P1: typing a card body past 84 chars per-keystroke and replacing a clipped body both persist", () => {
    const fullTyped =
      "Keystroke-by-keystroke body text that grows well past eighty-four characters without dropping any tail text!!!";
    expect(fullTyped.length).toBe(110);

    let doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "experiment_board",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-typing": {
          id: "node-typing",
          type: "node",
          shape: "card",
          title: "Experiment",
          x: 40,
          y: 40,
          w: 240,
          h: 120,
        },
      },
      zOrder: ["node-typing"],
    };

    const baseEx = b3DocumentToExcalidrawElements(doc, { theme: "dark" });
    for (let len = 80; len <= fullTyped.length; len += 1) {
      const nextText = `Experiment\n${fullTyped.slice(0, len)}`;
      const nextEx = baseEx.map((el) =>
        el.containerId === "node-typing" && el.type === "text"
          ? { ...el, text: nextText, originalText: nextText }
          : el,
      );
      doc = excalidrawElementsToB3Document(nextEx, doc, { mode: "edit" });
    }
    const typedNode = doc.elements["node-typing"];
    expect(typedNode?.type === "node" ? typedNode.body : "").toBe(fullTyped);

    // Replacing a previously clipped body (without keeping the ellipsis preview) stores the new body.
    const replacedEx = b3DocumentToExcalidrawElements(doc, { theme: "dark" }).map((el) =>
      el.containerId === "node-typing" && el.type === "text"
        ? {
            ...el,
            text: "Experiment\nFresh replacement body",
            originalText: "Experiment\nFresh replacement body",
          }
        : el,
    );
    const replaced = excalidrawElementsToB3Document(replacedEx, doc, { mode: "edit" });
    const replacedNode = replaced.elements["node-typing"];
    expect(replacedNode?.type === "node" ? replacedNode.body : "").toBe("Fresh replacement body");
  });

  it("R-83 R2 P2: renaming a card strips each displayed field once and keeps body lines matching field keys", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "experiment_board",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-field-body": {
          id: "node-field-body",
          type: "node",
          shape: "card",
          title: "Run 1",
          body: "Notes\nlr: warmup 1k steps",
          fields: { lr: "1e-4", "env:prod": "us-east" },
          x: 40,
          y: 40,
          w: 240,
          h: 120,
        },
      },
      zOrder: ["node-field-body"],
    };

    const ex = b3DocumentToExcalidrawElements(doc, { theme: "dark" }).map((el) => {
      if (el.containerId === "node-field-body" && el.type === "text") {
        const edited = (el.originalText ?? "").replace("Run 1", "Run 1B");
        return { ...el, text: edited, originalText: edited };
      }
      return el;
    });

    const synced = excalidrawElementsToB3Document(ex, doc, { mode: "edit" });
    const node = synced.elements["node-field-body"];
    expect(node?.type).toBe("node");
    if (node?.type === "node") {
      expect(node.title).toBe("Run 1B");
      expect(node.body).toBe("Notes\nlr: warmup 1k steps");
    }
  });
});
