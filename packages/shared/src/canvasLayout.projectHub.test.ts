import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import { describe, expect, it } from "vite-plus/test";

import { layoutCanvas } from "./canvasLayout.ts";
import { validateCanvasDocument } from "./canvasSchema.ts";

function makeDagWithSticky(): B3CanvasDocumentV1 {
  return {
    schemaVersion: 1,
    preset: "dag",
    styleDefaults: { roughness: 0, fontFamily: "sans" },
    elements: {
      f1: { id: "f1", type: "frame", title: "Pipeline", x: 0, y: 0, w: 300, h: 200 },
      n1: {
        id: "n1",
        type: "node",
        shape: "card",
        title: "Extract",
        frameId: "f1",
        x: 500,
        y: 500,
        w: 200,
        h: 100,
      },
      n2: {
        id: "n2",
        type: "node",
        shape: "card",
        title: "Verify",
        frameId: "f1",
        x: 10,
        y: 10,
        w: 200,
        h: 100,
      },
      e1: {
        id: "e1",
        type: "edge",
        fromId: "n1",
        toId: "n2",
        lineStyle: "solid",
        directed: true,
        waypoints: [[250, 250]],
      },
      s1: {
        id: "s1",
        type: "sticky",
        text: "Check precision CI",
        color: "yellow",
        attachedToId: "n2",
        frameId: "f1",
        linkedAnchorId: null,
        status: "draft",
        authorLabel: "Ben",
        authorKind: "user",
        x: 225, // offset +215 from n2.x (10)
        y: 25, // offset +15 from n2.y (10)
        w: 160,
        h: 90,
      },
    },
    zOrder: ["f1", "n1", "n2", "e1", "s1"],
  };
}

describe("canvasLayout", () => {
  it("lays out dag_lr left-to-right, preserves attached sticky offset, and fits frame bounds", () => {
    const input = makeDagWithSticky();
    const { document, movedIds } = layoutCanvas(input, "all", "dag_lr");
    expect(validateCanvasDocument(document).ok).toBe(true);
    expect(movedIds.length).toBeGreaterThan(0);

    const n1 = document.elements["n1"]!;
    const n2 = document.elements["n2"]!;
    const s1 = document.elements["s1"]!;
    const f1 = document.elements["f1"]!;
    const e1 = document.elements["e1"]!;

    if (
      n1.type !== "node" ||
      n2.type !== "node" ||
      s1.type !== "sticky" ||
      f1.type !== "frame" ||
      e1.type !== "edge"
    ) {
      throw new Error("Unexpected element types");
    }

    expect(n1.x).toBeLessThan(n2.x);
    expect(s1.x - n2.x).toBe(215);
    expect(s1.y - n2.y).toBe(15);
    expect(f1.x).toBeLessThanOrEqual(Math.min(n1.x, n2.x, s1.x));
    expect(f1.x + f1.w).toBeGreaterThanOrEqual(Math.max(n1.x + n1.w, n2.x + n2.w, s1.x + s1.w));
    expect(f1.y + f1.h).toBeGreaterThanOrEqual(Math.max(n1.y + n1.h, n2.y + n2.h, s1.y + s1.h));
    expect(e1.waypoints).toBeUndefined();
  });

  it("lays out dag_tb top-to-bottom deterministically", () => {
    const input = makeDagWithSticky();
    const run1 = layoutCanvas(input, "all", "dag_tb");
    const run2 = layoutCanvas(input, "all", "dag_tb");
    expect(run1).toEqual(run2);

    const n1 = run1.document.elements["n1"]!;
    const n2 = run1.document.elements["n2"]!;
    expect(n1.type === "node" && n2.type === "node" && n1.y < n2.y).toBe(true);
  });

  it("scopes layout to a single frame without disturbing other frames", () => {
    const base = makeDagWithSticky();
    const doc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        f2: { id: "f2", type: "frame", title: "Other", x: 900, y: 50, w: 300, h: 250 },
        nOther: {
          id: "nOther",
          type: "node",
          shape: "card",
          title: "Untouched",
          frameId: "f2",
          x: 930,
          y: 120,
          w: 180,
          h: 90,
        },
      },
      zOrder: [...base.zOrder, "f2", "nOther"],
    };

    const { document, movedIds } = layoutCanvas(doc, { frameId: "f1" }, "grid");
    expect(movedIds).not.toContain("nOther");
    expect(movedIds).not.toContain("f2");
    expect(document.elements["nOther"]).toEqual(doc.elements["nOther"]);
  });

  it("supports swimlane packing across multiple frames", () => {
    const base = makeDagWithSticky();
    const doc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        f2: { id: "f2", type: "frame", title: "Lane 2", x: 0, y: 0, w: 280, h: 200 },
        n3: {
          id: "n3",
          type: "node",
          shape: "card",
          title: "Lane 2 Card",
          frameId: "f2",
          x: 0,
          y: 0,
          w: 200,
          h: 100,
        },
      },
      zOrder: [...base.zOrder, "f2", "n3"],
    };

    const { document } = layoutCanvas(doc, "all", "swimlane");
    const f1 = document.elements["f1"]!;
    const f2 = document.elements["f2"]!;
    expect(f1.type === "frame" && f2.type === "frame" && f1.x + f1.w < f2.x).toBe(true);
  });

  it("lays out multi-frame dag_lr and dag_tb without overlapping frames while preserving inter-frame flow", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        f1: { id: "f1", type: "frame", title: "Stage 1", x: 500, y: 500, w: 200, h: 150 },
        f2: { id: "f2", type: "frame", title: "Stage 2", x: 0, y: 0, w: 200, h: 150 },
        n1a: {
          id: "n1a",
          type: "node",
          shape: "card",
          title: "1A",
          frameId: "f1",
          x: 520,
          y: 560,
          w: 180,
          h: 90,
        },
        n1b: {
          id: "n1b",
          type: "node",
          shape: "card",
          title: "1B",
          frameId: "f1",
          x: 520,
          y: 560,
          w: 180,
          h: 90,
        },
        n2a: {
          id: "n2a",
          type: "node",
          shape: "card",
          title: "2A",
          frameId: "f2",
          x: 20,
          y: 60,
          w: 180,
          h: 90,
        },
        eIntra: {
          id: "eIntra",
          type: "edge",
          fromId: "n1a",
          toId: "n1b",
          lineStyle: "solid",
          directed: true,
        },
        eInter: {
          id: "eInter",
          type: "edge",
          fromId: "n1b",
          toId: "n2a",
          lineStyle: "solid",
          directed: true,
        },
      },
      zOrder: ["f1", "f2", "n1a", "n1b", "n2a", "eIntra", "eInter"],
    };

    const lr = layoutCanvas(doc, "all", "dag_lr").document;
    const f1Lr = lr.elements["f1"]!;
    const f2Lr = lr.elements["f2"]!;
    expect(f1Lr.type === "frame" && f2Lr.type === "frame" && f1Lr.x + f1Lr.w < f2Lr.x).toBe(true);

    const tb = layoutCanvas(doc, "all", "dag_tb").document;
    const f1Tb = tb.elements["f1"]!;
    const f2Tb = tb.elements["f2"]!;
    expect(f1Tb.type === "frame" && f2Tb.type === "frame" && f1Tb.y + f1Tb.h < f2Tb.y).toBe(true);
  });

  it("translates unattached stickies and annotations inside a moved frame without stranding them", () => {
    const base = makeDagWithSticky();
    const doc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        f1: { id: "f1", type: "frame", title: "Pipeline", x: 400, y: 300, w: 300, h: 220 },
        sFree: {
          id: "sFree",
          type: "sticky",
          text: "Unattached note",
          color: "blue",
          attachedToId: null,
          frameId: "f1",
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "Ben",
          authorKind: "user",
          x: 440, // +40 from f1.x
          y: 380, // +80 from f1.y
          w: 140,
          h: 80,
        },
        aFree: {
          id: "aFree",
          type: "annotation",
          subtype: "text",
          frameId: "f1",
          text: "Caption",
          x: 460, // +60 from f1.x
          y: 470, // +170 from f1.y
          w: 100,
          h: 24,
        },
      },
      zOrder: [...base.zOrder, "sFree", "aFree"],
    };

    const { document } = layoutCanvas(doc, "all", "swimlane");
    const f1 = document.elements["f1"]!;
    const sFree = document.elements["sFree"]!;
    const aFree = document.elements["aFree"]!;
    if (f1.type !== "frame" || sFree.type !== "sticky" || aFree.type !== "annotation") {
      throw new Error("Unexpected element types");
    }

    expect(sFree.x - f1.x).toBe(40);
    expect(sFree.y - f1.y).toBe(80);
    expect(aFree.x - f1.x).toBe(60);
    expect(aFree.y - f1.y).toBe(170);
    expect(f1.x + f1.w).toBeGreaterThanOrEqual(sFree.x + sFree.w);
    expect(f1.y + f1.h).toBeGreaterThanOrEqual(aFree.y + aFree.h);
  });

  it("keeps stickies attached to their own frame inside frame bounds across dag_tb and swimlane", () => {
    const base = makeDagWithSticky();
    const doc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        f1: { id: "f1", type: "frame", title: "Pipeline", x: 100, y: 100, w: 300, h: 220 },
        f2: { id: "f2", type: "frame", title: "Next", x: 500, y: 100, w: 300, h: 220 },
        n3: {
          id: "n3",
          type: "node",
          shape: "card",
          title: "Step 3",
          frameId: "f2",
          x: 524,
          y: 156,
          w: 220,
          h: 96,
        },
        sFrame: {
          id: "sFrame",
          type: "sticky",
          text: "Attached to own frame",
          color: "yellow",
          attachedToId: "f1",
          frameId: "f1",
          linkedAnchorId: null,
          status: "draft",
          authorLabel: "Ben",
          authorKind: "user",
          x: 130,
          y: 170,
          w: 140,
          h: 80,
        },
      },
      zOrder: [...base.zOrder, "f2", "n3", "sFrame"],
    };

    const afterTb = layoutCanvas(doc, "all", "dag_tb").document;
    const afterSwimlane = layoutCanvas(afterTb, "all", "swimlane").document;

    for (const laid of [afterTb, afterSwimlane]) {
      const f1 = laid.elements["f1"]!;
      const f2 = laid.elements["f2"]!;
      const sFrame = laid.elements["sFrame"]!;
      if (f1.type !== "frame" || f2.type !== "frame" || sFrame.type !== "sticky") {
        throw new Error("Unexpected element types");
      }
      expect(sFrame.x).toBeGreaterThanOrEqual(f1.x);
      expect(sFrame.y).toBeGreaterThanOrEqual(f1.y);
      expect(sFrame.x + sFrame.w).toBeLessThanOrEqual(f1.x + f1.w);
      expect(sFrame.y + sFrame.h).toBeLessThanOrEqual(f1.y + f1.h);
      const framesOverlap =
        f1.x < f2.x + f2.w && f1.x + f1.w > f2.x && f1.y < f2.y + f2.h && f1.y + f1.h > f2.y;
      expect(framesOverlap).toBe(false);
    }
  });
});
