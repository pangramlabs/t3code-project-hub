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
});
