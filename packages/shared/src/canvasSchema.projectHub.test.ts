import { scanArtifactContentForSecrets } from "@t3tools/contracts/artifactShares";
import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import { describe, expect, it } from "vite-plus/test";

import {
  applyCanvasOps,
  buildCanvasInspection,
  createCanvasTemplate,
  extractCanvasSearchableText,
  MAX_CANVAS_ELEMENTS,
  MAX_CANVAS_JSON_BYTES,
  MAX_ELEMENT_TEXT_BYTES,
  MAX_FREEHAND_POINTS,
  validateCanvasDocument,
} from "./canvasSchema.ts";

describe("canvasSchema", () => {
  it("creates valid starter templates with crisp FigJam defaults", () => {
    for (const name of ["blank", "freeform", "experiment_board", "dag"] as const) {
      const doc = createCanvasTemplate(name);
      expect(doc.styleDefaults).toEqual({ roughness: 0, fontFamily: "sans" });
      const res = validateCanvasDocument(doc);
      expect(res.ok).toBe(true);
    }
  });

  it("rejects documents exceeding MAX_CANVAS_JSON_BYTES before parsing", () => {
    const oversized = " ".repeat(MAX_CANVAS_JSON_BYTES + 1);
    const res = validateCanvasDocument(oversized);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("json_too_large");
  });

  it("rejects documents exceeding MAX_CANVAS_ELEMENTS", () => {
    const elements: Record<string, B3CanvasDocumentV1["elements"][string]> = {};
    const zOrder: Array<string> = [];
    for (let i = 0; i <= MAX_CANVAS_ELEMENTS; i += 1) {
      const id = `n-${i}`;
      elements[id] = {
        id,
        type: "node",
        shape: "rect",
        title: "x",
        x: 0,
        y: 0,
        w: 50,
        h: 50,
      };
      zOrder.push(id);
    }
    const res = validateCanvasDocument({
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements,
      zOrder,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("too_many_elements");
  });

  it("rejects element text exceeding MAX_ELEMENT_TEXT_BYTES", () => {
    const doc = createCanvasTemplate("blank");
    const patched = applyCanvasOps(doc, [
      { op: "upsert_node", id: "n1", title: "Big", body: "a".repeat(MAX_ELEMENT_TEXT_BYTES + 1) },
    ]);
    expect(patched.ok).toBe(false);
    if (!patched.ok) expect(patched.code).toBe("element_text_too_large");
  });

  it("rejects freehand annotations exceeding MAX_FREEHAND_POINTS", () => {
    const points = Array.from({ length: MAX_FREEHAND_POINTS + 1 }, (_, i) => [i, i] as const);
    const res = validateCanvasDocument({
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        a1: {
          id: "a1",
          type: "annotation",
          subtype: "freehand",
          x: 0,
          y: 0,
          w: 100,
          h: 100,
          points,
        },
      },
      zOrder: ["a1"],
    });
    expect(res.ok).toBe(false);
  });

  it("auto-places omitted coordinates without overlapping inside target frame and expands frame", () => {
    const base = createCanvasTemplate("blank");
    const res = applyCanvasOps(base, [
      { op: "upsert_frame", id: "f1", title: "Lane", x: 100, y: 100, w: 300, h: 200 },
      { op: "upsert_node", id: "n1", title: "One", frameId: "f1" },
      { op: "upsert_node", id: "n2", title: "Two", frameId: "f1" },
      { op: "add_sticky", id: "s1", text: "Note", attachedToId: "n1" },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const f1 = res.document.elements["f1"]!;
    const n1 = res.document.elements["n1"]!;
    const n2 = res.document.elements["n2"]!;
    const s1 = res.document.elements["s1"]!;
    if (f1.type !== "frame" || n1.type !== "node" || n2.type !== "node" || s1.type !== "sticky") {
      throw new Error("Unexpected element types");
    }

    const overlaps =
      n1.x < n2.x + n2.w && n1.x + n1.w > n2.x && n1.y < n2.y + n2.h && n1.y + n1.h > n2.y;
    expect(overlaps).toBe(false);
    expect(s1.frameId).toBe("f1");
    expect(f1.x + f1.w).toBeGreaterThanOrEqual(Math.max(n1.x + n1.w, n2.x + n2.w, s1.x + s1.w));
    expect(f1.y + f1.h).toBeGreaterThanOrEqual(Math.max(n1.y + n1.h, n2.y + n2.h, s1.y + s1.h));
  });

  it("applies connect, update_fields, move_to_frame, set_proposal, disconnect, and delete_element atomically", () => {
    const base = createCanvasTemplate("blank");
    const step1 = applyCanvasOps(base, [
      { op: "upsert_frame", id: "f1", title: "F1", x: 0, y: 0, w: 400, h: 300 },
      { op: "upsert_frame", id: "f2", title: "F2", x: 500, y: 0, w: 400, h: 300 },
      { op: "upsert_node", id: "n1", title: "A", frameId: "f1", x: 20, y: 60, w: 160, h: 80 },
      { op: "upsert_node", id: "n2", title: "B", frameId: "f1", x: 200, y: 60, w: 160, h: 80 },
      { op: "connect", id: "e1", fromId: "n1", toId: "n2", label: "feeds" },
      {
        op: "update_fields",
        id: "n1",
        status: "running",
        set: { step: 42, lr: "1e-4" },
      },
      {
        op: "set_proposal",
        id: "n2",
        proposal: {
          proposalId: "p1",
          state: "draft",
          action: "modify",
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: "2026-12-29T00:00:00.000Z",
        },
      },
      { op: "move_to_frame", id: "n2", frameId: "f2" },
    ]);
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;

    const n1 = step1.document.elements["n1"]!;
    const n2 = step1.document.elements["n2"]!;
    expect(n1.type === "node" && n1.fields).toEqual({ step: 42, lr: "1e-4" });
    expect(n2.type === "node" && n2.frameId).toBe("f2");
    expect(n2.type === "node" && n2.proposal?.proposalId).toBe("p1");

    const step2 = applyCanvasOps(step1.document, [
      { op: "disconnect", fromId: "n1", toId: "n2" },
      { op: "delete_element", id: "n1" },
    ]);
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;
    expect(step2.document.elements["e1"]).toBeUndefined();
    expect(step2.document.elements["n1"]).toBeUndefined();
  });

  it("rejects invalid references atomically without mutating input document", () => {
    const base = createCanvasTemplate("dag");
    const res = applyCanvasOps(base, [
      { op: "upsert_node", id: "n-ok", title: "Temp" },
      { op: "connect", fromId: "n-ok", toId: "missing-node" },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.opIndex).toBe(1);
      expect(res.code).toBe("invalid_reference");
    }
    expect(base.elements["n-ok"]).toBeUndefined();
  });

  it("extracts searchable text across all fields for secret scanning", () => {
    const base = createCanvasTemplate("blank");
    const secretToken = "ghp_1234567890abcdefghij1234567890";
    const res = applyCanvasOps(base, [
      { op: "upsert_node", id: "n1", title: "Config", fields: { token: secretToken } },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const text = extractCanvasSearchableText(res.document);
    expect(text).toContain(secretToken);
    const warnings = scanArtifactContentForSecrets(text);
    expect(warnings.some((w) => w.ruleId === "github_token")).toBe(true);
  });

  it("builds compact semantic inspection with body truncation, actionable filter, and trust levels", () => {
    const base = createCanvasTemplate("blank");
    const longBody = "L".repeat(400);
    const res = applyCanvasOps(base, [
      { op: "upsert_frame", id: "f1", title: "Frame 1" },
      { op: "upsert_node", id: "n1", title: "Node 1", body: longBody, frameId: "f1" },
      { op: "upsert_node", id: "n2", title: "Idle Node", frameId: "f1" },
      {
        op: "add_sticky",
        id: "s-ext",
        text: "External suggestion",
        attachedToId: "n1",
        status: "draft",
        authorLabel: "Guest",
        authorKind: "external",
      },
      {
        op: "add_sticky",
        id: "s-done",
        text: "Already resolved",
        attachedToId: "n2",
        status: "resolved",
        authorLabel: "Ben",
        authorKind: "user",
      },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const fullInspect = buildCanvasInspection(res.document);
    expect(fullInspect.meta.truncatedBodies).toBe(1);
    const node1 = fullInspect.nodes.find((n) => n.id === "n1")!;
    expect(node1.bodyTruncated).toBe(true);
    expect(node1.body?.length).toBe(240);

    const extSticky = fullInspect.stickies.find((s) => s.id === "s-ext")!;
    const ownerSticky = fullInspect.stickies.find((s) => s.id === "s-done")!;
    expect(extSticky.trustLevel).toBe("untrusted_external");
    expect(ownerSticky.trustLevel).toBe("trusted_owner");

    const actionable = buildCanvasInspection(res.document, {
      onlyActionable: true,
      fullBody: true,
    });
    expect(actionable.stickies.map((s) => s.id)).toEqual(["s-ext"]);
    expect(actionable.nodes.map((n) => n.id)).toEqual(["n1"]);
    expect(actionable.nodes[0]?.body?.length).toBe(400);
  });

  it("keeps auto-placed nodes inside target frame width and grows downward without hitting neighbor frames", () => {
    const boxesOverlap = (
      a: { x: number; y: number; w: number; h: number },
      b: { x: number; y: number; w: number; h: number },
    ) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

    for (const [template, frameId, neighborId] of [
      ["dag", "frame-ingest", "frame-router"],
      ["freeform", "frame-goals", "frame-focus"],
    ] as const) {
      const base = createCanvasTemplate(template);
      const res = applyCanvasOps(base, [
        { op: "upsert_node", id: "added-node", title: "Stacked Child", frameId },
      ]);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;

      const targetFrame = res.document.elements[frameId]!;
      const neighborFrame = res.document.elements[neighborId]!;
      const added = res.document.elements["added-node"]!;
      if (targetFrame.type !== "frame" || neighborFrame.type !== "frame" || added.type !== "node") {
        throw new Error("Unexpected element types");
      }

      expect(boxesOverlap(targetFrame, neighborFrame)).toBe(false);
      expect(boxesOverlap(added, neighborFrame)).toBe(false);
      for (const el of Object.values(res.document.elements)) {
        if (el.id === added.id || el.type === "frame" || el.type === "edge") continue;
        expect(boxesOverlap(added, el)).toBe(false);
      }
    }
  });

  it("clears sticky and proposal references to removed edges on disconnect and cascaded delete_element", () => {
    const base = createCanvasTemplate("dag");
    const seeded = applyCanvasOps(base, [
      {
        op: "add_sticky",
        id: "sticky-on-edge",
        text: "Review edge",
        attachedToId: "edge-extract-route",
      },
      {
        op: "set_proposal",
        id: "node-judge",
        proposal: {
          proposalId: "p-edge",
          state: "draft",
          action: "rewire",
          targetElementId: "edge-route-judge",
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: "2026-12-29T00:00:00.000Z",
        },
      },
    ]);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const afterDisconnect = applyCanvasOps(seeded.document, [
      { op: "disconnect", id: "edge-extract-route" },
    ]);
    expect(afterDisconnect.ok).toBe(true);
    if (!afterDisconnect.ok) return;
    const sticky = afterDisconnect.document.elements["sticky-on-edge"]!;
    expect(sticky.type === "sticky" && sticky.attachedToId).toBeNull();

    // Deleting node-route cascades edge-route-judge and must clear node-judge's proposal targetElementId.
    const afterCascadeDelete = applyCanvasOps(afterDisconnect.document, [
      { op: "delete_element", id: "node-route" },
    ]);
    expect(afterCascadeDelete.ok).toBe(true);
    if (!afterCascadeDelete.ok) return;
    const judge = afterCascadeDelete.document.elements["node-judge"]!;
    expect(judge.type === "node" && judge.proposal?.targetElementId).toBeNull();
  });

  it("re-places an existing node and its attached stickies when upsert_node changes frameId without x/y", () => {
    const base = createCanvasTemplate("freeform");
    const res = applyCanvasOps(base, [
      { op: "upsert_node", id: "node-outcome", title: "Moved Objective", frameId: "frame-focus" },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const targetFrame = res.document.elements["frame-focus"]!;
    const movedNode = res.document.elements["node-outcome"]!;
    const attachedSticky = res.document.elements["sticky-prompt"]!;
    if (
      targetFrame.type !== "frame" ||
      movedNode.type !== "node" ||
      attachedSticky.type !== "sticky"
    ) {
      throw new Error("Unexpected element types");
    }

    expect(movedNode.frameId).toBe("frame-focus");
    expect(movedNode.x).toBeGreaterThanOrEqual(targetFrame.x);
    expect(movedNode.x + movedNode.w).toBeLessThanOrEqual(targetFrame.x + targetFrame.w);
    expect(attachedSticky.frameId).toBe("frame-focus");
    expect(attachedSticky.x).toBeGreaterThanOrEqual(targetFrame.x);
  });

  it("bounds proposedPatch text bytes, scans proposedPatch for secrets, and truncates in inspection", () => {
    const base = createCanvasTemplate("blank");
    const secret = "ghp_9876543210abcdefghij9876543210";
    const oversized = applyCanvasOps(base, [
      {
        op: "upsert_node",
        id: "n-big-prop",
        title: "Node",
        proposal: {
          proposalId: "p-big",
          state: "draft",
          action: "modify",
          proposedPatch: { body: "x".repeat(MAX_ELEMENT_TEXT_BYTES + 1) },
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: "2026-12-29T00:00:00.000Z",
        },
      },
    ]);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.code).toBe("element_text_too_large");

    const withPatch = applyCanvasOps(base, [
      {
        op: "upsert_node",
        id: "n-prop",
        title: "Node",
        proposal: {
          proposalId: "p-1",
          state: "draft",
          action: "modify",
          rationale: "R".repeat(400),
          proposedPatch: { body: "B".repeat(400), fields: { apiKey: secret } },
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: "2026-12-29T00:00:00.000Z",
        },
      },
    ]);
    expect(withPatch.ok).toBe(true);
    if (!withPatch.ok) return;

    const searchable = extractCanvasSearchableText(withPatch.document);
    expect(searchable).toContain(secret);
    expect(scanArtifactContentForSecrets(searchable).some((w) => w.ruleId === "github_token")).toBe(
      true,
    );

    const inspection = buildCanvasInspection(withPatch.document);
    expect(inspection.proposals[0]?.rationale?.length).toBe(240);
    expect(inspection.nodes[0]?.proposal?.proposedPatch?.body?.length).toBe(240);
  });

  it("extracts proposedPatch id fields into searchable text and expands rightward when a sibling frame sits below", () => {
    const base = createCanvasTemplate("blank");
    const setup = applyCanvasOps(base, [
      { op: "upsert_frame", id: "f-top", title: "Top", x: 40, y: 40, w: 280, h: 190 },
      { op: "upsert_frame", id: "f-bot", title: "Bottom", x: 40, y: 260, w: 280, h: 190 },
      {
        op: "upsert_node",
        id: "n-1",
        title: "First",
        frameId: "f-top",
        x: 64,
        y: 100,
        w: 220,
        h: 96,
      },
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const placed = applyCanvasOps(setup.document, [
      {
        op: "upsert_node",
        id: "n-2",
        title: "Second",
        frameId: "f-top",
        proposal: {
          proposalId: "p-ids",
          state: "draft",
          action: "rewire",
          proposedPatch: {
            frameId: "frame-secret-marker",
            fromId: "from-marker",
            toId: "to-marker",
          },
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: "2026-12-29T00:00:00.000Z",
        },
      },
    ]);
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;

    const fTop = placed.document.elements["f-top"]!;
    const fBot = placed.document.elements["f-bot"]!;
    expect(fTop.type === "frame" && fBot.type === "frame").toBe(true);
    if (fTop.type === "frame" && fBot.type === "frame") {
      // Top frame grew rightward instead of covering f-bot below.
      expect(fTop.y + fTop.h).toBeLessThanOrEqual(fBot.y);
    }

    const searchable = extractCanvasSearchableText(placed.document);
    expect(searchable).toContain("frame-secret-marker");
    expect(searchable).toContain("from-marker");
    expect(searchable).toContain("to-marker");
  });

  it("rejects duplicate proposalId values across elements", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-1": {
          id: "n-1",
          type: "node",
          shape: "card",
          title: "First",
          x: 40,
          y: 40,
          w: 200,
          h: 100,
          proposal: {
            proposalId: "dup-prop",
            state: "draft",
            action: "add",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T00:00:00.000Z",
          },
        },
        "n-2": {
          id: "n-2",
          type: "node",
          shape: "card",
          title: "Second",
          x: 280,
          y: 40,
          w: 200,
          h: 100,
          proposal: {
            proposalId: "dup-prop",
            state: "draft",
            action: "add",
            authorLabel: "Guest",
            authorKind: "external",
            createdAt: "2026-12-29T00:00:00.000Z",
          },
        },
      },
      zOrder: ["n-1", "n-2"],
    };

    const validated = validateCanvasDocument(doc);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.code).toBe("duplicate_proposal_id");
    }
  });
});
