import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  CANVAS_BRIDGE_PROOF_HEADER,
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_WS_SUBPROTOCOL,
  MAX_YJS_DOC_BYTES,
  MAX_YJS_FRAME_BYTES,
  type CanvasPresenceActor,
} from "@t3tools/contracts/projectHubCanvasLive";
import {
  CanvasChunkReassembler,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
} from "@t3tools/shared/canvasYjs";
import { normalizeRelayIssuer, RELAY_CANVAS_BRIDGE_PROOF_TYP } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection, RELAY_ISSUER_SECRET } from "../cloud/config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import { loadUndici } from "../outboundHttp.ts";
import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";
import * as CanvasRoomService from "./CanvasRoomService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubValidationError } from "./ProjectHubErrors.ts";
import { makeUuidGenerator, nowIso } from "./projectHubUtils.ts";

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PROOF_TTL_SECONDS = 60;
const DEFAULT_BRIDGE_IDLE_CHECKPOINT_MS = 30_000;
export const BRIDGE_EVENT_QUEUE_CAPACITY = 256;
// Client-valid RFC 6455 close code (Undici rejects server-only codes like 1011 in client close()).
export const BRIDGE_QUEUE_OVERFLOW_CLOSE_CODE = 4000;
const AGENT_PRESENCE_COLOR = "#8b5cf6";

export type CanvasBridgeConnectionState =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Connecting"; readonly attempt: number }
  | { readonly _tag: "Syncing"; readonly attempt: number; readonly connectedAtMs: number }
  | { readonly _tag: "Live"; readonly connectedAtMs: number; readonly lastSyncedAtMs: number }
  | {
      readonly _tag: "Backoff";
      readonly attempt: number;
      readonly nextRetryAtMs: number;
      readonly lastError: string;
    }
  | { readonly _tag: "Stopped"; readonly reason: string };

export type CanvasBridgeSocketEvent =
  | { readonly _tag: "message"; readonly data: Uint8Array }
  | { readonly _tag: "close"; readonly code: number; readonly reason: string }
  | { readonly _tag: "error"; readonly message: string };

export interface CanvasBridgeSocketHandle {
  readonly send: (data: Uint8Array) => Effect.Effect<void>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly events: Queue.Dequeue<CanvasBridgeSocketEvent>;
  readonly terminalEvent?: Deferred.Deferred<CanvasBridgeSocketEvent> | undefined;
}

export function offerBridgeSocketEvent(input: {
  readonly events: Queue.Queue<CanvasBridgeSocketEvent>;
  readonly terminalEvent: Deferred.Deferred<CanvasBridgeSocketEvent>;
  readonly event: CanvasBridgeSocketEvent;
  readonly closeSocket: (code: number, reason: string) => void;
}): boolean {
  const offered = Queue.offerUnsafe(input.events, input.event);
  if (!offered) {
    const terminal: CanvasBridgeSocketEvent =
      input.event._tag === "message"
        ? {
            _tag: "close",
            code: BRIDGE_QUEUE_OVERFLOW_CLOSE_CODE,
            reason: "Bridge queue overflow",
          }
        : input.event;
    // Guarantee the consumer loop exits to reconnect even when the bounded queue is full.
    Deferred.doneUnsafe(input.terminalEvent, Exit.succeed(terminal));
    try {
      input.closeSocket(BRIDGE_QUEUE_OVERFLOW_CLOSE_CODE, "Bridge queue overflow");
    } catch {
      // ignore already-closed socket
    }
    return false;
  }
  return true;
}

export class CanvasRelayTransportError extends Schema.TaggedError<CanvasRelayTransportError>()(
  "CanvasRelayTransportError",
  {
    operation: Schema.Literals(["seed", "pull_state", "ws_connect", "sign_proof"]),
    status: Schema.optional(Schema.Number),
    message: Schema.String,
  },
) {}

export interface CanvasRelayTransportService {
  readonly seedCanvasRoom: (input: {
    readonly environmentId: EnvironmentId;
    readonly shareId: string;
    readonly yjsState: Uint8Array;
    readonly baseVersion: number;
  }) => Effect.Effect<
    {
      readonly shareId: string;
      readonly revision: number;
      readonly grantEpoch: number;
      readonly yjsState: Uint8Array;
    },
    CanvasRelayTransportError
  >;
  readonly pullCanvasRoomState: (input: {
    readonly environmentId: EnvironmentId;
    readonly shareId: string;
    readonly freeze?: boolean | undefined;
  }) => Effect.Effect<
    {
      readonly shareId: string;
      readonly initialized: boolean;
      readonly revision: number;
      readonly grantEpoch: number;
      readonly yjsState: Uint8Array | null;
      readonly canonicalDocumentJson: string | null;
      readonly hasExternalEdits: boolean;
    },
    CanvasRelayTransportError
  >;
  readonly connectBridgeSocket: (input: {
    readonly environmentId: EnvironmentId;
    readonly shareId: string;
  }) => Effect.Effect<CanvasBridgeSocketHandle, CanvasRelayTransportError, Scope.Scope>;
}

export class CanvasRelayTransport extends Context.Service<
  CanvasRelayTransport,
  CanvasRelayTransportService
>()("t3/projectHub/CanvasRelayBridge/CanvasRelayTransport") {}

export interface CanvasRelayBridgeOptions {
  readonly reconnectBaseMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly idleCheckpointMs?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
  readonly maxDocBytes?: number | undefined;
}

export class CanvasRelayBridge extends Context.Service<
  CanvasRelayBridge,
  {
    readonly start: () => Effect.Effect<void>;
    readonly seedRelayRoom: (input: {
      readonly environmentId: EnvironmentId;
      readonly shareId: string;
      readonly yjsState: Uint8Array;
      readonly baseVersion: number;
    }) => Effect.Effect<
      {
        readonly shareId: string;
        readonly revision: number;
        readonly grantEpoch: number;
        readonly yjsState: Uint8Array;
      },
      ProjectHubValidationError
    >;
    readonly stopBridge: (artifactId: string, reason: string) => Effect.Effect<void>;
    readonly pullFinalRelayState: (input: {
      readonly environmentId: EnvironmentId;
      readonly shareId: string;
      readonly freeze?: boolean | undefined;
    }) => Effect.Effect<Uint8Array | null, ProjectHubValidationError>;
    readonly ensureBridgeConnected: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<void>;
    readonly getBridgeState: (artifactId: string) => Effect.Effect<CanvasBridgeConnectionState>;
  }
>()("t3/projectHub/CanvasRelayBridge") {}

function extractHttpStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { readonly status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const tag = String((error as { readonly _tag?: unknown })._tag);
    if (tag === "RelayShareNotFoundError") return 404;
    if (tag === "RelayShareForbiddenError") return 403;
    if (tag === "RelayShareValidationError") return 400;
    if (tag === "RelayShareUnavailableError") return 503;
    if (tag === "RelayRateLimitedError") return 429;
  }
  return undefined;
}

export const layerDefaultCanvasRelayTransport = Layer.effect(
  CanvasRelayTransport,
  Effect.gen(function* () {
    const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const signingKeyOpt = yield* Effect.serviceOption(EnvironmentKeys.EnvironmentSigningKey);
    const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
    const digest = yield* Digest.Digest;
    const nextUuid = yield* makeUuidGenerator;

    const provideHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      Option.isSome(httpClientOpt)
        ? Effect.provideService(effect, HttpClient.HttpClient, httpClientOpt.value)
        : Effect.provide(effect, FetchHttpClient.layer);

    const loadConnectionAndIssuer = Effect.fn("CanvasRelayTransport.loadConnection")(function* (
      operation: CanvasRelayTransportError["operation"],
    ) {
      if (Option.isNone(secretStoreOpt)) {
        return yield* new CanvasRelayTransportError({
          operation,
          status: 400,
          message: "B3 Connect secret store is unavailable.",
        });
      }
      const connection = yield* readRelayConnection.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secretStoreOpt.value),
      );
      if (connection === null) {
        return yield* new CanvasRelayTransportError({
          operation,
          status: 400,
          message: "B3 Connect must be linked for live shared canvas rooms.",
        });
      }
      const issuerBytesOpt = yield* secretStoreOpt.value
        .get(RELAY_ISSUER_SECRET)
        .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      const relayIssuer = Option.isSome(issuerBytesOpt)
        ? normalizeRelayIssuer(new TextDecoder().decode(issuerBytesOpt.value))
        : normalizeRelayIssuer(connection.url);
      return { connection, relayIssuer };
    });

    const signBridgeProof = Effect.fn("CanvasRelayTransport.signBridgeProof")(function* (input: {
      readonly environmentId: EnvironmentId;
      readonly shareId: string;
      readonly action: "ws_connect" | "seed" | "pull_state";
      readonly relayIssuer: string;
      readonly payloadSha256?: string | undefined;
      readonly baseVersion?: number | undefined;
      readonly freeze?: boolean | undefined;
    }) {
      if (Option.isNone(signingKeyOpt)) {
        return yield* new CanvasRelayTransportError({
          operation: "sign_proof",
          status: 500,
          message: "Environment Ed25519 signing key is unavailable.",
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const iat = Math.floor(nowMs / 1_000);
      const exp = iat + DEFAULT_PROOF_TTL_SECONDS;
      const jti = yield* nextUuid();
      return yield* signingKeyOpt.value
        .sign({
          typ: RELAY_CANVAS_BRIDGE_PROOF_TYP,
          payload: {
            iss: `t3-env:${input.environmentId}`,
            aud: input.relayIssuer,
            sub: input.environmentId,
            jti,
            iat,
            exp,
            environmentId: input.environmentId,
            shareId: input.shareId,
            action: input.action,
            ...(input.payloadSha256 !== undefined ? { payloadSha256: input.payloadSha256 } : {}),
            ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
            ...(input.freeze !== undefined ? { freeze: input.freeze } : {}),
          },
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new CanvasRelayTransportError({
                operation: "sign_proof",
                message: error.message,
              }),
          ),
        );
    });

    return CanvasRelayTransport.of({
      seedCanvasRoom: Effect.fn("CanvasRelayTransport.seedCanvasRoom")(function* (input) {
        const { connection, relayIssuer } = yield* loadConnectionAndIssuer("seed");
        const digestBytes = yield* digest.digest(Digest.sha256, input.yjsState);
        const payloadSha256 = Array.from(digestBytes, (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        const proof = yield* signBridgeProof({
          environmentId: input.environmentId,
          shareId: input.shareId,
          action: "seed",
          relayIssuer,
          payloadSha256,
          baseVersion: input.baseVersion,
        });
        const client = yield* makeRelayEnvironmentClient(connection).pipe(provideHttp);
        const response = yield* client.server
          .seedArtifactShareCanvasRoom({
            params: { environmentId: input.environmentId, shareId: input.shareId },
            payload: {
              proof,
              yjsStateBase64: Base64.encode(input.yjsState),
              baseVersion: input.baseVersion,
            },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new CanvasRelayTransportError({
                  operation: "seed",
                  status: extractHttpStatus(error),
                  message: error instanceof Error ? error.message : String(error),
                }),
            ),
          );
        const decoded = Base64.decode(response.yjsStateBase64);
        if (Result.isFailure(decoded)) {
          return yield* new CanvasRelayTransportError({
            operation: "seed",
            message: "Relay returned invalid base64 canvas state.",
          });
        }
        return {
          shareId: response.shareId,
          revision: response.revision,
          grantEpoch: response.grantEpoch,
          yjsState: decoded.success,
        };
      }),
      pullCanvasRoomState: Effect.fn("CanvasRelayTransport.pullCanvasRoomState")(function* (input) {
        const { connection, relayIssuer } = yield* loadConnectionAndIssuer("pull_state");
        const freeze = input.freeze === true;
        const proof = yield* signBridgeProof({
          environmentId: input.environmentId,
          shareId: input.shareId,
          action: "pull_state",
          relayIssuer,
          freeze,
        });
        const client = yield* makeRelayEnvironmentClient(connection).pipe(provideHttp);
        const response = yield* client.server
          .pullArtifactShareCanvasRoomState({
            params: { environmentId: input.environmentId, shareId: input.shareId },
            payload: { proof, ...(freeze ? { freeze: true } : {}) },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new CanvasRelayTransportError({
                  operation: "pull_state",
                  status: extractHttpStatus(error),
                  message: error instanceof Error ? error.message : String(error),
                }),
            ),
          );
        let yjsState: Uint8Array | null = null;
        if (response.yjsStateBase64 !== null) {
          const decoded = Base64.decode(response.yjsStateBase64);
          if (Result.isFailure(decoded)) {
            return yield* new CanvasRelayTransportError({
              operation: "pull_state",
              message: "Relay returned invalid base64 canvas state.",
            });
          }
          yjsState = decoded.success;
        }
        return {
          shareId: response.shareId,
          initialized: response.initialized,
          revision: response.revision,
          grantEpoch: response.grantEpoch,
          yjsState,
          canonicalDocumentJson: response.canonicalDocumentJson,
          hasExternalEdits: response.hasExternalEdits,
        };
      }),
      connectBridgeSocket: Effect.fn("CanvasRelayTransport.connectBridgeSocket")(function* (input) {
        const { connection, relayIssuer } = yield* loadConnectionAndIssuer("ws_connect");
        const proof = yield* signBridgeProof({
          environmentId: input.environmentId,
          shareId: input.shareId,
          action: "ws_connect",
          relayIssuer,
        });
        const wsOrigin = connection.url.replace(/\/+$/u, "").replace(/^http/i, "ws");
        const wsUrl = `${wsOrigin}/v1/environments/${encodeURIComponent(input.environmentId)}/shares/${encodeURIComponent(input.shareId)}/canvas-room/ws`;

        const events = yield* Queue.bounded<CanvasBridgeSocketEvent>(BRIDGE_EVENT_QUEUE_CAPACITY);
        const terminalEvent = yield* Deferred.make<CanvasBridgeSocketEvent>();
        const opened = yield* Deferred.make<void, CanvasRelayTransportError>();
        const { WebSocket: UndiciWebSocket } = loadUndici();

        const rawSocket = new UndiciWebSocket(wsUrl, {
          protocols: [CANVAS_ROOM_WS_SUBPROTOCOL],
          headers: {
            authorization: `Bearer ${connection.environmentCredential}`,
            [CANVAS_BRIDGE_PROOF_HEADER]: proof,
          },
        });
        rawSocket.binaryType = "arraybuffer";

        const offerOrBackpressureClose = (event: CanvasBridgeSocketEvent) => {
          offerBridgeSocketEvent({
            events,
            terminalEvent,
            event,
            closeSocket: (code, reason) => {
              rawSocket.close(code, reason);
            },
          });
        };

        rawSocket.onopen = () => {
          Deferred.doneUnsafe(opened, Exit.succeed(undefined));
        };
        rawSocket.onmessage = (event: { readonly data: unknown }) => {
          if (event.data instanceof ArrayBuffer) {
            offerOrBackpressureClose({ _tag: "message", data: new Uint8Array(event.data) });
          } else if (ArrayBuffer.isView(event.data)) {
            offerOrBackpressureClose({
              _tag: "message",
              data: new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength),
            });
          }
        };
        rawSocket.onerror = () => {
          const err = new CanvasRelayTransportError({
            operation: "ws_connect",
            message: "Relay canvas bridge WebSocket connection failed.",
          });
          Deferred.doneUnsafe(opened, Exit.fail(err));
          offerOrBackpressureClose({ _tag: "error", message: err.message });
        };
        rawSocket.onclose = (event: { readonly code?: number; readonly reason?: string }) => {
          const code = typeof event.code === "number" ? event.code : 1006;
          const reason = typeof event.reason === "string" ? event.reason : "";
          Deferred.doneUnsafe(
            opened,
            Exit.fail(
              new CanvasRelayTransportError({
                operation: "ws_connect",
                message: `Relay canvas bridge WebSocket closed before open (${code}).`,
              }),
            ),
          );
          offerOrBackpressureClose({ _tag: "close", code, reason });
        };

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              rawSocket.close(CANVAS_ROOM_CLOSE_CODES.NORMAL, "Bridge stopped");
            } catch {
              // ignore already-closed socket
            }
          }),
        );

        yield* Deferred.await(opened);

        return {
          send: (data) =>
            Effect.sync(() => {
              rawSocket.send(data);
            }),
          close: (code = CANVAS_ROOM_CLOSE_CODES.NORMAL, reason = "") =>
            Effect.sync(() => {
              rawSocket.close(code, reason);
            }),
          events,
          terminalEvent,
        } satisfies CanvasBridgeSocketHandle;
      }),
    });
  }),
);

interface ActiveBridgeEntry {
  readonly projectId: ProjectId;
  readonly artifactId: string;
  readonly shareId: string;
  readonly environmentId: EnvironmentId;
  state: CanvasBridgeConnectionState;
  activeSocket: CanvasBridgeSocketHandle | null;
  nextTransferId: number;
  fiber: Fiber.Fiber<void, never> | null;
  idleCheckpointFiber: Fiber.Fiber<void, never> | null;
}

const make = Effect.fn("CanvasRelayBridge.make")(function* (
  options: CanvasRelayBridgeOptions = {},
) {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const canvasRooms = yield* CanvasRoomService.CanvasRoomService;
  const transport = yield* CanvasRelayTransport;
  const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const stateOwnershipOpt = yield* Effect.serviceOption(StateOwnership.StateOwnership);
  const serviceScope = yield* Scope.Scope;

  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const idleCheckpointMs = options.idleCheckpointMs ?? DEFAULT_BRIDGE_IDLE_CHECKPOINT_MS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_YJS_FRAME_BYTES;
  const maxDocBytes = options.maxDocBytes ?? MAX_YJS_DOC_BYTES;

  const bridges = new Map<string, ActiveBridgeEntry>();

  const cancelIdleCheckpoint = (entry: ActiveBridgeEntry) =>
    Effect.suspend(() => {
      const existingTimer = entry.idleCheckpointFiber;
      entry.idleCheckpointFiber = null;
      return existingTimer !== null
        ? Fiber.interrupt(existingTimer).pipe(Effect.ignore)
        : Effect.void;
    });

  const scheduleIdleCheckpoint = Effect.fnUntraced(function* (entry: ActiveBridgeEntry) {
    yield* cancelIdleCheckpoint(entry);
    const timer = yield* Effect.sleep(Duration.millis(idleCheckpointMs)).pipe(
      Effect.andThen(
        canvasRooms.flushCheckpoint(entry.projectId, entry.artifactId).pipe(Effect.ignore),
      ),
      Effect.forkIn(serviceScope),
    );
    entry.idleCheckpointFiber = timer;
  });

  const isCopiedState = () =>
    Option.isSome(stateOwnershipOpt) && stateOwnershipOpt.value.copiedFrom !== null;

  const sendPayloadOnBridge = Effect.fnUntraced(function* (
    entry: ActiveBridgeEntry,
    socket: CanvasBridgeSocketHandle,
    payload: Uint8Array,
    kind: "sync_step_2" | "update",
  ) {
    entry.nextTransferId += 1;
    const frames = encodeCanvasSyncPayloadFrames(payload, {
      kind,
      transferId: entry.nextTransferId,
      maxFrameBytes,
      maxDocBytes,
    });
    for (const frame of frames) {
      yield* socket.send(frame).pipe(Effect.ignoreCause);
    }
  });

  const isEntryStopped = (entry: ActiveBridgeEntry): boolean => entry.state._tag === "Stopped";

  const runBridgeLoop = Effect.fn("CanvasRelayBridge.runBridgeLoop")(function* (
    entry: ActiveBridgeEntry,
  ) {
    let attempt = 0;

    while (bridges.get(entry.artifactId) === entry && !isEntryStopped(entry)) {
      attempt += 1;
      entry.state = { _tag: "Connecting", attempt };

      const connScope = yield* Scope.make();
      const connectResult = yield* transport
        .connectBridgeSocket({
          environmentId: entry.environmentId,
          shareId: entry.shareId,
        })
        .pipe(Scope.provide(connScope), Effect.result);

      if (connectResult._tag === "Failure") {
        yield* Scope.close(connScope, { _tag: "Success", value: undefined } as never).pipe(
          Effect.ignore,
        );
        const status = connectResult.failure.status;
        if (status === 403 || status === 404) {
          entry.state = { _tag: "Stopped", reason: `relay_status_${status}` };
          return;
        }
        const delayMs = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(attempt - 1, 6));
        const nowMs = yield* Clock.currentTimeMillis;
        entry.state = {
          _tag: "Backoff",
          attempt,
          nextRetryAtMs: nowMs + delayMs,
          lastError: connectResult.failure.message,
        };
        yield* Effect.sleep(Duration.millis(delayMs));
        continue;
      }

      const socket = connectResult.success;
      entry.activeSocket = socket;
      const connectedAtMs = yield* Clock.currentTimeMillis;
      entry.state = { _tag: "Syncing", attempt, connectedAtMs };
      attempt = 0;

      const reassembler = new CanvasChunkReassembler(maxDocBytes);
      let stopReason: string | null = null;

      try {
        // Initiate 2-way Yjs CRDT catch-up by sending our local state vector immediately.
        const localState = yield* canvasRooms
          .loadRelayBridgeYjsState({
            projectId: entry.projectId,
            artifactId: entry.artifactId,
            shareId: entry.shareId,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (localState === null) {
          stopReason = "authority_not_relay";
        } else {
          yield* socket
            .send(
              encodeCanvasRoomFrame(
                { type: "sync_step_1", stateVector: localState.stateVector },
                maxFrameBytes,
              ),
            )
            .pipe(Effect.ignoreCause);
        }

        while (
          stopReason === null &&
          bridges.get(entry.artifactId) === entry &&
          !isEntryStopped(entry)
        ) {
          const event =
            socket.terminalEvent !== undefined
              ? yield* Effect.raceFirst(
                  Queue.take(socket.events),
                  Deferred.await(socket.terminalEvent),
                )
              : yield* Queue.take(socket.events);
          if (event._tag === "close") {
            if (event.code === CANVAS_ROOM_CLOSE_CODES.REVOKED) {
              stopReason = event.reason || "revoked";
            }
            break;
          }
          if (event._tag === "error") {
            break;
          }

          const decoded = decodeCanvasRoomFrame(event.data, maxFrameBytes);
          if (!decoded.ok) continue;
          const frame = decoded.frame;

          switch (frame.type) {
            case "ping": {
              yield* socket
                .send(encodeCanvasRoomFrame({ type: "pong" }, maxFrameBytes))
                .pipe(Effect.ignoreCause);
              break;
            }
            case "pong":
            case "awareness":
              break;
            case "room_closed": {
              stopReason = frame.payload.reason;
              break;
            }
            case "error": {
              if (
                frame.payload.fatal &&
                (frame.payload.code === "revoked" ||
                  frame.payload.code === "role_downgraded" ||
                  frame.payload.code === "room_closed")
              ) {
                stopReason = frame.payload.code;
              }
              break;
            }
            case "sync_step_1": {
              const diff = yield* canvasRooms
                .computeRelayBridgeDiff({
                  projectId: entry.projectId,
                  artifactId: entry.artifactId,
                  shareId: entry.shareId,
                  remoteStateVector: frame.stateVector,
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (diff !== null && diff.byteLength > 0) {
                yield* sendPayloadOnBridge(entry, socket, diff, "sync_step_2");
              }
              break;
            }
            case "sync_step_2_chunk": {
              const assembled = reassembler.push(frame);
              if (assembled.status !== "complete") break;
              const applied = yield* canvasRooms
                .applyRelayInboundUpdate({
                  projectId: entry.projectId,
                  artifactId: entry.artifactId,
                  shareId: entry.shareId,
                  updateBytes: assembled.update,
                  mode: "full_state",
                  checkpointNow: false,
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (applied?.applied) {
                const syncedMs = yield* Clock.currentTimeMillis;
                entry.state = { _tag: "Live", connectedAtMs, lastSyncedAtMs: syncedMs };
                yield* scheduleIdleCheckpoint(entry);
                if (applied.normalized && applied.normalizedUpdate !== null) {
                  yield* sendPayloadOnBridge(entry, socket, applied.normalizedUpdate, "update");
                }
              } else if (applied?.errorCode === "room_closed") {
                stopReason = "authority_not_relay";
              } else if (applied !== null) {
                // Trigger explicit CRDT reconciliation instead of silently staying Live on rejected delta.
                entry.state = { _tag: "Syncing", attempt: 0, connectedAtMs };
                const local = yield* canvasRooms
                  .loadRelayBridgeYjsState({
                    projectId: entry.projectId,
                    artifactId: entry.artifactId,
                    shareId: entry.shareId,
                  })
                  .pipe(Effect.orElseSucceed(() => null));
                if (local !== null) {
                  yield* socket
                    .send(
                      encodeCanvasRoomFrame(
                        { type: "sync_step_1", stateVector: local.stateVector },
                        maxFrameBytes,
                      ),
                    )
                    .pipe(Effect.ignoreCause);
                }
              }
              break;
            }
            case "sync_step_2":
            case "update": {
              const applied = yield* canvasRooms
                .applyRelayInboundUpdate({
                  projectId: entry.projectId,
                  artifactId: entry.artifactId,
                  shareId: entry.shareId,
                  updateBytes: frame.update,
                  mode: frame.type === "sync_step_2" ? "full_state" : "incremental",
                  checkpointNow: false,
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (applied?.applied) {
                const syncedMs = yield* Clock.currentTimeMillis;
                entry.state = { _tag: "Live", connectedAtMs, lastSyncedAtMs: syncedMs };
                yield* scheduleIdleCheckpoint(entry);
                if (applied.normalized && applied.normalizedUpdate !== null) {
                  yield* sendPayloadOnBridge(entry, socket, applied.normalizedUpdate, "update");
                }
              } else if (applied?.errorCode === "room_closed") {
                stopReason = "authority_not_relay";
              } else if (applied !== null) {
                // Trigger explicit CRDT reconciliation instead of silently staying Live on rejected delta.
                entry.state = { _tag: "Syncing", attempt: 0, connectedAtMs };
                const local = yield* canvasRooms
                  .loadRelayBridgeYjsState({
                    projectId: entry.projectId,
                    artifactId: entry.artifactId,
                    shareId: entry.shareId,
                  })
                  .pipe(Effect.orElseSucceed(() => null));
                if (local !== null) {
                  yield* socket
                    .send(
                      encodeCanvasRoomFrame(
                        { type: "sync_step_1", stateVector: local.stateVector },
                        maxFrameBytes,
                      ),
                    )
                    .pipe(Effect.ignoreCause);
                }
              }
              break;
            }
          }
        }
      } finally {
        reassembler.reset();
        yield* cancelIdleCheckpoint(entry);
        // Flush any coalesced live external edits on bridge disconnect.
        yield* canvasRooms.flushCheckpoint(entry.projectId, entry.artifactId).pipe(Effect.ignore);
        if (entry.activeSocket === socket) {
          entry.activeSocket = null;
        }
        yield* Scope.close(connScope, { _tag: "Success", value: undefined } as never).pipe(
          Effect.ignore,
        );
      }

      if (stopReason !== null) {
        entry.state = { _tag: "Stopped", reason: stopReason };
        return;
      }

      if (bridges.get(entry.artifactId) !== entry || isEntryStopped(entry)) {
        return;
      }

      const nextAttempt = attempt + 1;
      const delayMs = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(nextAttempt - 1, 6));
      const nowMs = yield* Clock.currentTimeMillis;
      entry.state = {
        _tag: "Backoff",
        attempt: nextAttempt,
        nextRetryAtMs: nowMs + delayMs,
        lastError: "Bridge connection interrupted; scheduling reconnect.",
      };
      yield* Effect.sleep(Duration.millis(delayMs));
    }
  });

  const stopBridge: CanvasRelayBridge["Service"]["stopBridge"] = Effect.fn(
    "CanvasRelayBridge.stopBridge",
  )(function* (artifactId, reason) {
    const existing = bridges.get(artifactId);
    if (existing === undefined) return;
    existing.state = { _tag: "Stopped", reason };
    bridges.delete(artifactId);
    yield* cancelIdleCheckpoint(existing);
    if (existing.activeSocket !== null) {
      yield* existing.activeSocket
        .close(CANVAS_ROOM_CLOSE_CODES.NORMAL, reason)
        .pipe(Effect.ignoreCause);
      existing.activeSocket = null;
    }
    if (existing.fiber !== null) {
      yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
      existing.fiber = null;
    }
  });

  const ensureBridgeConnected: CanvasRelayBridge["Service"]["ensureBridgeConnected"] = Effect.fn(
    "CanvasRelayBridge.ensureBridgeConnected",
  )(function* (input) {
    if (isCopiedState()) return;
    const existing = bridges.get(input.artifactId);
    if (
      existing !== undefined &&
      existing.shareId === input.shareId &&
      existing.state._tag !== "Stopped"
    ) {
      return;
    }
    if (existing !== undefined) {
      yield* stopBridge(input.artifactId, "restarting_bridge");
    }
    const entry: ActiveBridgeEntry = {
      projectId: input.projectId,
      artifactId: input.artifactId,
      shareId: input.shareId,
      environmentId: input.environmentId,
      state: { _tag: "Idle" },
      activeSocket: null,
      nextTransferId: 0,
      fiber: null,
      idleCheckpointFiber: null,
    };
    bridges.set(input.artifactId, entry);
    const fiber = yield* runBridgeLoop(entry).pipe(Effect.forkIn(serviceScope));
    entry.fiber = fiber;
  });

  const seedRelayRoom: CanvasRelayBridge["Service"]["seedRelayRoom"] = Effect.fn(
    "CanvasRelayBridge.seedRelayRoom",
  )(function* (input) {
    return yield* transport
      .seedCanvasRoom({
        environmentId: input.environmentId,
        shareId: input.shareId,
        yjsState: input.yjsState,
        baseVersion: input.baseVersion,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new ProjectHubValidationError({
              field: "share",
              reason: error.message,
            }),
        ),
      );
  });

  const pullFinalRelayState: CanvasRelayBridge["Service"]["pullFinalRelayState"] = Effect.fn(
    "CanvasRelayBridge.pullFinalRelayState",
  )(function* (input) {
    const pulled = yield* transport
      .pullCanvasRoomState({
        environmentId: input.environmentId,
        shareId: input.shareId,
        freeze: input.freeze ?? true,
      })
      .pipe(Effect.result);
    if (pulled._tag === "Failure") {
      if (pulled.failure.status === 404) {
        return null;
      }
      return yield* new ProjectHubValidationError({
        field: "share",
        reason: pulled.failure.message,
      });
    }
    return pulled.success.initialized ? pulled.success.yjsState : null;
  });

  const start: CanvasRelayBridge["Service"]["start"] = Effect.fn("CanvasRelayBridge.start")(
    function* () {
      if (isCopiedState() || Option.isNone(serverEnvOpt)) return;
      const environmentId = yield* serverEnvOpt.value.getEnvironmentId.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (environmentId === null) return;

      const rows = yield* db.sql<{
        readonly artifact_id: string;
        readonly project_id: string;
        readonly relay_share_id: string;
      }>`
        SELECT artifact_id, project_id, relay_share_id
        FROM hub_canvas_rooms
        WHERE room_authority = 'relay' AND relay_share_id IS NOT NULL
      `.pipe(Effect.orElseSucceed(() => []));
      for (const row of rows) {
        const projectId = row.project_id as ProjectId;
        const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
        if (config === null || !config.enabled || (config.handoffTombstone ?? null) !== null) {
          continue;
        }
        yield* ensureBridgeConnected({
          projectId,
          artifactId: row.artifact_id,
          shareId: row.relay_share_id,
          environmentId,
        });
      }
    },
  );

  const getBridgeState: CanvasRelayBridge["Service"]["getBridgeState"] = (artifactId) =>
    Effect.sync(() => bridges.get(artifactId)?.state ?? { _tag: "Idle" });

  // Register outbound forwarder on CanvasRoomService so Hub/MCP edits stream live to Relay DO.
  yield* canvasRooms
    .registerRelayForwarder({
      onRelayAuthorityCommittedVersion: Effect.fn("CanvasRelayBridge.forwardHubCommit")(
        function* (input) {
          const entry = bridges.get(input.artifactId);
          if (entry === undefined || entry.shareId !== input.shareId) return;
          const socket = entry.activeSocket;
          if (socket === null) return;

          yield* sendPayloadOnBridge(entry, socket, input.delta, "update").pipe(Effect.ignore);

          if (input.meta.actorKind === "agent") {
            const updatedAt = yield* nowIso;
            const actor: CanvasPresenceActor = {
              actorId: input.meta.actorId?.trim() || "coordinator",
              actorKind: "agent",
              label: input.meta.actorLabel?.trim() || "Coordinator",
              color: AGENT_PRESENCE_COLOR,
              trustLevel: "trusted_owner",
              ...(input.meta.selectedElementId !== undefined
                ? { selectedElementId: input.meta.selectedElementId }
                : {}),
              ...(input.meta.statusLabel !== undefined
                ? { statusLabel: input.meta.statusLabel }
                : {}),
              updatedAt,
            };
            yield* socket
              .send(
                encodeCanvasRoomFrame(
                  { type: "awareness", snapshot: { actors: [actor] } },
                  maxFrameBytes,
                ),
              )
              .pipe(Effect.ignoreCause);
          }
        },
      ),
    })
    .pipe(Scope.provide(serviceScope));

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.suspend(() =>
      Effect.forEach(
        Array.from(bridges.keys()),
        (artifactId) => stopBridge(artifactId, "server_shutdown"),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  );

  return CanvasRelayBridge.of({
    start,
    seedRelayRoom,
    stopBridge,
    pullFinalRelayState,
    ensureBridgeConnected,
    getBridgeState,
  });
});

export const layer = Layer.effect(CanvasRelayBridge, make());
