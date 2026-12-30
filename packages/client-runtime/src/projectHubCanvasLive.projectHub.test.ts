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
  applyVerifiedCanvasYjsUpdate,
  createCanvasYDoc,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  encodeCanvasYDocDiff,
  encodeCanvasYDocState,
  encodeCanvasYDocStateVector,
  readCanvasFromYDoc,
  stageAndValidateCanvasYjsUpdate,
} from "@t3tools/shared/canvasYjs";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildProjectHubCanvasRoomUrl,
  buildRelayCanvasRoomSubprotocols,
  canEditLiveCanvasState,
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
    expect(state).toEqual({ kind: "connecting", authority: "local", attempt: 1, hydrated: false });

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
      hydrated: true,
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

  it("P1-1: returns initialDocument and transitions cleanly to snapshot_only on terminal 403 refusal before first sync", async () => {
    const baseDoc = makeBaseDoc();
    const states: Array<CanvasLiveSyncMachineState> = [];
    const controller = createCanvasLiveRoomController({
      authority: "relay",
      initialDocument: baseDoc,
      localActorId: "user-viewer",
      localColor: "#10b981",
      localTrustLevel: "untrusted_external",
      resolveConnection: async () => ({
        ok: false,
        terminal: true,
        reason: "revoked",
        message: "http_403",
        downgradedToReadOnly: true,
      }),
      onStateChange: (next) => states.push(next),
      onDocumentSync: () => {},
    });

    controller.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getState()).toEqual({ kind: "snapshot_only", reason: "read_only_fallback" });
    expect(states.some((s) => s.kind === "conflict_fallback")).toBe(false);
    expect(Object.keys(controller.getDocument().elements)).toEqual(["node-a", "node-b"]);
    controller.stop();
  });

  it("P1-2: rejoins from authoritative server state on write rejection so subsequent edits converge", async () => {
    const baseDoc: B3CanvasDocumentV1 = {
      ...makeBaseDoc(),
      elements: {
        ...makeBaseDoc().elements,
        "sticky-sent": {
          id: "sticky-sent",
          type: "sticky",
          text: "Sent to agent",
          color: "amber",
          status: "sent_to_agent",
          authorKind: "user",
          authorLabel: "Owner",
          x: 60,
          y: 220,
          w: 200,
          h: 120,
        },
      },
      zOrder: ["node-a", "node-b", "sticky-sent"],
    };
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const sockets: Array<FakeCanvasSocket> = [];
    const rejected: Array<{ readonly code: string; readonly message: string }> = [];

    const attachServerWire = (ws: FakeCanvasSocket) => {
      const origSend = ws.send.bind(ws);
      ws.send = (data: Uint8Array | ArrayBuffer) => {
        origSend(data);
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const decoded = decodeCanvasRoomFrame(bytes);
        if (!decoded.ok) return;
        const frame = decoded.frame;
        if (frame.type === "sync_step_1") {
          ws.emitFrame(
            encodeCanvasRoomFrame({
              type: "sync_step_1",
              stateVector: encodeCanvasYDocStateVector(serverYDoc),
            }),
          );
          ws.emitFrame(
            encodeCanvasRoomFrame({
              type: "sync_step_2",
              update: encodeCanvasYDocDiff(serverYDoc, frame.stateVector),
            }),
          );
        } else if (frame.type === "update" || frame.type === "sync_step_2") {
          const staged = stageAndValidateCanvasYjsUpdate(serverYDoc, frame.update, {
            actorTrustLevel: "untrusted_external",
            mode: frame.type === "sync_step_2" ? "full_state" : "incremental",
          });
          if (!staged.ok) {
            ws.emitFrame(
              encodeCanvasRoomFrame({
                type: "error",
                payload: { code: staged.code, message: staged.message, fatal: false },
              }),
            );
            return;
          }
          applyVerifiedCanvasYjsUpdate(serverYDoc, staged.appliedUpdate, "peer:ext");
        }
      };
    };

    const controller = createCanvasLiveRoomController({
      authority: "relay",
      initialDocument: baseDoc,
      localActorId: "user-ext",
      localColor: "#10b981",
      localTrustLevel: "untrusted_external",
      resolveConnection: async () => ({
        ok: true,
        authority: "relay",
        url: "wss://relay.test/v1/shares/tok/canvas-room/ws",
        canWrite: true,
        role: "editor",
      }),
      createWebSocket: () => {
        const ws = new FakeCanvasSocket();
        attachServerWire(ws);
        sockets.push(ws);
        return ws;
      },
      onStateChange: () => {},
      onDocumentSync: () => {},
      onEditRejected: (reason) => rejected.push(reason),
    });

    controller.start();
    await Promise.resolve();
    sockets[0]!.emitOpen();
    expect(controller.getState().kind).toBe("synced_live");

    // 1. Forbidden external edit to a sent_to_agent sticky -> server rejects with provenance_violation.
    const forbiddenDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "sticky-sent": {
          ...(baseDoc.elements["sticky-sent"] as Extract<
            B3CanvasDocumentV1["elements"][string],
            { readonly type: "sticky" }
          >),
          text: "Tampered text",
        },
      },
    };
    controller.applyLocalDocument(forbiddenDoc, baseDoc);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.code).toBe("provenance_violation");

    // Controller automatically rejoins on a fresh socket and resets to authoritative server state.
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    expect(controller.getState().kind).toBe("synced_live");
    expect(
      (
        controller.getDocument().elements["sticky-sent"] as Extract<
          B3CanvasDocumentV1["elements"][string],
          { readonly type: "sticky" }
        >
      ).text,
    ).toBe("Sent to agent");

    // 2. Subsequent valid edit converges cleanly on the server!
    const validDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-a": {
          ...(baseDoc.elements["node-a"] as B3CanvasNodeElement),
          title: "Valid Follow-up Title",
        },
      },
    };
    expect(controller.applyLocalDocument(validDoc, baseDoc)).toBe(true);
    expect((readCanvasFromYDoc(serverYDoc).elements["node-a"] as B3CanvasNodeElement).title).toBe(
      "Valid Follow-up Title",
    );

    controller.stop();
    serverYDoc.destroy();
  });

  it("P1-3: delivers in-flight edits before disconnect and edits made while connecting on reconnect, while rejecting pre-first-sync edits", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const sockets: Array<FakeCanvasSocket> = [];
    const timers: Array<() => void> = [];

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      setTimeoutFn: (fn) => {
        timers.push(fn);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      resolveConnection: async () => ({
        ok: true,
        authority: "local",
        url: "wss://hub.test/api/project-hub/canvas-room",
        canWrite: true,
        role: "local_owner",
      }),
      createWebSocket: () => {
        const ws = new FakeCanvasSocket();
        sockets.push(ws);
        return ws;
      },
      onStateChange: () => {},
      onDocumentSync: () => {},
    });

    controller.start();
    // Before first sync (connecting, hydrated: false), local edits must be refused so they aren't silently swallowed.
    expect(controller.getState()).toEqual({
      kind: "connecting",
      authority: "local",
      attempt: 1,
      hydrated: false,
    });
    expect(controller.applyLocalDocument(baseDoc)).toBe(false);

    await Promise.resolve();
    sockets[0]!.emitOpen();
    sockets[0]!.emitFrame(
      encodeCanvasRoomFrame({
        type: "sync_step_1",
        stateVector: encodeCanvasYDocStateVector(serverYDoc),
      }),
    );
    sockets[0]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");

    // In-flight edit sent just before socket drops (never reaches serverYDoc).
    const inflightDoc: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-a": { ...(baseDoc.elements["node-a"] as B3CanvasNodeElement), title: "In-Flight A" },
      },
    };
    expect(controller.applyLocalDocument(inflightDoc, baseDoc)).toBe(true);
    sockets[0]!.emitClose(1006, "network_drop");
    expect(controller.getState().kind).toBe("reconnecting");

    // Fire reconnect timer -> enters connecting with hydrated: true.
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(controller.getState()).toEqual({
      kind: "connecting",
      authority: "local",
      attempt: 1,
      hydrated: true,
    });

    // Edit while connecting (after first sync) must be accepted!
    const whileConnectingDoc: B3CanvasDocumentV1 = {
      ...inflightDoc,
      elements: {
        ...inflightDoc.elements,
        "node-b": {
          ...(inflightDoc.elements["node-b"] as B3CanvasNodeElement),
          title: "Connecting Edit B",
        },
      },
    };
    expect(controller.applyLocalDocument(whileConnectingDoc, inflightDoc)).toBe(true);

    // Complete reconnect handshake; controller must flush BOTH edits via sync_step_2 diff.
    await Promise.resolve();
    sockets[1]!.emitOpen();
    sockets[1]!.emitFrame(
      encodeCanvasRoomFrame({
        type: "sync_step_1",
        stateVector: encodeCanvasYDocStateVector(serverYDoc),
      }),
    );
    sockets[1]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: new Uint8Array([0, 0]) }),
    );

    const syncStep2Frames = sockets[1]!.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .filter((r) => r.ok && r.frame.type === "sync_step_2");
    expect(syncStep2Frames.length).toBeGreaterThanOrEqual(1);
    for (const res of syncStep2Frames) {
      if (res.ok && res.frame.type === "sync_step_2") {
        applyVerifiedCanvasYjsUpdate(serverYDoc, res.frame.update, "peer:reconnect");
      }
    }
    const mergedServer = readCanvasFromYDoc(serverYDoc);
    expect((mergedServer.elements["node-a"] as B3CanvasNodeElement).title).toBe("In-Flight A");
    expect((mergedServer.elements["node-b"] as B3CanvasNodeElement).title).toBe(
      "Connecting Edit B",
    );

    controller.stop();
    serverYDoc.destroy();
  });

  it("P1-4: three-way local patch preserves concurrently added peer elements when scene baseDoc is slightly stale", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new FakeCanvasSocket();

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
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
      onStateChange: () => {},
      onDocumentSync: () => {},
    });

    controller.start();
    await Promise.resolve();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );

    // Peer concurrently adds node-c.
    const withPeerNode: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-c": {
          id: "node-c",
          type: "node",
          shape: "card",
          title: "Peer Added C",
          x: 600,
          y: 40,
          w: 220,
          h: 110,
        },
      },
      zOrder: ["node-a", "node-b", "node-c"],
    };
    const peerDelta = applyCanvasDocumentDiffCapturingUpdate(
      serverYDoc,
      withPeerNode,
      "peer:alice",
    );
    socket.emitFrame(encodeCanvasRoomFrame({ type: "update", update: peerDelta! }));

    // Local user drags node-a from a stale Excalidraw scene that did not have node-c yet.
    const staleLocalEdit: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-a": {
          ...(baseDoc.elements["node-a"] as B3CanvasNodeElement),
          x: 120,
        },
      },
    };
    expect(controller.applyLocalDocument(staleLocalEdit, baseDoc)).toBe(true);
    const merged = controller.getDocument();
    expect((merged.elements["node-a"] as B3CanvasNodeElement).x).toBe(120);
    expect(merged.elements["node-c"]).toBeDefined();
    expect((merged.elements["node-c"] as B3CanvasNodeElement).title).toBe("Peer Added C");

    controller.stop();
    serverYDoc.destroy();
  });

  it("P2-1: catches undo schema throw when a peer linked an edge to the undone node and rejoins cleanly", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const sockets: Array<FakeCanvasSocket> = [];
    const rejected: Array<{ readonly code: string; readonly message: string }> = [];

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
      createWebSocket: () => {
        const ws = new FakeCanvasSocket();
        sockets.push(ws);
        return ws;
      },
      onStateChange: () => {},
      onDocumentSync: () => {},
      onEditRejected: (reason) => rejected.push(reason),
    });

    controller.start();
    await Promise.resolve();
    sockets[0]!.emitOpen();
    sockets[0]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );

    // 1. Human adds node-c.
    const withNodeC: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "node-c": {
          id: "node-c",
          type: "node",
          shape: "card",
          title: "My New Node",
          x: 600,
          y: 40,
          w: 220,
          h: 110,
        },
      },
      zOrder: ["node-a", "node-b", "node-c"],
    };
    expect(controller.applyLocalDocument(withNodeC, baseDoc)).toBe(true);
    const sentUpdate = sockets[0]!.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .find((r) => r.ok && r.frame.type === "update");
    if (sentUpdate?.ok && sentUpdate.frame.type === "update") {
      applyVerifiedCanvasYjsUpdate(serverYDoc, sentUpdate.frame.update, "human-ben");
    }

    // 2. Peer links an edge from node-a -> node-c.
    const withPeerEdge: B3CanvasDocumentV1 = {
      ...withNodeC,
      elements: {
        ...withNodeC.elements,
        "edge-peer": {
          id: "edge-peer",
          type: "edge",
          fromId: "node-a",
          toId: "node-c",
          lineStyle: "solid",
          directed: true,
        },
      },
      zOrder: ["node-a", "node-b", "node-c", "edge-peer"],
    };
    const peerEdgeDelta = applyCanvasDocumentDiffCapturingUpdate(
      serverYDoc,
      withPeerEdge,
      "peer:alice",
    );
    sockets[0]!.emitFrame(encodeCanvasRoomFrame({ type: "update", update: peerEdgeDelta! }));

    // 3. Human hits undo -> would delete node-c leaving edge-peer dangling; must catch & rejoin cleanly!
    expect(controller.undo()).toBe(false);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.code).toBe("undo_conflict");

    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    sockets[1]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");
    expect(controller.getDocument().elements["node-c"]).toBeDefined();
    expect(controller.getDocument().elements["edge-peer"]).toBeDefined();

    controller.stop();
    serverYDoc.destroy();
  });

  it("P2-3: treats room_closed server_shutdown as transient disconnect and reconnects cleanly", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const sockets: Array<FakeCanvasSocket> = [];
    const timers: Array<() => void> = [];

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      setTimeoutFn: (fn) => {
        timers.push(fn);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      resolveConnection: async () => ({
        ok: true,
        authority: "local",
        url: "wss://hub.test/api/project-hub/canvas-room",
        canWrite: true,
        role: "local_owner",
      }),
      createWebSocket: () => {
        const ws = new FakeCanvasSocket();
        sockets.push(ws);
        return ws;
      },
      onStateChange: () => {},
      onDocumentSync: () => {},
    });

    controller.start();
    await Promise.resolve();
    sockets[0]!.emitOpen();
    sockets[0]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");

    // Host restarts and sends room_closed { reason: "server_shutdown" }.
    sockets[0]!.emitFrame(
      encodeCanvasRoomFrame({
        type: "room_closed",
        payload: { reason: "server_shutdown" },
      }),
    );
    expect(controller.getState().kind).toBe("reconnecting");
    expect(timers).toHaveLength(1);

    timers[0]!();
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    sockets[1]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");

    controller.stop();
    serverYDoc.destroy();
  });

  it("P1-A: keeps unhydrated reconnecting state non-editable until first sync completes", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new FakeCanvasSocket();
    const timers: Array<() => void> = [];
    let attempt = 0;

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      setTimeoutFn: (fn) => {
        timers.push(fn);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      resolveConnection: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            terminal: false,
            reason: "room_closed",
            message: "http_503",
          };
        }
        return {
          ok: true,
          authority: "local",
          url: "wss://hub.test/api/project-hub/canvas-room",
          canWrite: true,
          role: "local_owner",
        };
      },
      createWebSocket: () => socket,
      onStateChange: () => {},
      onDocumentSync: () => {},
    });

    controller.start();
    await Promise.resolve();
    await Promise.resolve();

    const reconnState = controller.getState();
    expect(reconnState.kind).toBe("reconnecting");
    if (reconnState.kind === "reconnecting") {
      expect(reconnState.hydrated).toBe(false);
    }
    expect(canEditLiveCanvasState(reconnState)).toBe(false);
    expect(controller.applyLocalDocument(baseDoc)).toBe(false);

    // Retry connects and hydrates -> now editable.
    timers[0]!();
    await Promise.resolve();
    socket.emitOpen();
    socket.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");
    expect(canEditLiveCanvasState(controller.getState())).toBe(true);

    controller.stop();
    serverYDoc.destroy();
  });

  it("P2-A: rejoins cleanly instead of terminal protocol_mismatch when an offline edge conflicts with a peer's node deletion during sync_step_2", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const sockets: Array<FakeCanvasSocket> = [];
    const timers: Array<() => void> = [];
    const rejected: Array<{ readonly code: string; readonly message: string }> = [];

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      setTimeoutFn: (fn) => {
        timers.push(fn);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      resolveConnection: async () => ({
        ok: true,
        authority: "local",
        url: "wss://hub.test/api/project-hub/canvas-room",
        canWrite: true,
        role: "local_owner",
      }),
      createWebSocket: () => {
        const ws = new FakeCanvasSocket();
        sockets.push(ws);
        return ws;
      },
      onStateChange: () => {},
      onDocumentSync: () => {},
      onEditRejected: (reason) => rejected.push(reason),
    });

    controller.start();
    await Promise.resolve();
    sockets[0]!.emitOpen();
    sockets[0]!.emitFrame(
      encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
    );
    expect(controller.getState().kind).toBe("synced_live");

    // Connection drops.
    sockets[0]!.emitClose(1006, "offline");
    expect(controller.getState().kind).toBe("reconnecting");

    // Offline user draws an edge node-a -> node-b.
    const withOfflineEdge: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: {
        ...baseDoc.elements,
        "edge-offline": {
          id: "edge-offline",
          type: "edge",
          fromId: "node-a",
          toId: "node-b",
          lineStyle: "solid",
          directed: true,
        },
      },
      zOrder: ["node-a", "node-b", "edge-offline"],
    };
    expect(controller.applyLocalDocument(withOfflineEdge, baseDoc)).toBe(true);

    // Concurrently on the server, a peer deletes node-b.
    const withoutNodeB: B3CanvasDocumentV1 = {
      ...baseDoc,
      elements: { "node-a": baseDoc.elements["node-a"]! },
      zOrder: ["node-a"],
    };
    const peerDeleteDelta = applyCanvasDocumentDiffCapturingUpdate(
      serverYDoc,
      withoutNodeB,
      "peer:alice",
    );
    expect(peerDeleteDelta).not.toBeNull();

    // Reconnect delivers peer's deletion via sync_step_2 -> dangling edge must trigger rejoin, NOT terminal conflict_fallback!
    timers[0]!();
    await Promise.resolve();
    sockets[1]!.emitOpen();
    sockets[1]!.emitFrame(
      encodeCanvasRoomFrame({
        type: "sync_step_2",
        update: peerDeleteDelta!,
      }),
    );

    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.code).toBe("validation_failed");
    expect(controller.getState().kind).toBe("connecting");

    // Rejoin socket receives full authoritative server state and returns cleanly to synced_live.
    await Promise.resolve();
    expect(sockets).toHaveLength(3);
    sockets[2]!.emitOpen();
    sockets[2]!.emitFrame(
      encodeCanvasRoomFrame({
        type: "sync_step_2",
        update: encodeCanvasYDocState(serverYDoc),
      }),
    );
    expect(controller.getState().kind).toBe("synced_live");
    expect(Object.keys(controller.getDocument().elements)).toEqual(["node-a"]);

    controller.stop();
    serverYDoc.destroy();
  });

  it("R-83: coalesces high-frequency drag updates into compact WebSocket batches and flushes trailing edits on stop", async () => {
    const baseDoc = makeBaseDoc();
    const serverYDoc = createCanvasYDoc(baseDoc, "server:init");
    const socket = new FakeCanvasSocket();
    let clockMs = 1_000;
    const scheduled: Array<() => void> = [];

    const controller = createCanvasLiveRoomController({
      authority: "local",
      initialDocument: baseDoc,
      localActorId: "human-ben",
      localLabel: "Ben",
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      updateCoalesceMs: 80,
      now: () => clockMs,
      setTimeoutFn: (fn) => {
        scheduled.push(fn);
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      resolveConnection: async () => ({
        ok: true,
        authority: "local",
        url: "wss://hub.test/api/project-hub/canvas-room",
        canWrite: true,
        role: "local_owner",
      }),
      createWebSocket: () => socket,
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

    // Simulate 30 animation frames (500ms at 60fps) of dragging node-a across the canvas.
    let currentDoc = baseDoc;
    for (let step = 1; step <= 30; step += 1) {
      clockMs += 1;
      const nextDoc: B3CanvasDocumentV1 = {
        ...currentDoc,
        elements: {
          ...currentDoc.elements,
          "node-a": {
            ...(currentDoc.elements["node-a"] as B3CanvasNodeElement),
            x: 40 + step * 5,
            y: 40 + step * 3,
          },
        },
      };
      expect(controller.applyLocalDocument(nextDoc, currentDoc)).toBe(true);
      currentDoc = nextDoc;
    }

    // Only the leading frame should have been sent immediately; the remaining 29 coalesce into 1 trailing timer.
    const updatesBeforeFlush = socket.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .filter((r) => r.ok && r.frame.type === "update");
    expect(updatesBeforeFlush).toHaveLength(1);
    expect(scheduled).toHaveLength(1);

    // Firing the trailing timer merges all 29 drag frames into one single compact update frame.
    clockMs += 80;
    scheduled[0]!();
    const updatesAfterFlush = socket.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .filter((r) => r.ok && r.frame.type === "update");
    expect(updatesAfterFlush).toHaveLength(2);

    // One more trailing edit right before stop() must flush synchronously before socket close.
    clockMs += 10;
    const finalDoc: B3CanvasDocumentV1 = {
      ...currentDoc,
      elements: {
        ...currentDoc.elements,
        "node-a": {
          ...(currentDoc.elements["node-a"] as B3CanvasNodeElement),
          x: 500,
          y: 300,
        },
      },
    };
    expect(controller.applyLocalDocument(finalDoc, currentDoc)).toBe(true);
    controller.stop();

    const allUpdates = socket.sent
      .map((raw) => decodeCanvasRoomFrame(raw))
      .filter((r) => r.ok && r.frame.type === "update");
    expect(allUpdates).toHaveLength(3);
    for (const entry of allUpdates) {
      if (entry.ok && entry.frame.type === "update") {
        applyVerifiedCanvasYjsUpdate(serverYDoc, entry.frame.update, "peer:ben");
      }
    }
    const serverNodeA = readCanvasFromYDoc(serverYDoc).elements["node-a"] as B3CanvasNodeElement;
    expect(serverNodeA.x).toBe(500);
    expect(serverNodeA.y).toBe(300);

    serverYDoc.destroy();
  });
});
