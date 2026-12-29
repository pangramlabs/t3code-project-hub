import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { B3CanvasDocumentV1, B3CanvasNodeElement } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_WS_PATH,
  MAX_YJS_FRAME_BYTES,
} from "@t3tools/contracts/projectHubCanvasLive";
import {
  applyCanvasDocumentDiffCapturingUpdate,
  applyVerifiedCanvasYjsUpdate,
  createEmptyCanvasYDoc,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  readCanvasFromYDoc,
  type CanvasRoomFrame,
} from "@t3tools/shared/canvasYjs";
import type * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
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
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            makeCanvasRoomTestLayer(),
            NodeHttpServer.layerTest,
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
});
