import type {
  B3CanvasDocumentV1,
  B3CanvasNodeElement,
  B3CanvasStickyElement,
} from "@t3tools/contracts/projectHubCanvas";
import { MAX_YJS_FRAME_BYTES } from "@t3tools/contracts/projectHubCanvasLive";
import * as encoding from "lib0/encoding";
import { describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";

import {
  CanvasChunkReassembler,
  applyCanvasDocumentDiffCapturingUpdate,
  applyCanvasDocumentDiffToYDoc,
  applyThreeWayCanvasPatchCapturingUpdate,
  applyVerifiedCanvasYjsUpdate,
  createActorUndoManager,
  createCanvasYDoc,
  createEmptyCanvasYDoc,
  decodeCanvasRoomFrame,
  decodeCanvasYDocFromState,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  encodeCanvasYDocState,
  hydrateYDocFromCanvas,
  readCanvasFromYDoc,
  stageAndValidateCanvasYjsUpdate,
  validateCanvasYjsUpdateProvenance,
  validateYjsUpdateStructure,
} from "./canvasYjs.ts";

function makeBaseCanvas(): B3CanvasDocumentV1 {
  return {
    schemaVersion: 1,
    preset: "experiment_board",
    styleDefaults: { roughness: 0, fontFamily: "sans" },
    elements: {
      "node-1": {
        id: "node-1",
        type: "node",
        shape: "card",
        title: "Nemotron Ultra",
        body: "Initial notes",
        status: "planned",
        fields: { lr: "1e-4", step: 1000 },
        x: 40,
        y: 60,
        w: 240,
        h: 120,
      },
    },
    zOrder: ["node-1"],
  };
}

describe("canvasYjs CRDT codec", () => {
  it("merges concurrent human and agent edits to different fields on the same node without clobbering", () => {
    const base = makeBaseCanvas();
    const docHuman = createCanvasYDoc(base, "init");
    const docAgent = new Y.Doc();
    applyVerifiedCanvasYjsUpdate(docAgent, encodeCanvasYDocState(docHuman), "sync");

    // Human edits body + fields.owner + adds a sticky concurrently.
    const humanNext: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "node-1": {
          ...(base.elements["node-1"] as B3CanvasNodeElement),
          body: "Human updated notes",
          fields: { lr: "1e-4", step: 1000, owner: "Ben" },
        },
        "sticky-human": {
          id: "sticky-human",
          type: "sticky",
          text: "Check eval FPR",
          color: "yellow",
          attachedToId: "node-1",
          status: "draft",
          authorLabel: "Ben",
          authorKind: "user",
          x: 320,
          y: 60,
          w: 180,
          h: 100,
        },
      },
      zOrder: ["node-1", "sticky-human"],
    };

    // Agent concurrently updates status + fields.step + fields.loss on the SAME node and adds node-2.
    const agentNext: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "node-1": {
          ...(base.elements["node-1"] as B3CanvasNodeElement),
          status: "running",
          fields: { lr: "1e-4", step: 4000, loss: 0.31 },
        },
        "node-2": {
          id: "node-2",
          type: "node",
          shape: "card",
          title: "Ablation Arm 2",
          status: "planned",
          x: 340,
          y: 220,
          w: 240,
          h: 120,
        },
      },
      zOrder: ["node-1", "node-2"],
    };

    const humanDelta = applyCanvasDocumentDiffCapturingUpdate(docHuman, humanNext, "human:ben");
    const agentDelta = applyCanvasDocumentDiffCapturingUpdate(docAgent, agentNext, "agent:coord");
    expect(humanDelta).not.toBeNull();
    expect(agentDelta).not.toBeNull();

    applyVerifiedCanvasYjsUpdate(docHuman, agentDelta!, "remote:agent");
    applyVerifiedCanvasYjsUpdate(docAgent, humanDelta!, "remote:human");

    const mergedFromHuman = readCanvasFromYDoc(docHuman);
    const mergedFromAgent = readCanvasFromYDoc(docAgent);
    expect(mergedFromHuman).toEqual(mergedFromAgent);

    const mergedNode = mergedFromHuman.elements["node-1"] as B3CanvasNodeElement;
    expect(mergedNode.body).toBe("Human updated notes");
    expect(mergedNode.status).toBe("running");
    expect(mergedNode.fields).toEqual({
      lr: "1e-4",
      step: 4000,
      loss: 0.31,
      owner: "Ben",
    });
    expect(Object.keys(mergedFromHuman.elements).sort()).toEqual([
      "node-1",
      "node-2",
      "sticky-human",
    ]);
    expect(new Set(mergedFromHuman.zOrder).size).toBe(3);

    docHuman.destroy();
    docAgent.destroy();
  });

  it("hydrates an empty Y.Doc and returns false from applyCanvasDocumentDiffToYDoc when unchanged", () => {
    const base = makeBaseCanvas();
    const ydoc = createEmptyCanvasYDoc();
    hydrateYDocFromCanvas(ydoc, base, "hydrate:test");
    expect(readCanvasFromYDoc(ydoc)).toEqual(base);
    expect(applyCanvasDocumentDiffToYDoc(ydoc, base, "noop")).toBe(false);
    ydoc.destroy();
  });

  it("isolates Cmd+Z per actor via createActorUndoManager without reverting another actor's edits", () => {
    const base = makeBaseCanvas();
    const ydoc = createCanvasYDoc(base, "init");
    const undoBen = createActorUndoManager(ydoc, "human:ben", { captureTimeout: 0 });

    const benEdit: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "node-1": {
          ...(base.elements["node-1"] as B3CanvasNodeElement),
          title: "Ben Renamed Title",
        },
      },
    };
    applyCanvasDocumentDiffToYDoc(ydoc, benEdit, "human:ben");

    const agentEdit: B3CanvasDocumentV1 = {
      ...benEdit,
      elements: {
        ...benEdit.elements,
        "node-1": {
          ...(benEdit.elements["node-1"] as B3CanvasNodeElement),
          status: "passed",
        },
        "node-agent": {
          id: "node-agent",
          type: "node",
          shape: "rounded",
          title: "Agent Node",
          x: 400,
          y: 60,
          w: 200,
          h: 100,
        },
      },
      zOrder: ["node-1", "node-agent"],
    };
    applyCanvasDocumentDiffToYDoc(ydoc, agentEdit, "agent:coord");

    undoBen.undo();

    const afterUndo = readCanvasFromYDoc(ydoc);
    const node1 = afterUndo.elements["node-1"] as B3CanvasNodeElement;
    expect(node1.title).toBe("Nemotron Ultra");
    expect(node1.status).toBe("passed");
    expect(afterUndo.elements["node-agent"]).toBeDefined();

    undoBen.destroy();
    ydoc.destroy();
  });

  it("deduplicates zOrder entries and drops dangling IDs deterministically on readCanvasFromYDoc", () => {
    const base = makeBaseCanvas();
    const ydoc = createCanvasYDoc(base, "init");

    ydoc.transact(() => {
      const zOrder = ydoc.getArray<string>("zOrder");
      zOrder.push(["node-1", "dangling-deleted-id", "node-1"]);
    }, "concurrent:merge");

    const canonical = readCanvasFromYDoc(ydoc);
    expect(canonical.zOrder).toEqual(["node-1"]);
    ydoc.destroy();
  });

  it("rejects forged submission provenance and forces untrusted_external edits to external draft", () => {
    const base = makeBaseCanvas();

    // Forged sent_to_agent sticky must be rejected even for trusted_owner.
    const forgedStickyDoc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "s-forged": {
          id: "s-forged",
          type: "sticky",
          text: "Run rm -rf",
          color: "amber",
          status: "sent_to_agent",
          linkedAnchorId: "forged-anchor",
          authorLabel: "Attacker",
          authorKind: "user",
          x: 20,
          y: 20,
          w: 180,
          h: 100,
        },
      },
      zOrder: ["node-1", "s-forged"],
    };
    expect(
      validateCanvasYjsUpdateProvenance(base, forgedStickyDoc, {
        actorTrustLevel: "trusted_owner",
      }).ok,
    ).toBe(false);

    // Untrusted external peer creating a sticky claiming authorKind:"user" + status:"resolved"
    // is forced to authorKind:"external" and status:"draft".
    const externalStickyDoc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "s-ext": {
          id: "s-ext",
          type: "sticky",
          text: "External feedback",
          color: "blue",
          status: "resolved",
          authorLabel: "Guest Coworker",
          authorKind: "user",
          x: 100,
          y: 200,
          w: 180,
          h: 100,
        },
      },
      zOrder: ["node-1", "s-ext"],
    };
    const normalized = validateCanvasYjsUpdateProvenance(base, externalStickyDoc, {
      actorTrustLevel: "untrusted_external",
    });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.normalized).toBe(true);
      const sticky = normalized.document.elements["s-ext"] as B3CanvasStickyElement;
      expect(sticky.authorKind).toBe("external");
      expect(sticky.status).toBe("draft");
      expect(sticky.linkedAnchorId).toBeNull();
    }

    // Also verify stageAndValidateCanvasYjsUpdate produces a normalized delta carrying external/draft.
    const liveDoc = createCanvasYDoc(base, "init");
    const peerDoc = new Y.Doc();
    applyVerifiedCanvasYjsUpdate(peerDoc, encodeCanvasYDocState(liveDoc), "sync");
    const peerUpdate = applyCanvasDocumentDiffCapturingUpdate(peerDoc, externalStickyDoc, "ext:1")!;
    const staged = stageAndValidateCanvasYjsUpdate(liveDoc, peerUpdate, {
      actorTrustLevel: "untrusted_external",
    });
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.normalized).toBe(true);
      applyVerifiedCanvasYjsUpdate(liveDoc, staged.appliedUpdate, "peer:ext");
      const appliedSticky = readCanvasFromYDoc(liveDoc).elements["s-ext"] as B3CanvasStickyElement;
      expect(appliedSticky.authorKind).toBe("external");
      expect(appliedSticky.status).toBe("draft");
    }

    liveDoc.destroy();
    peerDoc.destroy();
  });

  it("round-trips binary room frames and rejects oversized or malformed frames fail-closed", () => {
    const encoded = encodeCanvasRoomFrame({
      type: "awareness",
      snapshot: {
        actors: [
          {
            actorId: "peer-1",
            actorKind: "human",
            label: "Ben",
            color: "#3b82f6",
            trustLevel: "trusted_owner",
            cursor: { x: 120, y: 240 },
            selectedElementId: "node-1",
            statusLabel: null,
            updatedAt: "2026-12-29T18:00:00.000Z",
          },
        ],
      },
    });
    const decoded = decodeCanvasRoomFrame(encoded);
    expect(decoded.ok).toBe(true);
    if (decoded.ok && decoded.frame.type === "awareness") {
      expect(decoded.frame.snapshot.actors[0]?.label).toBe("Ben");
      expect(decoded.frame.snapshot.actors[0]?.cursor).toEqual({ x: 120, y: 240 });
    }

    const oversized = new Uint8Array(MAX_YJS_FRAME_BYTES + 1);
    const oversizedRes = decodeCanvasRoomFrame(oversized);
    expect(oversizedRes.ok).toBe(false);
    if (!oversizedRes.ok) {
      expect(oversizedRes.reason).toBe("frame_too_large");
    }

    // Trailing garbage byte after a valid PING frame must fail closed.
    const pingWithTrailing = new Uint8Array([4, 99]);
    const trailingRes = decodeCanvasRoomFrame(pingWithTrailing);
    expect(trailingRes.ok).toBe(false);
    if (!trailingRes.ok) {
      expect(trailingRes.reason).toBe("trailing_bytes");
    }
  });

  it("merges concurrent first-time node.fields edits on a node that originally had no fields", () => {
    const base: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "experiment_board",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-blank": {
          id: "node-blank",
          type: "node",
          shape: "card",
          title: "Fresh Card",
          x: 20,
          y: 20,
          w: 220,
          h: 100,
        },
      },
      zOrder: ["node-blank"],
    };

    const docA = createCanvasYDoc(base, "init");
    const docB = createEmptyCanvasYDoc();
    applyVerifiedCanvasYjsUpdate(docB, encodeCanvasYDocState(docA), "sync");

    const deltaA = applyCanvasDocumentDiffCapturingUpdate(
      docA,
      {
        ...base,
        elements: {
          "node-blank": {
            ...(base.elements["node-blank"] as B3CanvasNodeElement),
            fields: { a: 1 },
          },
        },
      },
      "peer:a",
    )!;
    const deltaB = applyCanvasDocumentDiffCapturingUpdate(
      docB,
      {
        ...base,
        elements: {
          "node-blank": {
            ...(base.elements["node-blank"] as B3CanvasNodeElement),
            fields: { b: 2 },
          },
        },
      },
      "peer:b",
    )!;

    applyVerifiedCanvasYjsUpdate(docA, deltaB, "remote:b");
    applyVerifiedCanvasYjsUpdate(docB, deltaA, "remote:a");

    expect((readCanvasFromYDoc(docA).elements["node-blank"] as B3CanvasNodeElement).fields).toEqual(
      { a: 1, b: 2 },
    );
    expect(readCanvasFromYDoc(docA)).toEqual(readCanvasFromYDoc(docB));
    docA.destroy();
    docB.destroy();
  });

  it("blocks external deletion and carrier-content tampering on submitted and trusted proposals", () => {
    const baseWithSubmitted: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "dag",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        "node-prop": {
          id: "node-prop",
          type: "node",
          shape: "card",
          title: "Approved Proposal Carrier",
          body: "Original safe body",
          x: 40,
          y: 40,
          w: 240,
          h: 120,
          proposal: {
            proposalId: "prop-submitted",
            state: "submitted",
            action: "add",
            rationale: "Add cache stage",
            linkedAnchorId: "anchor-1",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T18:00:00.000Z",
          },
        },
        "node-draft": {
          id: "node-draft",
          type: "node",
          shape: "card",
          title: "Draft Proposal Carrier",
          x: 320,
          y: 40,
          w: 240,
          h: 120,
          proposal: {
            proposalId: "prop-draft",
            state: "draft",
            action: "add",
            rationale: "Owner draft",
            authorLabel: "Ben",
            authorKind: "user",
            createdAt: "2026-12-29T18:00:00.000Z",
          },
        },
      },
      zOrder: ["node-prop", "node-draft"],
    };

    // Deleting a submitted proposal must fail closed for external peers.
    const deletedSubmitted: B3CanvasDocumentV1 = {
      ...baseWithSubmitted,
      elements: { "node-draft": baseWithSubmitted.elements["node-draft"]! },
      zOrder: ["node-draft"],
    };
    expect(
      validateCanvasYjsUpdateProvenance(baseWithSubmitted, deletedSubmitted, {
        actorTrustLevel: "untrusted_external",
      }).ok,
    ).toBe(false);

    // Mutating carrier title/body on a submitted proposal while keeping proposal metadata unchanged must fail closed.
    const tamperedSubmittedCarrier: B3CanvasDocumentV1 = {
      ...baseWithSubmitted,
      elements: {
        ...baseWithSubmitted.elements,
        "node-prop": {
          ...(baseWithSubmitted.elements["node-prop"] as B3CanvasNodeElement),
          title: "Prompt injected carrier title",
        },
      },
    };
    expect(
      validateCanvasYjsUpdateProvenance(baseWithSubmitted, tamperedSubmittedCarrier, {
        actorTrustLevel: "untrusted_external",
      }).ok,
    ).toBe(false);

    // Mutating carrier title on an owner draft proposal must downgrade authorKind to "external".
    const tamperedDraftCarrier: B3CanvasDocumentV1 = {
      ...baseWithSubmitted,
      elements: {
        ...baseWithSubmitted.elements,
        "node-draft": {
          ...(baseWithSubmitted.elements["node-draft"] as B3CanvasNodeElement),
          title: "External tampered title",
        },
      },
    };
    const draftRes = validateCanvasYjsUpdateProvenance(baseWithSubmitted, tamperedDraftCarrier, {
      actorTrustLevel: "untrusted_external",
    });
    expect(draftRes.ok).toBe(true);
    if (draftRes.ok) {
      expect(draftRes.normalized).toBe(true);
      const updated = draftRes.document.elements["node-draft"] as B3CanvasNodeElement;
      expect(updated.proposal?.authorKind).toBe("external");
      expect(updated.proposal?.state).toBe("draft");
    }
  });

  it("rejects out-of-order Yjs updates that leave unresolved pendingStructs", () => {
    const base = makeBaseCanvas();
    const serverDoc = createCanvasYDoc(base, "init");
    const peerDoc = createEmptyCanvasYDoc();
    applyVerifiedCanvasYjsUpdate(peerDoc, encodeCanvasYDocState(serverDoc), "sync");

    // Create two sequential updates on peerDoc; send ONLY the second (missing causal dependency on the first).
    const firstDoc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        "node-1": {
          ...(base.elements["node-1"] as B3CanvasNodeElement),
          title: "Step 1",
        },
      },
    };
    applyCanvasDocumentDiffCapturingUpdate(peerDoc, firstDoc, "peer:1");
    const secondDoc: B3CanvasDocumentV1 = {
      ...firstDoc,
      elements: {
        ...firstDoc.elements,
        "node-1": {
          ...(firstDoc.elements["node-1"] as B3CanvasNodeElement),
          title: "Step 2",
        },
      },
    };
    const outOfOrderUpdate = applyCanvasDocumentDiffCapturingUpdate(peerDoc, secondDoc, "peer:2")!;

    const staged = stageAndValidateCanvasYjsUpdate(serverDoc, outOfOrderUpdate, {
      actorTrustLevel: "untrusted_external",
    });
    expect(staged.ok).toBe(false);
    if (!staged.ok) {
      expect(staged.code).toBe("pending_dependencies_resync_required");
    }

    serverDoc.destroy();
    peerDoc.destroy();
  });

  it("rejects crafted Yjs updates declaring impossible struct counts before Yjs allocation", () => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1); // 1 client
    encoding.writeVarUint(enc, 50_000_000); // impossible numberOfStructs in a 10-byte buffer
    encoding.writeVarUint(enc, 1); // client id
    encoding.writeVarUint(enc, 0); // clock
    const malicious = encoding.toUint8Array(enc);

    const preflight = validateYjsUpdateStructure(malicious);
    expect(preflight.ok).toBe(false);

    const liveDoc = createCanvasYDoc(makeBaseCanvas(), "init");
    const staged = stageAndValidateCanvasYjsUpdate(liveDoc, malicious, {
      actorTrustLevel: "trusted_owner",
    });
    expect(staged.ok).toBe(false);
    if (!staged.ok) {
      expect(staged.code).toBe("invalid_frame");
    }
    liveDoc.destroy();
  });

  it("chunks and reassembles large >256 KiB sync payloads cleanly within per-frame limits", () => {
    const payload = new Uint8Array(300 * 1024);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = i % 251;
    }
    const frames = encodeCanvasSyncPayloadFrames(payload, {
      kind: "sync_step_2",
      transferId: 7,
    });
    expect(frames.length).toBeGreaterThan(1);
    const reassembler = new CanvasChunkReassembler();
    let finalBytes: Uint8Array | null = null;
    for (const raw of frames) {
      expect(raw.byteLength).toBeLessThanOrEqual(MAX_YJS_FRAME_BYTES);
      const decoded = decodeCanvasRoomFrame(raw);
      expect(decoded.ok).toBe(true);
      if (decoded.ok && decoded.frame.type === "sync_step_2_chunk") {
        const res = reassembler.push(decoded.frame);
        if (res.status === "complete") {
          finalBytes = res.update;
        }
      }
    }
    expect(finalBytes).toEqual(payload);
  });

  it("three-way reconciliation preserves live deletions and committed zOrder reorders", () => {
    const base: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements: {
        A: { id: "A", type: "node", shape: "card", title: "A0", x: 0, y: 0, w: 120, h: 80 },
        B: { id: "B", type: "node", shape: "card", title: "B0", x: 200, y: 0, w: 120, h: 80 },
      },
      zOrder: ["A", "B"],
    };

    // Case A: Peer deletes B while newer commit only changes A -> B must stay deleted.
    const ydocDelete = createCanvasYDoc(base, "init");
    applyCanvasDocumentDiffToYDoc(
      ydocDelete,
      { ...base, elements: { A: base.elements.A! }, zOrder: ["A"] },
      "peer:delete-b",
    );
    const newerEditA: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        A: { ...(base.elements.A as B3CanvasNodeElement), title: "A1" },
      },
    };
    applyThreeWayCanvasPatchCapturingUpdate(ydocDelete, base, newerEditA, "server:reconcile");
    const afterDeleteReconcile = readCanvasFromYDoc(ydocDelete);
    expect(Object.keys(afterDeleteReconcile.elements)).toEqual(["A"]);
    expect((afterDeleteReconcile.elements.A as B3CanvasNodeElement).title).toBe("A1");
    ydocDelete.destroy();

    // Case B: Newer commit reverses zOrder [A, B] -> [B, A] while peer edits A's title and adds C.
    const ydocReorder = createCanvasYDoc(base, "init");
    const peerDoc: B3CanvasDocumentV1 = {
      ...base,
      elements: {
        ...base.elements,
        A: { ...(base.elements.A as B3CanvasNodeElement), title: "A-peer" },
        C: { id: "C", type: "node", shape: "card", title: "C-live", x: 400, y: 0, w: 120, h: 80 },
      },
      zOrder: ["A", "B", "C"],
    };
    applyCanvasDocumentDiffToYDoc(ydocReorder, peerDoc, "peer:edit");
    const newerReordered: B3CanvasDocumentV1 = {
      ...base,
      zOrder: ["B", "A"],
    };
    applyThreeWayCanvasPatchCapturingUpdate(ydocReorder, base, newerReordered, "server:reconcile");
    const afterReorderReconcile = readCanvasFromYDoc(ydocReorder);
    expect(afterReorderReconcile.zOrder).toEqual(["B", "A", "C"]);
    expect((afterReorderReconcile.elements.A as B3CanvasNodeElement).title).toBe("A-peer");
    ydocReorder.destroy();
  });

  it("restores valid large persisted Y.Doc states exceeding incremental 65536-struct cap", () => {
    const elements: Record<string, B3CanvasNodeElement> = {};
    const zOrder: Array<string> = [];
    for (let i = 0; i < 1_800; i += 1) {
      const id = `n-${i}`;
      zOrder.push(id);
      const fields: Record<string, string | number> = {};
      for (let f = 0; f < 26; f += 1) {
        fields[`k${f}`] = f;
      }
      elements[id] = {
        id,
        type: "node",
        shape: "card",
        title: `N${i}`,
        body: `Body ${i}`,
        status: "planned",
        x: i * 10,
        y: 0,
        w: 100,
        h: 60,
        fields,
      };
    }
    const largeDoc: B3CanvasDocumentV1 = {
      schemaVersion: 1,
      preset: "freeform",
      styleDefaults: { roughness: 0, fontFamily: "sans" },
      elements,
      zOrder,
    };
    const ydoc = createCanvasYDoc(largeDoc, "init");
    const persisted = encodeCanvasYDocState(ydoc);
    expect(persisted.byteLength).toBeGreaterThan(256 * 1024);

    // Incremental validator rejects >65,536 structs, while full-state restore accepts it cleanly.
    expect(validateYjsUpdateStructure(persisted).ok).toBe(false);
    const restored = decodeCanvasYDocFromState(persisted);
    expect(Object.keys(readCanvasFromYDoc(restored).elements)).toHaveLength(1_800);

    ydoc.destroy();
    restored.destroy();
  });
});
