import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { B3CanvasTrustLevel } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_AGENT_PRESENCE_TTL_MS,
  CANVAS_IDLE_CHECKPOINT_MS,
  CANVAS_ROOM_CLOSE_CODES,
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
  applyCanvasDocumentDiffCapturingUpdate,
  applyCanvasDocumentDiffToYDoc,
  applyVerifiedCanvasYjsUpdate,
  createCanvasYDoc,
  decodeCanvasRoomFrame,
  decodeCanvasYDocFromState,
  encodeCanvasRoomFrame,
  encodeCanvasYDocDiff,
  encodeCanvasYDocState,
  encodeCanvasYDocStateVector,
  readCanvasFromYDoc,
  stageAndValidateCanvasYjsUpdate,
  type CanvasRoomFrame,
} from "@t3tools/shared/canvasYjs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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

const DEFAULT_RATE_LIMIT_BURST = 30;
const DEFAULT_RATE_LIMIT_PER_SECOND = 15;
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

interface RoomPeer {
  readonly peerId: string;
  readonly origin: string;
  readonly label: string;
  readonly color: string;
  readonly canWrite: boolean;
  readonly trustLevel: B3CanvasTrustLevel;
  readonly writer: (chunk: Uint8Array | string | Socket.CloseEvent) => Effect.Effect<void>;
  closed: boolean;
  tokens: number;
  lastRefillMs: number;
}

interface ActiveCanvasRoom {
  readonly artifactId: string;
  readonly projectId: ProjectId;
  readonly slug: string;
  readonly authority: CanvasRoomAuthority;
  readonly sem: Semaphore.Semaphore;
  readonly ydoc: ReturnType<typeof createCanvasYDoc>;
  readonly peers: Map<string, RoomPeer>;
  readonly peerPresence: Map<string, CanvasPresenceActor>;
  readonly agentPresence: Map<string, CanvasPresenceActor>;
  readonly agentPresenceTimers: Map<string, Fiber.Fiber<void, never>>;
  state: CanvasRoomLifecycleState;
  dirty: boolean;
  yjsPersistDirty: boolean;
  lastCheckpointVersion: number;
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
    readonly flushCheckpoint: (
      projectId: ProjectId,
      artifactId: string,
    ) => Effect.Effect<
      { readonly checkpointed: boolean; readonly version: number | null },
      ProjectHubDomainError
    >;
    readonly getRoomInfo: (artifactId: string) => Effect.Effect<CanvasRoomSnapshotInfo | null>;
    readonly closeRoom: (artifactId: string, reason: string) => Effect.Effect<void>;
  }
>()("t3/projectHub/CanvasRoomService") {}

function encodeFrameOrNull(frame: CanvasRoomFrame, maxFrameBytes: number): Uint8Array | null {
  try {
    return encodeCanvasRoomFrame(frame, maxFrameBytes);
  } catch {
    return null;
  }
}

function tryRestoreRoomYDoc(
  bytes: Uint8Array,
  maxDocBytes: number,
): ReturnType<typeof createCanvasYDoc> | null {
  try {
    const candidate = decodeCanvasYDocFromState(bytes, maxDocBytes);
    readCanvasFromYDoc(candidate);
    return candidate;
  } catch {
    return null;
  }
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
  const maxPeers = options.maxPeers ?? MAX_CANVAS_ROOM_PEERS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_YJS_FRAME_BYTES;
  const maxDocBytes = options.maxDocBytes ?? MAX_YJS_DOC_BYTES;
  const rateLimitBurst = options.rateLimitBurst ?? DEFAULT_RATE_LIMIT_BURST;
  const rateLimitPerSecond = options.rateLimitPerSecond ?? DEFAULT_RATE_LIMIT_PER_SECOND;

  const rooms = new Map<string, ActiveCanvasRoom>();
  const roomInitLocks = new Map<string, { readonly sem: Semaphore.Semaphore; active: number }>();

  const withRoomInitLock = <A, E, R>(
    artifactId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let entry = roomInitLocks.get(artifactId);
      if (entry === undefined) {
        entry = { sem: Semaphore.makeUnsafe(1), active: 0 };
        roomInitLocks.set(artifactId, entry);
      }
      entry.active += 1;
      return entry.sem
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              entry.active -= 1;
              if (entry.active === 0 && roomInitLocks.get(artifactId) === entry) {
                roomInitLocks.delete(artifactId);
              }
            }),
          ),
        );
    });

  // Shares caller span; lightweight frame encoding and bounded write helper.
  const sendFrameToPeer = Effect.fnUntraced(function* (peer: RoomPeer, frame: CanvasRoomFrame) {
    if (peer.closed) return;
    const encoded = encodeFrameOrNull(frame, maxFrameBytes);
    if (encoded === null) {
      // Fallback fatal error frame if an outbound update itself exceeds the frame ceiling.
      const errBytes = encodeCanvasRoomFrame(
        {
          type: "error",
          payload: {
            code: "frame_too_large",
            message: "Canvas update exceeds maximum frame size.",
            fatal: true,
          },
        },
        maxFrameBytes,
      );
      yield* peer.writer(errBytes).pipe(Effect.ignore);
      peer.closed = true;
      yield* peer
        .writer(new Socket.CloseEvent(CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG, "Frame too large"))
        .pipe(Effect.ignore);
      return;
    }
    yield* peer.writer(encoded).pipe(Effect.ignore);
  });

  const sendErrorToPeer = Effect.fnUntraced(function* (
    peer: RoomPeer,
    code: CanvasRoomErrorCode,
    message: string,
    fatal: boolean,
    closeCode?: number,
  ) {
    if (peer.closed) return;
    yield* sendFrameToPeer(peer, {
      type: "error",
      payload: { code, message, fatal },
    });
    if (fatal) {
      peer.closed = true;
      yield* peer
        .writer(
          new Socket.CloseEvent(
            closeCode ?? CANVAS_ROOM_CLOSE_CODES.POLICY_VIOLATION,
            message.slice(0, 120),
          ),
        )
        .pipe(Effect.ignore);
    }
  });

  const buildPresenceSnapshot = (room: ActiveCanvasRoom): ReadonlyArray<CanvasPresenceActor> => [
    ...room.peerPresence.values(),
    ...room.agentPresence.values(),
  ];

  const broadcastFrame = Effect.fnUntraced(function* (
    room: ActiveCanvasRoom,
    frame: CanvasRoomFrame,
    excludePeerId?: string,
  ) {
    for (const peer of room.peers.values()) {
      if (peer.closed || peer.peerId === excludePeerId) continue;
      yield* sendFrameToPeer(peer, frame);
    }
  });

  const broadcastAwareness = Effect.fnUntraced(function* (
    room: ActiveCanvasRoom,
    excludePeerId?: string,
  ) {
    const snapshot = { actors: [...buildPresenceSnapshot(room)] };
    yield* broadcastFrame(room, { type: "awareness", snapshot }, excludePeerId);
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

  const persistYjsStateLocked = Effect.fn("CanvasRoomService.persistYjsState")(function* (
    room: ActiveCanvasRoom,
  ) {
    const yjsState = encodeCanvasYDocState(room.ydoc);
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
          ${room.artifactId},
          ${room.projectId},
          ${room.authority},
          ${null},
          ${yjsState},
          ${room.lastCheckpointVersion},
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
    room.yjsPersistDirty = false;
  });

  const checkpointRoomLocked = Effect.fn("CanvasRoomService.checkpointRoom")(function* (
    room: ActiveCanvasRoom,
  ): Effect.fn.Return<
    { readonly checkpointed: boolean; readonly version: number | null },
    ProjectHubDomainError
  > {
    if (!room.dirty) {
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
      const currentLoaded = yield* artifacts.read(room.projectId, room.artifactId);
      if (currentLoaded.artifact.archivedAt !== null || currentLoaded.artifact.kind !== "canvas") {
        room.dirty = false;
        return { checkpointed: false, version: null };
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
        room.dirty = false;
        room.lastCheckpointVersion = currentLoaded.version.version;
        yield* persistYjsStateLocked(room);
        return { checkpointed: false, version: currentLoaded.version.version };
      }

      const published = yield* artifacts.publish({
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
        expectedVersion: currentLoaded.version.version,
        canvasPublishMeta: {
          origin: "room:checkpoint",
          skipRoomSync: true,
        },
      });

      room.dirty = false;
      room.lastCheckpointVersion = published.version.version;
      yield* persistYjsStateLocked(room);
      return { checkpointed: true, version: published.version.version };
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
        room.sem.withPermits(1)(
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
        room.sem.withPermits(1)(
          Effect.suspend(() => {
            room.idleTimerFiber = null;
            if (room.state === "closing" || !room.dirty) return Effect.void;
            return checkpointRoomLocked(room).pipe(Effect.ignore);
          }),
        ),
      ),
      Effect.forkIn(serviceScope),
    );
    room.idleTimerFiber = fiber;
  });

  const destroyRoomLocked = Effect.fnUntraced(function* (room: ActiveCanvasRoom, reason?: string) {
    room.state = "closing";
    yield* cancelRoomTimers(room);
    if (reason !== undefined && room.peers.size > 0) {
      yield* broadcastFrame(room, {
        type: "room_closed",
        payload: { reason },
      });
    }
    for (const peer of room.peers.values()) {
      if (!peer.closed) {
        peer.closed = true;
        yield* peer
          .writer(
            new Socket.CloseEvent(
              CANVAS_ROOM_CLOSE_CODES.NORMAL,
              (reason ?? "Room closed").slice(0, 120),
            ),
          )
          .pipe(Effect.ignore);
      }
    }
    room.peers.clear();
    room.peerPresence.clear();
    room.agentPresence.clear();
    if (room.dirty || room.yjsPersistDirty) {
      yield* checkpointRoomLocked(room).pipe(Effect.ignore);
    }
    if (rooms.get(room.artifactId) === room) {
      rooms.delete(room.artifactId);
    }
    room.ydoc.destroy();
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
    if (row !== null && row.room_authority !== "local") {
      return yield* new ProjectHubConflictError({
        entity: "CanvasRoom",
        id: loaded.artifact.id,
        reason: `Canvas room is owned by '${row.room_authority}' authority.`,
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

  const getOrHydrateRoom = Effect.fn("CanvasRoomService.getOrHydrateRoom")(function* (
    projectId: ProjectId,
    artifactIdOrSlug: string,
  ) {
    const config = yield* configService.get(projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId });
    }
    const resolvedMeta = yield* artifacts.resolveArtifactAndVersion(projectId, artifactIdOrSlug);
    const artifactId = resolvedMeta.artifact.id;

    return yield* withRoomInitLock(
      artifactId,
      Effect.gen(function* () {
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
        if (row !== null && row.room_authority !== "local") {
          return yield* new ProjectHubConflictError({
            entity: "CanvasRoom",
            id: loaded.artifact.id,
            reason: `Canvas room is owned by '${row.room_authority}' authority.`,
          });
        }

        let ydoc: ReturnType<typeof createCanvasYDoc>;
        let dirty = false;
        let needsPersist = false;

        if (row !== null) {
          const restored = tryRestoreRoomYDoc(toUint8Array(row.yjs_state), maxDocBytes);

          if (restored === null) {
            ydoc = createCanvasYDoc(latestDoc, "server:hydrate");
            needsPersist = true;
          } else {
            ydoc = restored;
            const storedVersion = Number(row.last_checkpoint_version);
            if (storedVersion < loaded.artifact.currentVersion) {
              applyCanvasDocumentDiffToYDoc(ydoc, latestDoc, "server:hydrate");
              needsPersist = true;
            } else {
              const currentInYdoc = encodeJson(readCanvasFromYDoc(ydoc));
              if (currentInYdoc !== encodeJson(latestDoc)) {
                dirty = true;
              }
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
          sem: Semaphore.makeUnsafe(1),
          ydoc,
          peers: new Map(),
          peerPresence: new Map(),
          agentPresence: new Map(),
          agentPresenceTimers: new Map(),
          state: "idle",
          dirty,
          yjsPersistDirty: needsPersist,
          lastCheckpointVersion: loaded.artifact.currentVersion,
          persistTimerFiber: null,
          idleTimerFiber: null,
        };

        if (needsPersist) {
          yield* persistYjsStateLocked(room);
        }

        rooms.set(room.artifactId, room);
        return room;
      }),
    );
  });

  const syncCommittedCanvasVersion = Effect.fn("CanvasRoomService.syncCommittedCanvasVersion")(
    function* (event: ProjectArtifactService.CanvasPublishedEvent) {
      const room = rooms.get(event.published.artifact.id);
      if (room === undefined || room.state === "closing" || room.authority !== "local") {
        return;
      }
      const validated = validateCanvasDocument(event.published.content);
      if (!validated.ok) return;

      yield* room.sem.withPermits(1)(
        Effect.gen(function* () {
          if (room.state === "closing") return;
          if (event.published.version.version <= room.lastCheckpointVersion) {
            return;
          }

          const origin =
            event.meta.origin ??
            (event.meta.actorId ? `agent:${event.meta.actorId}` : "server:publish");
          const delta = applyCanvasDocumentDiffCapturingUpdate(
            room.ydoc,
            validated.document,
            origin,
          );
          room.lastCheckpointVersion = event.published.version.version;
          room.dirty = false;
          room.yjsPersistDirty = true;

          if (room.idleTimerFiber !== null) {
            yield* Fiber.interrupt(room.idleTimerFiber).pipe(Effect.ignore);
            room.idleTimerFiber = null;
          }

          yield* persistYjsStateLocked(room).pipe(Effect.ignore);

          if (delta !== null && delta.byteLength > 0 && room.peers.size > 0) {
            yield* broadcastFrame(room, { type: "update", update: delta });
          }

          if (event.meta.actorKind === "agent" && room.peers.size > 0) {
            const actorId = event.meta.actorId?.trim() || "agent:coordinator";
            const updatedAt = yield* nowIso;
            const presence: CanvasPresenceActor = {
              actorId,
              actorKind: "agent",
              label: sanitizeLabel(event.meta.actorLabel, "Coordinator", MAX_LABEL_CHARS),
              color: AGENT_PRESENCE_COLOR,
              trustLevel: "trusted_owner",
              ...(event.meta.selectedElementId !== undefined
                ? { selectedElementId: event.meta.selectedElementId }
                : {}),
              ...(event.meta.statusLabel !== undefined
                ? { statusLabel: event.meta.statusLabel }
                : {}),
              updatedAt,
            };
            room.agentPresence.set(actorId, presence);
            const existingTimer = room.agentPresenceTimers.get(actorId);
            if (existingTimer !== undefined) {
              yield* Fiber.interrupt(existingTimer).pipe(Effect.ignore);
            }
            yield* broadcastAwareness(room);

            const clearTimer = yield* Effect.sleep(Duration.millis(agentPresenceTtlMs)).pipe(
              Effect.andThen(
                room.sem.withPermits(1)(
                  Effect.suspend(() => {
                    room.agentPresenceTimers.delete(actorId);
                    if (room.state === "closing") return Effect.void;
                    if (room.agentPresence.delete(actorId) && room.peers.size > 0) {
                      return broadcastAwareness(room);
                    }
                    return Effect.void;
                  }),
                ),
              ),
              Effect.forkIn(serviceScope),
            );
            room.agentPresenceTimers.set(actorId, clearTimer);
          }
        }),
      );
    },
  );

  const closeRoom: CanvasRoomService["Service"]["closeRoom"] = Effect.fn(
    "CanvasRoomService.closeRoom",
  )(function* (artifactId, reason) {
    const room = rooms.get(artifactId);
    if (room === undefined) return;
    yield* room.sem.withPermits(1)(destroyRoomLocked(room, reason));
  });

  const flushCheckpoint: CanvasRoomService["Service"]["flushCheckpoint"] = Effect.fn(
    "CanvasRoomService.flushCheckpoint",
  )(function* (projectId, artifactId) {
    const room = rooms.get(artifactId);
    if (room === undefined || room.projectId !== projectId) {
      return { checkpointed: false, version: null };
    }
    return yield* room.sem.withPermits(1)(
      Effect.suspend(() => {
        if (room.state === "closing") {
          return Effect.succeed({ checkpointed: false, version: room.lastCheckpointVersion });
        }
        return checkpointRoomLocked(room);
      }),
    );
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
        dirty: room.dirty,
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

    const room = yield* getOrHydrateRoom(input.projectId, input.artifactId);
    const peerId = input.peerId?.trim() || `peer:${yield* nextUuid()}`;
    const label = sanitizeLabel(input.label, "Collaborator", MAX_LABEL_CHARS);
    const color = colorForPeerId(peerId);
    const trustLevel: B3CanvasTrustLevel = input.trustLevel ?? "trusted_owner";
    const nowMs = yield* Clock.currentTimeMillis;

    const peer: RoomPeer = {
      peerId,
      origin: `peer:${peerId}`,
      label,
      color,
      canWrite: input.canWrite,
      trustLevel,
      writer: (chunk) => writer.write(chunk).pipe(Effect.ignore),
      closed: false,
      tokens: rateLimitBurst,
      lastRefillMs: nowMs,
    };

    const joined = yield* room.sem.withPermits(1)(
      Effect.gen(function* () {
        if (room.state === "closing") {
          yield* sendErrorToPeer(
            peer,
            "room_closed",
            "Canvas room is closing.",
            true,
            CANVAS_ROOM_CLOSE_CODES.NORMAL,
          );
          return false;
        }
        if (room.peers.size >= maxPeers) {
          yield* sendErrorToPeer(
            peer,
            "room_full",
            `Canvas room reached maximum of ${maxPeers} connected peers.`,
            true,
            CANVAS_ROOM_CLOSE_CODES.ROOM_FULL,
          );
          return false;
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
        yield* sendFrameToPeer(peer, { type: "sync_step_1", stateVector });
        yield* sendFrameToPeer(peer, { type: "sync_step_2", update: fullState });
        yield* sendFrameToPeer(peer, {
          type: "awareness",
          snapshot: { actors: [...buildPresenceSnapshot(room)] },
        });
        yield* broadcastAwareness(room, peer.peerId);
        return true;
      }),
    );

    if (!joined) {
      return;
    }

    // Ensure peer removal + last-peer-leave checkpoint runs on any exit path.
    yield* Scope.addFinalizer(
      socketScope,
      room.sem
        .withPermits(1)(
          Effect.gen(function* () {
            peer.closed = true;
            const removed = room.peers.delete(peer.peerId);
            room.peerPresence.delete(peer.peerId);
            if (!removed) return;
            if (room.peers.size > 0) {
              yield* broadcastAwareness(room);
              return;
            }
            if (room.state !== "closing") {
              yield* destroyRoomLocked(room);
            }
          }),
        )
        .pipe(Effect.ignore),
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

    // Per-frame handler (shares handleSocket span).
    const processRawFrame = Effect.fnUntraced(function* (raw: string | Uint8Array) {
      if (peer.closed) return;

      const allowed = yield* consumeRateToken();
      if (!allowed) {
        yield* sendErrorToPeer(
          peer,
          "rate_limited",
          "Too many canvas room messages.",
          true,
          CANVAS_ROOM_CLOSE_CODES.RATE_LIMITED,
        );
        return;
      }

      if (typeof raw === "string") {
        yield* sendErrorToPeer(peer, "invalid_frame", "Canvas room expects binary frames.", false);
        return;
      }

      const decoded = decodeCanvasRoomFrame(raw, maxFrameBytes);
      if (!decoded.ok) {
        const isTooLarge = decoded.reason === "frame_too_large";
        yield* sendErrorToPeer(
          peer,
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
          yield* sendFrameToPeer(peer, { type: "pong" });
          return;
        }
        case "pong":
        case "error":
        case "room_closed":
          return;
        case "sync_step_1": {
          yield* room.sem.withPermits(1)(
            Effect.gen(function* () {
              if (peer.closed || room.state === "closing") return;
              const diff = tryEncodeStateDiff(room.ydoc, frame.stateVector);
              if (diff === null) {
                yield* sendErrorToPeer(
                  peer,
                  "invalid_frame",
                  "Malformed Yjs state vector in SYNC_STEP_1.",
                  false,
                );
                return;
              }
              yield* sendFrameToPeer(peer, { type: "sync_step_2", update: diff });
            }),
          );
          return;
        }
        case "sync_step_2":
        case "update": {
          if (!peer.canWrite) {
            yield* sendErrorToPeer(
              peer,
              "read_only",
              "Read-only session cannot modify canvas.",
              false,
            );
            return;
          }
          if (frame.update.byteLength === 0) return;
          yield* room.sem.withPermits(1)(
            Effect.gen(function* () {
              if (peer.closed || room.state === "closing") return;
              const staged = stageAndValidateCanvasYjsUpdate(room.ydoc, frame.update, {
                actorTrustLevel: peer.trustLevel,
                maxDocBytes,
              });
              if (!staged.ok) {
                const fatal = staged.code === "doc_too_large";
                yield* sendErrorToPeer(
                  peer,
                  staged.code,
                  staged.message,
                  fatal,
                  fatal ? CANVAS_ROOM_CLOSE_CODES.QUOTA_EXCEEDED : undefined,
                );
                return;
              }
              applyVerifiedCanvasYjsUpdate(room.ydoc, staged.appliedUpdate, peer.origin);
              room.dirty = true;
              room.yjsPersistDirty = true;

              yield* broadcastFrame(
                room,
                { type: "update", update: staged.appliedUpdate },
                staged.normalized ? undefined : peer.peerId,
              );
              yield* schedulePersistDebounceLocked(room);
              yield* scheduleIdleCheckpointLocked(room);
            }),
          );
          return;
        }
        case "awareness": {
          const incoming = frame.snapshot.actors[0];
          if (incoming === undefined) return;
          yield* room.sem.withPermits(1)(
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
              yield* broadcastAwareness(room, peer.peerId);
            }),
          );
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
              sendErrorToPeer(
                peer,
                "revoked",
                "Session was revoked.",
                true,
                CANVAS_ROOM_CLOSE_CODES.REVOKED,
              ),
            ),
          );

    yield* Effect.raceFirst(readLoop, revocationLoop).pipe(Effect.ignore);
  });

  // Subscribe to canvas publishes and archives so live rooms stay synchronized with MCP/HTTP writes.
  yield* artifacts
    .registerCanvasPublishListener(syncCommittedCanvasVersion)
    .pipe(Scope.provide(serviceScope));
  yield* artifacts
    .registerCanvasArchiveListener(({ artifactId }) => closeRoom(artifactId, "artifact_archived"))
    .pipe(Scope.provide(serviceScope));

  // Clean shutdown: flush all dirty rooms, close sockets, cancel timers, destroy Y.Docs.
  yield* Scope.addFinalizer(
    serviceScope,
    Effect.forEach(
      Array.from(rooms.values()),
      (room) =>
        room.sem.withPermits(1)(destroyRoomLocked(room, "server_shutdown")).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    ),
  );

  return CanvasRoomService.of({
    authorizeJoin,
    handleSocket,
    flushCheckpoint,
    getRoomInfo,
    closeRoom,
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
