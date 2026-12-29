// Raw Node HTTP server is used to test production upgrade-guard + perMessageDeflate interaction.
// oxlint-disable-next-line effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { B3CanvasDocumentV1, B3CanvasNodeElement } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_MAX_WS_PAYLOAD_BYTES,
  CANVAS_ROOM_WS_PATH,
  MAX_YJS_FRAME_BYTES,
} from "@t3tools/contracts/projectHubCanvasLive";
import {
  CanvasChunkReassembler,
  applyCanvasDocumentDiffCapturingUpdate,
  applyVerifiedCanvasYjsUpdate,
  createEmptyCanvasYDoc,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  readCanvasFromYDoc,
  type CanvasRoomFrame,
} from "@t3tools/shared/canvasYjs";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CanvasRoomService from "./CanvasRoomService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCanvasService from "./ProjectCanvasService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const PROJ_ID = ProjectId.make("proj-canvas-live");
const THREAD_ID = ThreadId.make("thread-canvas-agent");

function makeInitialCanvas(): B3CanvasDocumentV1 {
  return {
    schemaVersion: 1,
    preset: "experiment_board",
    styleDefaults: { roughness: 0, fontFamily: "sans" },
    elements: {
      "node-1": {
        id: "node-1",
        type: "node",
        shape: "card",
        title: "Baseline",
        body: "Initial body",
        status: "planned",
        fields: { lr: "1e-4" },
        x: 40,
        y: 40,
        w: 240,
        h: 120,
      },
    },
    zOrder: ["node-1"],
  };
}

function makeMemorySocket() {
  return Effect.gen(function* () {
    const incoming = yield* Queue.unbounded<string | Uint8Array, Cause.Done>();
    const outgoing = yield* Queue.unbounded<string | Uint8Array | Socket.CloseEvent>();

    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(incoming).pipe(
          Effect.map((item) => [item] as const),
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- synthetic Queue.Done maps to WebSocket close 1006 in memory socket test
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({ code: 1006 }),
              }),
          ),
        ),
        upgrade: () => Effect.void,
      }),
      writer: Effect.succeed({
        write: (chunk) => Queue.offer(outgoing, chunk).pipe(Effect.asVoid),
        writeAll: (chunks) =>
          Effect.forEach(chunks, (chunk) => Queue.offer(outgoing, chunk), { discard: true }),
      }),
    });

    const sendFrame = (frame: CanvasRoomFrame) =>
      Queue.offer(incoming, encodeCanvasRoomFrame(frame));
    const sendRaw = (raw: string | Uint8Array) => Queue.offer(incoming, raw);
    const closeEof = () => Queue.end(incoming);

    const nextFrame = () =>
      Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(outgoing);
          if (item instanceof Uint8Array) {
            const decoded = decodeCanvasRoomFrame(item);
            expect(decoded.ok).toBe(true);
            if (decoded.ok) return decoded.frame;
          }
        }
      });

    const nextFrameWhere = (predicate: (frame: CanvasRoomFrame) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const frame = yield* nextFrame();
          if (predicate(frame)) return frame;
        }
      });

    const nextClose = () =>
      Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(outgoing);
          if (item instanceof Socket.CloseEvent) return item;
        }
      });

    return {
      socket,
      sendFrame,
      sendRaw,
      closeEof,
      nextFrame,
      nextFrameWhere,
      nextClose,
    };
  });
}

function makeCanvasRoomTestLayer(options?: CanvasRoomService.CanvasRoomServiceOptions) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const dbLayer = ProjectHubDb.layerMemory(dir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
      const feedersLayer = ProjectHubEventFeeders.layer.pipe(
        Layer.provideMerge(inboxLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const coreLayer = Layer.mergeAll(
        ProjectArtifactService.layer,
        ProjectBoardService.layer,
      ).pipe(Layer.provideMerge(feedersLayer), Layer.provide(NodeCrypto.layer));
      const roomLayer = (
        options ? CanvasRoomService.layerWithOptions(options) : CanvasRoomService.layer
      ).pipe(Layer.provideMerge(coreLayer), Layer.provide(NodeCrypto.layer));
      return ProjectCanvasService.layer.pipe(
        Layer.provideMerge(roomLayer),
        Layer.provide(NodeCrypto.layer),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

function seedCanvasArtifact() {
  return Effect.gen(function* () {
    const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
    const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
    yield* configs.upsert({ projectId: PROJ_ID, enabled: true, goal: "Live canvas test" });
    return yield* artifacts.publish({
      projectId: PROJ_ID,
      slug: "exp-board",
      title: "Experiment Board",
      kind: "canvas",
      content: JSON.stringify(makeInitialCanvas()),
      changeNote: "Initial canvas",
    });
  });
}

describe("CanvasRoomService", () => {
  it.live(
    "enforces auth/scopes (401/403) and syncs two live WebSocket peers while blocking read-only writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const serverConfigLayer = ServerConfig.layerTest(dir, { prefix: "canvas-room-auth-" });
        const authLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provideMerge(ServerEnvironment.layerIdentity),
          Layer.provide(serverConfigLayer),
          Layer.provide(NodeCrypto.layer),
        );
        const routeLayer = CanvasRoomService.canvasRoomRouteLayer.pipe(
          Layer.provideMerge(authLayer),
        );

        const published = yield* seedCanvasArtifact();
        const routeCtx = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableLogger: true, disableListenLog: true }).pipe(
            Layer.provideMerge(authLayer),
          ),
        );
        const serverAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth).pipe(
          Effect.provide(routeCtx),
        );
        const sessionStoreOpt = yield* Effect.serviceOption(SessionStore.SessionStore).pipe(
          Effect.provide(routeCtx),
        );
        if (serverAuth._tag !== "Some" || sessionStoreOpt._tag !== "Some") {
          throw new Error("Expected real EnvironmentAuth and SessionStore in test layer.");
        }
        const sessions = sessionStoreOpt.value;
        const auth = serverAuth.value;

        const issueMediaTicket = (subject: string, scopes: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const issued = yield* sessions.issue({
              subject,
              method: "bearer-access-token",
              scopes: [...scopes] as ReadonlyArray<typeof AuthOrchestrationOperateScope>,
              client: { label: subject, deviceType: "desktop" },
            });
            const issuedTicket = yield* auth.issueWebSocketTicket(
              { sessionId: issued.sessionId },
              { use: "media" },
            );
            return Redacted.value(issuedTicket.ticket);
          });

        const ownerTicket = yield* issueMediaTicket("owner", [
          AuthOrchestrationOperateScope,
          AuthOrchestrationReadScope,
        ]);
        const readOnlyTicket = yield* issueMediaTicket("viewer", [AuthOrchestrationReadScope]);
        const noScopeTicket = yield* issueMediaTicket("limited", []);
        const mcpTicket = yield* issueMediaTicket("mcp-client", [AuthOrchestrationOperateScope]);

        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
        const query = `projectId=${encodeURIComponent(PROJ_ID)}&artifactId=${encodeURIComponent(published.artifact.id)}`;
        const httpBase = `http://${host}:${address.port}${CANVAS_ROOM_WS_PATH}`;
        const wsBase = `ws://${host}:${address.port}${CANVAS_ROOM_WS_PATH}`;

        const http = yield* HttpClient.HttpClient;
        expect((yield* http.get(`${httpBase}?${query}`)).status).toBe(401);
        expect(
          (yield* http.get(`${httpBase}?${query}&wsTicket=${encodeURIComponent(noScopeTicket)}`))
            .status,
        ).toBe(403);
        expect(
          (yield* http.get(`${httpBase}?${query}&wsTicket=${encodeURIComponent(mcpTicket)}`))
            .status,
        ).toBe(401);

        // Open two live WebSocket peers (writable peer A + read-only peer B) and sync over real WS.
        const openWs = (url: string) =>
          new Promise<{
            readonly ws: WebSocket;
            readonly frames: Array<CanvasRoomFrame>;
            readonly waitFor: (pred: (f: CanvasRoomFrame) => boolean) => Promise<CanvasRoomFrame>;
          }>((resolve, reject) => {
            const ws = new WebSocket(url);
            ws.binaryType = "arraybuffer";
            const frames: Array<CanvasRoomFrame> = [];
            const waiters: Array<{
              pred: (f: CanvasRoomFrame) => boolean;
              resolve: (f: CanvasRoomFrame) => void;
            }> = [];
            ws.onmessage = (event) => {
              const bytes = new Uint8Array(event.data as ArrayBuffer);
              const decoded = decodeCanvasRoomFrame(bytes);
              if (!decoded.ok) return;
              const idx = waiters.findIndex((w) => w.pred(decoded.frame));
              if (idx >= 0) {
                const waiter = waiters.splice(idx, 1)[0]!;
                waiter.resolve(decoded.frame);
              } else {
                frames.push(decoded.frame);
              }
            };
            ws.onopen = () =>
              resolve({
                ws,
                frames,
                waitFor: (pred) => {
                  const existingIdx = frames.findIndex(pred);
                  if (existingIdx >= 0) {
                    return Promise.resolve(frames.splice(existingIdx, 1)[0]!);
                  }
                  return new Promise((res) => waiters.push({ pred, resolve: res }));
                },
              });
            ws.onerror = (err) => reject(err);
          });

        yield* Effect.promise(async () => {
          const peerA = await openWs(
            `${wsBase}?${query}&wsTicket=${encodeURIComponent(ownerTicket)}&label=Ben`,
          );
          const peerB = await openWs(
            `${wsBase}?${query}&wsTicket=${encodeURIComponent(readOnlyTicket)}&label=Observer`,
          );

          const syncA = await peerA.waitFor((f) => f.type === "sync_step_2");
          const syncB = await peerB.waitFor((f) => f.type === "sync_step_2");
          expect(syncA.type).toBe("sync_step_2");
          expect(syncB.type).toBe("sync_step_2");

          const docA = createEmptyCanvasYDoc();
          const docB = createEmptyCanvasYDoc();
          if (syncA.type === "sync_step_2")
            applyVerifiedCanvasYjsUpdate(docA, syncA.update, "init");
          if (syncB.type === "sync_step_2")
            applyVerifiedCanvasYjsUpdate(docB, syncB.update, "init");

          // Peer A edits title and sends UPDATE; Peer B receives it live.
          const baseDoc = readCanvasFromYDoc(docA);
          const editedDoc: B3CanvasDocumentV1 = {
            ...baseDoc,
            elements: {
              ...baseDoc.elements,
              "node-1": {
                ...(baseDoc.elements["node-1"] as B3CanvasNodeElement),
                title: "Live Synced Title",
              },
            },
          };
          const updateA = applyCanvasDocumentDiffCapturingUpdate(docA, editedDoc, "peerA")!;
          peerA.ws.send(encodeCanvasRoomFrame({ type: "update", update: updateA }));

          const recvB = await peerB.waitFor((f) => f.type === "update");
          expect(recvB.type).toBe("update");
          if (recvB.type === "update") {
            applyVerifiedCanvasYjsUpdate(docB, recvB.update, "remote");
          }
          expect((readCanvasFromYDoc(docB).elements["node-1"] as B3CanvasNodeElement).title).toBe(
            "Live Synced Title",
          );

          // Read-only Peer B attempts to mutate canvas -> rejected with read_only error.
          const unauthorizedDoc: B3CanvasDocumentV1 = {
            ...editedDoc,
            elements: {
              ...editedDoc.elements,
              "node-1": {
                ...(editedDoc.elements["node-1"] as B3CanvasNodeElement),
                title: "Unauthorized Overwrite",
              },
            },
          };
          const badUpdate = applyCanvasDocumentDiffCapturingUpdate(docB, unauthorizedDoc, "peerB")!;
          peerB.ws.send(encodeCanvasRoomFrame({ type: "update", update: badUpdate }));
          const errFrame = await peerB.waitFor((f) => f.type === "error");
          expect(errFrame.type).toBe("error");
          if (errFrame.type === "error") {
            expect(errFrame.payload.code).toBe("read_only");
          }

          peerA.ws.close();
          peerB.ws.close();
          docA.destroy();
          docB.destroy();

          // Transport-level P1.5/P1.7 guard: permessage-deflate is not negotiated and >maxPayload closes
          // with 1009 at the WS receiver BEFORE the frame reaches application decoding (no frame_too_large).
          const oversizedPeer = await openWs(
            `${wsBase}?${query}&wsTicket=${encodeURIComponent(ownerTicket)}&label=Big`,
          );
          await oversizedPeer.waitFor((f) => f.type === "sync_step_2");
          expect(oversizedPeer.ws.extensions).toBe("");
          const closeCode = await new Promise<number>((resolve) => {
            oversizedPeer.ws.onclose = (ev) => resolve(ev.code);
            oversizedPeer.ws.send(new Uint8Array(CANVAS_ROOM_MAX_WS_PAYLOAD_BYTES + 1024));
          });
          expect(closeCode).toBe(CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG);
          expect(oversizedPeer.frames.filter((f) => f.type === "error")).toEqual([]);
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            makeCanvasRoomTestLayer(),
            NodeHttpServer.layer(
              () => CanvasRoomService.enforceCanvasRoomUpgradeGuards(NodeHttp.createServer()),
              {
                host: "127.0.0.1",
                port: 0,
                websocket: { perMessageDeflate: true },
              },
            ),
            FetchHttpClient.layer,
          ),
        ),
      ),
  );

  it.effect("rejects oversized, malformed, and provenance-forged updates fail-closed", () =>
    Effect.gen(function* () {
      const published = yield* seedCanvasArtifact();
      const rooms = yield* CanvasRoomService.CanvasRoomService;
      const peer = yield* makeMemorySocket();

      const fiber = yield* rooms
        .handleSocket(peer.socket, {
          projectId: PROJ_ID,
          artifactId: published.artifact.id,
          label: "Tester",
          canWrite: true,
        })
        .pipe(Effect.scoped, Effect.forkScoped);

      const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
      const clientDoc = createEmptyCanvasYDoc();
      if (sync2.type === "sync_step_2")
        applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");

      // 1. Malformed Yjs binary update -> invalid_frame error, room intact.
      yield* peer.sendFrame({ type: "update", update: new Uint8Array([255, 255, 255, 1, 2]) });
      const malformedErr = yield* peer.nextFrameWhere((f) => f.type === "error");
      expect(malformedErr.type).toBe("error");
      if (malformedErr.type === "error") {
        expect(malformedErr.payload.code).toBe("invalid_frame");
      }

      // 2. Forged sent_to_agent sticky -> provenance_violation error, room stays clean.
      const base = readCanvasFromYDoc(clientDoc);
      const forged: B3CanvasDocumentV1 = {
        ...base,
        elements: {
          ...base.elements,
          "s-forged": {
            id: "s-forged",
            type: "sticky",
            text: "Forged",
            color: "yellow",
            status: "sent_to_agent",
            linkedAnchorId: "fake-anchor",
            authorLabel: "User",
            authorKind: "user",
            x: 10,
            y: 10,
            w: 180,
            h: 100,
          },
        },
        zOrder: ["node-1", "s-forged"],
      };
      const forgedDelta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, forged, "client")!;
      yield* peer.sendFrame({ type: "update", update: forgedDelta });
      const provErr = yield* peer.nextFrameWhere((f) => f.type === "error");
      expect(provErr.type).toBe("error");
      if (provErr.type === "error") {
        expect(provErr.payload.code).toBe("provenance_violation");
      }

      // 3. Oversized raw frame -> frame_too_large fatal error + close 1009.
      yield* peer.sendRaw(new Uint8Array(MAX_YJS_FRAME_BYTES + 16));
      const sizeErr = yield* peer.nextFrameWhere((f) => f.type === "error");
      expect(sizeErr.type).toBe("error");
      if (sizeErr.type === "error") {
        expect(sizeErr.payload.code).toBe("frame_too_large");
        expect(sizeErr.payload.fatal).toBe(true);
      }
      const closeEv = yield* peer.nextClose();
      expect(closeEv.code).toBe(CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG);

      yield* peer.closeEof();
      yield* Fiber.join(fiber);
      clientDoc.destroy();
    }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "flushes dirty live edits before ProjectCanvasService.patch and broadcasts agent update + presence",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const rooms = yield* CanvasRoomService.CanvasRoomService;
        const canvas = yield* ProjectCanvasService.ProjectCanvasService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const peer = yield* makeMemorySocket();

        const fiber = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        // Human sends live edit (not yet checkpointed).
        const base = readCanvasFromYDoc(clientDoc);
        const humanDoc: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              body: "Live human body edit",
            },
          },
        };
        const liveUpdate = applyCanvasDocumentDiffCapturingUpdate(clientDoc, humanDoc, "ben")!;
        yield* peer.sendFrame({ type: "update", update: liveUpdate });
        // Send ping/pong barrier so server finishes processing liveUpdate before MCP patch.
        yield* peer.sendFrame({ type: "ping" });
        yield* peer.nextFrameWhere((f) => f.type === "pong");

        // Agent runs ProjectCanvasService.patch -> must flush human edit to v2 first, then commit v3!
        const patched = yield* canvas.patch({
          projectId: PROJ_ID,
          artifactIdOrSlug: published.artifact.id,
          changeNote: "Agent updated metrics",
          actorThreadId: THREAD_ID,
          ops: [
            {
              op: "update_fields",
              id: "node-1",
              status: "passed",
              set: { eval_score: 0.98 },
            },
          ],
        });

        expect(patched.version.version).toBe(3);

        // Peer receives live Yjs UPDATE and transient agent AWARENESS.
        const agentUpdateFrame = yield* peer.nextFrameWhere((f) => f.type === "update");
        if (agentUpdateFrame.type === "update") {
          applyVerifiedCanvasYjsUpdate(clientDoc, agentUpdateFrame.update, "remote:agent");
        }
        const agentAwareness = yield* peer.nextFrameWhere(
          (f) => f.type === "awareness" && f.snapshot.actors.some((a) => a.actorKind === "agent"),
        );
        expect(agentAwareness.type).toBe("awareness");
        if (agentAwareness.type === "awareness") {
          const agentActor = agentAwareness.snapshot.actors.find((a) => a.actorKind === "agent");
          expect(agentActor?.actorId).toBe(THREAD_ID);
          expect(agentActor?.selectedElementId).toBe("node-1");
        }

        // Verify BOTH human live edit and agent patch exist in clientDoc and in committed v3!
        const syncedNode = readCanvasFromYDoc(clientDoc).elements["node-1"] as B3CanvasNodeElement;
        expect(syncedNode.body).toBe("Live human body edit");
        expect(syncedNode.status).toBe("passed");
        expect(syncedNode.fields).toEqual({ lr: "1e-4", eval_score: 0.98 });

        const history = yield* artifacts.history(PROJ_ID, published.artifact.id);
        expect(history.map((v) => [v.version, v.changeNote])).toEqual([
          [3, "Agent updated metrics"],
          [2, "Auto-checkpoint (live canvas)"],
          [1, "Initial canvas"],
        ]);

        yield* peer.closeEof();
        yield* Fiber.join(fiber);
        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "commits dirty live canvas state to hub_artifact_versions on last peer disconnect",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const rooms = yield* CanvasRoomService.CanvasRoomService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const peer = yield* makeMemorySocket();

        const fiber = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        const base = readCanvasFromYDoc(clientDoc);
        const edited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              title: "Saved On Leave",
            },
          },
        };
        const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!;
        yield* peer.sendFrame({ type: "update", update: delta });
        yield* peer.sendFrame({ type: "ping" });
        yield* peer.nextFrameWhere((f) => f.type === "pong");

        // Disconnect last peer -> must auto-checkpoint v2 and evict active room.
        yield* peer.closeEof();
        yield* Fiber.join(fiber);

        expect(yield* rooms.getRoomInfo(published.artifact.id)).toBeNull();

        const latest = yield* artifacts.read(PROJ_ID, published.artifact.id);
        expect(latest.version.version).toBe(2);
        expect(latest.version.changeNote).toBe("Auto-checkpoint (live canvas)");
        expect(JSON.parse(latest.content).elements["node-1"].title).toBe("Saved On Leave");

        const roomRows = yield* db.sql<{ readonly last_checkpoint_version: number }>`
        SELECT last_checkpoint_version FROM hub_canvas_rooms WHERE artifact_id = ${published.artifact.id}
      `;
        expect(roomRows).toEqual([{ last_checkpoint_version: 2 }]);

        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect("triggers 2-minute idle auto-checkpoint while peer stays connected", () =>
    Effect.gen(function* () {
      const published = yield* seedCanvasArtifact();
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const rooms = yield* CanvasRoomService.CanvasRoomService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
      const peer = yield* makeMemorySocket();

      const fiber = yield* rooms
        .handleSocket(peer.socket, {
          projectId: PROJ_ID,
          artifactId: published.artifact.id,
          label: "Ben",
          canWrite: true,
        })
        .pipe(Effect.scoped, Effect.forkScoped);

      const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
      const clientDoc = createEmptyCanvasYDoc();
      if (sync2.type === "sync_step_2") {
        applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
      }

      const base = readCanvasFromYDoc(clientDoc);
      const edited: B3CanvasDocumentV1 = {
        ...base,
        elements: {
          ...base.elements,
          "node-1": {
            ...(base.elements["node-1"] as B3CanvasNodeElement),
            title: "Idle Checkpointed",
          },
        },
      };
      const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!;
      yield* peer.sendFrame({ type: "update", update: delta });
      yield* peer.sendFrame({ type: "ping" });
      yield* peer.nextFrameWhere((f) => f.type === "pong");

      // Not yet checkpointed before 120s idle timer fires.
      expect((yield* artifacts.read(PROJ_ID, published.artifact.id)).version.version).toBe(1);

      const artifactChanges = yield* configs.changes.pipe(
        Stream.filter((signal) => signal.projectId === PROJ_ID && signal.area === "artifacts"),
        Stream.toQueue({ capacity: "unbounded" }),
      );
      yield* TestClock.adjust(Duration.millis(120_000));
      yield* Queue.take(artifactChanges);

      const afterIdle = yield* artifacts.read(PROJ_ID, published.artifact.id);
      expect(afterIdle.version.version).toBe(2);
      expect(afterIdle.version.changeNote).toBe("Auto-checkpoint (live canvas)");
      expect(JSON.parse(afterIdle.content).elements["node-1"].title).toBe("Idle Checkpointed");

      yield* peer.closeEof();
      yield* Fiber.join(fiber);
      clientDoc.destroy();
    }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect("enforces per-socket message rate limiting and closes abusive peers with 4008", () =>
    Effect.gen(function* () {
      const published = yield* seedCanvasArtifact();
      const rooms = yield* CanvasRoomService.CanvasRoomService;
      const peer = yield* makeMemorySocket();

      const fiber = yield* rooms
        .handleSocket(peer.socket, {
          projectId: PROJ_ID,
          artifactId: published.artifact.id,
          label: "Flooder",
          canWrite: true,
        })
        .pipe(Effect.scoped, Effect.forkScoped);

      yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");

      for (let i = 0; i < 4; i += 1) {
        yield* peer.sendFrame({ type: "ping" });
      }
      const errFrame = yield* peer.nextFrameWhere((f) => f.type === "error");
      expect(errFrame.type).toBe("error");
      if (errFrame.type === "error") {
        expect(errFrame.payload.code).toBe("rate_limited");
        expect(errFrame.payload.fatal).toBe(true);
      }
      const closeEv = yield* peer.nextClose();
      expect(closeEv.code).toBe(CANVAS_ROOM_CLOSE_CODES.RATE_LIMITED);

      yield* peer.closeEof();
      yield* Fiber.join(fiber);
    }).pipe(
      Effect.scoped,
      Effect.provide(makeCanvasRoomTestLayer({ rateLimitBurst: 3, rateLimitPerSecond: 1 })),
    ),
  );

  it.effect("preserves dirty live edits when direct ProjectArtifactService.publish runs", () =>
    Effect.gen(function* () {
      const published = yield* seedCanvasArtifact();
      const rooms = yield* CanvasRoomService.CanvasRoomService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
      const peer = yield* makeMemorySocket();

      const fiber = yield* rooms
        .handleSocket(peer.socket, {
          projectId: PROJ_ID,
          artifactId: published.artifact.id,
          label: "Ben",
          canWrite: true,
        })
        .pipe(Effect.scoped, Effect.forkScoped);

      const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
      const clientDoc = createEmptyCanvasYDoc();
      if (sync2.type === "sync_step_2") {
        applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
      }

      const base = readCanvasFromYDoc(clientDoc);
      const edited: B3CanvasDocumentV1 = {
        ...base,
        elements: {
          ...base.elements,
          "node-1": {
            ...(base.elements["node-1"] as B3CanvasNodeElement),
            body: "Unsaved peer edit",
          },
        },
      };
      const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!;
      yield* peer.sendFrame({ type: "update", update: delta });
      yield* peer.sendFrame({ type: "ping" });
      yield* peer.nextFrameWhere((f) => f.type === "pong");

      // Caller expecting stale v1 must conflict after live edit flushes to v2.
      const staleAttempt = yield* artifacts
        .publish({
          projectId: PROJ_ID,
          slug: published.artifact.slug,
          title: published.artifact.title,
          kind: "canvas",
          content: JSON.stringify(makeInitialCanvas()),
          changeNote: "Stale overwrite attempt",
          expectedVersion: 1,
        })
        .pipe(Effect.result);
      expect(staleAttempt._tag).toBe("Failure");
      if (staleAttempt._tag === "Failure") {
        expect(staleAttempt.failure._tag).toBe("ProjectHubConflictError");
      }

      const history = yield* artifacts.history(PROJ_ID, published.artifact.id);
      expect(history.map((v) => v.version)).toEqual([2, 1]);
      expect(
        JSON.parse((yield* artifacts.read(PROJ_ID, published.artifact.id, 2)).content).elements[
          "node-1"
        ].body,
      ).toBe("Unsaved peer edit");

      yield* peer.closeEof();
      yield* Fiber.join(fiber);
      clientDoc.destroy();
    }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "fences checkpoints against lastCheckpointVersion and 3-way merges out-of-band commits",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const rooms = yield* CanvasRoomService.CanvasRoomService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const peer = yield* makeMemorySocket();

        const fiber = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        // Peer edits node-1.body in the live room (lastCheckpointVersion is still 1).
        const base = readCanvasFromYDoc(clientDoc);
        const peerEdited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              body: "Live peer body",
            },
          },
        };
        const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, peerEdited, "ben")!;
        yield* peer.sendFrame({ type: "update", update: delta });
        yield* peer.sendFrame({ type: "ping" });
        yield* peer.nextFrameWhere((f) => f.type === "pong");

        // Simulate an out-of-band v2 commit that updated node-1.title without syncing the room.
        const outOfBandV2: B3CanvasDocumentV1 = {
          ...makeInitialCanvas(),
          elements: {
            "node-1": {
              ...(makeInitialCanvas().elements["node-1"] as B3CanvasNodeElement),
              title: "Out-of-band v2 title",
            },
          },
        };
        yield* artifacts.publish({
          projectId: PROJ_ID,
          slug: published.artifact.slug,
          title: published.artifact.title,
          kind: "canvas",
          content: JSON.stringify(outOfBandV2),
          changeNote: "Out-of-band v2",
          canvasPublishMeta: { skipRoomSync: true },
        });

        // Flushing checkpoint must fence against v1, 3-way merge v2, and publish v3 with BOTH changes.
        const flushed = yield* rooms.flushCheckpoint(PROJ_ID, published.artifact.id);
        expect(flushed).toEqual({ checkpointed: true, version: 3 });

        const v3Doc = JSON.parse(
          (yield* artifacts.read(PROJ_ID, published.artifact.id, 3)).content,
        ) as B3CanvasDocumentV1;
        const mergedNode = v3Doc.elements["node-1"] as B3CanvasNodeElement;
        expect(mergedNode.title).toBe("Out-of-band v2 title");
        expect(mergedNode.body).toBe("Live peer body");

        yield* peer.closeEof();
        yield* Fiber.join(fiber);
        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "persists live edits on archive so unarchive recovers them, and read-only disconnect does not checkpoint",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const rooms = yield* CanvasRoomService.CanvasRoomService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const writerPeer = yield* makeMemorySocket();

        const writerFiber = yield* rooms
          .handleSocket(writerPeer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* writerPeer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        const base = readCanvasFromYDoc(clientDoc);
        const edited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              title: "Survives Archive",
            },
          },
        };
        const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!;
        yield* writerPeer.sendFrame({ type: "update", update: delta });
        yield* writerPeer.sendFrame({ type: "ping" });
        yield* writerPeer.nextFrameWhere((f) => f.type === "pong");

        // Archive immediately while room has uncheckpointed edits.
        yield* artifacts.archive(PROJ_ID, published.artifact.id, true);
        const closedFrame = yield* writerPeer.nextFrameWhere((f) => f.type === "room_closed");
        expect(closedFrame.type).toBe("room_closed");
        yield* writerPeer.closeEof();
        yield* Fiber.join(writerFiber);

        // Unarchive and connect a READ-ONLY observer -> sees recovered edit, disconnecting does NOT create v2.
        yield* artifacts.archive(PROJ_ID, published.artifact.id, false);
        const roPeer = yield* makeMemorySocket();
        const roFiber = yield* rooms
          .handleSocket(roPeer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Observer",
            canWrite: false,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const roSync2 = yield* roPeer.nextFrameWhere((f) => f.type === "sync_step_2");
        const recoveredDoc = createEmptyCanvasYDoc();
        if (roSync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(recoveredDoc, roSync2.update, "sync");
        }
        expect(
          (readCanvasFromYDoc(recoveredDoc).elements["node-1"] as B3CanvasNodeElement).title,
        ).toBe("Survives Archive");

        yield* roPeer.closeEof();
        yield* Fiber.join(roFiber);

        // P2.1 invariant: read-only disconnect must NOT advance hub_artifact_versions past v1.
        expect((yield* artifacts.read(PROJ_ID, published.artifact.id)).version.version).toBe(1);

        clientDoc.destroy();
        recoveredDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect("syncs valid canvases larger than 256 KiB via bounded chunked sync frames", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
      const rooms = yield* CanvasRoomService.CanvasRoomService;
      yield* configs.upsert({ projectId: PROJ_ID, enabled: true, goal: "Large canvas sync" });

      // Build a valid ~290 KiB canvas (20 nodes x ~14.5 KiB body each, all within MAX_ELEMENT_TEXT_BYTES).
      const elements: Record<string, B3CanvasNodeElement> = {};
      const zOrder: Array<string> = [];
      for (let i = 0; i < 20; i += 1) {
        const id = `big-node-${i}`;
        zOrder.push(id);
        elements[id] = {
          id,
          type: "node",
          shape: "card",
          title: `Large Node ${i}`,
          body: `section-${i}: `.padEnd(14_500, String(i % 10)),
          x: i * 300,
          y: 40,
          w: 260,
          h: 160,
        };
      }
      const largeCanvas: B3CanvasDocumentV1 = {
        schemaVersion: 1,
        preset: "freeform",
        styleDefaults: { roughness: 0, fontFamily: "sans" },
        elements,
        zOrder,
      };
      const published = yield* artifacts.publish({
        projectId: PROJ_ID,
        slug: "large-board",
        title: "Large Board",
        kind: "canvas",
        content: JSON.stringify(largeCanvas),
        changeNote: "Large initial canvas",
      });

      const peer = yield* makeMemorySocket();
      const fiber = yield* rooms
        .handleSocket(peer.socket, {
          projectId: PROJ_ID,
          artifactId: published.artifact.id,
          label: "Ben",
          canWrite: true,
        })
        .pipe(Effect.scoped, Effect.forkScoped);

      const reassembler = new CanvasChunkReassembler();
      let chunkCount = 0;
      let reassembled: Uint8Array | null = null;
      while (reassembled === null) {
        const frame = yield* peer.nextFrame();
        if (frame.type === "sync_step_2_chunk") {
          chunkCount += 1;
          const res = reassembler.push(frame);
          expect(res.status).not.toBe("error");
          if (res.status === "complete") {
            reassembled = res.update;
          }
        }
      }
      expect(chunkCount).toBeGreaterThan(1);

      const syncedDoc = createEmptyCanvasYDoc();
      applyVerifiedCanvasYjsUpdate(syncedDoc, reassembled, "sync");
      expect(Object.keys(readCanvasFromYDoc(syncedDoc).elements)).toHaveLength(20);

      yield* peer.closeEof();
      yield* Fiber.join(fiber);
      syncedDoc.destroy();
    }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "does not let a stalled recipient peer block room broadcasts or healthy peers, and flushes on shutdown",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const dbLayer = ProjectHubDb.layerMemory(dir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const feedersLayer = ProjectHubEventFeeders.layer.pipe(
          Layer.provideMerge(inboxLayer),
          Layer.provide(NodeCrypto.layer),
        );
        const coreLayer = Layer.mergeAll(
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
        ).pipe(Layer.provideMerge(feedersLayer), Layer.provide(NodeCrypto.layer));

        const baseCtx = yield* Layer.build(coreLayer);
        const roomScope = yield* Scope.make();
        const roomCtx = yield* Layer.buildWithScope(
          CanvasRoomService.layerWithOptions({ peerWriteTimeoutMs: 500 }).pipe(
            Layer.provide(NodeCrypto.layer),
          ),
          roomScope,
        ).pipe(Effect.provide(baseCtx));

        const configs = yield* Effect.serviceOption(
          ProjectHubConfigService.ProjectHubConfigService,
        ).pipe(Effect.provide(baseCtx));
        const artifactsOpt = yield* Effect.serviceOption(
          ProjectArtifactService.ProjectArtifactService,
        ).pipe(Effect.provide(baseCtx));
        const roomsOpt = yield* Effect.serviceOption(CanvasRoomService.CanvasRoomService).pipe(
          Effect.provide(roomCtx),
        );
        if (configs._tag !== "Some" || artifactsOpt._tag !== "Some" || roomsOpt._tag !== "Some") {
          throw new Error("Missing test services");
        }
        const artifacts = artifactsOpt.value;
        const rooms = roomsOpt.value;

        yield* configs.value.upsert({ projectId: PROJ_ID, enabled: true, goal: "Stall+shutdown" });
        const published = yield* artifacts.publish({
          projectId: PROJ_ID,
          slug: "stall-board",
          title: "Stall Board",
          kind: "canvas",
          content: JSON.stringify(makeInitialCanvas()),
          changeNote: "Initial",
        });

        // Slow peer accepts initial handshake writes, then stalls forever on subsequent writes.
        const slowIncoming = yield* Queue.unbounded<string | Uint8Array, Cause.Done>();
        const slowStallGate = yield* Deferred.make<void>();
        let slowWrites = 0;
        const slowSocket = Socket.make({
          reader: Effect.succeed({
            pull: Queue.take(slowIncoming).pipe(
              Effect.map((item) => [item] as const),
              Effect.mapError(
                () =>
                  // oxlint-disable-next-line t3code/require-error-cause -- synthetic Queue.Done maps to WebSocket close 1006 in memory socket test
                  new Socket.SocketError({
                    reason: new Socket.SocketCloseError({ code: 1006 }),
                  }),
              ),
            ),
            upgrade: () => Effect.void,
          }),
          writer: Effect.succeed({
            write: () =>
              Effect.suspend(() => {
                slowWrites += 1;
                return slowWrites <= 3 ? Effect.void : Deferred.await(slowStallGate);
              }),
            writeAll: () => Effect.void,
          }),
        });

        const healthyPeer = yield* makeMemorySocket();
        const slowFiber = yield* rooms
          .handleSocket(slowSocket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Slow",
            canWrite: false,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const healthyFiber = yield* rooms
          .handleSocket(healthyPeer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Healthy",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* healthyPeer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        // Healthy peer sends an update -> triggers stalled write on slowPeer, which times out and disconnects.
        const base = readCanvasFromYDoc(clientDoc);
        const edited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              title: "Flushed On Shutdown",
            },
          },
        };
        const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "healthy")!;
        yield* healthyPeer.sendFrame({ type: "update", update: delta });

        // Advance TestClock past peerWriteTimeoutMs (500ms) -> slowPeer is evicted without blocking healthyPeer!
        yield* TestClock.adjust(Duration.millis(600));
        yield* Fiber.join(slowFiber);

        yield* healthyPeer.sendFrame({ type: "ping" });
        yield* healthyPeer.nextFrameWhere((f) => f.type === "pong");

        // P2.4: closing the CanvasRoomService Scope while healthyPeer is still connected flushes v2 & sends room_closed!
        yield* Scope.close(roomScope, Exit.void);
        const closed = yield* healthyPeer.nextFrameWhere((f) => f.type === "room_closed");
        expect(closed.type).toBe("room_closed");
        const afterShutdown = yield* artifacts.read(PROJ_ID, published.artifact.id);
        expect(afterShutdown.version.version).toBe(2);
        expect(JSON.parse(afterShutdown.content).elements["node-1"].title).toBe(
          "Flushed On Shutdown",
        );

        yield* healthyPeer.closeEof();
        yield* Fiber.join(healthyFiber);
        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "flushes evicted persisted edits before MCP patch runs after archive/unarchive (P1-1)",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const rooms = yield* CanvasRoomService.CanvasRoomService;
        const canvas = yield* ProjectCanvasService.ProjectCanvasService;

        const writerPeer = yield* makeMemorySocket();
        const writerFiber = yield* rooms
          .handleSocket(writerPeer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* writerPeer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        const base = readCanvasFromYDoc(clientDoc);
        const edited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              title: "Survives Archive",
            },
          },
        };
        const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!;
        yield* writerPeer.sendFrame({ type: "update", update: delta });
        yield* writerPeer.sendFrame({ type: "ping" });
        yield* writerPeer.nextFrameWhere((f) => f.type === "pong");

        // Archive (evicts room, persists yjs_state) -> unarchive -> MCP patch BEFORE any peer reconnects.
        yield* artifacts.archive(PROJ_ID, published.artifact.id, true);
        yield* writerPeer.nextFrameWhere((f) => f.type === "room_closed");
        yield* writerPeer.closeEof();
        yield* Fiber.join(writerFiber);

        yield* artifacts.archive(PROJ_ID, published.artifact.id, false);
        yield* canvas.patch({
          projectId: PROJ_ID,
          artifactIdOrSlug: published.artifact.id,
          ops: [{ op: "update_fields", id: "node-1", set: { owner: "agent" } }],
          changeNote: "Add owner field",
        });

        // Reconnecting peer must observe BOTH "Survives Archive" and the agent's owner field.
        const peer2 = yield* makeMemorySocket();
        const fiber2 = yield* rooms
          .handleSocket(peer2.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben-2",
            canWrite: false,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2After = yield* peer2.nextFrameWhere((f) => f.type === "sync_step_2");
        const rejoinedDoc = createEmptyCanvasYDoc();
        if (sync2After.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(rejoinedDoc, sync2After.update, "sync");
        }
        const node1 = readCanvasFromYDoc(rejoinedDoc).elements["node-1"] as B3CanvasNodeElement;
        expect(node1.title).toBe("Survives Archive");
        expect(node1.fields?.owner).toBe("agent");

        yield* peer2.closeEof();
        yield* Fiber.join(fiber2);
        clientDoc.destroy();
        rejoinedDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "fails closed on corrupt persisted hub_canvas_rooms state without overwriting the row (P1-3)",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const db = yield* ProjectHubDb.ProjectHubDb;
        const rooms = yield* CanvasRoomService.CanvasRoomService;

        const corruptBytes = new Uint8Array([0xff, 0x01, 0x02, 0x03]);
        yield* db.sql`
          INSERT INTO hub_canvas_rooms (
            artifact_id, project_id, room_authority, relay_share_id, yjs_state, last_checkpoint_version, updated_at
          ) VALUES (
            ${published.artifact.id}, ${PROJ_ID}, 'local', ${null}, ${corruptBytes}, 1, '2026-12-29T00:00:00.000Z'
          )
        `;

        const peer = yield* makeMemorySocket();
        const joinResult = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.result);
        expect(joinResult._tag).toBe("Failure");
        if (joinResult._tag === "Failure") {
          expect(joinResult.failure._tag).toBe("ProjectHubStorageError");
        }

        // Row must remain intact rather than silently overwritten with the older snapshot.
        const rows = yield* db.sql<{ readonly yjs_state: Uint8Array | Buffer }>`
          SELECT yjs_state FROM hub_canvas_rooms WHERE artifact_id = ${published.artifact.id}
        `;
        expect(new Uint8Array(rows[0]!.yjs_state)).toEqual(corruptBytes);
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "reassembles and applies incoming client sync_step_2_chunk frames for >256 KiB updates (P1-4)",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const rooms = yield* CanvasRoomService.CanvasRoomService;

        const peer = yield* makeMemorySocket();
        const fiber = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        // Add 20 large nodes (~290 KiB total update) and send as bounded sync_step_2_chunk frames.
        const base = readCanvasFromYDoc(clientDoc);
        const nextElements: Record<string, B3CanvasNodeElement> = {
          ...(base.elements as Record<string, B3CanvasNodeElement>),
        };
        const nextOrder = [...base.zOrder];
        for (let i = 0; i < 20; i += 1) {
          const id = `chunk-node-${i}`;
          nextOrder.push(id);
          nextElements[id] = {
            id,
            type: "node",
            shape: "card",
            title: `Chunk Node ${i}`,
            body: `payload-${i}: `.padEnd(14_500, String(i % 10)),
            x: i * 280,
            y: 200,
            w: 240,
            h: 140,
          };
        }
        const bigDelta = applyCanvasDocumentDiffCapturingUpdate(
          clientDoc,
          { ...base, elements: nextElements, zOrder: nextOrder },
          "ben:chunked",
        )!;
        expect(bigDelta.byteLength).toBeGreaterThan(MAX_YJS_FRAME_BYTES);

        const rawChunks = encodeCanvasSyncPayloadFrames(bigDelta, {
          kind: "sync_step_2",
          transferId: 42,
        });
        expect(rawChunks.length).toBeGreaterThan(1);
        for (const raw of rawChunks) {
          yield* peer.sendRaw(raw);
        }
        yield* peer.sendFrame({ type: "ping" });
        yield* peer.nextFrameWhere((f) => f.type === "pong");

        yield* peer.closeEof();
        yield* Fiber.join(fiber);

        const after = yield* artifacts.read(PROJ_ID, published.artifact.id);
        expect(after.version.version).toBe(2);
        expect(Object.keys(JSON.parse(after.content).elements)).toHaveLength(21);
        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "keeps active room usable if archive persistence fails (P2-6) and coordinates kind transitions (P2-7)",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const db = yield* ProjectHubDb.ProjectHubDb;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const rooms = yield* CanvasRoomService.CanvasRoomService;

        const peer = yield* makeMemorySocket();
        const fiber = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }

        const base = readCanvasFromYDoc(clientDoc);
        const edited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              title: "Dirty Before Fail",
            },
          },
        };
        const delta = applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!;
        yield* peer.sendFrame({ type: "update", update: delta });
        yield* peer.sendFrame({ type: "ping" });
        yield* peer.nextFrameWhere((f) => f.type === "pong");

        // P2-6: Force hub_canvas_rooms UPDATE to fail during archive -> room stays active & joinable.
        yield* db.sql`
          CREATE TRIGGER fail_canvas_room_update
          BEFORE UPDATE ON hub_canvas_rooms
          BEGIN
            SELECT RAISE(ABORT, 'simulated disk failure');
          END
        `;
        const archiveFail = yield* artifacts
          .archive(PROJ_ID, published.artifact.id, true)
          .pipe(Effect.result);
        expect(archiveFail._tag).toBe("Failure");

        const infoAfterFail = yield* rooms.getRoomInfo(published.artifact.id);
        expect(infoAfterFail?.state).toBe("active");
        const joinCheck = yield* rooms
          .authorizeJoin({ projectId: PROJ_ID, artifactId: published.artifact.id })
          .pipe(Effect.result);
        expect(joinCheck._tag).toBe("Success");
        yield* db.sql`DROP TRIGGER fail_canvas_room_update`;

        // P2-7: Publishing markdown over a dirty canvas slug with expectedVersion: 1 flushes v2 and conflicts.
        const staleKindChange = yield* artifacts
          .publish({
            projectId: PROJ_ID,
            slug: published.artifact.slug,
            title: "Converted to Markdown",
            kind: "markdown",
            content: "# Replaced",
            changeNote: "Convert to markdown",
            expectedVersion: 1,
          })
          .pipe(Effect.result);
        expect(staleKindChange._tag).toBe("Failure");
        if (staleKindChange._tag === "Failure") {
          expect(staleKindChange.failure._tag).toBe("ProjectHubConflictError");
        }
        // Dirty edits were flushed cleanly to v2 before the conflict check.
        const flushedV2 = yield* artifacts.read(PROJ_ID, published.artifact.id);
        expect(flushedV2.version.version).toBe(2);
        expect(JSON.parse(flushedV2.content).elements["node-1"].title).toBe("Dirty Before Fail");

        // Publishing markdown with current expectedVersion: 2 succeeds and closes the active canvas room cleanly.
        const converted = yield* artifacts.publish({
          projectId: PROJ_ID,
          slug: published.artifact.slug,
          title: "Converted to Markdown",
          kind: "markdown",
          content: "# Replaced",
          changeNote: "Convert to markdown",
          expectedVersion: 2,
        });
        expect(converted.artifact.kind).toBe("markdown");
        const closedFrame = yield* peer.nextFrameWhere((f) => f.type === "room_closed");
        expect(closedFrame.type).toBe("room_closed");
        if (closedFrame.type === "room_closed") {
          expect(closedFrame.payload.reason).toBe("artifact_kind_changed");
        }
        expect(yield* rooms.getRoomInfo(published.artifact.id)).toBeNull();
        const remainingRoomRows = yield* db.sql`
          SELECT artifact_id FROM hub_canvas_rooms WHERE artifact_id = ${published.artifact.id}
        `;
        expect(remainingRoomRows).toHaveLength(0);

        yield* peer.closeEof();
        yield* Fiber.join(fiber);
        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );

  it.effect(
    "refuses replacing an archived dirty canvas until unarchived and propagates missing merge base on publish (R3)",
    () =>
      Effect.gen(function* () {
        const published = yield* seedCanvasArtifact();
        const db = yield* ProjectHubDb.ProjectHubDb;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const rooms = yield* CanvasRoomService.CanvasRoomService;

        const peer = yield* makeMemorySocket();
        const fiber = yield* rooms
          .handleSocket(peer.socket, {
            projectId: PROJ_ID,
            artifactId: published.artifact.id,
            label: "Ben",
            canWrite: true,
          })
          .pipe(Effect.scoped, Effect.forkScoped);

        const sync2 = yield* peer.nextFrameWhere((f) => f.type === "sync_step_2");
        const clientDoc = createEmptyCanvasYDoc();
        if (sync2.type === "sync_step_2") {
          applyVerifiedCanvasYjsUpdate(clientDoc, sync2.update, "init");
        }
        const base = readCanvasFromYDoc(clientDoc);
        const edited: B3CanvasDocumentV1 = {
          ...base,
          elements: {
            ...base.elements,
            "node-1": {
              ...(base.elements["node-1"] as B3CanvasNodeElement),
              title: "Survives Archive",
            },
          },
        };
        yield* peer.sendFrame({
          type: "update",
          update: applyCanvasDocumentDiffCapturingUpdate(clientDoc, edited, "ben")!,
        });
        yield* peer.sendFrame({ type: "ping" });
        yield* peer.nextFrameWhere((f) => f.type === "pong");

        // Archive while dirty (persists yjs_state, evicts active room).
        yield* artifacts.archive(PROJ_ID, published.artifact.id, true);
        yield* peer.nextFrameWhere((f) => f.type === "room_closed");
        yield* peer.closeEof();
        yield* Fiber.join(fiber);

        // Replacing an archived dirty canvas must fail closed without deleting hub_canvas_rooms.
        const archivedReplace = yield* artifacts
          .publish({
            projectId: PROJ_ID,
            slug: published.artifact.slug,
            title: "Markdown Override",
            kind: "markdown",
            content: "# Overwritten",
            expectedVersion: 1,
          })
          .pipe(Effect.result);
        expect(archivedReplace._tag).toBe("Failure");
        if (archivedReplace._tag === "Failure") {
          expect(archivedReplace.failure._tag).toBe("ProjectHubConflictError");
        }
        const roomRows = yield* db.sql`
          SELECT artifact_id FROM hub_canvas_rooms WHERE artifact_id = ${published.artifact.id}
        `;
        expect(roomRows).toHaveLength(1);

        // Unarchive, advance to v2 outside room sync, and remove v1 merge base -> publish must fail closed.
        yield* artifacts.archive(PROJ_ID, published.artifact.id, false);
        const initialV2 = makeInitialCanvas();
        const v2Doc: B3CanvasDocumentV1 = {
          ...initialV2,
          elements: {
            ...initialV2.elements,
            "node-1": {
              ...(initialV2.elements["node-1"] as B3CanvasNodeElement),
              body: "v2 body",
            },
          },
        };
        yield* artifacts.publish({
          projectId: PROJ_ID,
          slug: published.artifact.slug,
          title: "Canvas v2",
          kind: "canvas",
          content: JSON.stringify(v2Doc),
          expectedVersion: 1,
          canvasPublishMeta: { skipRoomSync: true },
        });
        yield* db.sql`
          DELETE FROM hub_artifact_versions
          WHERE artifact_id = ${published.artifact.id} AND version = 1
        `;
        const missingBasePublish = yield* artifacts
          .publish({
            projectId: PROJ_ID,
            slug: published.artifact.slug,
            title: "Markdown After Missing Base",
            kind: "markdown",
            content: "# Should Fail",
            expectedVersion: 2,
          })
          .pipe(Effect.result);
        expect(missingBasePublish._tag).toBe("Failure");
        if (missingBasePublish._tag === "Failure") {
          expect(missingBasePublish.failure._tag).toBe("ProjectHubStorageError");
        }
        expect((yield* artifacts.read(PROJ_ID, published.artifact.id)).artifact.kind).toBe(
          "canvas",
        );

        clientDoc.destroy();
      }).pipe(Effect.scoped, Effect.provide(makeCanvasRoomTestLayer())),
  );
});
