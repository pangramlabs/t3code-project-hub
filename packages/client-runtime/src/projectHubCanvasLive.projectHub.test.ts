import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { B3CanvasDocumentV1, B3CanvasNodeElement } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX,
  CANVAS_ROOM_WS_PATH,
  CANVAS_ROOM_WS_SUBPROTOCOL,
  type CanvasPresenceActor,
} from "@t3tools/contracts/projectHubCanvasLive";
import { createCanvasTemplate } from "@t3tools/shared/canvasSchema";
import {
  applyCanvasDocumentDiffCapturingUpdate,
  createCanvasYDoc,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  encodeCanvasYDocState,
  encodeCanvasYDocStateVector,
} from "@t3tools/shared/canvasYjs";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildProjectHubCanvasRoomUrl,
  buildRelayCanvasRoomSubprotocols,
  createCanvasLiveRoomController,
  extractShareTokenFromUrl,
  fetchRelayCanvasRoomTicket,
  supportsProjectHubCanvasLive,
  transitionCanvasLiveSyncState,
  type CanvasLiveSyncMachineState,
  type CanvasRoomWebSocketLike,
} from "./projectHubCanvasLive.ts";

class FakeCanvasSocket implements CanvasRoomWebSocketLike {
  binaryType = "arraybuffer";
  readyState = 1;
  readonly sent: Array<Uint8Array> = [];
  readonly closeCalls: Array<{
    readonly code?: number | undefined;
    readonly reason?: string | undefined;
  }> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;

  send(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitFrame(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function makeBaseDoc(): B3CanvasDocumentV1 {
  const base = createCanvasTemplate("freeform");
  return {
    ...base,
    elements: {
      "node-a": {
        id: "node-a",
        type: "node",
        shape: "card",
        title: "Initial A",
        x: 40,
        y: 40,
        w: 220,
        h: 110,
      },
      "node-b": {
        id: "node-b",
        type: "node",
        shape: "card",
        title: "Initial B",
        x: 320,
        y: 40,
        w: 220,
        h: 110,
      },
    },
    zOrder: ["node-a", "node-b"],
  };
}

describe("projectHubCanvasLive", () => {
  it("transitions cleanly across the explicit 5-state sync machine and keeps ConflictFallback terminal", () => {
    let state: CanvasLiveSyncMachineState = { kind: "snapshot_only", reason: "inactive" };

    state = transitionCanvasLiveSyncState(state, { type: "connect", authority: "local" });
    expect(state).toEqual({ kind: "connecting", authority: "local", attempt: 1 });

    state = transitionCanvasLiveSyncState(state, {
      type: "synced",
      authority: "local",
      canWrite: true,
      role: "local_owner",
    });
    expect(state).toEqual({
      kind: "synced_live",
      authority: "local",
      canWrite: true,
      role: "local_owner",
      peers: [],
    });

    const peer: CanvasPresenceActor = {
      actorId: "peer-1",
      actorKind: "human",
      label: "Alice",
      color: "#10b981",
      trustLevel: "untrusted_external",
      cursor: { x: 100, y: 120 },
      updatedAt: "2026-12-29T22:00:00.000Z",
    };
    state = transitionCanvasLiveSyncState(state, { type: "peers_updated", peers: [peer] });
    expect(state.kind === "synced_live" && state.peers).toHaveLength(1);

    // Network drop clears stale peers and enters bounded backoff reconnecting state.
    state = transitionCanvasLiveSyncState(state, {
      type: "connection_lost",
      error: "socket drop",
      nowMs: 10_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
    });
    expect(state).toEqual({
      kind: "reconnecting",
      authority: "local",
      attempt: 1,
      nextRetryAtMs: 11_000,
      lastError: "socket drop",
      peers: [],
    });

    // Terminal conflict transition stops writes and ignores late connection_lost events.
    const frozen = makeBaseDoc();
    state = transitionCanvasLiveSyncState(state, {
      type: "conflict",
      reason: "revoked",
      message: "Share revoked",
      downgradedToReadOnly: true,
      frozenDoc: frozen,
    });
    expect(state.kind).toBe("conflict_fallback");

    const afterLateClose = transitionCanvasLiveSyncState(state, {
      type: "connection_lost",
      error: "late close",
      nowMs: 12_000,
    });
    expect(afterLateClose).toBe(state);
  });

  it("checks projectHubCanvasLive capability and constructs host-relative WS URLs & Relay subprotocols without query tokens", () => {
    expect(
      supportsProjectHubCanvasLive({
        repositoryIdentity: true,
        projectHub: true,
        projectHubCanvas: true,
      }),
    ).toBe(false);
    expect(
      supportsProjectHubCanvasLive({
        repositoryIdentity: true,
        projectHub: true,
        projectHubCanvas: true,
        projectHubCanvasLive: true,
      }),
    ).toBe(true);

    const url = buildProjectHubCanvasRoomUrl("https://devbox.tail112bae.ts.net/api/auth/ticket", {
      projectId: ProjectId.make("proj-1"),
      artifactId: "art-1",
      wsTicket: "media-secret-1",
      label: "Ben",
    });
    expect(url).toBe(
      `wss://devbox.tail112bae.ts.net${CANVAS_ROOM_WS_PATH}?projectId=proj-1&artifactId=art-1&wsTicket=media-secret-1&label=Ben`,
    );

    const subprotocols = buildRelayCanvasRoomSubprotocols("jwt.ticket.value");
    expect(subprotocols).toEqual([
      CANVAS_ROOM_WS_SUBPROTOCOL,
      `${CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX}jwt.ticket.value`,
    ]);
    expect(extractShareTokenFromUrl("https://app.b3hub.dev/s/tok-abc-123")).toBe("tok-abc-123");
  });

  it("reassembles chunked sync_step_2_chunk frames before transitioning to synced_live", async () => {
    const initialDoc = makeBaseDoc();
    const serverDoc: B3CanvasDocumentV1 = {
      ...initialDoc,
      elements: {
        ...initialDoc.elements,
        "node-a": {
          ...(initialDoc.elements["node-a"] as B3CanvasNodeElement),
          title: "Server Chunked Title",
          body: "B".repeat(512),
        },
      },
    };
    const serverYDoc = createCanvasYDoc(serverDoc, "server:init");
    const fullState = encodeCanvasYDocState(serverYDoc);
    const chunkedFrames = encodeCanvasSyncPayloadFrames(fullState, {
      kind: "sync_step_2",
      transferId: 7,
      maxFrameBytes: 320,
      maxChunkBytes: 180,
    });
    expect(chunkedFrames.length).toBeGreaterThan(1);

    const socket = new FakeCanvasSocket();
    const states: Array<CanvasLiveSyncMachineState["kind"]> = [];
    const syncedDocs: Array<B3CanvasDocumentV1> = [];

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: initialDoc,
      localActorId: "actor-1",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      resolveConnection: async () => ({
        ok: true,
        authority: "local",
        url: "wss://hub.test/api/project-hub/canvas-room",
        canWrite: true,
        role: "local_owner",
      }),
      createWebSocket: () => socket,
      onStateChange: (next) => states.push(next.kind),
      onDocumentSync: (doc) => syncedDocs.push(doc),
    });

    controller.start();
    await Promise.resolve();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({
        type: "sync_step_1",
        stateVector: encodeCanvasYDocStateVector(serverYDoc),
      }),
    );

    // Send chunks one-by-one; state must stay connecting until final chunk completes.
    for (let i = 0; i < chunkedFrames.length - 1; i += 1) {
      socket.emitFrame(chunkedFrames[i]!);
      expect(controller.getState().kind).toBe("connecting");
    }
    socket.emitFrame(chunkedFrames[chunkedFrames.length - 1]!);

    expect(controller.getState().kind).toBe("synced_live");
    expect(syncedDocs).toHaveLength(1);
    expect((syncedDocs[0]!.elements["node-a"] as B3CanvasNodeElement).title).toBe(
      "Server Chunked Title",
    );
    expect(states).toContain("connecting");
    expect(states).toContain("synced_live");

    controller.stop();
    serverYDoc.destroy();
  });

  it("isolates per-actor Y.UndoManager so human undo never reverts peer or agent CRDT edits", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new FakeCanvasSocket();
    const syncedDocs: Array<{ readonly doc: B3CanvasDocumentV1; readonly source: string }> = [];

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      undoCaptureTimeoutMs: 0,
      resolveConnection: async () => ({
        ok: true,
        authority: "local",
        url: "wss://hub.test/api/project-hub/canvas-room",
        canWrite: true,
        role: "local_owner",
      }),
      createWebSocket: () => socket,
      onStateChange: () => {},
      onDocumentSync: (doc, source) => syncedDocs.push({ doc, source }),
    });

    controller.start();
    await Promise.resolve();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({
        type: "sync_step_2",
        update: encodeCanvasYDocState(serverYDoc),
      }),
    );
    expect(controller.getState().kind).toBe("synced_live");

    // 1. Local human edits node-a title.
    const humanEditDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-a": {
          ...(baseDoc.elements["node-a"] as B3CanvasNodeElement),
          title: "Human Edited A",
        },
      },
    };
    expect(controller.applyLocalDocument(humanEditDoc)).toBe(true);
    expect(controller.canUndo()).toBe(true);

    // 2. Remote agent concurrently edits node-b title and node-a status field.
    const agentEditDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-a": {
          ...(baseDoc.elements["node-a"] as B3CanvasNodeElement),
          status: "passed",
        },
        "node-b": {
          ...(baseDoc.elements["node-b"] as B3CanvasNodeElement),
          title: "Agent Edited B",
        },
      },
    };
    const agentDelta = applyCanvasDocumentDiffCapturingUpdate(
      serverYDoc,
      agentEditDoc,
      "agent:coordinator",
    );
    expect(agentDelta).not.toBeNull();
    socket.emitFrame(encodeCanvasRoomFrame({ type: "update", update: agentDelta! }));

    // 3. Human triggers Cmd+Z -> ONLY human's title change on node-a reverts; agent's node-b & status survive!
    expect(controller.undo()).toBe(true);
    const afterUndo = controller.getDocument();
    expect((afterUndo.elements["node-a"] as B3CanvasNodeElement).title).toBe("Initial A");
    expect((afterUndo.elements["node-a"] as B3CanvasNodeElement).status).toBe("passed");
    expect((afterUndo.elements["node-b"] as B3CanvasNodeElement).title).toBe("Agent Edited B");

    // Verify the undo delta was broadcast over WebSocket as an UPDATE frame.
    const decodedSent = socket.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .filter((r) => r.ok && r.frame.type === "update");
    expect(decodedSent.length).toBeGreaterThanOrEqual(2);

    controller.stop();
    serverYDoc.destroy();
  });

  it("stops permanently in ConflictFallback without reconnecting on Relay 4003 eviction or 403 ticket failure", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new FakeCanvasSocket();
    const timers: Array<() => void> = [];
    let connectCount = 0;

    const controller = createCanvasLiveRoomController({
      authority: "relay",
      initialDocument: baseDoc,
      localActorId: "ext-alice",
      localLabel: "Alice",
      localColor: "#10b981",
      localTrustLevel: "untrusted_external",
      setTimeoutFn: (fn) => {
        timers.push(fn);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      resolveConnection: async () => {
        connectCount += 1;
        return {
          ok: true,
          authority: "relay",
          url: "wss://relay.test/v1/shares/tok-1/canvas-room/ws",
          protocols: buildRelayCanvasRoomSubprotocols("signed-jwt"),
          canWrite: true,
          role: "editor",
        };
      },
      createWebSocket: (url, protocols) => {
        expect(url).not.toContain("ticket=");
        expect(protocols).toEqual([
          CANVAS_ROOM_WS_SUBPROTOCOL,
          `${CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX}signed-jwt`,
        ]);
        return socket;
      },
      onStateChange: () => {},
      onDocumentSync: () => {},
    });

    controller.start();
    await Promise.resolve();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");

    // Relay revokes share -> sends error + closes with 4003.
    socket.emitFrame(
      encodeCanvasRoomFrame({
        type: "error",
        payload: { code: "revoked", message: "Your access was revoked.", fatal: true },
      }),
    );
    socket.emitClose(CANVAS_ROOM_CLOSE_CODES.REVOKED, "Revoked");

    const finalState = controller.getState();
    expect(finalState.kind).toBe("conflict_fallback");
    if (finalState.kind === "conflict_fallback") {
      expect(finalState.reason).toBe("revoked");
      expect(finalState.downgradedToReadOnly).toBe(true);
      expect(finalState.frozenDoc).not.toBeNull();
    }
    expect(timers).toHaveLength(0);
    expect(connectCount).toBe(1);
    expect(controller.applyLocalDocument(baseDoc)).toBe(false);

    // Also verify HTTP 403 ticket response is marked terminal.
    const ticketRes = await fetchRelayCanvasRoomTicket({
      relayUrl: "https://relay.test",
      shareToken: "tok-revoked",
      bearerToken: "clerk-jwt",
      fetchImpl: vi.fn(async () => new Response("Forbidden", { status: 403 })),
    });
    expect(ticketRes.ok).toBe(false);
    if (!ticketRes.ok) {
      expect(ticketRes.terminal).toBe(true);
      expect(ticketRes.reason).toBe("revoked");
    }

    controller.stop();
    serverYDoc.destroy();
  });
});
