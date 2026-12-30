// Raw Node HTTP server type is needed to attach the pre-upgrade canvas payload/extension guard.
// oxlint-disable-next-line effecttsgo/node-builtin-import
import type * as NodeHttp from "node:http";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactContent, ProjectArtifactKind } from "@t3tools/contracts/projectHub";
import type { B3CanvasDocumentV1, B3CanvasTrustLevel } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_AGENT_PRESENCE_TTL_MS,
  CANVAS_IDLE_CHECKPOINT_MS,
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_MAX_WS_PAYLOAD_BYTES,
  CANVAS_ROOM_WS_PATH,
  CANVAS_YJS_STATE_PERSIST_DEBOUNCE_MS,
  MAX_CANVAS_ROOM_PEERS,
  MAX_YJS_DOC_BYTES,
  MAX_YJS_FRAME_BYTES,
  type CanvasPresenceActor,
  type CanvasRoomAuthority,
  type CanvasRoomErrorCode,
  type CanvasRoomLifecycleState,
} from "@t3tools/contracts/projectHubCanvasLive";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import {
  CanvasChunkReassembler,
  applyCanvasDocumentDiffCapturingUpdate,
  applyThreeWayCanvasPatchCapturingUpdate,
  applyVerifiedCanvasYjsUpdate,
  createCanvasYDoc,
  decodeCanvasRoomFrame,
  decodeCanvasYDocFromState,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  encodeCanvasYDocDiff,
  encodeCanvasYDocState,
  encodeCanvasYDocStateVector,
  readCanvasFromYDoc,
  stageAndValidateCanvasYjsUpdate,
  type CanvasRoomFrame,
} from "@t3tools/shared/canvasYjs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  type ProjectHubDomainError,
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { encodeJson, makeUuidGenerator, nowIso } from "./projectHubUtils.ts";

const DEFAULT_RATE_LIMIT_BURST = 120;
const DEFAULT_RATE_LIMIT_PER_SECOND = 60;
const DEFAULT_PEER_WRITE_TIMEOUT_MS = 3_000;
const MAX_CHECKPOINT_RETRIES = 3;
const MAX_LABEL_CHARS = 64;
const MAX_COLOR_CHARS = 32;
const MAX_STATUS_LABEL_CHARS = 128;
const MAX_SELECTED_ELEMENT_CHARS = 256;
const AUTO_CHECKPOINT_CHANGE_NOTE = "Auto-checkpoint (live canvas)";
const AGENT_PRESENCE_COLOR = "#8b5cf6";
const PEER_COLORS = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#6366f1",
  "#14b8a6",
] as const;

type CanvasRoomDirtyState = "clean" | "restored_unflushed" | "dirty_from_session";

interface CanvasRoomRow {
  readonly artifact_id: string;
  readonly project_id: string;
  readonly room_authority: string;
  readonly relay_share_id: string | null;
  readonly yjs_state: Uint8Array | Buffer;
  readonly last_checkpoint_version: number;
  readonly updated_at: string;
}

export interface CanvasRoomServiceOptions {
  readonly idleCheckpointMs?: number | undefined;
  readonly persistDebounceMs?: number | undefined;
  readonly agentPresenceTtlMs?: number | undefined;
  readonly peerWriteTimeoutMs?: number | undefined;
  readonly maxPeers?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
  readonly maxDocBytes?: number | undefined;
  readonly rateLimitBurst?: number | undefined;
  readonly rateLimitPerSecond?: number | undefined;
}

export interface CanvasRoomPeerConnectInput {
  readonly projectId: ProjectId;
  readonly artifactId: string;
  readonly peerId?: string | undefined;
  readonly label?: string | undefined;
  readonly canWrite: boolean;
  readonly trustLevel?: B3CanvasTrustLevel | undefined;
  readonly sessionInvalidated?: Effect.Effect<void> | undefined;
}

export interface CanvasRoomSnapshotInfo {
  readonly artifactId: string;
  readonly projectId: ProjectId;
  readonly state: CanvasRoomLifecycleState;
  readonly authority: CanvasRoomAuthority;
  readonly peerCount: number;
  readonly dirty: boolean;
  readonly lastCheckpointVersion: number;
}

export interface CanvasRoomLockedTx {
  readonly flushCheckpointLocked: () => Effect.Effect<
    { readonly checkpointed: boolean; readonly version: number | null },
    ProjectHubDomainError
  >;
  readonly applyCommittedVersionLocked: (
    published: ProjectArtifactContent,
    meta?: ProjectArtifactService.CanvasPublishSyncMeta,
  ) => Effect.Effect<void>;
}

interface OutboundDelivery {
  readonly peer: RoomPeer;
  readonly chunks: ReadonlyArray<Uint8Array | Socket.CloseEvent>;
}

interface RoomPeer {
  readonly peerId: string;
  readonly origin: string;
  readonly label: string;
  readonly color: string;
  readonly canWrite: boolean;
  readonly trustLevel: B3CanvasTrustLevel;
  readonly writeRaw: (
    chunk: Uint8Array | string | Socket.CloseEvent,
  ) => Effect.Effect<void, Socket.SocketError>;
  readonly aborted: Deferred.Deferred<void>;
  closed: boolean;
  tokens: number;
  lastRefillMs: number;
}

interface ActiveCanvasRoom {
  readonly artifactId: string;
  readonly projectId: ProjectId;
  readonly slug: string;
  readonly authority: CanvasRoomAuthority;
  readonly ydoc: ReturnType<typeof createCanvasYDoc>;
  readonly peers: Map<string, RoomPeer>;
  readonly peerPresence: Map<string, CanvasPresenceActor>;
  readonly agentPresence: Map<string, CanvasPresenceActor>;
  readonly agentPresenceTimers: Map<string, Fiber.Fiber<void, never>>;
  state: CanvasRoomLifecycleState;
  dirtyState: CanvasRoomDirtyState;
  yjsPersistDirty: boolean;
  lastCheckpointVersion: number;
  nextTransferId: number;
  persistTimerFiber: Fiber.Fiber<void, never> | null;
  idleTimerFiber: Fiber.Fiber<void, never> | null;
}

function toUint8Array(value: Uint8Array | Buffer): Uint8Array {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(0);
}

function sanitizeLabel(raw: string | undefined, fallback: string, maxLen: number): string {
  const trimmed = raw?.trim().replace(/[\p{Cc}]/gu, "") ?? "";
  if (trimmed.length === 0) return fallback;
  return trimmed.slice(0, maxLen);
}

function colorForPeerId(peerId: string): string {
  let hash = 0;
  for (let i = 0; i < peerId.length; i += 1) {
    hash = (hash * 31 + peerId.charCodeAt(i)) | 0;
  }
  return PEER_COLORS[Math.abs(hash) % PEER_COLORS.length]!;
}

function isForbiddenCanvasSubject(subject: string): boolean {
  const normalized = subject.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "guest" ||
    normalized.startsWith("guest:") ||
    normalized === "mcp-client"
  );
}

function isCanvasRoomPath(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const queryIdx = rawUrl.indexOf("?");
  const pathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);
  return pathname === CANVAS_ROOM_WS_PATH;
}

/**
 * Strips permessage-deflate negotiation and rejects oversized upgrade head buffers on the
 * canvas room path before `ws` sees the upgrade, without affecting other WebSocket routes.
 */
export function enforceCanvasRoomUpgradeGuards(server: NodeHttp.Server): NodeHttp.Server {
  server.prependListener("upgrade", (req, socket, head) => {
    if (!isCanvasRoomPath(req.url)) return;
    delete req.headers["sec-websocket-extensions"];
    if (head.byteLength > CANVAS_ROOM_MAX_WS_PAYLOAD_BYTES) {
      socket.end(
        "HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        () => socket.destroy(),
      );
    }
  });
  return server;
}

function stripCanvasRoomExtensions(
  request: HttpServerRequest.HttpServerRequest,
): { readonly socket?: unknown } | null {
  try {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    delete incoming.headers["sec-websocket-extensions"];
    return incoming;
  } catch {
    return null;
  }
}

function applyCanvasRoomReceiverMaxPayloadToRawSocket(
  rawSocket: unknown,
  maxPayloadBytes: number,
): boolean {
  if (typeof rawSocket !== "object" || rawSocket === null) return false;
  const rec = rawSocket as Record<symbol, unknown>;
  for (const sym of Object.getOwnPropertySymbols(rec)) {
    const candidate = rec[sym];
    if (typeof candidate !== "object" || candidate === null || !("_receiver" in candidate)) {
      continue;
    }
    const wsObj = candidate as {
      _receiver?: { _maxPayload?: number; _totalPayloadLength?: number };
      close?: (code?: number, reason?: string) => void;
    };
    if (wsObj._receiver !== undefined) {
      wsObj._receiver._maxPayload = maxPayloadBytes;
      if (
        typeof wsObj._receiver._totalPayloadLength === "number" &&
        wsObj._receiver._totalPayloadLength > maxPayloadBytes
      ) {
        wsObj.close?.(CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG, "Max payload size exceeded");
      }
      return true;
    }
  }
  return false;
}

/**
 * Hooks the raw net.Socket before Effect's lazy `ws.handleUpgrade` attaches `socketOnData`,
 * so `ws._receiver._maxPayload` is tightened before a single WebSocket frame is parsed.
 */
function attachCanvasRoomReceiverMaxPayloadHook(
  incoming: { readonly socket?: unknown } | null,
  maxPayloadBytes: number,
): void {
  const rawSocket = incoming?.socket;
  if (typeof rawSocket !== "object" || rawSocket === null) return;
  if (applyCanvasRoomReceiverMaxPayloadToRawSocket(rawSocket, maxPayloadBytes)) {
    return;
  }
  const emitter = rawSocket as {
    on?: (event: string, listener: (...args: ReadonlyArray<unknown>) => void) => void;
    off?: (event: string, listener: (...args: ReadonlyArray<unknown>) => void) => void;
    once?: (event: string, listener: (...args: ReadonlyArray<unknown>) => void) => void;
  };
  if (typeof emitter.on !== "function" || typeof emitter.off !== "function") return;
  const onNewListener = (event: unknown) => {
    if (event !== "data") return;
    if (applyCanvasRoomReceiverMaxPayloadToRawSocket(rawSocket, maxPayloadBytes)) {
      emitter.off?.("newListener", onNewListener);
    }
  };
  emitter.on("newListener", onNewListener);
  emitter.once?.("close", () => {
    emitter.off?.("newListener", onNewListener);
  });
}

function encodeFrameOrNull(frame: CanvasRoomFrame, maxFrameBytes: number): Uint8Array | null {
  try {
    return encodeCanvasRoomFrame(frame, maxFrameBytes);
  } catch {
    return null;
  }
}

function encodeSyncFramesOrNull(
  payload: Uint8Array,
  kind: "sync_step_2" | "update",
  transferId: number,
  maxFrameBytes: number,
  maxDocBytes: number,
): ReadonlyArray<Uint8Array> | null {
  try {
    return encodeCanvasSyncPayloadFrames(payload, {
      kind,
      transferId,
      maxFrameBytes,
      maxDocBytes,
    });
  } catch {
    return null;
  }
}

function restoreRoomYDocOrFail(bytes: Uint8Array, maxDocBytes: number) {
  return Effect.try({
    try: () => {
      const candidate = decodeCanvasYDocFromState(bytes, maxDocBytes);
      try {
        readCanvasFromYDoc(candidate);
      } catch (error) {
        candidate.destroy();
        throw error;
      }
      return candidate;
    },
    catch: (cause) =>
      new ProjectHubStorageError({
        operation: "canvasRoom.restoreYjsState",
        cause,
      }),
  });
}

function tryEncodeStateDiff(
  ydoc: ReturnType<typeof createCanvasYDoc>,
  stateVector: Uint8Array,
): Uint8Array | null {
  try {
    return encodeCanvasYDocDiff(ydoc, stateVector);
  } catch {
    return null;
  }
}

export interface CanvasRoomAuthorityInfo {
  readonly authority: CanvasRoomAuthority;
  readonly relayShareId: string | null;
  readonly lastCheckpointVersion: number;
}

export interface CanvasRelayForwarder {
  readonly onRelayAuthorityCommittedVersion: (input: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
    readonly shareId: string;
    readonly delta: Uint8Array;
    readonly meta: ProjectArtifactService.CanvasPublishSyncMeta;
  }) => Effect.Effect<void>;
}

export interface CanvasRelayInboundApplyResult {
  readonly applied: boolean;
  readonly normalized: boolean;
  readonly normalizedUpdate: Uint8Array | null;
  readonly checkpointedVersion: number | null;
  readonly errorCode?: CanvasRoomErrorCode | undefined;
  readonly errorMessage?: string | undefined;
}

export class CanvasRoomService extends Context.Service<
  CanvasRoomService,
  {
    readonly authorizeJoin: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
    }) => Effect.Effect<
      { readonly artifactId: string; readonly slug: string },
      ProjectHubDomainError
    >;
    readonly handleSocket: (
      socket: Socket.Socket,
      input: CanvasRoomPeerConnectInput,
    ) => Effect.Effect<void, ProjectHubDomainError, Scope.Scope>;
    readonly withArtifactRoomLock: <A, E>(
      projectId: ProjectId,
      artifactId: string,
      fn: (tx: CanvasRoomLockedTx) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | ProjectHubDomainError>;
    readonly flushCheckpoint: (
      projectId: ProjectId,
      artifactId: string,
    ) => Effect.Effect<
      { readonly checkpointed: boolean; readonly version: number | null },
      ProjectHubDomainError
    >;
    readonly getRoomInfo: (artifactId: string) => Effect.Effect<CanvasRoomSnapshotInfo | null>;
    readonly getRoomAuthority: (
      artifactId: string,
    ) => Effect.Effect<CanvasRoomAuthorityInfo | null, ProjectHubStorageError>;
    readonly readLiveDocument: (
      projectId: ProjectId,
      artifactId: string,
      expectedCurrentVersion?: number | undefined,
    ) => Effect.Effect<B3CanvasDocumentV1 | null, ProjectHubDomainError>;
    readonly closeRoom: (artifactId: string, reason: string) => Effect.Effect<void>;
    readonly registerRelayForwarder: (
      forwarder: CanvasRelayForwarder,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly prepareLocalToRelayHandoff: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly expectedArtifactVersion?: number | undefined;
      readonly maxBytes?: number | undefined;
    }) => Effect.Effect<
      {
        readonly loaded: ProjectArtifactContent;
        readonly yjsState: Uint8Array;
        readonly currentVersion: number;
      },
      ProjectHubDomainError
    >;
    readonly abortPromotionToLocal: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
    }) => Effect.Effect<void, ProjectHubDomainError>;
    readonly commitRelayAuthority: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly localSeedYjsState: Uint8Array;
      readonly returnedRelayYjsState?: Uint8Array | undefined;
      readonly checkpointVersion: number;
    }) => Effect.Effect<{ readonly normalizedUpdate: Uint8Array | null }, ProjectHubDomainError>;
    readonly beginHandbackFromRelay: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
    }) => Effect.Effect<void, ProjectHubDomainError>;
    readonly abortHandbackToRelay: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
    }) => Effect.Effect<void, ProjectHubDomainError>;
    readonly applyHandbackFinalState: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly finalRelayYjsState: Uint8Array | null;
    }) => Effect.Effect<{ readonly version: number }, ProjectHubDomainError>;
    readonly loadRelayBridgeYjsState: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly allowHandingBack?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly yjsState: Uint8Array;
        readonly stateVector: Uint8Array;
        readonly lastCheckpointVersion: number;
      } | null,
      ProjectHubDomainError
    >;
    readonly computeRelayBridgeDiff: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly remoteStateVector: Uint8Array;
    }) => Effect.Effect<Uint8Array | null, ProjectHubDomainError>;
    readonly applyRelayInboundUpdate: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly updateBytes: Uint8Array;
      readonly mode: "incremental" | "full_state";
      readonly checkpointNow?: boolean | undefined;
    }) => Effect.Effect<CanvasRelayInboundApplyResult, ProjectHubDomainError>;
    readonly commitLocalAuthority: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly finalRelayYjsState?: Uint8Array | null | undefined;
    }) => Effect.Effect<{ readonly version: number }, ProjectHubDomainError>;
  }
>()("t3/projectHub/CanvasRoomService") {}

const make = Effect.fn("CanvasRoomService.make")(function* (
  options: CanvasRoomServiceOptions = {},
) {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const serviceScope = yield* Scope.Scope;
  const nextUuid = yield* makeUuidGenerator;

  const idleCheckpointMs = options.idleCheckpointMs ?? CANVAS_IDLE_CHECKPOINT_MS;
  const persistDebounceMs = options.persistDebounceMs ?? CANVAS_YJS_STATE_PERSIST_DEBOUNCE_MS;
  const agentPresenceTtlMs = options.agentPresenceTtlMs ?? CANVAS_AGENT_PRESENCE_TTL_MS;
  const peerWriteTimeoutMs = options.peerWriteTimeoutMs ?? DEFAULT_PEER_WRITE_TIMEOUT_MS;
  const maxPeers = options.maxPeers ?? MAX_CANVAS_ROOM_PEERS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_YJS_FRAME_BYTES;
  const maxDocBytes = options.maxDocBytes ?? MAX_YJS_DOC_BYTES;
  const rateLimitBurst = options.rateLimitBurst ?? DEFAULT_RATE_LIMIT_BURST;
  const rateLimitPerSecond = options.rateLimitPerSecond ?? DEFAULT_RATE_LIMIT_PER_SECOND;

  const rooms = new Map<string, ActiveCanvasRoom>();
  // Ephemeral authority transitions ("promoting" | "handing_back") layered over SQLite's durable
  // "local" | "relay" column (keeps Hub DB v32 CHECK constraint and makes crash recovery fail-closed).
  const authorityTransitions = new Map<string, "promoting" | "handing_back">();
  const effectiveAuthority = (
    artifactId: string,
    row: CanvasRoomRow | null,
  ): CanvasRoomAuthority => {
    const transient = authorityTransitions.get(artifactId);
    if (transient !== undefined) return transient;
    return row?.room_authority === "relay" ? "relay" : "local";
  };
  let relayForwarder: CanvasRelayForwarder | null = null;
  // Single per-artifact coordination lock shared by room hydration, live peer updates, checkpoints,
  // ProjectCanvasService mutations, direct canvas publishes, and archive transitions.
  const artifactLocks = new Map<string, { readonly sem: Semaphore.Semaphore; active: number }>();

  const withArtifactLock = <A, E, R>(
    artifactId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let entry = artifactLocks.get(artifactId);
      if (entry === undefined) {
        entry = { sem: Semaphore.makeUnsafe(1), active: 0 };
        artifactLocks.set(artifactId, entry);
      }
      entry.active += 1;
      return entry.sem
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              entry.active -= 1;
              if (entry.active === 0 && artifactLocks.get(artifactId) === entry) {
                artifactLocks.delete(artifactId);
              }
            }),
          ),
        );
    });

  const makeFrameTooLargeChunks = (): ReadonlyArray<Uint8Array | Socket.CloseEvent> => [
    encodeCanvasRoomFrame(
      {
        type: "error",
        payload: {
          code: "frame_too_large",
          message: "Canvas update exceeds maximum frame size.",
          fatal: true,
        },
      },
      maxFrameBytes,
    ),
    new Socket.CloseEvent(CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG, "Frame too large"),
  ];

  const makeErrorChunks = (
    code: CanvasRoomErrorCode,
    message: string,
    fatal: boolean,
    closeCode?: number,
  ): ReadonlyArray<Uint8Array | Socket.CloseEvent> => {
    const errFrame = encodeCanvasRoomFrame(
      { type: "error", payload: { code, message, fatal } },
      maxFrameBytes,
    );
    if (!fatal) return [errFrame];
    return [
      errFrame,
      new Socket.CloseEvent(
        closeCode ?? CANVAS_ROOM_CLOSE_CODES.POLICY_VIOLATION,
        message.slice(0, 120),
      ),
    ];
  };

  const buildPresenceSnapshot = (room: ActiveCanvasRoom): ReadonlyArray<CanvasPresenceActor> => [
    ...room.peerPresence.values(),
    ...room.agentPresence.values(),
  ];

  const queueFrameToPeers = (
    room: ActiveCanvasRoom,
    frame: CanvasRoomFrame,
    out: Array<OutboundDelivery>,
    excludePeerId?: string,
  ): void => {
    const encoded = encodeFrameOrNull(frame, maxFrameBytes);
    const chunks: ReadonlyArray<Uint8Array | Socket.CloseEvent> =
      encoded === null ? makeFrameTooLargeChunks() : [encoded];
    for (const peer of room.peers.values()) {
      if (peer.closed || peer.peerId === excludePeerId) continue;
      if (encoded === null) peer.closed = true;
      out.push({ peer, chunks });
    }
  };

  const queueSyncPayloadToPeers = (
    room: ActiveCanvasRoom,
    payload: Uint8Array,
    kind: "sync_step_2" | "update",
    out: Array<OutboundDelivery>,
    excludePeerId?: string,
  ): void => {
    room.nextTransferId += 1;
    const frames = encodeSyncFramesOrNull(
      payload,
      kind,
      room.nextTransferId,
      maxFrameBytes,
      maxDocBytes,
    );
    const chunks: ReadonlyArray<Uint8Array | Socket.CloseEvent> =
      frames === null ? makeFrameTooLargeChunks() : frames;
    for (const peer of room.peers.values()) {
      if (peer.closed || peer.peerId === excludePeerId) continue;
      if (frames === null) peer.closed = true;
      out.push({ peer, chunks });
    }
  };

  const queueAwarenessToPeers = (
    room: ActiveCanvasRoom,
    out: Array<OutboundDelivery>,
    excludePeerId?: string,
  ): void => {
    queueFrameToPeers(
      room,
      { type: "awareness", snapshot: { actors: [...buildPresenceSnapshot(room)] } },
      out,
      excludePeerId,
    );
  };

  // Dispatches queued socket writes AFTER releasing the per-artifact lock so a slow or
  // backpressured recipient never blocks room mutations, checkpoints, or healthy peers.
  const deliverOutsideLock = Effect.fnUntraced(function* (
    deliveries: ReadonlyArray<OutboundDelivery>,
  ) {
    if (deliveries.length === 0) return;
    yield* Effect.forEach(
      deliveries,
      ({ peer, chunks }) =>
        Effect.gen(function* () {
          for (const chunk of chunks) {
            const wrote = yield* peer.writeRaw(chunk).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
              Effect.timeoutOption(Duration.millis(peerWriteTimeoutMs)),
            );
            if (Option.isNone(wrote) || !wrote.value) {
              peer.closed = true;
              yield* Deferred.succeed(peer.aborted, undefined).pipe(Effect.ignore);
              return;
            }
          }
        }),
      { concurrency: "unbounded", discard: true },
    );
  });

  const cancelRoomTimers = Effect.fnUntraced(function* (room: ActiveCanvasRoom) {
    const fibers: Array<Fiber.Fiber<void, never>> = [];
    if (room.persistTimerFiber !== null) {
      fibers.push(room.persistTimerFiber);
      room.persistTimerFiber = null;
    }
    if (room.idleTimerFiber !== null) {
      fibers.push(room.idleTimerFiber);
      room.idleTimerFiber = null;
    }
    for (const fiber of room.agentPresenceTimers.values()) {
      fibers.push(fiber);
    }
    room.agentPresenceTimers.clear();
    if (fibers.length > 0) {
      yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
        concurrency: "unbounded",
        discard: true,
      });
    }
  });

  const persistRawYjsRowLocked = Effect.fn("CanvasRoomService.persistRawYjsRow")(function* (input: {
    readonly artifactId: string;
    readonly projectId: ProjectId;
    readonly authority: CanvasRoomAuthority;
    readonly ydoc: ReturnType<typeof createCanvasYDoc>;
    readonly lastCheckpointVersion: number;
  }) {
    const yjsState = encodeCanvasYDocState(input.ydoc);
    const updatedAt = yield* nowIso;
    yield* db.sql`
      INSERT INTO hub_canvas_rooms (
        artifact_id,
        project_id,
        room_authority,
        relay_share_id,
        yjs_state,
        last_checkpoint_version,
        updated_at
      ) VALUES (
        ${input.artifactId},
        ${input.projectId},
        ${input.authority},
        ${null},
        ${yjsState},
        ${input.lastCheckpointVersion},
        ${updatedAt}
      )
      ON CONFLICT(artifact_id) DO UPDATE SET
        yjs_state = excluded.yjs_state,
        last_checkpoint_version = excluded.last_checkpoint_version,
        updated_at = excluded.updated_at
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "canvasRoom.persistYjsState",
            cause,
          }),
      ),
    );
  });

  const deleteRoomRowLocked = Effect.fn("CanvasRoomService.deleteRoomRow")(function* (
    artifactId: string,
  ) {
    yield* db.sql`
      DELETE FROM hub_canvas_rooms
      WHERE artifact_id = ${artifactId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "canvasRoom.deleteRow",
            cause,
          }),
      ),
    );
  });

  const persistYjsStateLocked = Effect.fn("CanvasRoomService.persistYjsState")(function* (
    room: ActiveCanvasRoom,
  ) {
    yield* persistRawYjsRowLocked({
      artifactId: room.artifactId,
      projectId: room.projectId,
      authority: room.authority,
      ydoc: room.ydoc,
      lastCheckpointVersion: room.lastCheckpointVersion,
    });
    room.yjsPersistDirty = false;
  });

  const loadValidatedBaseDocLocked = Effect.fnUntraced(function* (
    projectId: ProjectId,
    artifactId: string,
    version: number,
  ) {
    const baseLoaded = yield* artifacts.read(projectId, artifactId, version);
    const validatedBase = validateCanvasDocument(baseLoaded.content);
    if (!validatedBase.ok) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: `Base canvas version ${version} is invalid: ${validatedBase.message}`,
      });
    }
    return validatedBase.document;
  });

  const checkpointRoomLocked = Effect.fn("CanvasRoomService.checkpointRoom")(function* (
    room: ActiveCanvasRoom,
    pendingDeliveries?: Array<OutboundDelivery>,
  ) {
    if (room.dirtyState === "clean") {
      if (room.yjsPersistDirty) {
        yield* persistYjsStateLocked(room);
      }
      return { checkpointed: false, version: room.lastCheckpointVersion };
    }

    const previousState = room.state;
    if (room.state !== "closing") {
      room.state = "checkpointing";
    }
    try {
      for (let attempt = 0; attempt < MAX_CHECKPOINT_RETRIES; attempt += 1) {
        const currentLoaded = yield* artifacts.read(room.projectId, room.artifactId);
        if (
          currentLoaded.artifact.archivedAt !== null ||
          currentLoaded.artifact.kind !== "canvas"
        ) {
          // Never drop accepted edits on archive: persist yjs_state durably instead of clearing dirtyState.
          yield* persistYjsStateLocked(room);
          return { checkpointed: false, version: null };
        }

        // Fence against newer committed versions: 3-way merge newer snapshot into Y.Doc (fail closed if base missing).
        if (currentLoaded.version.version > room.lastCheckpointVersion) {
          const validatedLatest = validateCanvasDocument(currentLoaded.content);
          if (!validatedLatest.ok) {
            return yield* new ProjectHubValidationError({
              field: "content",
              reason: validatedLatest.message,
            });
          }
          const baseDoc = yield* loadValidatedBaseDocLocked(
            room.projectId,
            room.artifactId,
            room.lastCheckpointVersion,
          );
          const mergeDelta = applyThreeWayCanvasPatchCapturingUpdate(
            room.ydoc,
            baseDoc,
            validatedLatest.document,
            "server:checkpoint-reconcile",
          );
          room.lastCheckpointVersion = currentLoaded.version.version;
          room.yjsPersistDirty = true;
          if (
            mergeDelta !== null &&
            mergeDelta.byteLength > 0 &&
            pendingDeliveries !== undefined &&
            room.peers.size > 0
          ) {
            queueSyncPayloadToPeers(room, mergeDelta, "update", pendingDeliveries);
          }
        }

        const canonicalDoc = yield* Effect.try({
          try: () => readCanvasFromYDoc(room.ydoc),
          catch: (error) =>
            new ProjectHubValidationError({
              field: "yjs_state",
              reason: error instanceof Error ? error.message : String(error),
            }),
        });

        const serialized = encodeJson(canonicalDoc);
        if (serialized === currentLoaded.content) {
          room.dirtyState = "clean";
          room.lastCheckpointVersion = currentLoaded.version.version;
          yield* persistYjsStateLocked(room);
          return { checkpointed: false, version: currentLoaded.version.version };
        }

        const publishResult = yield* artifacts
          .publish({
            projectId: room.projectId,
            slug: currentLoaded.artifact.slug,
            title: currentLoaded.artifact.title,
            kind: "canvas",
            mimeType: currentLoaded.artifact.mimeType,
            summary: currentLoaded.artifact.summary,
            tags: currentLoaded.artifact.tags,
            pinned: currentLoaded.artifact.pinned,
            content: serialized,
            changeNote: AUTO_CHECKPOINT_CHANGE_NOTE,
            expectedVersion: room.lastCheckpointVersion,
            canvasPublishMeta: {
              origin: "room:checkpoint",
              skipRoomSync: true,
            },
          })
          .pipe(Effect.result);

        if (publishResult._tag === "Success") {
          room.dirtyState = "clean";
          room.lastCheckpointVersion = publishResult.success.version.version;
          yield* persistYjsStateLocked(room);
          return { checkpointed: true, version: publishResult.success.version.version };
        }

        if (
          publishResult.failure._tag === "ProjectHubConflictError" &&
          attempt + 1 < MAX_CHECKPOINT_RETRIES
        ) {
          continue;
        }
        return yield* publishResult.failure;
      }

      return yield* new ProjectHubConflictError({
        entity: "ProjectArtifact",
        id: room.artifactId,
        reason: "Canvas checkpoint conflicted repeatedly with concurrent commits.",
      });
    } finally {
      if (room.state === "checkpointing") {
        room.state =
          previousState === "closing" ? "closing" : room.peers.size > 0 ? "active" : "idle";
      }
    }
  });

  const schedulePersistDebounceLocked = Effect.fnUntraced(function* (room: ActiveCanvasRoom) {
    if (room.state === "closing") return;
    if (room.persistTimerFiber !== null) {
      yield* Fiber.interrupt(room.persistTimerFiber).pipe(Effect.ignore);
      room.persistTimerFiber = null;
    }
    const fiber = yield* Effect.sleep(Duration.millis(persistDebounceMs)).pipe(
      Effect.andThen(
        withArtifactLock(
          room.artifactId,
          Effect.suspend(() => {
            room.persistTimerFiber = null;
            if (room.state === "closing" || !room.yjsPersistDirty) return Effect.void;
            return persistYjsStateLocked(room).pipe(Effect.ignore);
          }),
        ),
      ),
      Effect.forkIn(serviceScope),
    );
    room.persistTimerFiber = fiber;
  });

  const scheduleIdleCheckpointLocked = Effect.fnUntraced(function* (room: ActiveCanvasRoom) {
    if (room.state === "closing") return;
    if (room.idleTimerFiber !== null) {
      yield* Fiber.interrupt(room.idleTimerFiber).pipe(Effect.ignore);
      room.idleTimerFiber = null;
    }
    const fiber = yield* Effect.sleep(Duration.millis(idleCheckpointMs)).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const deliveries: Array<OutboundDelivery> = [];
          yield* withArtifactLock(
            room.artifactId,
            Effect.suspend(() => {
              room.idleTimerFiber = null;
              if (room.state === "closing" || room.dirtyState !== "dirty_from_session") {
                return Effect.void;
              }
              return checkpointRoomLocked(room, deliveries).pipe(Effect.ignore);
            }),
          );
          yield* deliverOutsideLock(deliveries);
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    room.idleTimerFiber = fiber;
  });

  const closeRoomPeersLocked = (
    room: ActiveCanvasRoom,
    out: Array<OutboundDelivery>,
    reason?: string,
  ): void => {
    const closeMsg = reason ?? "Room closed";
    const closedFrame =
      reason !== undefined
        ? encodeCanvasRoomFrame({ type: "room_closed", payload: { reason } }, maxFrameBytes)
        : null;
    const closeEvent = new Socket.CloseEvent(
      CANVAS_ROOM_CLOSE_CODES.NORMAL,
      closeMsg.slice(0, 120),
    );
    for (const peer of room.peers.values()) {
      if (!peer.closed) {
        peer.closed = true;
        out.push({
          peer,
          chunks: closedFrame !== null ? [closedFrame, closeEvent] : [closeEvent],
        });
      }
    }
    room.peers.clear();
    room.peerPresence.clear();
    room.agentPresence.clear();
  };

  /**
   * Transitions a room to closing and evicts it ONLY once accepted edits are durable in either
   * `hub_artifact_versions` (checkpoint) or `hub_canvas_rooms` (`yjs_state`).
   */
  const destroyRoomLocked = Effect.fnUntraced(function* (
    room: ActiveCanvasRoom,
    out: Array<OutboundDelivery>,
    options: { readonly reason?: string; readonly checkpointIfSessionDirty: boolean },
  ) {
    room.state = "closing";
    yield* cancelRoomTimers(room);
    closeRoomPeersLocked(room, out, options.reason);

    let durable = room.dirtyState === "clean" && !room.yjsPersistDirty;

    if (options.checkpointIfSessionDirty && room.dirtyState === "dirty_from_session") {
      const ckpt = yield* checkpointRoomLocked(room).pipe(Effect.result);
      if (ckpt._tag === "Success") {
        durable = !room.yjsPersistDirty;
      }
    }

    if (!durable) {
      const persisted = yield* persistYjsStateLocked(room).pipe(Effect.result);
      durable = persisted._tag === "Success";
    }

    if (durable) {
      if (rooms.get(room.artifactId) === room) {
        rooms.delete(room.artifactId);
      }
      room.ydoc.destroy();
    } else {
      // Never discard the only in-memory copy of unpersisted edits if storage failed.
      room.state = "idle";
    }
  });

  const loadRoomRow = Effect.fn("CanvasRoomService.loadRoomRow")(function* (artifactId: string) {
    const rows = yield* db.sql<CanvasRoomRow>`
      SELECT
        artifact_id,
        project_id,
        room_authority,
        relay_share_id,
        yjs_state,
        last_checkpoint_version,
        updated_at
      FROM hub_canvas_rooms
      WHERE artifact_id = ${artifactId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "canvasRoom.loadRow",
            cause,
          }),
      ),
    );
    return rows[0] ?? null;
  });

  const authorizeJoin: CanvasRoomService["Service"]["authorizeJoin"] = Effect.fn(
    "CanvasRoomService.authorizeJoin",
  )(function* (input) {
    const config = yield* configService.get(input.projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
    }
    const loaded = yield* artifacts.read(input.projectId, input.artifactId);
    if (loaded.artifact.kind !== "canvas") {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: `Artifact '${loaded.artifact.slug}' has kind '${loaded.artifact.kind}', expected 'canvas'.`,
      });
    }
    if (loaded.artifact.archivedAt !== null) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectArtifact",
        id: loaded.artifact.id,
      });
    }
    const row = yield* loadRoomRow(loaded.artifact.id);
    const auth = effectiveAuthority(loaded.artifact.id, row);
    if (auth !== "local") {
      return yield* new ProjectHubConflictError({
        entity: "CanvasRoom",
        id: loaded.artifact.id,
        reason: `Canvas room is owned by '${auth}' authority.`,
      });
    }
    const existing = rooms.get(loaded.artifact.id);
    if (existing !== undefined) {
      if (existing.state === "closing") {
        return yield* new ProjectHubConflictError({
          entity: "CanvasRoom",
          id: loaded.artifact.id,
          reason: "Canvas room is closing.",
        });
      }
      if (existing.peers.size >= maxPeers) {
        return yield* new ProjectHubConflictError({
          entity: "CanvasRoom",
          id: loaded.artifact.id,
          reason: `Canvas room reached maximum of ${maxPeers} connected peers.`,
        });
      }
    }
    return {
      artifactId: loaded.artifact.id,
      slug: loaded.artifact.slug,
    };
  });

  const getOrHydrateRoomLocked = Effect.fn("CanvasRoomService.getOrHydrateRoomLocked")(function* (
    projectId: ProjectId,
    artifactId: string,
  ) {
    const existing = rooms.get(artifactId);
    if (existing !== undefined && existing.state !== "closing") {
      if (existing.projectId !== projectId) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectArtifact",
          id: artifactId,
        });
      }
      return existing;
    }

    const loaded = yield* artifacts.read(projectId, artifactId);
    if (loaded.artifact.kind !== "canvas") {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: `Artifact '${loaded.artifact.slug}' has kind '${loaded.artifact.kind}', expected 'canvas'.`,
      });
    }
    if (loaded.artifact.archivedAt !== null) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectArtifact",
        id: loaded.artifact.id,
      });
    }

    const validated = validateCanvasDocument(loaded.content);
    if (!validated.ok) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: validated.message,
      });
    }
    const latestDoc = validated.document;

    const row = yield* loadRoomRow(loaded.artifact.id);
    const auth = effectiveAuthority(loaded.artifact.id, row);
    if (auth !== "local") {
      return yield* new ProjectHubConflictError({
        entity: "CanvasRoom",
        id: loaded.artifact.id,
        reason: `Canvas room is owned by '${auth}' authority.`,
      });
    }

    let ydoc: ReturnType<typeof createCanvasYDoc>;
    let dirtyState: CanvasRoomDirtyState = "clean";
    let needsPersist = false;

    if (row !== null) {
      ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
      const storedVersion = Number(row.last_checkpoint_version);
      if (storedVersion < loaded.artifact.currentVersion) {
        const baseDoc = yield* loadValidatedBaseDocLocked(
          projectId,
          loaded.artifact.id,
          storedVersion,
        ).pipe(Effect.onError(() => Effect.sync(() => ydoc.destroy())));
        applyThreeWayCanvasPatchCapturingUpdate(ydoc, baseDoc, latestDoc, "server:hydrate");
        const reconciledJson = encodeJson(readCanvasFromYDoc(ydoc));
        if (reconciledJson !== encodeJson(latestDoc)) {
          dirtyState = "restored_unflushed";
        }
        needsPersist = true;
      } else {
        const currentInYdoc = encodeJson(readCanvasFromYDoc(ydoc));
        if (currentInYdoc !== encodeJson(latestDoc)) {
          dirtyState = "restored_unflushed";
        }
      }
    } else {
      ydoc = createCanvasYDoc(latestDoc, "server:hydrate");
      needsPersist = true;
    }

    const room: ActiveCanvasRoom = {
      artifactId: loaded.artifact.id,
      projectId,
      slug: loaded.artifact.slug,
      authority: "local",
      ydoc,
      peers: new Map(),
      peerPresence: new Map(),
      agentPresence: new Map(),
      agentPresenceTimers: new Map(),
      state: "idle",
      dirtyState,
      yjsPersistDirty: needsPersist,
      lastCheckpointVersion: loaded.artifact.currentVersion,
      nextTransferId: 0,
      persistTimerFiber: null,
      idleTimerFiber: null,
    };

    if (needsPersist) {
      yield* persistYjsStateLocked(room).pipe(
        Effect.onError(() => Effect.sync(() => ydoc.destroy())),
      );
    }

    rooms.set(room.artifactId, room);
    return room;
  });

  const applyCommittedVersionToRoomLocked = Effect.fn(
    "CanvasRoomService.applyCommittedVersionLocked",
  )(function* (
    room: ActiveCanvasRoom,
    published: ProjectArtifactContent,
    meta: ProjectArtifactService.CanvasPublishSyncMeta,
    out: Array<OutboundDelivery>,
  ) {
    if (room.state === "closing" || room.authority !== "local") return;
    if (published.version.version <= room.lastCheckpointVersion) return;

    const validated = validateCanvasDocument(published.content);
    if (!validated.ok) return;

    const origin = meta.origin ?? (meta.actorId ? `agent:${meta.actorId}` : "server:publish");
    const delta = applyCanvasDocumentDiffCapturingUpdate(room.ydoc, validated.document, origin);
    room.lastCheckpointVersion = published.version.version;
    room.dirtyState = "clean";
    room.yjsPersistDirty = true;

    if (room.idleTimerFiber !== null) {
      yield* Fiber.interrupt(room.idleTimerFiber).pipe(Effect.ignore);
      room.idleTimerFiber = null;
    }

    yield* persistYjsStateLocked(room).pipe(Effect.ignore);

    if (delta !== null && delta.byteLength > 0 && room.peers.size > 0) {
      queueSyncPayloadToPeers(room, delta, "update", out);
    }

    if (meta.actorKind === "agent" && room.peers.size > 0) {
      const actorId = meta.actorId?.trim() || "agent:coordinator";
      const updatedAt = yield* nowIso;
      const presence: CanvasPresenceActor = {
        actorId,
        actorKind: "agent",
        label: sanitizeLabel(meta.actorLabel, "Coordinator", MAX_LABEL_CHARS),
        color: AGENT_PRESENCE_COLOR,
        trustLevel: "trusted_owner",
        ...(meta.selectedElementId !== undefined
          ? { selectedElementId: meta.selectedElementId }
          : {}),
        ...(meta.statusLabel !== undefined ? { statusLabel: meta.statusLabel } : {}),
        updatedAt,
      };
      room.agentPresence.set(actorId, presence);
      const existingTimer = room.agentPresenceTimers.get(actorId);
      if (existingTimer !== undefined) {
        yield* Fiber.interrupt(existingTimer).pipe(Effect.ignore);
      }
      queueAwarenessToPeers(room, out);

      const clearTimer = yield* Effect.sleep(Duration.millis(agentPresenceTtlMs)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const clearDeliveries: Array<OutboundDelivery> = [];
            yield* withArtifactLock(
              room.artifactId,
              Effect.sync(() => {
                room.agentPresenceTimers.delete(actorId);
                if (room.state === "closing") return;
                if (room.agentPresence.delete(actorId) && room.peers.size > 0) {
                  queueAwarenessToPeers(room, clearDeliveries);
                }
              }),
            );
            yield* deliverOutsideLock(clearDeliveries);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      room.agentPresenceTimers.set(actorId, clearTimer);
    }
  });

  const flushPersistedRowIfDirtyLocked = Effect.fn("CanvasRoomService.flushPersistedRow")(
    function* (
      projectId: ProjectId,
      artifactId: string,
      options?: { readonly onArchivedDirty?: "skip" | "reject" },
    ) {
      const onArchivedDirty = options?.onArchivedDirty ?? "skip";
      const row = yield* loadRoomRow(artifactId);
      const auth = effectiveAuthority(artifactId, row);
      if (row === null || row.project_id !== projectId || (auth !== "local" && auth !== "relay")) {
        return { checkpointed: false, version: null };
      }
      const persistedAuthority: "local" | "relay" = auth === "relay" ? "relay" : "local";
      const persistedShareId = persistedAuthority === "relay" ? row.relay_share_id : null;

      const initialLoaded = yield* artifacts.read(projectId, artifactId);
      if (initialLoaded.artifact.kind !== "canvas") {
        return { checkpointed: false, version: null };
      }
      if (initialLoaded.artifact.archivedAt !== null && onArchivedDirty === "skip") {
        return { checkpointed: false, version: null };
      }

      const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
      return yield* Effect.gen(function* () {
        let baseVersion = Number(row.last_checkpoint_version);

        if (initialLoaded.artifact.archivedAt !== null) {
          const validatedLatest = validateCanvasDocument(initialLoaded.content);
          if (!validatedLatest.ok) {
            return yield* new ProjectHubValidationError({
              field: "content",
              reason: validatedLatest.message,
            });
          }
          const baseDoc =
            baseVersion < initialLoaded.version.version
              ? yield* loadValidatedBaseDocLocked(projectId, artifactId, baseVersion)
              : validatedLatest.document;
          const restoredDoc = yield* Effect.try({
            try: () => readCanvasFromYDoc(ydoc),
            catch: (error) =>
              new ProjectHubValidationError({
                field: "yjs_state",
                reason: error instanceof Error ? error.message : String(error),
              }),
          });
          if (encodeJson(restoredDoc) !== encodeJson(baseDoc)) {
            return yield* new ProjectHubConflictError({
              entity: "ProjectArtifact",
              id: artifactId,
              reason:
                "Archived canvas has uncheckpointed room edits; unarchive and flush before replacing.",
            });
          }
          return { checkpointed: false, version: initialLoaded.version.version };
        }

        for (let attempt = 0; attempt < MAX_CHECKPOINT_RETRIES; attempt += 1) {
          const currentLoaded =
            attempt === 0 ? initialLoaded : yield* artifacts.read(projectId, artifactId);
          if (
            currentLoaded.artifact.archivedAt !== null ||
            currentLoaded.artifact.kind !== "canvas"
          ) {
            return { checkpointed: false, version: null };
          }
          const validatedLatest = validateCanvasDocument(currentLoaded.content);
          if (!validatedLatest.ok) {
            return yield* new ProjectHubValidationError({
              field: "content",
              reason: validatedLatest.message,
            });
          }

          if (baseVersion < currentLoaded.version.version) {
            const baseDoc = yield* loadValidatedBaseDocLocked(projectId, artifactId, baseVersion);
            if (attempt === 0) {
              const restoredJson = encodeJson(readCanvasFromYDoc(ydoc));
              if (restoredJson === encodeJson(baseDoc)) {
                return { checkpointed: false, version: currentLoaded.version.version };
              }
            }
            applyThreeWayCanvasPatchCapturingUpdate(
              ydoc,
              baseDoc,
              validatedLatest.document,
              "server:flush-reconcile",
            );
            baseVersion = currentLoaded.version.version;
          }

          const canonicalDoc = yield* Effect.try({
            try: () => readCanvasFromYDoc(ydoc),
            catch: (error) =>
              new ProjectHubValidationError({
                field: "yjs_state",
                reason: error instanceof Error ? error.message : String(error),
              }),
          });
          const serialized = encodeJson(canonicalDoc);
          if (serialized === encodeJson(validatedLatest.document)) {
            if (baseVersion !== Number(row.last_checkpoint_version)) {
              yield* upsertRoomAuthorityRowLocked({
                artifactId,
                projectId,
                authority: persistedAuthority,
                relayShareId: persistedShareId,
                yjsState: encodeCanvasYDocState(ydoc),
                lastCheckpointVersion: baseVersion,
              });
            }
            return { checkpointed: false, version: currentLoaded.version.version };
          }

          const publishResult = yield* artifacts
            .publish({
              projectId,
              slug: currentLoaded.artifact.slug,
              title: currentLoaded.artifact.title,
              kind: "canvas",
              mimeType: currentLoaded.artifact.mimeType,
              summary: currentLoaded.artifact.summary,
              tags: currentLoaded.artifact.tags,
              pinned: currentLoaded.artifact.pinned,
              content: serialized,
              changeNote:
                persistedAuthority === "relay"
                  ? "Auto-checkpoint (external canvas edit)"
                  : AUTO_CHECKPOINT_CHANGE_NOTE,
              expectedVersion: baseVersion,
              canvasPublishMeta: {
                origin: persistedAuthority === "relay" ? "relay:external" : "room:checkpoint",
                skipRoomSync: true,
              },
            })
            .pipe(Effect.result);

          if (publishResult._tag === "Success") {
            yield* upsertRoomAuthorityRowLocked({
              artifactId,
              projectId,
              authority: persistedAuthority,
              relayShareId: persistedShareId,
              yjsState: encodeCanvasYDocState(ydoc),
              lastCheckpointVersion: publishResult.success.version.version,
            });
            return { checkpointed: true, version: publishResult.success.version.version };
          }

          if (
            publishResult.failure._tag === "ProjectHubConflictError" &&
            attempt + 1 < MAX_CHECKPOINT_RETRIES
          ) {
            continue;
          }
          return yield* publishResult.failure;
        }

        return yield* new ProjectHubConflictError({
          entity: "ProjectArtifact",
          id: artifactId,
          reason: "Persisted canvas checkpoint conflicted repeatedly with concurrent commits.",
        });
      }).pipe(Effect.ensuring(Effect.sync(() => ydoc.destroy())));
    },
  );

  const flushActiveOrPersistedLocked = Effect.fnUntraced(function* (
    projectId: ProjectId,
    artifactId: string,
    deliveries?: Array<OutboundDelivery>,
    options?: { readonly onArchivedDirty?: "skip" | "reject" },
  ) {
    const room = rooms.get(artifactId);
    if (room !== undefined && room.projectId === projectId) {
      if (room.state === "closing") {
        return { checkpointed: false, version: room.lastCheckpointVersion };
      }
      return yield* checkpointRoomLocked(room, deliveries);
    }
    return yield* flushPersistedRowIfDirtyLocked(projectId, artifactId, options);
  });

  const upsertRoomAuthorityRowLocked = Effect.fn("CanvasRoomService.upsertRoomAuthorityRow")(
    function* (input: {
      readonly artifactId: string;
      readonly projectId: ProjectId;
      readonly authority: "local" | "relay";
      readonly relayShareId: string | null;
      readonly yjsState: Uint8Array;
      readonly lastCheckpointVersion: number;
    }) {
      const updatedAt = yield* nowIso;
      yield* db.sql`
        INSERT INTO hub_canvas_rooms (
          artifact_id,
          project_id,
          room_authority,
          relay_share_id,
          yjs_state,
          last_checkpoint_version,
          updated_at
        ) VALUES (
          ${input.artifactId},
          ${input.projectId},
          ${input.authority},
          ${input.relayShareId},
          ${input.yjsState},
          ${input.lastCheckpointVersion},
          ${updatedAt}
        )
        ON CONFLICT(artifact_id) DO UPDATE SET
          room_authority = excluded.room_authority,
          relay_share_id = excluded.relay_share_id,
          yjs_state = excluded.yjs_state,
          last_checkpoint_version = excluded.last_checkpoint_version,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "canvasRoom.upsertAuthorityRow",
              cause,
            }),
        ),
      );
    },
  );

  const syncCommittedVersionToRelayRowLocked = Effect.fn(
    "CanvasRoomService.syncCommittedVersionToRelayRow",
  )(function* (
    projectId: ProjectId,
    published: ProjectArtifactContent,
    meta: ProjectArtifactService.CanvasPublishSyncMeta,
  ) {
    if (published.artifact.kind !== "canvas") return null;
    const row = yield* loadRoomRow(published.artifact.id);
    if (
      row === null ||
      row.project_id !== projectId ||
      effectiveAuthority(published.artifact.id, row) !== "relay" ||
      row.relay_share_id === null
    ) {
      return null;
    }
    const validated = validateCanvasDocument(published.content);
    if (!validated.ok) return null;

    const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
    return yield* Effect.gen(function* () {
      const origin = meta.origin ?? (meta.actorId ? `agent:${meta.actorId}` : "server:publish");
      const delta = applyCanvasDocumentDiffCapturingUpdate(ydoc, validated.document, origin);
      const nextYjsState = encodeCanvasYDocState(ydoc);
      yield* upsertRoomAuthorityRowLocked({
        artifactId: published.artifact.id,
        projectId,
        authority: "relay",
        relayShareId: row.relay_share_id!,
        yjsState: nextYjsState,
        lastCheckpointVersion: Math.max(
          Number(row.last_checkpoint_version),
          published.version.version,
        ),
      });
      if (delta === null || delta.byteLength === 0) {
        return null;
      }
      return {
        projectId,
        artifactId: published.artifact.id,
        shareId: row.relay_share_id!,
        delta,
        meta,
      };
    }).pipe(Effect.ensuring(Effect.sync(() => ydoc.destroy())));
  });

  const withArtifactRoomLock: CanvasRoomService["Service"]["withArtifactRoomLock"] = Effect.fn(
    "CanvasRoomService.withArtifactRoomLock",
  )(function* <A, E>(
    projectId: ProjectId,
    artifactId: string,
    fn: (tx: CanvasRoomLockedTx) => Effect.Effect<A, E>,
  ) {
    const deliveries: Array<OutboundDelivery> = [];
    const relayForwards: Array<{
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly delta: Uint8Array;
      readonly meta: ProjectArtifactService.CanvasPublishSyncMeta;
    }> = [];
    const result = yield* withArtifactLock(
      artifactId,
      Effect.gen(function* () {
        const authRow = yield* loadRoomRow(artifactId);
        const currentAuth = effectiveAuthority(artifactId, authRow);
        if (currentAuth === "promoting" || currentAuth === "handing_back") {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: artifactId,
            reason: `Canvas room authority transition ('${currentAuth}') is in progress; retry shortly.`,
          });
        }
        const tx: CanvasRoomLockedTx = {
          flushCheckpointLocked: () =>
            flushActiveOrPersistedLocked(projectId, artifactId, deliveries),
          applyCommittedVersionLocked: Effect.fn("CanvasRoomService.applyCommittedVersionLocked")(
            function* (published, meta = {}) {
              const room = rooms.get(artifactId);
              if (room !== undefined && room.projectId === projectId) {
                yield* applyCommittedVersionToRoomLocked(room, published, meta, deliveries);
                return;
              }
              const forwarded = yield* syncCommittedVersionToRelayRowLocked(
                projectId,
                published,
                meta,
              ).pipe(Effect.orElseSucceed(() => null));
              if (forwarded !== null) {
                relayForwards.push(forwarded);
              }
            },
          ),
        };
        return yield* fn(tx);
      }),
    );
    yield* deliverOutsideLock(deliveries);
    if (relayForwarder !== null && relayForwards.length > 0) {
      for (const item of relayForwards) {
        yield* relayForwarder.onRelayAuthorityCommittedVersion(item).pipe(Effect.ignore);
      }
    }
    return result;
  });

  const coordinateCanvasPublish: ProjectArtifactService.CanvasPublishCoordinator = Effect.fn(
    "CanvasRoomService.coordinateCanvasPublish",
  )(function* <E>(
    input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly nextKind?: ProjectArtifactKind | undefined;
      readonly expectedVersion?: number | undefined;
      readonly meta: ProjectArtifactService.CanvasPublishSyncMeta;
    },
    runPublish: () => Effect.Effect<ProjectArtifactContent, E>,
  ) {
    const deliveries: Array<OutboundDelivery> = [];
    let relayForward: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly delta: Uint8Array;
      readonly meta: ProjectArtifactService.CanvasPublishSyncMeta;
    } | null = null;
    const published = yield* withArtifactLock(
      input.artifactId,
      Effect.gen(function* () {
        const authRow = yield* loadRoomRow(input.artifactId);
        const currentAuth = effectiveAuthority(input.artifactId, authRow);
        if (currentAuth === "promoting" || currentAuth === "handing_back") {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: input.artifactId,
            reason: `Canvas room authority transition ('${currentAuth}') is in progress; retry shortly.`,
          });
        }
        if (
          input.nextKind !== undefined &&
          input.nextKind !== "canvas" &&
          currentAuth !== "local"
        ) {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: input.artifactId,
            reason:
              "Disable live external editing or revoke the active canvas share before changing artifact kind.",
          });
        }
        yield* flushActiveOrPersistedLocked(input.projectId, input.artifactId, deliveries, {
          onArchivedDirty: "reject",
        });
        const committed = yield* runPublish();
        const activeRoom = rooms.get(input.artifactId);
        if (committed.artifact.kind !== "canvas") {
          if (activeRoom !== undefined && activeRoom.projectId === input.projectId) {
            activeRoom.state = "closing";
            yield* cancelRoomTimers(activeRoom);
            closeRoomPeersLocked(activeRoom, deliveries, "artifact_kind_changed");
            if (rooms.get(activeRoom.artifactId) === activeRoom) {
              rooms.delete(activeRoom.artifactId);
            }
            activeRoom.ydoc.destroy();
          }
          yield* deleteRoomRowLocked(input.artifactId).pipe(Effect.ignore);
        } else if (
          activeRoom !== undefined &&
          activeRoom.projectId === input.projectId &&
          activeRoom.state !== "closing"
        ) {
          yield* applyCommittedVersionToRoomLocked(activeRoom, committed, input.meta, deliveries);
        } else {
          relayForward = yield* syncCommittedVersionToRelayRowLocked(
            input.projectId,
            committed,
            input.meta,
          ).pipe(Effect.orElseSucceed(() => null));
        }
        return committed;
      }),
    );
    yield* deliverOutsideLock(deliveries);
    if (relayForwarder !== null && relayForward !== null) {
      yield* relayForwarder.onRelayAuthorityCommittedVersion(relayForward).pipe(Effect.ignore);
    }
    return published;
  });

  const coordinateCanvasArchive: ProjectArtifactService.CanvasArchiveCoordinator = Effect.fn(
    "CanvasRoomService.coordinateCanvasArchive",
  )(function* <A, E>(
    input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
    },
    runArchive: () => Effect.Effect<A, E>,
  ) {
    const deliveries: Array<OutboundDelivery> = [];
    const result = yield* withArtifactLock(
      input.artifactId,
      Effect.gen(function* () {
        const authRow = yield* loadRoomRow(input.artifactId);
        const currentAuth = effectiveAuthority(input.artifactId, authRow);
        if (currentAuth !== "local") {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: input.artifactId,
            reason:
              "Disable live external editing or revoke the active canvas share before archiving this canvas.",
          });
        }
        const room = rooms.get(input.artifactId);
        if (room !== undefined && room.projectId === input.projectId) {
          // Persist accepted edits BEFORE mutating room state or closing peers so a failure
          // leaves the active room usable and never stranded in "closing".
          if (room.dirtyState !== "clean" || room.yjsPersistDirty) {
            yield* persistYjsStateLocked(room);
          }
          const archiveResult = yield* runArchive();
          room.state = "closing";
          yield* cancelRoomTimers(room);
          closeRoomPeersLocked(room, deliveries, "artifact_archived");
          if (rooms.get(room.artifactId) === room) {
            rooms.delete(room.artifactId);
          }
          room.ydoc.destroy();
          return archiveResult;
        }
        return yield* runArchive();
      }),
    );
    yield* deliverOutsideLock(deliveries);
    return result;
  });

  const closeRoom: CanvasRoomService["Service"]["closeRoom"] = Effect.fn(
    "CanvasRoomService.closeRoom",
  )(function* (artifactId, reason) {
    const deliveries: Array<OutboundDelivery> = [];
    yield* withArtifactLock(
      artifactId,
      Effect.suspend(() => {
        const room = rooms.get(artifactId);
        if (room === undefined) return Effect.void;
        return destroyRoomLocked(room, deliveries, {
          reason,
          checkpointIfSessionDirty: true,
        });
      }),
    );
    yield* deliverOutsideLock(deliveries);
  });

  const flushCheckpoint: CanvasRoomService["Service"]["flushCheckpoint"] = Effect.fn(
    "CanvasRoomService.flushCheckpoint",
  )(function* (projectId, artifactId) {
    const deliveries: Array<OutboundDelivery> = [];
    const result = yield* withArtifactLock(
      artifactId,
      flushActiveOrPersistedLocked(projectId, artifactId, deliveries),
    );
    yield* deliverOutsideLock(deliveries);
    return result;
  });

  const getRoomInfo: CanvasRoomService["Service"]["getRoomInfo"] = (artifactId) =>
    Effect.sync(() => {
      const room = rooms.get(artifactId);
      if (room === undefined) return null;
      return {
        artifactId: room.artifactId,
        projectId: room.projectId,
        state: room.state,
        authority: room.authority,
        peerCount: room.peers.size,
        dirty: room.dirtyState !== "clean",
        lastCheckpointVersion: room.lastCheckpointVersion,
      };
    });

  const handleSocket: CanvasRoomService["Service"]["handleSocket"] = Effect.fn(
    "CanvasRoomService.handleSocket",
  )(function* (socket, input) {
    const socketScope = yield* Scope.Scope;
    const writer = yield* socket.writer.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "canvasRoom.socketWriter", cause }),
      ),
    );
    const reader = yield* socket.reader.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "canvasRoom.socketReader", cause }),
      ),
    );

    const config = yield* configService.get(input.projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
    }
    const resolvedMeta = yield* artifacts.resolveArtifactAndVersion(
      input.projectId,
      input.artifactId,
    );
    const artifactId = resolvedMeta.artifact.id;

    const peerId = input.peerId?.trim() || `peer:${yield* nextUuid()}`;
    const label = sanitizeLabel(input.label, "Collaborator", MAX_LABEL_CHARS);
    const color = colorForPeerId(peerId);
    const trustLevel: B3CanvasTrustLevel = input.trustLevel ?? "trusted_owner";
    const nowMs = yield* Clock.currentTimeMillis;
    const aborted = yield* Deferred.make<void>();

    const peer: RoomPeer = {
      peerId,
      origin: `peer:${peerId}`,
      label,
      color,
      canWrite: input.canWrite,
      trustLevel,
      writeRaw: (chunk) => writer.write(chunk),
      aborted,
      closed: false,
      tokens: rateLimitBurst,
      lastRefillMs: nowMs,
    };

    const joinDeliveries: Array<OutboundDelivery> = [];
    const joinOutcome = yield* withArtifactLock(
      artifactId,
      Effect.gen(function* () {
        const room = yield* getOrHydrateRoomLocked(input.projectId, artifactId);
        if (room.state === "closing") {
          peer.closed = true;
          joinDeliveries.push({
            peer,
            chunks: makeErrorChunks(
              "room_closed",
              "Canvas room is closing.",
              true,
              CANVAS_ROOM_CLOSE_CODES.NORMAL,
            ),
          });
          return null;
        }
        if (room.peers.size >= maxPeers) {
          peer.closed = true;
          joinDeliveries.push({
            peer,
            chunks: makeErrorChunks(
              "room_full",
              `Canvas room reached maximum of ${maxPeers} connected peers.`,
              true,
              CANVAS_ROOM_CLOSE_CODES.ROOM_FULL,
            ),
          });
          return null;
        }
        room.peers.set(peer.peerId, peer);
        room.state = "active";
        const updatedAt = yield* nowIso;
        room.peerPresence.set(peer.peerId, {
          actorId: peer.peerId,
          actorKind: "human",
          label: peer.label,
          color: peer.color,
          trustLevel: peer.trustLevel,
          updatedAt,
        });

        const stateVector = encodeCanvasYDocStateVector(room.ydoc);
        const fullState = encodeCanvasYDocState(room.ydoc);
        room.nextTransferId += 1;
        const sync2Frames = encodeSyncFramesOrNull(
          fullState,
          "sync_step_2",
          room.nextTransferId,
          maxFrameBytes,
          maxDocBytes,
        );
        const initialChunks: Array<Uint8Array | Socket.CloseEvent> = [
          encodeCanvasRoomFrame({ type: "sync_step_1", stateVector }, maxFrameBytes),
        ];
        if (sync2Frames === null) {
          peer.closed = true;
          initialChunks.push(...makeFrameTooLargeChunks());
          room.peers.delete(peer.peerId);
          room.peerPresence.delete(peer.peerId);
          joinDeliveries.push({ peer, chunks: initialChunks });
          return null;
        }
        initialChunks.push(...sync2Frames);
        initialChunks.push(
          encodeCanvasRoomFrame(
            {
              type: "awareness",
              snapshot: { actors: [...buildPresenceSnapshot(room)] },
            },
            maxFrameBytes,
          ),
        );
        joinDeliveries.push({ peer, chunks: initialChunks });
        queueAwarenessToPeers(room, joinDeliveries, peer.peerId);
        return room;
      }),
    );

    yield* deliverOutsideLock(joinDeliveries);
    if (joinOutcome === null) {
      return;
    }
    const room = joinOutcome;

    const incomingChunkReassembler = new CanvasChunkReassembler(maxDocBytes);

    // Ensure peer removal + conditional last-peer-leave checkpoint runs on any exit path.
    yield* Scope.addFinalizer(
      socketScope,
      Effect.gen(function* () {
        incomingChunkReassembler.reset();
        const leaveDeliveries: Array<OutboundDelivery> = [];
        yield* withArtifactLock(
          room.artifactId,
          Effect.gen(function* () {
            peer.closed = true;
            const removed = room.peers.delete(peer.peerId);
            room.peerPresence.delete(peer.peerId);
            if (!removed) return;
            if (room.peers.size > 0) {
              queueAwarenessToPeers(room, leaveDeliveries);
              return;
            }
            if (room.state !== "closing") {
              yield* destroyRoomLocked(room, leaveDeliveries, {
                // Only checkpoint to hub_artifact_versions if an authenticated writer mutated this session.
                checkpointIfSessionDirty: room.dirtyState === "dirty_from_session",
              });
            }
          }),
        ).pipe(Effect.ignore);
        yield* deliverOutsideLock(leaveDeliveries);
      }),
    );

    // Per-frame rate limit check (shares handleSocket span).
    const consumeRateToken = Effect.fnUntraced(function* () {
      const currentMs = yield* Clock.currentTimeMillis;
      const elapsedSec = Math.max(0, (currentMs - peer.lastRefillMs) / 1_000);
      peer.lastRefillMs = currentMs;
      peer.tokens = Math.min(rateLimitBurst, peer.tokens + elapsedSec * rateLimitPerSecond);
      if (peer.tokens < 1) {
        return false;
      }
      peer.tokens -= 1;
      return true;
    });

    const sendSingleError = Effect.fnUntraced(function* (
      code: CanvasRoomErrorCode,
      message: string,
      fatal: boolean,
      closeCode?: number,
    ) {
      if (peer.closed) return;
      if (fatal) peer.closed = true;
      yield* deliverOutsideLock([
        { peer, chunks: makeErrorChunks(code, message, fatal, closeCode) },
      ]);
    });

    const applyPeerUpdate = Effect.fnUntraced(function* (
      updateBytes: Uint8Array,
      mode: "incremental" | "full_state",
    ) {
      if (updateBytes.byteLength === 0) return;

      const updateDeliveries: Array<OutboundDelivery> = [];
      yield* withArtifactLock(
        room.artifactId,
        Effect.gen(function* () {
          if (peer.closed || room.state === "closing") return;
          const staged = stageAndValidateCanvasYjsUpdate(room.ydoc, updateBytes, {
            actorTrustLevel: peer.trustLevel,
            maxDocBytes,
            mode,
          });
          if (!staged.ok) {
            const fatal = staged.code === "doc_too_large";
            if (fatal) peer.closed = true;
            updateDeliveries.push({
              peer,
              chunks: makeErrorChunks(
                staged.code,
                staged.message,
                fatal,
                fatal ? CANVAS_ROOM_CLOSE_CODES.QUOTA_EXCEEDED : undefined,
              ),
            });
            return;
          }
          applyVerifiedCanvasYjsUpdate(room.ydoc, staged.appliedUpdate, peer.origin);
          room.dirtyState = "dirty_from_session";
          room.yjsPersistDirty = true;

          queueSyncPayloadToPeers(
            room,
            staged.appliedUpdate,
            "update",
            updateDeliveries,
            staged.normalized ? undefined : peer.peerId,
          );
          yield* schedulePersistDebounceLocked(room);
          yield* scheduleIdleCheckpointLocked(room);
        }),
      );
      yield* deliverOutsideLock(updateDeliveries);
    });

    // Per-frame handler (shares handleSocket span).
    const processRawFrame = Effect.fnUntraced(function* (raw: string | Uint8Array) {
      if (peer.closed) return;

      const allowed = yield* consumeRateToken();
      if (!allowed) {
        yield* sendSingleError(
          "rate_limited",
          "Too many canvas room messages.",
          true,
          CANVAS_ROOM_CLOSE_CODES.RATE_LIMITED,
        );
        return;
      }

      if (typeof raw === "string") {
        yield* sendSingleError("invalid_frame", "Canvas room expects binary frames.", false);
        return;
      }

      const decoded = decodeCanvasRoomFrame(raw, maxFrameBytes);
      if (!decoded.ok) {
        const isTooLarge = decoded.reason === "frame_too_large";
        yield* sendSingleError(
          isTooLarge ? "frame_too_large" : "invalid_frame",
          decoded.message,
          isTooLarge,
          isTooLarge ? CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG : undefined,
        );
        return;
      }

      const frame = decoded.frame;
      switch (frame.type) {
        case "ping": {
          yield* deliverOutsideLock([
            { peer, chunks: [encodeCanvasRoomFrame({ type: "pong" }, maxFrameBytes)] },
          ]);
          return;
        }
        case "pong":
        case "error":
        case "room_closed":
          return;
        case "sync_step_2_chunk": {
          if (!peer.canWrite) {
            yield* sendSingleError("read_only", "Read-only session cannot modify canvas.", false);
            return;
          }
          const reassembled = incomingChunkReassembler.push(frame);
          if (reassembled.status === "incomplete") return;
          if (reassembled.status === "error") {
            const isTooLarge = reassembled.message.includes("exceeds");
            yield* sendSingleError(
              isTooLarge ? "doc_too_large" : "invalid_frame",
              reassembled.message,
              isTooLarge,
              isTooLarge ? CANVAS_ROOM_CLOSE_CODES.QUOTA_EXCEEDED : undefined,
            );
            return;
          }
          yield* applyPeerUpdate(reassembled.update, "full_state");
          return;
        }
        case "sync_step_1": {
          const replyDeliveries: Array<OutboundDelivery> = [];
          yield* withArtifactLock(
            room.artifactId,
            Effect.sync(() => {
              if (peer.closed || room.state === "closing") return;
              const diff = tryEncodeStateDiff(room.ydoc, frame.stateVector);
              if (diff === null) {
                replyDeliveries.push({
                  peer,
                  chunks: makeErrorChunks(
                    "invalid_frame",
                    "Malformed Yjs state vector in SYNC_STEP_1.",
                    false,
                  ),
                });
                return;
              }
              room.nextTransferId += 1;
              const frames = encodeSyncFramesOrNull(
                diff,
                "sync_step_2",
                room.nextTransferId,
                maxFrameBytes,
                maxDocBytes,
              );
              if (frames === null) {
                peer.closed = true;
                replyDeliveries.push({ peer, chunks: makeFrameTooLargeChunks() });
              } else {
                replyDeliveries.push({ peer, chunks: frames });
              }
            }),
          );
          yield* deliverOutsideLock(replyDeliveries);
          return;
        }
        case "sync_step_2":
        case "update": {
          if (!peer.canWrite) {
            yield* sendSingleError("read_only", "Read-only session cannot modify canvas.", false);
            return;
          }
          yield* applyPeerUpdate(
            frame.update,
            frame.type === "sync_step_2" ? "full_state" : "incremental",
          );
          return;
        }
        case "awareness": {
          const incoming = frame.snapshot.actors[0];
          if (incoming === undefined) return;
          const awarenessDeliveries: Array<OutboundDelivery> = [];
          yield* withArtifactLock(
            room.artifactId,
            Effect.gen(function* () {
              if (peer.closed || room.state === "closing") return;
              const updatedAt = yield* nowIso;
              const nextActor: CanvasPresenceActor = {
                actorId: peer.peerId,
                actorKind: "human",
                label: sanitizeLabel(incoming.label, peer.label, MAX_LABEL_CHARS),
                color: sanitizeLabel(incoming.color, peer.color, MAX_COLOR_CHARS),
                trustLevel: peer.trustLevel,
                ...(incoming.cursor !== undefined ? { cursor: incoming.cursor } : {}),
                ...(incoming.selectedElementId !== undefined
                  ? {
                      selectedElementId:
                        incoming.selectedElementId === null
                          ? null
                          : sanitizeLabel(
                              incoming.selectedElementId,
                              "",
                              MAX_SELECTED_ELEMENT_CHARS,
                            ) || null,
                    }
                  : {}),
                ...(incoming.statusLabel !== undefined
                  ? {
                      statusLabel:
                        incoming.statusLabel === null
                          ? null
                          : sanitizeLabel(incoming.statusLabel, "", MAX_STATUS_LABEL_CHARS),
                    }
                  : {}),
                updatedAt,
              };
              room.peerPresence.set(peer.peerId, nextActor);
              queueAwarenessToPeers(room, awarenessDeliveries, peer.peerId);
            }),
          );
          yield* deliverOutsideLock(awarenessDeliveries);
          return;
        }
      }
    });

    const readLoop = Effect.gen(function* () {
      while (!peer.closed) {
        const pulled = yield* reader.pull.pipe(
          Effect.asSome,
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isNone(pulled)) return;
        for (const frame of pulled.value) {
          if (peer.closed) return;
          yield* processRawFrame(frame);
        }
      }
    });

    const revocationLoop =
      input.sessionInvalidated === undefined
        ? Effect.never
        : input.sessionInvalidated.pipe(
            Effect.andThen(
              sendSingleError(
                "revoked",
                "Session was revoked.",
                true,
                CANVAS_ROOM_CLOSE_CODES.REVOKED,
              ),
            ),
          );

    yield* Effect.raceFirst(
      readLoop,
      Effect.raceFirst(revocationLoop, Deferred.await(peer.aborted)),
    ).pipe(Effect.ignore);
  });

  // Coordinate direct canvas publishes and archives under the same per-artifact lock.
  yield* artifacts
    .registerCanvasPublishCoordinator(coordinateCanvasPublish)
    .pipe(Scope.provide(serviceScope));
  yield* artifacts
    .registerCanvasArchiveCoordinator(coordinateCanvasArchive)
    .pipe(Scope.provide(serviceScope));

  // Enumerate live rooms at shutdown time (not construction time) so every open room flushes and closes cleanly.
  yield* Scope.addFinalizer(
    serviceScope,
    Effect.suspend(() =>
      Effect.forEach(
        Array.from(rooms.values()),
        (room) =>
          Effect.gen(function* () {
            const deliveries: Array<OutboundDelivery> = [];
            yield* withArtifactLock(
              room.artifactId,
              destroyRoomLocked(room, deliveries, {
                reason: "server_shutdown",
                checkpointIfSessionDirty: true,
              }),
            ).pipe(Effect.ignore);
            yield* deliverOutsideLock(deliveries).pipe(Effect.ignore);
          }),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  );

  const getRoomAuthority: CanvasRoomService["Service"]["getRoomAuthority"] = Effect.fn(
    "CanvasRoomService.getRoomAuthority",
  )(function* (artifactId) {
    const row = yield* loadRoomRow(artifactId);
    if (row === null) {
      const transient = authorityTransitions.get(artifactId);
      if (transient === undefined) return null;
      return {
        authority: transient,
        relayShareId: null,
        lastCheckpointVersion: 0,
      };
    }
    return {
      authority: effectiveAuthority(artifactId, row),
      relayShareId: row.relay_share_id,
      lastCheckpointVersion: Number(row.last_checkpoint_version),
    };
  });

  const readLiveDocument: CanvasRoomService["Service"]["readLiveDocument"] = Effect.fn(
    "CanvasRoomService.readLiveDocument",
  )(function* (projectId, artifactId, expectedCurrentVersion) {
    return yield* withArtifactLock(
      artifactId,
      Effect.gen(function* () {
        const active = rooms.get(artifactId);
        if (active !== undefined && active.projectId === projectId && active.state !== "closing") {
          const candidate = readCanvasFromYDoc(active.ydoc);
          const validated = validateCanvasDocument(candidate);
          return validated.ok ? validated.document : null;
        }
        const row = yield* loadRoomRow(artifactId);
        if (row === null || row.project_id !== projectId) return null;
        const auth = effectiveAuthority(artifactId, row);
        // Dormant local rows can lag newer local commits published while no room was active;
        // only serve persisted rows for active Relay rooms or when up to date with currentVersion.
        if (
          auth !== "relay" &&
          auth !== "handing_back" &&
          expectedCurrentVersion !== undefined &&
          Number(row.last_checkpoint_version) < expectedCurrentVersion
        ) {
          return null;
        }
        const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
        try {
          const candidate = readCanvasFromYDoc(ydoc);
          const validated = validateCanvasDocument(candidate);
          return validated.ok ? validated.document : null;
        } finally {
          ydoc.destroy();
        }
      }),
    );
  });

  const registerRelayForwarder: CanvasRoomService["Service"]["registerRelayForwarder"] = (
    forwarder,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        relayForwarder = forwarder;
      }),
      () =>
        Effect.sync(() => {
          if (relayForwarder === forwarder) {
            relayForwarder = null;
          }
        }),
    ).pipe(Effect.asVoid);

  const prepareLocalToRelayHandoff: CanvasRoomService["Service"]["prepareLocalToRelayHandoff"] =
    Effect.fn("CanvasRoomService.prepareLocalToRelayHandoff")(function* (input) {
      const deliveries: Array<OutboundDelivery> = [];
      const prepared = yield* withArtifactLock(
        input.artifactId,
        Effect.gen(function* () {
          const existingRow = yield* loadRoomRow(input.artifactId);
          const currentAuth = effectiveAuthority(input.artifactId, existingRow);
          if (currentAuth !== "local") {
            return yield* new ProjectHubConflictError({
              entity: "CanvasRoom",
              id: input.artifactId,
              reason: `Cannot promote canvas while authority is '${currentAuth}'.`,
            });
          }

          yield* flushActiveOrPersistedLocked(input.projectId, input.artifactId, deliveries);
          const active = rooms.get(input.artifactId);
          if (active !== undefined && active.projectId === input.projectId) {
            yield* destroyRoomLocked(active, deliveries, {
              reason: "authority_transferred_to_relay",
              checkpointIfSessionDirty: true,
            });
          }

          const loaded = yield* artifacts.read(
            input.projectId,
            input.artifactId,
            undefined,
            input.maxBytes === undefined ? undefined : { maxBytes: input.maxBytes },
          );
          if (loaded.artifact.kind !== "canvas") {
            return yield* new ProjectHubValidationError({
              field: "artifactId",
              reason: `Artifact '${loaded.artifact.slug}' has kind '${loaded.artifact.kind}', expected 'canvas'.`,
            });
          }
          if (loaded.artifact.archivedAt !== null) {
            return yield* new ProjectHubConflictError({
              entity: "ProjectArtifact",
              id: loaded.artifact.id,
              reason: "Unarchive this canvas before enabling live external editing.",
            });
          }
          if (
            input.expectedArtifactVersion !== undefined &&
            loaded.artifact.currentVersion !== input.expectedArtifactVersion
          ) {
            return yield* new ProjectHubValidationError({
              field: "expectedArtifactVersion",
              reason: `Artifact updated to v${loaded.artifact.currentVersion} (expected v${input.expectedArtifactVersion}). Reload and review the latest version before sharing.`,
            });
          }
          const validated = validateCanvasDocument(loaded.content);
          if (!validated.ok) {
            return yield* new ProjectHubValidationError({
              field: "content",
              reason: validated.message,
            });
          }

          const rowAfterFlush = yield* loadRoomRow(loaded.artifact.id);
          let yjsState: Uint8Array;
          if (rowAfterFlush !== null) {
            const restored = yield* restoreRoomYDocOrFail(
              toUint8Array(rowAfterFlush.yjs_state),
              maxDocBytes,
            );
            try {
              applyCanvasDocumentDiffCapturingUpdate(
                restored,
                validated.document,
                "server:handoff-prepare",
              );
              yjsState = encodeCanvasYDocState(restored);
            } finally {
              restored.destroy();
            }
          } else {
            const fresh = createCanvasYDoc(validated.document, "server:handoff-prepare");
            try {
              yjsState = encodeCanvasYDocState(fresh);
            } finally {
              fresh.destroy();
            }
          }

          // Fence local joins and mutations in explicit "promoting" state until seed + activation complete.
          // Persist the prepared Yjs state under durable "local" authority so crash recovery stays fail-closed.
          yield* upsertRoomAuthorityRowLocked({
            artifactId: loaded.artifact.id,
            projectId: input.projectId,
            authority: "local",
            relayShareId: null,
            yjsState,
            lastCheckpointVersion: loaded.version.version,
          });
          authorityTransitions.set(loaded.artifact.id, "promoting");

          return {
            loaded,
            yjsState,
            currentVersion: loaded.version.version,
          };
        }),
      );
      yield* deliverOutsideLock(deliveries);
      return prepared;
    });

  const abortPromotionToLocal: CanvasRoomService["Service"]["abortPromotionToLocal"] = Effect.fn(
    "CanvasRoomService.abortPromotionToLocal",
  )(function* (input) {
    yield* withArtifactLock(
      input.artifactId,
      Effect.sync(() => {
        if (authorityTransitions.get(input.artifactId) === "promoting") {
          authorityTransitions.delete(input.artifactId);
        }
      }),
    );
  });

  const commitRelayAuthority: CanvasRoomService["Service"]["commitRelayAuthority"] = Effect.fn(
    "CanvasRoomService.commitRelayAuthority",
  )(function* (input) {
    const deliveries: Array<OutboundDelivery> = [];
    const result = yield* withArtifactLock(
      input.artifactId,
      Effect.gen(function* () {
        const existingRow = yield* loadRoomRow(input.artifactId);
        const currentAuth = effectiveAuthority(input.artifactId, existingRow);
        if (
          currentAuth !== "promoting" &&
          !(
            (currentAuth === "relay" || currentAuth === "handing_back") &&
            existingRow?.relay_share_id === input.shareId
          )
        ) {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: input.artifactId,
            reason: `Cannot commit relay authority from state '${currentAuth}'.`,
          });
        }

        const active = rooms.get(input.artifactId);
        if (active !== undefined && active.projectId === input.projectId) {
          yield* destroyRoomLocked(active, deliveries, {
            reason: "authority_transferred_to_relay",
            checkpointIfSessionDirty: false,
          });
        }

        // Start from the Hub's trusted local seed baseline; stage any returned Relay state strictly
        // as untrusted_external so a hostile/compromised Relay cannot inject trusted provenance.
        const baselineDoc = yield* restoreRoomYDocOrFail(input.localSeedYjsState, maxDocBytes);
        return yield* Effect.gen(function* () {
          let normalizedUpdate: Uint8Array | null = null;
          if (
            input.returnedRelayYjsState !== undefined &&
            input.returnedRelayYjsState.byteLength > 0
          ) {
            const staged = stageAndValidateCanvasYjsUpdate(
              baselineDoc,
              input.returnedRelayYjsState,
              {
                actorTrustLevel: "untrusted_external",
                maxDocBytes,
                mode: "full_state",
              },
            );
            if (!staged.ok) {
              return yield* new ProjectHubValidationError({
                field: "yjsState",
                reason: `Relay seed response failed provenance validation: ${staged.message}`,
              });
            }
            applyVerifiedCanvasYjsUpdate(baselineDoc, staged.appliedUpdate, "relay:seed-merge");
            if (staged.normalized) {
              normalizedUpdate = staged.appliedUpdate;
            }
          }

          const canonicalState = encodeCanvasYDocState(baselineDoc);
          yield* upsertRoomAuthorityRowLocked({
            artifactId: input.artifactId,
            projectId: input.projectId,
            authority: "relay",
            relayShareId: input.shareId,
            yjsState: canonicalState,
            lastCheckpointVersion: input.checkpointVersion,
          });
          authorityTransitions.delete(input.artifactId);
          return { normalizedUpdate };
        }).pipe(Effect.ensuring(Effect.sync(() => baselineDoc.destroy())));
      }),
    );
    yield* deliverOutsideLock(deliveries);
    return result;
  });

  const beginHandbackFromRelay: CanvasRoomService["Service"]["beginHandbackFromRelay"] = Effect.fn(
    "CanvasRoomService.beginHandbackFromRelay",
  )(function* (input) {
    yield* withArtifactLock(
      input.artifactId,
      Effect.gen(function* () {
        const row = yield* loadRoomRow(input.artifactId);
        const currentAuth = effectiveAuthority(input.artifactId, row);
        if (
          row === null ||
          row.project_id !== input.projectId ||
          (currentAuth !== "relay" && currentAuth !== "handing_back") ||
          row.relay_share_id !== input.shareId
        ) {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: input.artifactId,
            reason: "Canvas room is not owned by this Relay share.",
          });
        }
        authorityTransitions.set(input.artifactId, "handing_back");
      }),
    );
  });

  const abortHandbackToRelay: CanvasRoomService["Service"]["abortHandbackToRelay"] = Effect.fn(
    "CanvasRoomService.abortHandbackToRelay",
  )(function* (input) {
    yield* withArtifactLock(
      input.artifactId,
      Effect.gen(function* () {
        const row = yield* loadRoomRow(input.artifactId);
        if (
          row === null ||
          row.project_id !== input.projectId ||
          authorityTransitions.get(input.artifactId) !== "handing_back" ||
          row.relay_share_id !== input.shareId
        ) {
          return;
        }
        authorityTransitions.delete(input.artifactId);
      }),
    );
  });

  const applyFinalRelayStateLocked = Effect.fn("CanvasRoomService.applyFinalRelayStateLocked")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly finalRelayYjsState: Uint8Array | null;
      readonly nextAuthority: "handing_back" | "local";
    }) {
      const existingRow = yield* loadRoomRow(input.artifactId);
      const currentAuth = effectiveAuthority(input.artifactId, existingRow);
      if (
        existingRow === null ||
        existingRow.project_id !== input.projectId ||
        (currentAuth !== "relay" && currentAuth !== "handing_back") ||
        existingRow.relay_share_id !== input.shareId
      ) {
        return yield* new ProjectHubConflictError({
          entity: "CanvasRoom",
          id: input.artifactId,
          reason: `Cannot hand back canvas room: authority='${currentAuth}', shareId='${existingRow?.relay_share_id ?? "none"}'.`,
        });
      }

      const currentLoaded = yield* artifacts.read(input.projectId, input.artifactId);
      if (currentLoaded.artifact.kind !== "canvas") {
        return yield* new ProjectHubValidationError({
          field: "artifactId",
          reason: `Artifact '${currentLoaded.artifact.slug}' is not a canvas.`,
        });
      }
      const validatedLatest = validateCanvasDocument(currentLoaded.content);
      if (!validatedLatest.ok) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: validatedLatest.message,
        });
      }

      const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(existingRow.yjs_state), maxDocBytes);
      return yield* Effect.gen(function* () {
        let latestVersion = currentLoaded.version.version;

        if (input.finalRelayYjsState !== null && input.finalRelayYjsState.byteLength > 0) {
          const staged = stageAndValidateCanvasYjsUpdate(ydoc, input.finalRelayYjsState, {
            actorTrustLevel: "untrusted_external",
            maxDocBytes,
            mode: "full_state",
          });
          if (!staged.ok) {
            return yield* new ProjectHubValidationError({
              field: "finalRelayYjsState",
              reason: `Final Relay canvas state failed validation: ${staged.message}`,
            });
          }
          applyVerifiedCanvasYjsUpdate(ydoc, staged.appliedUpdate, "relay:demote-final");
        }

        if (currentLoaded.artifact.archivedAt === null) {
          const canonicalDoc = readCanvasFromYDoc(ydoc);
          const serialized = encodeJson(canonicalDoc);
          if (serialized !== currentLoaded.content) {
            const published = yield* artifacts.publish({
              projectId: input.projectId,
              slug: currentLoaded.artifact.slug,
              title: currentLoaded.artifact.title,
              kind: "canvas",
              mimeType: currentLoaded.artifact.mimeType,
              summary: currentLoaded.artifact.summary,
              tags: currentLoaded.artifact.tags,
              pinned: currentLoaded.artifact.pinned,
              content: serialized,
              changeNote: "Auto-checkpoint (external canvas edit)",
              expectedVersion: currentLoaded.version.version,
              canvasPublishMeta: {
                origin: "relay:demote-final",
                skipRoomSync: true,
              },
            });
            latestVersion = published.version.version;
          }
        }

        yield* upsertRoomAuthorityRowLocked({
          artifactId: input.artifactId,
          projectId: input.projectId,
          authority: input.nextAuthority === "local" ? "local" : "relay",
          relayShareId: input.nextAuthority === "local" ? null : input.shareId,
          yjsState: encodeCanvasYDocState(ydoc),
          lastCheckpointVersion: latestVersion,
        });
        if (input.nextAuthority === "local") {
          authorityTransitions.delete(input.artifactId);
        } else {
          authorityTransitions.set(input.artifactId, "handing_back");
        }
        return { version: latestVersion };
      }).pipe(Effect.ensuring(Effect.sync(() => ydoc.destroy())));
    },
  );

  const applyHandbackFinalState: CanvasRoomService["Service"]["applyHandbackFinalState"] =
    Effect.fn("CanvasRoomService.applyHandbackFinalState")(function* (input) {
      return yield* withArtifactLock(
        input.artifactId,
        applyFinalRelayStateLocked({
          projectId: input.projectId,
          artifactId: input.artifactId,
          shareId: input.shareId,
          finalRelayYjsState: input.finalRelayYjsState,
          nextAuthority: "handing_back",
        }),
      );
    });

  const loadRelayBridgeYjsState: CanvasRoomService["Service"]["loadRelayBridgeYjsState"] =
    Effect.fn("CanvasRoomService.loadRelayBridgeYjsState")(function* (input) {
      return yield* withArtifactLock(
        input.artifactId,
        Effect.gen(function* () {
          const row = yield* loadRoomRow(input.artifactId);
          const auth = effectiveAuthority(input.artifactId, row);
          const allowedAuth =
            auth === "relay" || (input.allowHandingBack === true && auth === "handing_back");
          if (
            row === null ||
            row.project_id !== input.projectId ||
            !allowedAuth ||
            row.relay_share_id !== input.shareId
          ) {
            return null;
          }
          const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
          try {
            return {
              yjsState: encodeCanvasYDocState(ydoc),
              stateVector: encodeCanvasYDocStateVector(ydoc),
              lastCheckpointVersion: Number(row.last_checkpoint_version),
            };
          } finally {
            ydoc.destroy();
          }
        }),
      );
    });

  const computeRelayBridgeDiff: CanvasRoomService["Service"]["computeRelayBridgeDiff"] = Effect.fn(
    "CanvasRoomService.computeRelayBridgeDiff",
  )(function* (input) {
    return yield* withArtifactLock(
      input.artifactId,
      Effect.gen(function* () {
        const row = yield* loadRoomRow(input.artifactId);
        if (
          row === null ||
          row.project_id !== input.projectId ||
          row.room_authority !== "relay" ||
          row.relay_share_id !== input.shareId
        ) {
          return null;
        }
        const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
        try {
          return tryEncodeStateDiff(ydoc, input.remoteStateVector);
        } finally {
          ydoc.destroy();
        }
      }),
    );
  });

  const applyRelayInboundUpdate: CanvasRoomService["Service"]["applyRelayInboundUpdate"] =
    Effect.fn("CanvasRoomService.applyRelayInboundUpdate")(function* (input) {
      return yield* withArtifactLock(
        input.artifactId,
        Effect.gen(function* () {
          const row = yield* loadRoomRow(input.artifactId);
          if (
            row === null ||
            row.project_id !== input.projectId ||
            effectiveAuthority(input.artifactId, row) !== "relay" ||
            row.relay_share_id !== input.shareId
          ) {
            return {
              applied: false,
              normalized: false,
              normalizedUpdate: null,
              checkpointedVersion: null,
              errorCode: "room_closed" as const,
              errorMessage: "Canvas room is no longer owned by this Relay share.",
            };
          }

          const ydoc = yield* restoreRoomYDocOrFail(toUint8Array(row.yjs_state), maxDocBytes);
          return yield* Effect.gen(function* () {
            // Decision 3A defense-in-depth: ALL Relay -> Hub updates are validated as untrusted_external.
            const staged = stageAndValidateCanvasYjsUpdate(ydoc, input.updateBytes, {
              actorTrustLevel: "untrusted_external",
              maxDocBytes,
              mode: input.mode,
            });
            if (!staged.ok) {
              return {
                applied: false,
                normalized: false,
                normalizedUpdate: null,
                checkpointedVersion: null,
                errorCode: staged.code,
                errorMessage: staged.message,
              };
            }

            applyVerifiedCanvasYjsUpdate(ydoc, staged.appliedUpdate, "relay:external");
            let checkpointVersion = Number(row.last_checkpoint_version);
            let checkpointedVersion: number | null = null;

            if (input.checkpointNow === true) {
              const currentLoaded = yield* artifacts.read(input.projectId, input.artifactId);
              if (
                currentLoaded.artifact.archivedAt === null &&
                currentLoaded.artifact.kind === "canvas"
              ) {
                const canonicalDoc = readCanvasFromYDoc(ydoc);
                const serialized = encodeJson(canonicalDoc);
                if (serialized !== currentLoaded.content) {
                  // Direct artifact publish with skipRoomSync: true — NEVER calls board.post or wakes Coordinator.
                  const published = yield* artifacts.publish({
                    projectId: input.projectId,
                    slug: currentLoaded.artifact.slug,
                    title: currentLoaded.artifact.title,
                    kind: "canvas",
                    mimeType: currentLoaded.artifact.mimeType,
                    summary: currentLoaded.artifact.summary,
                    tags: currentLoaded.artifact.tags,
                    pinned: currentLoaded.artifact.pinned,
                    content: serialized,
                    changeNote: "Auto-checkpoint (external canvas edit)",
                    expectedVersion: currentLoaded.version.version,
                    canvasPublishMeta: {
                      origin: "relay:external",
                      skipRoomSync: true,
                    },
                  });
                  checkpointVersion = published.version.version;
                  checkpointedVersion = published.version.version;
                } else {
                  checkpointVersion = currentLoaded.version.version;
                }
              }
            }

            yield* upsertRoomAuthorityRowLocked({
              artifactId: input.artifactId,
              projectId: input.projectId,
              authority: "relay",
              relayShareId: input.shareId,
              yjsState: encodeCanvasYDocState(ydoc),
              lastCheckpointVersion: checkpointVersion,
            });

            return {
              applied: true,
              normalized: staged.normalized,
              normalizedUpdate: staged.normalized ? staged.appliedUpdate : null,
              checkpointedVersion,
            };
          }).pipe(Effect.ensuring(Effect.sync(() => ydoc.destroy())));
        }),
      );
    });

  const commitLocalAuthority: CanvasRoomService["Service"]["commitLocalAuthority"] = Effect.fn(
    "CanvasRoomService.commitLocalAuthority",
  )(function* (input) {
    return yield* withArtifactLock(
      input.artifactId,
      applyFinalRelayStateLocked({
        projectId: input.projectId,
        artifactId: input.artifactId,
        shareId: input.shareId,
        finalRelayYjsState: input.finalRelayYjsState ?? null,
        nextAuthority: "local",
      }),
    );
  });

  return CanvasRoomService.of({
    authorizeJoin,
    handleSocket,
    withArtifactRoomLock,
    flushCheckpoint,
    getRoomInfo,
    getRoomAuthority,
    readLiveDocument,
    closeRoom,
    registerRelayForwarder,
    prepareLocalToRelayHandoff,
    abortPromotionToLocal,
    commitRelayAuthority,
    beginHandbackFromRelay,
    abortHandbackToRelay,
    applyHandbackFinalState,
    loadRelayBridgeYjsState,
    computeRelayBridgeDiff,
    applyRelayInboundUpdate,
    commitLocalAuthority,
  });
});

export const layer = Layer.effect(CanvasRoomService, make());

export const layerWithOptions = (options: CanvasRoomServiceOptions) =>
  Layer.effect(CanvasRoomService, make(options));

export const canvasRoomRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessionsOpt = yield* Effect.serviceOption(SessionStore.SessionStore);
    const canvasRoomsOpt = yield* Effect.serviceOption(CanvasRoomService);

    return HttpRouter.add(
      "GET",
      CANVAS_ROOM_WS_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const sessionResult = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (sessionResult._tag === "Failure") {
          return HttpServerResponse.empty({ status: 401 });
        }
        const session = sessionResult.success;
        if (isForbiddenCanvasSubject(session.subject)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        const canWrite = session.scopes.includes(AuthOrchestrationOperateScope);
        const canRead = canWrite || session.scopes.includes(AuthOrchestrationReadScope);
        if (!canRead) {
          return HttpServerResponse.empty({ status: 403 });
        }
        if (Option.isNone(canvasRoomsOpt)) {
          return HttpServerResponse.empty({ status: 503 });
        }
        const urlOpt = requestUrl(request);
        if (Option.isNone(urlOpt)) {
          return HttpServerResponse.empty({ status: 400 });
        }
        const rawProjectId = urlOpt.value.searchParams.get("projectId")?.trim() ?? "";
        const rawArtifactId = urlOpt.value.searchParams.get("artifactId")?.trim() ?? "";
        const rawLabel = urlOpt.value.searchParams.get("label") ?? undefined;
        if (rawProjectId.length === 0 || rawArtifactId.length === 0) {
          return HttpServerResponse.empty({ status: 400 });
        }
        const projectId = ProjectId.make(rawProjectId);
        const authJoinResult = yield* canvasRoomsOpt.value
          .authorizeJoin({ projectId, artifactId: rawArtifactId })
          .pipe(Effect.result);
        if (authJoinResult._tag === "Failure") {
          const err = authJoinResult.failure;
          switch (err._tag) {
            case "ProjectHubNotEnabledError":
            case "ProjectHubNotFoundError":
              return HttpServerResponse.empty({ status: 404 });
            case "ProjectHubValidationError":
              return HttpServerResponse.empty({ status: 400 });
            case "ProjectHubConflictError":
              return HttpServerResponse.empty({
                status: err.reason.includes("maximum") ? 429 : 409,
              });
            default:
              return HttpServerResponse.empty({ status: 500 });
          }
        }

        // Disable permessage-deflate negotiation and hook ws receiver maxPayload BEFORE lazy upgrade runs.
        const incoming = stripCanvasRoomExtensions(request);
        attachCanvasRoomReceiverMaxPayloadHook(incoming, CANVAS_ROOM_MAX_WS_PAYLOAD_BYTES);
        const socket = yield* request.upgrade;

        const sessionInvalidated = Option.isSome(sessionsOpt)
          ? sessionsOpt.value
              .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
              .pipe(Effect.ignore)
          : undefined;
        yield* canvasRoomsOpt.value
          .handleSocket(socket, {
            projectId,
            artifactId: authJoinResult.success.artifactId,
            label: rawLabel ?? session.subject,
            canWrite,
            trustLevel: "trusted_owner",
            ...(sessionInvalidated !== undefined ? { sessionInvalidated } : {}),
          })
          .pipe(Effect.scoped, Effect.ignore);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
