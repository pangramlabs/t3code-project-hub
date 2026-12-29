import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import { describe, expect, it } from "vite-plus/test";

import { computeCanvasDiff } from "./canvasDiff.ts";
import { applyCanvasOps, createCanvasTemplate } from "./canvasSchema.ts";
import { escapeXml, renderCanvasToSvg } from "./canvasSvg.ts";

describe("canvasSvg", () => {
  it("renders deterministic valid SVG for both dark and light themes", () => {
    const doc = createCanvasTemplate("experiment_board");
    const dark1 = renderCanvasToSvg(doc, { theme: "dark" });
    const dark2 = renderCanvasToSvg(doc, { theme: "dark" });
    const light = renderCanvasToSvg(doc, { theme: "light" });

    expect(dark1).toBe(dark2);
    expect(dark1.startsWith("<svg ")).toBe(true);
    expect(dark1.endsWith("</svg>")).toBe(true);
    expect(dark1).toContain("Primary Backbone");
    expect(dark1).not.toBe(light);
  });

  it("strictly escapes XML/XSS payloads and emits zero script, foreignObject, href, or url()", () => {
    const payload = `<script>alert("xss")</script> & <foreignObject><img src=x onerror='1'/></foreignObject>`;
    const evilDoc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        f1: {
          id: "f1",
          type: "frame",
          title: payload,
          color: 'url(https://attacker.example/x)" onload="alert(1)',
          x: 10,
          y: 10,
          w: 400,
          h: 300,
        },
        n1: {
          id: "n1",
          type: "node",
          shape: "card",
          title: payload,
          body: payload,
          color: "javascript:alert(1)",
          fields: { secret: payload },
          frameId: "f1",
          x: 40,
          y: 80,
          w: 240,
          h: 140,
        },
        s1: {
          id: "s1",
          type: "sticky",
          text: payload,
          color: "yellow",
          attachedToId: "n1",
          frameId: "f1",
          linkedAnchorId: null,
          status: "draft",
          authorLabel: `<b>"Guest"</b>`,
          authorKind: "external",
          x: 300,
          y: 80,
          w: 180,
          h: 120,
        },
      },
      zOrder: ["f1", "n1", "s1"],
    };

    const svg = renderCanvasToSvg(evilDoc, { theme: "dark" });
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("<foreignObject");
    expect(svg).not.toContain("href=");
    expect(svg).not.toContain("url(");
    expect(svg).not.toContain("onload=");
    expect(svg).not.toContain("javascript:");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("External");
    expect(escapeXml(`a & b < c > d "e" 'f'`)).toBe(
      "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;",
    );
  });

  it("renders proposal dashed borders and visual diff overlays including removed ghosts and cross-frame arrows", () => {
    const docA = createCanvasTemplate("dag");
    const patched = applyCanvasOps(docA, [
      { op: "upsert_node", id: "n-new", title: "DOI Cache", frameId: "frame-router" },
      {
        op: "set_proposal",
        id: "n-new",
        proposal: {
          proposalId: "prop-1",
          state: "draft",
          action: "add",
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: "2026-12-29T00:00:00.000Z",
        },
      },
      { op: "move_to_frame", id: "node-extract", frameId: "frame-router" },
      { op: "delete_element", id: "node-judge" },
    ]);
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;

    const diff = computeCanvasDiff(docA, patched.document);
    const svg = renderCanvasToSvg(patched.document, { diff, theme: "dark" });

    expect(svg).toContain("PROPOSAL:ADD");
    expect(svg).toContain('stroke-dasharray="6 4"');
    expect(svg).toContain('data-diff-move="node-extract"');
    expect(svg).toContain("Eval Harness"); // removed ghost rendered at prior coords
    expect(svg).toContain('opacity="0.35"'); // unchanged elements dimmed
  });

  it("renders removed ghost edges, added/reconnected edge & annotation diff highlights, and cross-frame arrows on edited+moved cards", () => {
    const docA: B3CanvasDocumentV1 = {
      ...createCanvasTemplate("dag"),
      elements: {
        ...createCanvasTemplate("dag").elements,
        a1: {
          id: "a1",
          type: "annotation",
          subtype: "text",
          frameId: "frame-ingest",
          text: "Old note",
          x: 70,
          y: 230,
          w: 120,
          h: 24,
        },
      },
      zOrder: [...createCanvasTemplate("dag").zOrder, "a1"],
    };

    const patched = applyCanvasOps(docA, [
      { op: "disconnect", id: "edge-extract-route" },
      {
        op: "connect",
        id: "edge-added",
        fromId: "node-extract",
        toId: "node-judge",
        label: "fast-path",
      },
      { op: "move_to_frame", id: "node-extract", frameId: "frame-router" },
      { op: "update_fields", id: "node-extract", status: "blocked" },
    ]);
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;

    const docB: B3CanvasDocumentV1 = {
      ...patched.document,
      elements: {
        ...patched.document.elements,
        a1: {
          ...(patched.document.elements["a1"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { type: "annotation" }
          >),
          text: "Edited note",
        },
      },
    };

    const diff = computeCanvasDiff(docA, docB);
    expect(diff.items.find((i) => i.id === "node-extract")?.bucket).toBe("content_changed");
    const svg = renderCanvasToSvg(docB, { diff, theme: "dark" });

    expect(svg).toContain('data-removed-edge-id="edge-extract-route"');
    expect(svg).toContain('data-id="edge-added"');
    expect(svg).toContain("#22c55e"); // added edge green highlight
    expect(svg).toContain('data-diff-move="node-extract"'); // edited + moved card still gets cross-frame arrow
    expect(svg).toContain('data-id="a1"');
    expect(svg).toContain("#f59e0b"); // edited annotation amber halo
  });

  it("ignores prototype keys in sanitizeColor and clamps extreme SVG viewport dimensions", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        n1: {
          id: "n1",
          type: "node",
          shape: "card",
          title: "Proto color",
          color: "constructor",
          x: -500_000,
          y: -500_000,
          w: 200,
          h: 100,
        },
        n2: {
          id: "n2",
          type: "node",
          shape: "card",
          title: "Far corner",
          color: "__proto__",
          x: 500_000,
          y: 500_000,
          w: 200,
          h: 100,
        },
      },
      zOrder: ["n1", "n2"],
    };

    const svg = renderCanvasToSvg(doc, { maxWidthPx: 999_999 });
    expect(svg).not.toContain("function Object");
    expect(svg).not.toContain("NaN");
    const widthMatch = /width="(\d+)"/.exec(svg);
    const heightMatch = /height="(\d+)"/.exec(svg);
    expect(Number(widthMatch?.[1])).toBeLessThanOrEqual(4_096);
    expect(Number(heightMatch?.[1])).toBeLessThanOrEqual(8_192);
  });

  it("renders proposal dashed styling and badges only for active draft/submitted proposals", () => {
    const doc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "n-rejected": {
          id: "n-rejected",
          type: "node",
          shape: "card",
          title: "Rejected Delete",
          x: 40,
          y: 40,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "p-rej",
            state: "rejected",
            action: "delete",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T16:00:00.000Z",
          },
        },
        "n-active": {
          id: "n-active",
          type: "node",
          shape: "card",
          title: "Active Proposal",
          x: 320,
          y: 40,
          w: 220,
          h: 100,
          proposal: {
            proposalId: "p-act",
            state: "submitted",
            action: "add",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T16:00:00.000Z",
          },
        },
        "e-rejected": {
          id: "e-rejected",
          type: "edge",
          fromId: "n-rejected",
          toId: "n-active",
          lineStyle: "solid",
          directed: true,
          proposal: {
            proposalId: "p-edge-rej",
            state: "rejected",
            action: "delete",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T16:00:00.000Z",
          },
        },
      },
      zOrder: ["n-rejected", "n-active", "e-rejected"],
    };

    const svg = renderCanvasToSvg(doc, { theme: "dark" });
    expect(svg).toContain("PROPOSAL:ADD");
    expect(svg).not.toContain("PROPOSAL:DELETE");
    expect(svg).not.toContain('text-decoration="line-through"');
  });
});
