import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import { describe, expect, it } from "vite-plus/test";

import { computeCanvasDiff } from "./canvasDiff.ts";

function makeBaseDoc(): B3CanvasDocumentV1 {
  return {
    schemaVersion: 1,
    preset: "experiment_board",
    styleDefaults: { roughness: 0, fontFamily: "sans" },
    elements: {
      f1: { id: "f1", type: "frame", title: "Backlog", x: 0, y: 0, w: 320, h: 400 },
      f2: { id: "f2", type: "frame", title: "This Week", x: 400, y: 0, w: 320, h: 400 },
      nUnchanged: {
        id: "nUnchanged",
        type: "node",
        shape: "card",
        title: "Stable",
        frameId: "f1",
        x: 20,
        y: 60,
        w: 200,
        h: 80,
      },
      nMovedSmall: {
        id: "nMovedSmall",
        type: "node",
        shape: "card",
        title: "Nudged",
        frameId: "f1",
        x: 20,
        y: 160,
        w: 200,
        h: 80,
      },
      nMovedBig: {
        id: "nMovedBig",
        type: "node",
        shape: "card",
        title: "Dragged",
        frameId: "f1",
        x: 20,
        y: 260,
        w: 200,
        h: 80,
      },
      nEdited: {
        id: "nEdited",
        type: "node",
        shape: "card",
        title: "Run 1",
        status: "running",
        fields: { loss: 0.42 },
        frameId: "f2",
        x: 420,
        y: 60,
        w: 200,
        h: 80,
      },
      nReparented: {
        id: "nReparented",
        type: "node",
        shape: "card",
        title: "Promoted",
        frameId: "f1",
        x: 20,
        y: 350,
        w: 200,
        h: 80,
      },
      nRemoved: {
        id: "nRemoved",
        type: "node",
        shape: "card",
        title: "Obsolete",
        frameId: "f1",
        x: 20,
        y: 450,
        w: 200,
        h: 80,
      },
      e1: {
        id: "e1",
        type: "edge",
        fromId: "nUnchanged",
        toId: "nEdited",
        label: "v1",
        lineStyle: "solid",
        directed: true,
      },
    },
    zOrder: [
      "f1",
      "f2",
      "nUnchanged",
      "nMovedSmall",
      "nMovedBig",
      "nEdited",
      "nReparented",
      "nRemoved",
      "e1",
    ],
  };
}

describe("canvasDiff", () => {
  it("classifies all 7 buckets deterministically with 12px geometry threshold", () => {
    const docA = makeBaseDoc();
    const docB: B3CanvasDocumentV1 = {
      ...docA,
      elements: {
        f1: docA.elements["f1"]!,
        f2: docA.elements["f2"]!,
        nUnchanged: docA.elements["nUnchanged"]!,
        nMovedSmall: {
          ...(docA.elements["nMovedSmall"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "node" }
          >),
          x: 30,
        }, // 10px <= 12px -> unchanged
        nMovedBig: {
          ...(docA.elements["nMovedBig"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "node" }
          >),
          x: 50,
        }, // 30px > 12px -> geometry_only
        nEdited: {
          ...(docA.elements["nEdited"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "node" }
          >),
          status: "passed",
          fields: { loss: 0.21, recall: 0.98 },
        },
        nReparented: {
          ...(docA.elements["nReparented"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "node" }
          >),
          frameId: "f2",
          x: 420,
          y: 200,
        },
        nAdded: {
          id: "nAdded",
          type: "node",
          shape: "card",
          title: "Fresh",
          frameId: "f2",
          x: 420,
          y: 300,
          w: 200,
          h: 80,
        },
        e1: {
          ...(docA.elements["e1"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "edge" }
          >),
          toId: "nAdded",
        },
      },
      zOrder: [
        "f1",
        "f2",
        "nUnchanged",
        "nMovedSmall",
        "nMovedBig",
        "nEdited",
        "nReparented",
        "nAdded",
        "e1",
      ],
    };

    const diff = computeCanvasDiff(docA, docB);
    const bucketById = new Map(diff.items.map((item) => [item.id, item.bucket]));

    expect(bucketById.get("nAdded")).toBe("added");
    expect(bucketById.get("nRemoved")).toBe("removed");
    expect(bucketById.get("nEdited")).toBe("content_changed");
    expect(bucketById.get("e1")).toBe("reconnected");
    expect(bucketById.get("nReparented")).toBe("frame_changed");
    expect(bucketById.get("nMovedBig")).toBe("geometry_only");
    expect(bucketById.get("nMovedSmall")).toBe("unchanged");
    expect(bucketById.get("nUnchanged")).toBe("unchanged");

    expect(diff.counts).toEqual({
      added: 1,
      removed: 1,
      content_changed: 1,
      reconnected: 1,
      frame_changed: 1,
      geometry_only: 1,
      unchanged: 4, // f1, f2, nUnchanged, nMovedSmall
      total: 10,
    });

    const editedItem = diff.items.find((i) => i.id === "nEdited")!;
    expect(editedItem.fieldChanges).toEqual([
      { field: "status", before: "running", after: "passed" },
      { field: "fields.loss", before: 0.42, after: 0.21 },
      { field: "fields.recall", before: null, after: 0.98 },
    ]);
  });

  it("hides geometry_only items when hideGeometryOnly is true while preserving total counts", () => {
    const docA = makeBaseDoc();
    const docB: B3CanvasDocumentV1 = {
      ...docA,
      elements: {
        ...docA.elements,
        nMovedBig: {
          ...(docA.elements["nMovedBig"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "node" }
          >),
          y: 340,
        },
      },
    };

    const filtered = computeCanvasDiff(docA, docB, { hideGeometryOnly: true });
    expect(filtered.counts.geometry_only).toBe(1);
    expect(filtered.visibleCounts.geometry_only).toBe(0);
    expect(filtered.items.some((item) => item.id === "nMovedBig")).toBe(false);
    expect(filtered.frameGroups.some((g) => g.frameId === "f1")).toBe(true);
  });
});
