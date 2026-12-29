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
});
