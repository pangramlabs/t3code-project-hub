import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { CanvasRelaySocketRole } from "@t3tools/contracts/projectHubCanvasLive";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

import * as CanvasRoomStore from "./CanvasRoomStore.ts";
import * as SharedArtifactObjects from "./SharedArtifactObjects.ts";

export const CANVAS_ROOM_DO_PEER_HEADER = "x-t3-canvas-do-peer";
export const CANVAS_ROOM_DO_SUBPROTOCOL_HEADER = "x-t3-canvas-do-subprotocol";

export const CanvasRoomDoConnectHeaderPayload = Schema.Struct({
  shareId: Schema.String,
  peerId: Schema.String,
  role: CanvasRelaySocketRole,
  actorId: Schema.String,
  actorLabel: Schema.String,
  email: Schema.NullOr(Schema.String),
  verifiedEmails: Schema.Array(Schema.String),
  verifiedDomains: Schema.Array(Schema.String),
  grantEpoch: Schema.Int,
  jti: Schema.String,
  expMs: Schema.Number,
  shareTokenHash: Schema.optional(Schema.String),
});
export type CanvasRoomDoConnectHeaderPayload = typeof CanvasRoomDoConnectHeaderPayload.Type;

const encodeRawConnectJson = Schema.encodeSync(
  Schema.fromJsonString(CanvasRoomDoConnectHeaderPayload),
);
const decodeRawConnectJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(CanvasRoomDoConnectHeaderPayload),
);

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

// Encode as ASCII base64url so Unicode display names (e.g. "李") stay Fetch ByteString-safe.
export function encodeCanvasRoomDoConnectHeader(payload: CanvasRoomDoConnectHeaderPayload): string {
  return Base64Url.encode(utf8Encoder.encode(encodeRawConnectJson(payload)));
}

export function decodeCanvasRoomDoConnectHeader(
  headerValue: string,
): Option.Option<CanvasRoomDoConnectHeaderPayload> {
  const decodedBytes = Base64Url.decode(headerValue);
  if (Result.isFailure(decodedBytes)) {
    return Option.none();
  }
  try {
    return decodeRawConnectJson(utf8Decoder.decode(decodedBytes.success));
  } catch {
    return Option.none();
  }
}

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export interface CanvasRoomSeedRpcResult {
  readonly ok: boolean;
  readonly errorCode?: "validation" | "proof_replay" | undefined;
  readonly shareId: string;
  readonly revision: number;
  readonly grantEpoch: number;
  readonly yjsStateBase64: string;
  readonly errorMessage?: string | undefined;
}

export interface CanvasRoomPullStateRpcResult {
  readonly ok: boolean;
  readonly errorCode?: "proof_replay" | undefined;
  readonly errorMessage?: string | undefined;
  readonly shareId: string;
  readonly initialized: boolean;
  readonly revision: number;
  readonly grantEpoch: number;
  readonly yjsStateBase64: string | null;
  readonly canonicalDocumentJson: string | null;
  readonly hasExternalEdits: boolean;
  readonly terminatedReason: string | null;
}

export class CanvasRoomObject extends Cloudflare.DurableObject<
  CanvasRoomObject,
  {
    readonly getGrantEpoch: () => Call<number | null>;
    readonly getState: (
      options?: CanvasRoomStore.CanvasRoomGetStateOptions,
    ) => Call<CanvasRoomPullStateRpcResult>;
    readonly seedOrSync: (input: {
      readonly shareId: string;
      readonly ownerUserId: string;
      readonly environmentId: string;
      readonly yjsStateBase64: string;
      readonly baseVersion: number;
      readonly proof?: CanvasRoomStore.CanvasRoomBridgeProofReplayCheck | undefined;
    }) => Call<CanvasRoomSeedRpcResult>;
    readonly enforceAccessUpdate: (
      policy: CanvasRoomStore.CanvasRoomAccessPolicy,
    ) => Call<CanvasRoomStore.CanvasRoomEnforceResult>;
    readonly evictActor: (actorId: string, reason: string) => Call<number>;
    readonly terminate: (reason: string) => Call<void>;
    readonly fetch: Cloudflare.DurableObjectShape["fetch"];
    readonly alarm: Cloudflare.DurableObjectShape["alarm"];
    readonly webSocketMessage: Cloudflare.DurableObjectShape["webSocketMessage"];
    readonly webSocketClose: Cloudflare.DurableObjectShape["webSocketClose"];
    readonly webSocketError: Cloudflare.DurableObjectShape["webSocketError"];
  }
>()("CanvasRoomObject") {}

function wrapCloudflareWebSocket(
  socket: Cloudflare.WebSocket,
): CanvasRoomStore.CanvasRoomWebSocket {
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    serializeAttachment: (attachment) => socket.serializeAttachment(attachment),
    deserializeAttachment: () =>
      socket.deserializeAttachment<CanvasRoomStore.CanvasRoomSocketAttachment>(),
  };
}

export const layer = CanvasRoomObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const sharedArtifactsBucketResource = yield* SharedArtifactObjects.SharedArtifactsBucket;
    const sharedArtifactsBucket = yield* Cloudflare.R2.ReadWriteBucket(
      sharedArtifactsBucketResource,
    );

    return Effect.gen(function* () {
      const runtimeContext = yield* Alchemy.RuntimeContext;
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const roomId = state.raw.id.name ?? state.raw.id.toString();

      const r2Objects: SharedArtifactObjects.SharedArtifactObjects["Service"] = {
        put: (key, bytes, options) =>
          sharedArtifactsBucket
            .put(key, bytes, {
              contentLength: bytes.byteLength,
              ...(options?.contentType
                ? { httpMetadata: { contentType: options.contentType } }
                : {}),
            })
            .pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new SharedArtifactObjects.SharedArtifactObjectError({
                    operation: "put",
                    key,
                    cause,
                  }),
              ),
            ),
        get: (key) =>
          sharedArtifactsBucket.get(key).pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.flatMap((obj) =>
              obj === null
                ? Effect.succeed(null)
                : obj.bytes().pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
            ),
            Effect.mapError(
              (cause) =>
                new SharedArtifactObjects.SharedArtifactObjectError({
                  operation: "get",
                  key,
                  cause,
                }),
            ),
          ),
        delete: (keys) =>
          keys.length === 0
            ? Effect.void
            : sharedArtifactsBucket.delete([...keys]).pipe(
                Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
                Effect.mapError(
                  (cause) =>
                    new SharedArtifactObjects.SharedArtifactObjectError({
                      operation: "delete",
                      key: keys[0] ?? "",
                      cause,
                    }),
                ),
              ),
        deletePrefix: () => Effect.void,
      };

      const socketWrappers = new WeakMap<
        Cloudflare.RawWebSocket,
        CanvasRoomStore.CanvasRoomWebSocket
      >();
      const getWrapper = (ws: Cloudflare.WebSocket): CanvasRoomStore.CanvasRoomWebSocket => {
        let wrapped = socketWrappers.get(ws.ws);
        if (wrapped === undefined) {
          wrapped = wrapCloudflareWebSocket(ws);
          socketWrappers.set(ws.ws, wrapped);
        }
        return wrapped;
      };

      const hostAdapter: CanvasRoomStore.CanvasRoomHostAdapter = {
        getWebSockets: () =>
          state.getWebSockets().pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.map((list) => list.map(getWrapper)),
          ),
        scheduleAlarm: Effect.fnUntraced(
          function* (atMs: number) {
            const current = yield* state.storage.getAlarm();
            if (current === null || current > atMs) {
              yield* state.storage.setAlarm(atMs);
            }
          },
          Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        ),
        deleteAlarm: () =>
          state.storage
            .deleteAlarm()
            .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
      };

      const engine = yield* CanvasRoomStore.makeCanvasRoomEngine({
        host: hostAdapter,
        objects: r2Objects,
      }).pipe(Effect.provide(layerSql));

      const withRoomSpan =
        (name: string) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.withSpan(name, { root: true, attributes: { "relay.canvas_room.id": roomId } }),
          );

      return {
        getGrantEpoch: Effect.fnUntraced(function* () {
          return yield* engine.getGrantEpoch();
        }, withRoomSpan("relay.canvas_room.get_grant_epoch")),
        getState: Effect.fnUntraced(function* (
          options?: CanvasRoomStore.CanvasRoomGetStateOptions,
        ) {
          const outcome = yield* engine.getState(options).pipe(Effect.result);
          if (outcome._tag === "Failure") {
            return {
              ok: false,
              errorCode: "proof_replay",
              errorMessage: outcome.failure.message,
              shareId: "",
              initialized: false,
              revision: 0,
              grantEpoch: 1,
              yjsStateBase64: null,
              canonicalDocumentJson: null,
              hasExternalEdits: false,
              terminatedReason: null,
            } satisfies CanvasRoomPullStateRpcResult;
          }
          const result = outcome.success;
          return {
            ok: true,
            shareId: result.shareId,
            initialized: result.initialized,
            revision: result.revision,
            grantEpoch: result.grantEpoch,
            yjsStateBase64: result.yjsState ? Base64.encode(result.yjsState) : null,
            canonicalDocumentJson: result.canonicalDocumentJson,
            hasExternalEdits: result.hasExternalEdits,
            terminatedReason: result.terminatedReason,
          } satisfies CanvasRoomPullStateRpcResult;
        }, withRoomSpan("relay.canvas_room.get_state")),
        seedOrSync: Effect.fnUntraced(function* (input) {
          const decoded = Base64.decode(input.yjsStateBase64);
          if (Result.isFailure(decoded)) {
            return {
              ok: false,
              errorCode: "validation",
              shareId: input.shareId,
              revision: 0,
              grantEpoch: 1,
              yjsStateBase64: "",
              errorMessage: "Invalid base64 yjsState payload.",
            } satisfies CanvasRoomSeedRpcResult;
          }
          const outcome = yield* engine
            .seedOrSync({
              shareId: input.shareId,
              ownerUserId: input.ownerUserId,
              environmentId: input.environmentId,
              yjsState: decoded.success,
              baseVersion: input.baseVersion,
              proof: input.proof,
            })
            .pipe(Effect.result);
          if (outcome._tag === "Failure") {
            return {
              ok: false,
              errorCode:
                outcome.failure._tag === "CanvasRoomProofReplayError"
                  ? "proof_replay"
                  : "validation",
              shareId: input.shareId,
              revision: 0,
              grantEpoch: 1,
              yjsStateBase64: "",
              errorMessage: outcome.failure.message,
            } satisfies CanvasRoomSeedRpcResult;
          }
          return {
            ok: true,
            shareId: outcome.success.shareId,
            revision: outcome.success.revision,
            grantEpoch: outcome.success.grantEpoch,
            yjsStateBase64: Base64.encode(outcome.success.yjsState),
          } satisfies CanvasRoomSeedRpcResult;
        }, withRoomSpan("relay.canvas_room.seed_or_sync")),
        enforceAccessUpdate: Effect.fnUntraced(function* (
          policy: CanvasRoomStore.CanvasRoomAccessPolicy,
        ) {
          return yield* engine.enforceAccessUpdate(policy);
        }, withRoomSpan("relay.canvas_room.enforce_access")),
        evictActor: Effect.fnUntraced(function* (actorId: string, reason: string) {
          return yield* engine.evictActor(actorId, reason);
        }, withRoomSpan("relay.canvas_room.evict_actor")),
        terminate: Effect.fnUntraced(function* (reason: string) {
          yield* engine.terminate(reason);
        }, withRoomSpan("relay.canvas_room.terminate")),
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const upgrade = request.headers.upgrade?.toLowerCase();
          if (upgrade !== "websocket") {
            return HttpServerResponse.empty({ status: 426 });
          }
          const rawPeerHeader = request.headers[CANVAS_ROOM_DO_PEER_HEADER];
          if (!rawPeerHeader) {
            return HttpServerResponse.empty({ status: 401 });
          }
          const parsedOpt = decodeCanvasRoomDoConnectHeader(rawPeerHeader);
          if (parsedOpt._tag === "None") {
            return HttpServerResponse.empty({ status: 400 });
          }
          const peer = parsedOpt.value;
          const selectedSubprotocol = request.headers[CANVAS_ROOM_DO_SUBPROTOCOL_HEADER];

          // Validate room state, epoch, single-use JTI, and peer caps BEFORE allocating a WebSocketPair.
          const validated = yield* engine.validateConnect(peer);
          if (!validated.ok) {
            return HttpServerResponse.jsonUnsafe(
              { error: validated.reason },
              { status: validated.status },
            );
          }

          const tags = [`role:${peer.role}`, `actor:${peer.actorId.slice(0, 200)}`];
          const WebSocketPairCtor = WebSocketPair as unknown as {
            new (): { readonly 0: cf.WebSocket; readonly 1: cf.WebSocket };
          };
          const pair = new WebSocketPairCtor();
          const clientSocket = pair[0];
          const serverSocket = Cloudflare.fromWebSocket(pair[1]);
          yield* state.acceptWebSocket(serverSocket, tags);
          yield* engine.acceptConnectedSocket(getWrapper(serverSocket), validated.attachment);

          const rawResponse = new Response(null, {
            status: 101,
            webSocket: clientSocket as unknown as WebSocket,
            ...(selectedSubprotocol
              ? { headers: { "sec-websocket-protocol": selectedSubprotocol } }
              : {}),
          });
          return HttpServerResponse.setBody(
            HttpServerResponse.empty({ status: 101 }),
            HttpBody.raw(rawResponse),
          );
        }).pipe(withRoomSpan("relay.canvas_room.fetch")),
        alarm: () => engine.handleAlarm().pipe(withRoomSpan("relay.canvas_room.alarm")),
        webSocketMessage: (socket, message) =>
          engine
            .handleWebSocketMessage(getWrapper(socket), message)
            .pipe(withRoomSpan("relay.canvas_room.ws_message")),
        webSocketClose: (socket) =>
          engine
            .handleWebSocketClose(getWrapper(socket))
            .pipe(withRoomSpan("relay.canvas_room.ws_close")),
        webSocketError: (socket) =>
          engine
            .handleWebSocketError(getWrapper(socket))
            .pipe(withRoomSpan("relay.canvas_room.ws_error")),
      };
    });
  }),
);
