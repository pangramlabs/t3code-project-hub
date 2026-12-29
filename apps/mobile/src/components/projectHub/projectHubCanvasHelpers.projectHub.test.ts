import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactVersion,
} from "@t3tools/contracts/projectHub";
import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import { describe, expect, it } from "vite-plus/test";

import { isProjectHubCanvasSupportedByConfig } from "./projectHubCapabilities";
import {
  buildCanvasWebViewHtml,
  buildOwnerBatchSubmissionIds,
  canvasElementAnchorSelector,
  canvasProposalAnchorSelector,
  computeInlineWordDiff,
  matchCommentsForCanvasElement,
  parseCanvasWebViewMessage,
  resolveCanvasDiffShortcuts,
  summarizeCanvasDraftActions,
} from "./projectHubCanvasHelpers";

const PROJECT_ID = ProjectId.make("proj-canvas-helpers");
const NOW = "2026-12-29T12:00:00.000Z";

function makeCanvasDoc(): B3CanvasDocumentV1 {
  return {
    schemaVersion: 1,
    preset: "experiment_board",
    styleDefaults: { roughness: 0, fontFamily: "sans" },
    elements: {
      "frame-1": {
        id: "frame-1",
        type: "frame",
        title: "Active Runs",
        x: 0,
        y: 0,
        w: 420,
        h: 320,
      },
      "node-1": {
        id: "node-1",
        type: "node",
        shape: "card",
        title: "Nemotron Ultra 40k",
        body: "Eval pass on H200 cluster",
        status: "running",
        fields: { lr: "1e-4", loss: 1.42 },
        codeRef: { path: "train/recipe.py", symbol: "build_config", line: 88 },
        frameId: "frame-1",
        x: 24,
        y: 60,
        w: 240,
        h: 120,
        proposal: {
          proposalId: "prop-owner-1",
          state: "draft",
          action: "modify",
          rationale: "Bump lr to 2e-4",
          authorLabel: "Ben",
          authorKind: "user",
          createdAt: NOW,
        },
      },
      "node-ext": {
        id: "node-ext",
        type: "node",
        shape: "card",
        title: "External Ablation",
        frameId: "frame-1",
        x: 24,
        y: 200,
        w: 240,
        h: 100,
        proposal: {
          proposalId: "prop-ext-1",
          state: "draft",
          action: "add",
          rationale: "Coworker suggestion",
          authorLabel: "Maya",
          authorKind: "external",
          createdAt: NOW,
        },
      },
      "sticky-owner": {
        id: "sticky-owner",
        type: "sticky",
        text: "Check checkpoint divergence",
        color: "yellow",
        attachedToId: "node-1",
        frameId: "frame-1",
        status: "draft",
        authorLabel: "Ben",
        authorKind: "user",
        x: 280,
        y: 60,
        w: 180,
        h: 100,
      },
      "sticky-ext": {
        id: "sticky-ext",
        type: "sticky",
        text: "External reviewer comment",
        color: "blue",
        attachedToId: "node-1",
        frameId: "frame-1",
        status: "draft",
        authorLabel: "External Guest",
        authorKind: "external",
        x: 280,
        y: 180,
        w: 180,
        h: 100,
      },
    },
    zOrder: ["frame-1", "node-1", "node-ext", "sticky-owner", "sticky-ext"],
  };
}

function makeVersion(
  version: number,
  changeNote: string,
  createdByThreadId: ThreadId | null = null,
): ProjectArtifactVersion {
  return {
    id: `ver-${version}`,
    artifactId: "art-canvas-1",
    version,
    sha256: `sha-${version}`,
    byteSize: 512,
    changeNote,
    createdByThreadId,
    createdByRunId: null,
    createdAt: NOW,
  };
}

describe("projectHubCanvasHelpers", () => {
  it("gates projectHubCanvas capability strictly on capabilities.projectHubCanvas === true", () => {
    expect(isProjectHubCanvasSupportedByConfig(null)).toBe(false);
    expect(isProjectHubCanvasSupportedByConfig(undefined)).toBe(false);
    expect(
      isProjectHubCanvasSupportedByConfig({
        environment: { capabilities: { projectHub: true } },
      }),
    ).toBe(false);
    expect(
      isProjectHubCanvasSupportedByConfig({
        environment: { capabilities: { projectHub: true, projectHubCanvas: false } },
      }),
    ).toBe(false);
    expect(
      isProjectHubCanvasSupportedByConfig({
        environment: { capabilities: { projectHub: true, projectHubCanvas: true } },
      }),
    ).toBe(true);
  });

  it("enforces Decision 3A by excluding external draft stickies and proposals from default owner batch", () => {
    const summary = summarizeCanvasDraftActions(makeCanvasDoc());
    expect(summary.ownerDraftStickies.map((s) => s.id)).toEqual(["sticky-owner"]);
    expect(summary.externalDraftStickies.map((s) => s.id)).toEqual(["sticky-ext"]);
    expect(summary.ownerDraftProposals.map((p) => p.proposal.proposalId)).toEqual(["prop-owner-1"]);
    expect(summary.externalDraftProposals.map((p) => p.proposal.proposalId)).toEqual([
      "prop-ext-1",
    ]);

    expect(buildOwnerBatchSubmissionIds(summary)).toEqual({
      stickyIds: ["sticky-owner"],
      proposalIds: ["prop-owner-1"],
    });
  });

  it("matches element comments by canvas:el:<id>, canvas:proposal:<carrier>:<proposalId>, and linkedAnchorId", () => {
    const doc = makeCanvasDoc();
    const node = doc.elements["node-1"]!;
    const makeThread = (
      id: string,
      anchorKind: "element" | "document",
      elementSelector?: string,
    ): ProjectArtifactCommentThread => ({
      anchor: {
        id,
        projectId: PROJECT_ID,
        artifactId: "art-canvas-1",
        artifactVersion: 1,
        rootPostId: `post-${id}`,
        anchorKind,
        ...(elementSelector !== undefined ? { elementSelector } : {}),
        quote: "quote",
        prefixContext: "",
        suffixContext: "",
        startOffset: 0,
        endOffset: 0,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
      rootPost: {
        id: `post-${id}`,
        projectId: PROJECT_ID,
        channelId: "chan-reviews",
        taskId: null,
        authorKind: "user",
        authorThreadId: null,
        authorLabel: "Ben",
        kind: "review",
        body: `Body ${id}`,
        artifactIds: ["art-canvas-1"],
        mentions: [],
        createdAt: NOW,
      },
      replies: [],
    });

    const threads = [
      makeThread("anc-el", "element", canvasElementAnchorSelector("node-1")),
      makeThread("anc-prop", "element", canvasProposalAnchorSelector("node-1", "prop-owner-1")),
      makeThread("anc-other", "element", canvasElementAnchorSelector("node-ext")),
      makeThread("anc-doc", "document"),
    ];

    expect(matchCommentsForCanvasElement(node, threads).map((t) => t.anchor.id)).toEqual([
      "anc-el",
      "anc-prop",
    ]);
  });

  it("resolves Since last named version and Before last agent edit diff shortcuts", () => {
    const agentThread = ThreadId.make("thread-coord");
    const versions = [
      makeVersion(1, "Initial Architecture"),
      makeVersion(2, "2026-W52 Monday Sync"),
      makeVersion(3, "Auto-checkpoint (Ben)"),
      makeVersion(4, "Agent: updated loss metrics", agentThread),
      makeVersion(5, "Dropped sticky note on Nemotron Ultra 40k"),
    ];

    const shortcuts = resolveCanvasDiffShortcuts(versions, 5);
    expect(shortcuts.defaultPair).toEqual({ fromVersion: 4, toVersion: 5 });
    expect(shortcuts.sinceLastNamedVersion).toEqual({ fromVersion: 2, toVersion: 5 });
    expect(shortcuts.beforeLastAgentEdit).toEqual({ fromVersion: 3, toVersion: 5 });
  });

  it("renders OLED pure-black dark HTML with data-canvas-id attributes and parses WebView messages safely", () => {
    const html = buildCanvasWebViewHtml({
      document: makeCanvasDoc(),
      theme: "dark",
    });
    expect(html).toContain("background:#000000");
    expect(html).toContain('data-canvas-id="node-1"');
    expect(html).toContain('data-canvas-id="sticky-owner"');
    expect(html).toContain("minScale=Math.min(0.2,rawFit)");

    expect(
      parseCanvasWebViewMessage(JSON.stringify({ type: "select", elementId: "node-1" })),
    ).toEqual({
      type: "select",
      elementId: "node-1",
      removed: false,
    });
    expect(parseCanvasWebViewMessage(JSON.stringify({ type: "backgroundTap" }))).toEqual({
      type: "backgroundTap",
    });
    expect(parseCanvasWebViewMessage("not-json")).toBeNull();
    expect(parseCanvasWebViewMessage(JSON.stringify({ type: "evil" }))).toBeNull();
  });

  it("computes inline word diffs for edited strings", () => {
    const parts = computeInlineWordDiff("Eval pass on H100", "Eval pass on H200");
    expect(parts.some((p) => p.kind === "removed" && p.value.includes("H100"))).toBe(true);
    expect(parts.some((p) => p.kind === "added" && p.value.includes("H200"))).toBe(true);
  });
});
