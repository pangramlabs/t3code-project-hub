import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { isShareableArtifactKind, ShareRole } from "./artifactShares.ts";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import { ProjectArtifactKind } from "./projectHub.ts";
import {
  B3CanvasDocumentV1,
  B3CanvasProposalMeta,
  CanvasDiffResult,
  CanvasInspectionResult,
  CanvasLayoutAlgorithm,
  CanvasOp,
  MAX_CANVAS_COORDINATE,
  MAX_CANVAS_DIMENSION,
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
} from "./projectHubCanvas.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeProjectArtifactKind = Schema.decodeUnknownExit(ProjectArtifactKind);
const decodeShareRole = Schema.decodeUnknownExit(ShareRole);
const decodeCapabilities = Schema.decodeUnknownExit(ExecutionEnvironmentCapabilities);
const decodeCanvasDoc = Schema.decodeUnknownExit(B3CanvasDocumentV1);
const decodeProposalMeta = Schema.decodeUnknownExit(B3CanvasProposalMeta);
const decodeCanvasOp = Schema.decodeUnknownExit(CanvasOp);
const decodeLayoutAlgorithm = Schema.decodeUnknownExit(CanvasLayoutAlgorithm);

describe("projectHub canvas contracts", () => {
  it("adds canvas to ProjectArtifactKind and SHAREABLE_ARTIFACT_KINDS and supports editor ShareRole", () => {
    expect(Exit.isSuccess(decodeProjectArtifactKind("canvas"))).toBe(true);
    expect(isShareableArtifactKind("canvas")).toBe(true);
    expect(PROJECT_ARTIFACT_CANVAS_MIME_TYPE).toBe("application/vnd.t3.canvas+json");
    expect(Exit.isSuccess(decodeShareRole("editor"))).toBe(true);
  });

  it("exposes optional projectHubCanvas and projectHubCanvasLive capability flags", () => {
    expect(
      Exit.isSuccess(
        decodeCapabilities({
          repositoryIdentity: true,
          projectHubCanvas: true,
          projectHubCanvasLive: true,
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeCapabilities({ repositoryIdentity: true }))).toBe(true);
  });

  it("registers all 5 projectHub.canvas.* WS RPCs with appropriate permission scopes", () => {
    const writeMethods = [
      WS_METHODS.projectHubCanvasPatch,
      WS_METHODS.projectHubCanvasLayout,
      WS_METHODS.projectHubCanvasSubmitProposals,
      WS_METHODS.projectHubCanvasResolveProposal,
    ] as const;

    for (const method of writeMethods) {
      expect(WsRpcGroup.requests.get(method)).toBeDefined();
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
    }

    expect(WsRpcGroup.requests.get(WS_METHODS.projectHubCanvasDiff)).toBeDefined();
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubCanvasDiff]).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("decodes valid B3CanvasDocumentV1 and rejects non-finite coordinates", () => {
    const valid = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        n1: {
          id: "n1",
          type: "node",
          shape: "card",
          title: "Parser",
          x: 10,
          y: 20,
          w: 200,
          h: 100,
        },
      },
      zOrder: ["n1"],
    };
    expect(Exit.isSuccess(decodeCanvasDoc(valid))).toBe(true);

    const bad = {
      ...valid,
      elements: {
        n1: { ...valid.elements.n1, x: Number.NaN },
      },
    };
    expect(Exit.isFailure(decodeCanvasDoc(bad))).toBe(true);
  });

  it("validates CanvasOp, CanvasLayoutAlgorithm, CanvasDiffResult, and CanvasInspectionResult schemas", () => {
    expect(
      Exit.isSuccess(
        decodeCanvasOp({
          op: "upsert_node",
          title: "Ablation 1",
          status: "running",
          fields: { lr: "1e-4", step: 1000, converged: false },
        }),
      ),
    ).toBe(true);
    for (const algo of ["dag_lr", "dag_tb", "grid", "swimlane"]) {
      expect(Exit.isSuccess(decodeLayoutAlgorithm(algo))).toBe(true);
    }
    expect(CanvasDiffResult).toBeDefined();
    expect(CanvasInspectionResult).toBeDefined();
  });

  it("rejects out-of-range coordinates and dimensions", () => {
    const outOfRangeX = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        n1: {
          id: "n1",
          type: "node",
          shape: "card",
          title: "Far",
          x: MAX_CANVAS_COORDINATE + 1,
          y: 0,
          w: 100,
          h: 100,
        },
      },
      zOrder: ["n1"],
    };
    const outOfRangeW = {
      ...outOfRangeX,
      elements: {
        n1: { ...outOfRangeX.elements.n1, x: 0, w: MAX_CANVAS_DIMENSION + 1 },
      },
    };
    expect(Exit.isFailure(decodeCanvasDoc(outOfRangeX))).toBe(true);
    expect(Exit.isFailure(decodeCanvasDoc(outOfRangeW))).toBe(true);
  });

  it("accepts typed flat proposedPatch fields and rejects arbitrary nested objects", () => {
    const base = {
      proposalId: "p-1",
      state: "draft",
      action: "modify",
      authorLabel: "Ben",
      authorKind: "user",
      createdAt: "2026-12-29T00:00:00.000Z",
    };
    expect(
      Exit.isSuccess(
        decodeProposalMeta({
          ...base,
          proposedPatch: {
            title: "Updated",
            status: "passed",
            fields: { loss: 0.12, note: "ok", oldKey: null },
          },
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeProposalMeta({
          ...base,
          proposedPatch: {
            fields: { nested: { deep: [1, 2, 3] } },
          },
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeProposalMeta({
          ...base,
          proposedPatch: { frameId: "f".repeat(257) },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeProposalMeta({
          ...base,
          proposedPatch: { fromId: "a".repeat(257) },
        }),
      ),
    ).toBe(true);
  });
});
