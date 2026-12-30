import type { ShareEffectiveRole } from "@t3tools/contracts/artifactShares";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { B3CanvasDocumentV1, B3CanvasTrustLevel } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_CLOSE_CODES,
  CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX,
  CANVAS_ROOM_WS_PATH,
  CANVAS_ROOM_WS_SUBPROTOCOL,
  MAX_YJS_DOC_BYTES,
  MAX_YJS_FRAME_BYTES,
  type CanvasPresenceActor,
  type CanvasPresenceCursor,
  type CanvasRoomErrorCode,
} from "@t3tools/contracts/projectHubCanvasLive";
import type { RelayCanvasRoomTicketResponse } from "@t3tools/contracts/relay";
import {
  CanvasChunkReassembler,
  applyCanvasDocumentDiffCapturingUpdate,
  applyThreeWayCanvasPatchCapturingUpdate,
  applyVerifiedCanvasYjsUpdate,
  createActorUndoManager,
  createEmptyCanvasYDoc,
  decodeCanvasRoomFrame,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  encodeCanvasYDocDiff,
  encodeCanvasYDocStateVector,
  mergeCanvasYjsUpdates,
  readCanvasFromYDoc,
  redoActorCanvasYDoc,
  undoActorCanvasYDoc,
} from "@t3tools/shared/canvasYjs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as RemoteEnvironmentAuthorization from "./authorization/service.ts";
import type { PreparedConnection } from "./connection/model.ts";
import * as ManagedRelay from "./relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./state/environmentHttpAuth.ts";

const DEFAULT_CANVAS_RECONNECT_BASE_MS = 1_000;
const DEFAULT_CANVAS_RECONNECT_MAX_MS = 30_000;
const DEFAULT_CANVAS_AWARENESS_THROTTLE_MS = 100;
const DEFAULT_CANVAS_UPDATE_COALESCE_MS = 80;
const DEFAULT_CANVAS_MAX_RECONNECT_ATTEMPTS = 8;

export type CanvasLiveAuthority = "local" | "relay";

export type CanvasSnapshotOnlyReason =
  | "unsupported"
  | "historical"
  | "inactive"
  | "read_only_fallback";

export type CanvasConflictFallbackReason =
  | "revoked"
  | "role_downgraded"
  | "room_full"
  | "doc_too_large"
  | "frame_too_large"
  | "protocol_mismatch"
  | "rate_limited"
  | "room_closed";

export type CanvasLiveRole = ShareEffectiveRole | "local_owner";

/**
 * Explicit 5-state discriminated union for live Yjs canvas sessions:
 * SnapshotOnly -> Connecting -> SyncedLive -> Reconnecting -> ConflictFallback.
 */
export type CanvasLiveSyncMachineState =
  | {
      readonly kind: "snapshot_only";
      readonly reason: CanvasSnapshotOnlyReason;
    }
  | {
      readonly kind: "connecting";
      readonly authority: CanvasLiveAuthority;
      readonly attempt: number;
      readonly hydrated: boolean;
    }
  | {
      readonly kind: "synced_live";
      readonly authority: CanvasLiveAuthority;
      readonly canWrite: boolean;
      readonly role: CanvasLiveRole;
      readonly peers: ReadonlyArray<CanvasPresenceActor>;
    }
  | {
      readonly kind: "reconnecting";
      readonly authority: CanvasLiveAuthority;
      readonly attempt: number;
      readonly hydrated: boolean;
      readonly nextRetryAtMs: number;
      readonly lastError: string;
      readonly peers: ReadonlyArray<CanvasPresenceActor>;
    }
  | {
      readonly kind: "conflict_fallback";
      readonly reason: CanvasConflictFallbackReason;
      readonly message: string;
      readonly downgradedToReadOnly: boolean;
      readonly frozenDoc: B3CanvasDocumentV1 | null;
    };

export type CanvasLiveSyncMachineEvent =
  | {
      readonly type: "connect";
      readonly authority: CanvasLiveAuthority;
      readonly hydrated?: boolean | undefined;
    }
  | {
      readonly type: "synced";
      readonly authority: CanvasLiveAuthority;
      readonly canWrite: boolean;
      readonly role: CanvasLiveRole;
      readonly peers?: ReadonlyArray<CanvasPresenceActor> | undefined;
    }
  | {
      readonly type: "peers_updated";
      readonly peers: ReadonlyArray<CanvasPresenceActor>;
    }
  | {
      readonly type: "connection_lost";
      readonly error: string;
      readonly nowMs: number;
      readonly hydrated?: boolean | undefined;
      readonly baseBackoffMs?: number | undefined;
      readonly maxBackoffMs?: number | undefined;
    }
  | {
      readonly type: "conflict";
      readonly reason: CanvasConflictFallbackReason;
      readonly message: string;
      readonly downgradedToReadOnly: boolean;
      readonly frozenDoc: B3CanvasDocumentV1 | null;
    }
  | {
      readonly type: "disconnect";
      readonly reason: CanvasSnapshotOnlyReason;
    };

export function supportsProjectHubCanvasLive(caps?: ExecutionEnvironmentCapabilities): boolean {
  return (
    caps?.projectHub === true &&
    caps.projectHubCanvas === true &&
    caps.projectHubCanvasLive === true
  );
}

function computeCanvasReconnectDelayMs(
  attempt: number,
  baseMs: number = DEFAULT_CANVAS_RECONNECT_BASE_MS,
  maxMs: number = DEFAULT_CANVAS_RECONNECT_MAX_MS,
): number {
  const clampedAttempt = Math.max(1, Math.min(attempt, 16));
  const raw = baseMs * 2 ** (clampedAttempt - 1);
  return Math.min(maxMs, Math.max(baseMs, raw));
}

export function canEditLiveCanvasState(state: CanvasLiveSyncMachineState): boolean {
  if (state.kind === "synced_live") return state.canWrite;
  if (state.kind === "connecting" || state.kind === "reconnecting") {
    return state.hydrated;
  }
  return false;
}

export function transitionCanvasLiveSyncState(
  state: CanvasLiveSyncMachineState,
  event: CanvasLiveSyncMachineEvent,
): CanvasLiveSyncMachineState {
  switch (event.type) {
    case "connect": {
      const nextHydrated = event.hydrated ?? false;
      if (
        state.kind === "connecting" &&
        state.authority === event.authority &&
        state.hydrated === nextHydrated
      ) {
        return state;
      }
      const nextAttempt =
        state.kind === "reconnecting" && state.authority === event.authority ? state.attempt : 1;
      return {
        kind: "connecting",
        authority: event.authority,
        attempt: nextAttempt,
        hydrated: nextHydrated,
      };
    }
    case "synced": {
      if (state.kind === "snapshot_only" || state.kind === "conflict_fallback") {
        return state;
      }
      const existingPeers =
        state.kind === "synced_live" || state.kind === "reconnecting" ? state.peers : [];
      return {
        kind: "synced_live",
        authority: event.authority,
        canWrite: event.canWrite,
        role: event.role,
        peers: event.peers ?? existingPeers,
      };
    }
    case "peers_updated": {
      if (state.kind !== "synced_live") {
        return state;
      }
      return {
        ...state,
        peers: event.peers,
      };
    }
    case "connection_lost": {
      if (state.kind === "snapshot_only" || state.kind === "conflict_fallback") {
        return state;
      }
      const nextAttempt =
        state.kind === "reconnecting"
          ? state.attempt + 1
          : state.kind === "connecting"
            ? state.attempt + 1
            : 1;
      const nextHydrated = event.hydrated ?? (state.kind === "synced_live" ? true : state.hydrated);
      const delayMs = computeCanvasReconnectDelayMs(
        nextAttempt,
        event.baseBackoffMs,
        event.maxBackoffMs,
      );
      return {
        kind: "reconnecting",
        authority: state.authority,
        attempt: nextAttempt,
        hydrated: nextHydrated,
        nextRetryAtMs: event.nowMs + delayMs,
        lastError: event.error,
        peers: [],
      };
    }
    case "conflict": {
      return {
        kind: "conflict_fallback",
        reason: event.reason,
        message: event.message,
        downgradedToReadOnly: event.downgradedToReadOnly,
        frozenDoc: event.frozenDoc,
      };
    }
    case "disconnect": {
      return {
        kind: "snapshot_only",
        reason: event.reason,
      };
    }
  }
}

function classifyCanvasRoomErrorToConflict(code: CanvasRoomErrorCode): {
  readonly reason: CanvasConflictFallbackReason;
  readonly downgradedToReadOnly: boolean;
} | null {
  switch (code) {
    case "revoked":
      return { reason: "revoked", downgradedToReadOnly: true };
    case "role_downgraded":
      return { reason: "role_downgraded", downgradedToReadOnly: true };
    case "room_full":
      return { reason: "room_full", downgradedToReadOnly: true };
    case "doc_too_large":
      return { reason: "doc_too_large", downgradedToReadOnly: true };
    case "frame_too_large":
      return { reason: "frame_too_large", downgradedToReadOnly: true };
    case "rate_limited":
      return { reason: "rate_limited", downgradedToReadOnly: false };
    case "room_closed":
      return { reason: "room_closed", downgradedToReadOnly: true };
    case "invalid_frame":
    case "read_only":
    case "validation_failed":
    case "provenance_violation":
    case "pending_dependencies_resync_required":
    case "internal_error":
      return null;
  }
}

function classifyCanvasCloseCodeToConflict(
  code: number,
  reason: string,
): {
  readonly reason: CanvasConflictFallbackReason;
  readonly downgradedToReadOnly: boolean;
} | null {
  switch (code) {
    case CANVAS_ROOM_CLOSE_CODES.REVOKED:
      return {
        reason: /downgrad|disabled|role/i.test(reason) ? "role_downgraded" : "revoked",
        downgradedToReadOnly: true,
      };
    case CANVAS_ROOM_CLOSE_CODES.ROOM_FULL:
      return { reason: "room_full", downgradedToReadOnly: true };
    case CANVAS_ROOM_CLOSE_CODES.QUOTA_EXCEEDED:
      return { reason: "doc_too_large", downgradedToReadOnly: true };
    case CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG:
      return { reason: "frame_too_large", downgradedToReadOnly: true };
    case CANVAS_ROOM_CLOSE_CODES.POLICY_VIOLATION:
      return { reason: "protocol_mismatch", downgradedToReadOnly: true };
    case CANVAS_ROOM_CLOSE_CODES.RATE_LIMITED:
      return { reason: "rate_limited", downgradedToReadOnly: false };
    default:
      return null;
  }
}

/** Resolves `/api/project-hub/canvas-room` relative to the prepared endpoint without baking any host. */
export function buildProjectHubCanvasRoomUrl(
  endpoint: string,
  params: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
    readonly wsTicket: string;
    readonly label?: string | undefined;
  },
): string {
  const url = new URL(CANVAS_ROOM_WS_PATH, endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("projectId", params.projectId);
  url.searchParams.set("artifactId", params.artifactId);
  url.searchParams.set("wsTicket", params.wsTicket);
  if (params.label && params.label.trim().length > 0) {
    url.searchParams.set("label", params.label.trim());
  }
  return url.toString();
}

/**
 * Mints a fresh `"media"` WebSocket ticket over authenticated HTTP and builds the live canvas room
 * URL, working uniformly across direct origin, Tailscale Serve, and T3 Connect tunnel.
 */
export const getProjectHubCanvasRoomUrl = Effect.fn("clientRuntime.projectHubCanvasLive.getUrl")(
  function* (
    prepared: PreparedConnection,
    params: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly label?: string | undefined;
    },
  ) {
    let endpoint = prepared.httpBaseUrl;
    const { ticket } = yield* executeAuthenticatedEnvironmentHttpRequest({
      group: "auth",
      prepared,
      signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      ),
      method: "POST",
      url: (urls) => {
        endpoint = urls.webSocketTicketFor({ params: { use: "media" } });
        return endpoint;
      },
      timeoutMs: 30_000,
      requestInit: { redirect: "error" },
      request: ({ client, headers }) =>
        client.webSocketTicketFor({ headers, params: { use: "media" } }),
    });
    return buildProjectHubCanvasRoomUrl(endpoint, {
      projectId: params.projectId,
      artifactId: params.artifactId,
      wsTicket: Redacted.value(ticket),
      label: params.label,
    });
  },
);

export function buildRelayCanvasRoomSubprotocols(ticket: string): ReadonlyArray<string> {
  return [CANVAS_ROOM_WS_SUBPROTOCOL, `${CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX}${ticket}`];
}

export function extractShareTokenFromUrl(shareUrl: string): string | null {
  try {
    const parsed = new URL(shareUrl);
    const match = /\/s\/([^/?#]+)\/?$/u.exec(parsed.pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

export type FetchRelayCanvasRoomTicketResult =
  | { readonly ok: true; readonly ticket: RelayCanvasRoomTicketResponse }
  | {
      readonly ok: false;
      readonly terminal: boolean;
      readonly status: number;
      readonly reason: CanvasConflictFallbackReason;
      readonly message: string;
    };

export async function fetchRelayCanvasRoomTicket(input: {
  readonly relayUrl: string;
  readonly shareToken: string;
  readonly bearerToken: string | null;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<FetchRelayCanvasRoomTicketResult> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseUrl = input.relayUrl.replace(/\/+$/u, "");
  const headers: Record<string, string> = { accept: "application/json" };
  if (input.bearerToken) {
    headers.authorization = `Bearer ${input.bearerToken}`;
  }
  try {
    const response = await fetchImpl(
      `${baseUrl}/v1/shares/${encodeURIComponent(input.shareToken)}/canvas-room/ticket`,
      { method: "POST", headers },
    );
    if (response.ok) {
      const payload = (await response.json()) as RelayCanvasRoomTicketResponse;
      return { ok: true, ticket: payload };
    }
    const statusCode = `http_${response.status}`;
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        terminal: true,
        status: response.status,
        reason: "revoked",
        message: statusCode,
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        terminal: true,
        status: 404,
        reason: "room_closed",
        message: statusCode,
      };
    }
    if (response.status === 400) {
      return {
        ok: false,
        terminal: true,
        status: 400,
        reason: "role_downgraded",
        message: statusCode,
      };
    }
    if (response.status === 429) {
      return {
        ok: false,
        terminal: false,
        status: 429,
        reason: "rate_limited",
        message: statusCode,
      };
    }
    return {
      ok: false,
      terminal: false,
      status: response.status,
      reason: "room_closed",
      message: statusCode,
    };
  } catch (error) {
    return {
      ok: false,
      terminal: false,
      status: 0,
      reason: "room_closed",
      message: error instanceof Error ? error.message : "network_error",
    };
  }
}

export interface CanvasRoomWebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null;
}

export type CanvasLiveConnectionDescriptor =
  | {
      readonly ok: true;
      readonly authority: CanvasLiveAuthority;
      readonly url: string;
      readonly protocols?: ReadonlyArray<string> | undefined;
      readonly canWrite: boolean;
      readonly role: CanvasLiveRole;
      readonly localActorId?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly terminal: boolean;
      readonly reason: CanvasConflictFallbackReason;
      readonly message: string;
      readonly downgradedToReadOnly?: boolean | undefined;
    };

export interface CanvasLiveRoomControllerOptions {
  readonly authority: CanvasLiveAuthority;
  readonly initialDocument: B3CanvasDocumentV1;
  readonly localActorId: string;
  readonly localLabel?: string | undefined;
  readonly localColor: string;
  readonly localTrustLevel: B3CanvasTrustLevel;
  readonly resolveConnection: () => Promise<CanvasLiveConnectionDescriptor>;
  readonly createWebSocket?:
    | ((url: string, protocols?: ReadonlyArray<string>) => CanvasRoomWebSocketLike)
    | undefined;
  readonly onStateChange: (state: CanvasLiveSyncMachineState) => void;
  readonly onDocumentSync: (
    document: B3CanvasDocumentV1,
    source: "remote" | "undo" | "redo",
  ) => void;
  readonly onEditRejected?:
    | ((reason: { readonly code: string; readonly message: string }) => void)
    | undefined;
  readonly onAuthorityChanged?: ((reason: string) => void) | undefined;
  readonly reconnectBaseMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly maxReconnectAttempts?: number | undefined;
  readonly awarenessThrottleMs?: number | undefined;
  readonly updateCoalesceMs?: number | undefined;
  readonly undoCaptureTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly setTimeoutFn?:
    | ((fn: () => void, ms: number) => ReturnType<typeof setTimeout>)
    | undefined;
  readonly clearTimeoutFn?: ((id: ReturnType<typeof setTimeout>) => void) | undefined;
}

export interface CanvasLiveRoomController {
  readonly start: () => void;
  readonly stop: (reason?: CanvasSnapshotOnlyReason) => void;
  readonly getState: () => CanvasLiveSyncMachineState;
  readonly getDocument: () => B3CanvasDocumentV1;
  readonly applyLocalDocument: (
    nextDoc: B3CanvasDocumentV1,
    baseDoc?: B3CanvasDocumentV1,
  ) => boolean;
  readonly flushPendingUpdates: () => void;
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly canUndo: () => boolean;
  readonly canRedo: () => boolean;
  readonly publishPresence: (input: {
    readonly cursor?: CanvasPresenceCursor | null | undefined;
    readonly selectedElementId?: string | null | undefined;
  }) => void;
}

const WS_OPEN = 1;

function normalizeBinaryPayload(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) {
    return Promise.resolve(data);
  }
  if (data instanceof ArrayBuffer) {
    return Promise.resolve(new Uint8Array(data));
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return Promise.resolve(null);
}

/**
 * Live Yjs WebSocket canvas controller with explicit 5-state sync machine,
 * per-actor Y.UndoManager isolation, chunked sync reassembly, and fail-closed eviction.
 */
export function createCanvasLiveRoomController(
  options: CanvasLiveRoomControllerOptions,
): CanvasLiveRoomController {
  // oxlint-disable-next-line effecttsgo/global-date -- Browser WebSocket controller runs outside an Effect runtime; callers inject custom clock in tests.
  const now = options.now ?? (() => Date.now());
  // oxlint-disable-next-line effecttsgo/global-timers -- Browser WebSocket controller runs outside an Effect runtime; callers inject custom timers in tests.
  const setTimer = options.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_CANVAS_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_CANVAS_RECONNECT_MAX_MS;
  const maxReconnectAttempts =
    options.maxReconnectAttempts ?? DEFAULT_CANVAS_MAX_RECONNECT_ATTEMPTS;
  const awarenessThrottleMs = options.awarenessThrottleMs ?? DEFAULT_CANVAS_AWARENESS_THROTTLE_MS;
  const updateCoalesceMs = options.updateCoalesceMs ?? DEFAULT_CANVAS_UPDATE_COALESCE_MS;

  const localOrigin = `local:${options.localActorId}`;
  const undoCaptureTimeoutMs = options.undoCaptureTimeoutMs ?? 500;
  let ydoc = createEmptyCanvasYDoc();
  let lastValidDoc: B3CanvasDocumentV1 = options.initialDocument;
  let undoManager = createActorUndoManager(ydoc, localOrigin, {
    captureTimeout: undoCaptureTimeoutMs,
  });

  let state: CanvasLiveSyncMachineState = { kind: "snapshot_only", reason: "inactive" };
  let socket: CanvasRoomWebSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let awarenessTimer: ReturnType<typeof setTimeout> | null = null;
  let updateFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingOutboundUpdates: Array<Uint8Array> = [];
  let lastUpdateSentAtMs = 0;
  let disposed = false;
  let connectionAttemptNonce = 0;
  let transferId = 0;
  let activeCanWrite = false;
  let activeRole: CanvasLiveRole = "viewer";
  let activeLocalActorId = options.localActorId;
  let selfServerActorId: string | null = null;
  let selfServerLabel: string | null = null;
  let initialSynced = false;
  let docHydrated = false;
  let everSynced = false;
  let pendingServerStateVector: Uint8Array | null = null;
  let pendingInitialPeers: ReadonlyArray<CanvasPresenceActor> | null = null;

  let lastPresenceSentAtMs = 0;
  let latestCursor: CanvasPresenceCursor | null = null;
  let latestSelectedElementId: string | null = null;
  let hasPublishedPresence = false;
  let lastSentCursorX: number | null = null;
  let lastSentCursorY: number | null = null;
  let lastSentSelectedElementId: string | null = null;
  let pendingPresenceFlush = false;

  const chunkReassembler = new CanvasChunkReassembler(MAX_YJS_DOC_BYTES);

  const currentState = (): CanvasLiveSyncMachineState => state;

  const setState = (next: CanvasLiveSyncMachineState) => {
    state = next;
    options.onStateChange(state);
  };

  const dispatch = (event: CanvasLiveSyncMachineEvent) => {
    const next = transitionCanvasLiveSyncState(state, event);
    if (next !== state) {
      setState(next);
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearAwarenessTimer = () => {
    if (awarenessTimer !== null) {
      clearTimer(awarenessTimer);
      awarenessTimer = null;
    }
  };

  const clearUpdateFlushTimer = () => {
    if (updateFlushTimer !== null) {
      clearTimer(updateFlushTimer);
      updateFlushTimer = null;
    }
  };

  const dropPendingOutboundUpdates = () => {
    clearUpdateFlushTimer();
    pendingOutboundUpdates = [];
  };

  const flushPendingOutboundUpdatesNow = () => {
    clearUpdateFlushTimer();
    if (pendingOutboundUpdates.length === 0) return;
    const batch = pendingOutboundUpdates;
    pendingOutboundUpdates = [];
    if (
      state.kind !== "synced_live" ||
      !activeCanWrite ||
      !socket ||
      socket.readyState !== WS_OPEN
    ) {
      return;
    }
    const merged = mergeCanvasYjsUpdates(batch);
    if (merged.byteLength === 0) return;
    lastUpdateSentAtMs = now();
    sendYjsPayload(merged, "update");
  };

  const queueOutboundUpdate = (update: Uint8Array) => {
    if (update.byteLength === 0 || state.kind !== "synced_live" || !activeCanWrite) return;
    if (updateCoalesceMs <= 0) {
      lastUpdateSentAtMs = now();
      sendYjsPayload(update, "update");
      return;
    }
    const nowMs = now();
    const elapsed = nowMs - lastUpdateSentAtMs;
    if (
      pendingOutboundUpdates.length === 0 &&
      (lastUpdateSentAtMs === 0 || elapsed >= updateCoalesceMs)
    ) {
      lastUpdateSentAtMs = nowMs;
      sendYjsPayload(update, "update");
      return;
    }
    pendingOutboundUpdates.push(update);
    if (updateFlushTimer === null) {
      const delay = Math.max(1, updateCoalesceMs - Math.max(0, elapsed));
      updateFlushTimer = setTimer(() => {
        updateFlushTimer = null;
        flushPendingOutboundUpdatesNow();
      }, delay);
    }
  };

  const detachAndCloseSocket = (code?: number, reason?: string) => {
    dropPendingOutboundUpdates();
    const current = socket;
    socket = null;
    chunkReassembler.reset();
    if (!current) return;
    current.onopen = null;
    current.onmessage = null;
    current.onerror = null;
    current.onclose = null;
    try {
      current.close(code, reason);
    } catch {
      // ignore already-closed socket
    }
  };

  const safeReadDoc = (): B3CanvasDocumentV1 => {
    if (!docHydrated) {
      return lastValidDoc;
    }
    try {
      const parsed = readCanvasFromYDoc(ydoc);
      lastValidDoc = parsed;
      return parsed;
    } catch {
      return lastValidDoc;
    }
  };

  const sendRaw = (bytes: Uint8Array) => {
    if (!socket || socket.readyState !== WS_OPEN) return;
    try {
      socket.send(bytes);
    } catch {
      // Socket close handler will drive reconnect/conflict transition.
    }
  };

  const sendYjsPayload = (payload: Uint8Array, kind: "sync_step_2" | "update") => {
    if (!socket || socket.readyState !== WS_OPEN || payload.byteLength === 0) return;
    transferId += 1;
    try {
      const frames = encodeCanvasSyncPayloadFrames(payload, {
        kind,
        transferId,
        maxFrameBytes: MAX_YJS_FRAME_BYTES,
        maxDocBytes: MAX_YJS_DOC_BYTES,
      });
      for (const frame of frames) {
        sendRaw(frame);
      }
    } catch (error) {
      enterConflict(
        "doc_too_large",
        error instanceof Error ? error.message : "doc_too_large",
        true,
      );
    }
  };

  const enterConflict = (
    reason: CanvasConflictFallbackReason,
    message: string,
    downgradedToReadOnly: boolean,
  ) => {
    clearReconnectTimer();
    clearAwarenessTimer();
    detachAndCloseSocket(CANVAS_ROOM_CLOSE_CODES.NORMAL, reason);
    activeCanWrite = false;
    dispatch({
      type: "conflict",
      reason,
      message,
      downgradedToReadOnly,
      frozenDoc: safeReadDoc(),
    });
  };

  const enterFallbackOrConflict = (
    reason: CanvasConflictFallbackReason,
    message: string,
    downgradedToReadOnly: boolean,
  ) => {
    if (!everSynced) {
      clearReconnectTimer();
      clearAwarenessTimer();
      detachAndCloseSocket(CANVAS_ROOM_CLOSE_CODES.NORMAL, reason);
      activeCanWrite = false;
      dispatch({ type: "disconnect", reason: "read_only_fallback" });
      return;
    }
    enterConflict(reason, message, downgradedToReadOnly);
  };

  const rejoinFromServerState = (code: string, message: string) => {
    if (disposed || state.kind === "snapshot_only" || state.kind === "conflict_fallback") return;
    clearReconnectTimer();
    clearAwarenessTimer();
    detachAndCloseSocket(CANVAS_ROOM_CLOSE_CODES.NORMAL, "rejoin_resync");
    undoManager.destroy();
    ydoc.destroy();
    ydoc = createEmptyCanvasYDoc();
    undoManager = createActorUndoManager(ydoc, localOrigin, {
      captureTimeout: undoCaptureTimeoutMs,
    });
    docHydrated = false;
    initialSynced = false;
    pendingServerStateVector = null;
    pendingInitialPeers = null;
    chunkReassembler.reset();
    options.onEditRejected?.({ code, message });
    void openAttempt();
  };

  const filterRemotePeers = (
    actors: ReadonlyArray<CanvasPresenceActor>,
    isInitialAwareness: boolean,
  ): ReadonlyArray<CanvasPresenceActor> => {
    const exactMatch = actors.find(
      (actor) => actor.actorKind === "human" && actor.actorId === activeLocalActorId,
    );
    if (exactMatch) {
      selfServerActorId = exactMatch.actorId;
      if (exactMatch.label.trim().length > 0) {
        selfServerLabel = exactMatch.label.trim();
      }
    } else if (isInitialAwareness && selfServerActorId === null && options.localLabel) {
      // Local Hub assigns an ephemeral peer:<uuid> on join and places it last in the initial snapshot.
      for (let i = actors.length - 1; i >= 0; i -= 1) {
        const candidate = actors[i]!;
        if (
          candidate.actorKind === "human" &&
          candidate.label === options.localLabel &&
          candidate.cursor === undefined &&
          candidate.selectedElementId === undefined
        ) {
          selfServerActorId = candidate.actorId;
          break;
        }
      }
    }
    return actors.filter((actor) => {
      if (actor.actorKind === "agent") return true;
      if (actor.actorId === activeLocalActorId) return false;
      if (selfServerActorId !== null && actor.actorId === selfServerActorId) return false;
      return true;
    });
  };

  const flushPresenceNow = () => {
    pendingPresenceFlush = false;
    if (state.kind !== "synced_live" || !socket || socket.readyState !== WS_OPEN) return;
    const nextCursorX = latestCursor?.x ?? null;
    const nextCursorY = latestCursor?.y ?? null;
    if (
      hasPublishedPresence &&
      nextCursorX === lastSentCursorX &&
      nextCursorY === lastSentCursorY &&
      latestSelectedElementId === lastSentSelectedElementId
    ) {
      return;
    }
    lastPresenceSentAtMs = now();
    hasPublishedPresence = true;
    lastSentCursorX = nextCursorX;
    lastSentCursorY = nextCursorY;
    lastSentSelectedElementId = latestSelectedElementId;
    const effectiveLabel = options.localLabel?.trim() || selfServerLabel || "Collaborator";
    const actor: CanvasPresenceActor = {
      actorId: activeLocalActorId,
      actorKind: "human",
      label: effectiveLabel,
      color: options.localColor,
      trustLevel: options.localTrustLevel,
      ...(latestCursor !== null ? { cursor: latestCursor } : {}),
      selectedElementId: latestSelectedElementId,
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(lastPresenceSentAtMs)),
    };
    try {
      sendRaw(encodeCanvasRoomFrame({ type: "awareness", snapshot: { actors: [actor] } }));
    } catch {
      // Ignore oversized/transient awareness encoding errors.
    }
  };

  const applyServerSyncUpdate = (updateBytes: Uint8Array, isSyncStep2: boolean) => {
    try {
      applyVerifiedCanvasYjsUpdate(
        ydoc,
        updateBytes,
        isSyncStep2 ? "remote:sync" : "remote:update",
      );
    } catch (error) {
      enterConflict(
        "protocol_mismatch",
        error instanceof Error ? error.message : "invalid_yjs_update",
        true,
      );
      return;
    }

    let nextDoc: B3CanvasDocumentV1;
    try {
      nextDoc = readCanvasFromYDoc(ydoc);
      lastValidDoc = nextDoc;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "invalid_canvas_document";
      if (docHydrated) {
        // Local un-acked or offline edit conflicted with concurrent server state (e.g., edge to deleted node).
        rejoinFromServerState("validation_failed", msg);
        return;
      }
      enterConflict("protocol_mismatch", msg, true);
      return;
    }

    if (isSyncStep2 && !initialSynced) {
      initialSynced = true;
      docHydrated = true;
      everSynced = true;
      dropPendingOutboundUpdates();
      if (activeCanWrite && pendingServerStateVector !== null) {
        try {
          const diff = encodeCanvasYDocDiff(ydoc, pendingServerStateVector);
          if (diff.byteLength > 2) {
            sendYjsPayload(diff, "sync_step_2");
          }
        } catch {
          // Ignore malformed vector; server will request resync if needed.
        }
      }
      pendingServerStateVector = null;
      const initialPeers = pendingInitialPeers ?? undefined;
      pendingInitialPeers = null;
      dispatch({
        type: "synced",
        authority: options.authority,
        canWrite: activeCanWrite,
        role: activeRole,
        peers: initialPeers,
      });
    }

    options.onDocumentSync(nextDoc, "remote");
  };

  const handleDecodedBinary = (bytes: Uint8Array) => {
    if (disposed || state.kind === "snapshot_only" || state.kind === "conflict_fallback") return;
    const decoded = decodeCanvasRoomFrame(bytes, MAX_YJS_FRAME_BYTES);
    if (!decoded.ok) {
      if (decoded.reason === "frame_too_large") {
        enterConflict("frame_too_large", decoded.message, true);
      }
      return;
    }
    const frame = decoded.frame;
    switch (frame.type) {
      case "ping": {
        sendRaw(encodeCanvasRoomFrame({ type: "pong" }));
        return;
      }
      case "pong":
        return;
      case "sync_step_1": {
        pendingServerStateVector = frame.stateVector;
        // On reconnect with local offline edits already in ydoc, we flush our diff right after
        // applying the server's sync_step_2 (or immediately if already synced).
        if (initialSynced && activeCanWrite) {
          try {
            const diff = encodeCanvasYDocDiff(ydoc, frame.stateVector);
            if (diff.byteLength > 2) {
              sendYjsPayload(diff, "sync_step_2");
            }
          } catch {
            // Ignore malformed state vector.
          }
        }
        return;
      }
      case "sync_step_2": {
        applyServerSyncUpdate(frame.update, true);
        return;
      }
      case "sync_step_2_chunk": {
        const res = chunkReassembler.push(frame);
        if (res.status === "incomplete") return;
        if (res.status === "error") {
          enterConflict(
            res.message.includes("exceeds") ? "doc_too_large" : "protocol_mismatch",
            res.message,
            true,
          );
          return;
        }
        applyServerSyncUpdate(res.update, !initialSynced);
        return;
      }
      case "update": {
        applyServerSyncUpdate(frame.update, false);
        return;
      }
      case "awareness": {
        const remotePeers = filterRemotePeers(frame.snapshot.actors, selfServerActorId === null);
        if (state.kind === "synced_live") {
          dispatch({ type: "peers_updated", peers: remotePeers });
        } else {
          pendingInitialPeers = remotePeers;
        }
        return;
      }
      case "error": {
        const { code, message, fatal } = frame.payload;
        if (
          !fatal &&
          (code === "provenance_violation" ||
            code === "validation_failed" ||
            code === "read_only" ||
            code === "invalid_frame" ||
            code === "pending_dependencies_resync_required")
        ) {
          rejoinFromServerState(code, message);
          return;
        }
        const classified = classifyCanvasRoomErrorToConflict(code);
        if (classified !== null && (fatal || classified.downgradedToReadOnly)) {
          enterFallbackOrConflict(classified.reason, message, classified.downgradedToReadOnly);
        }
        return;
      }
      case "room_closed": {
        const reason = frame.payload.reason;
        if (reason === "server_shutdown") {
          scheduleReconnect(reason);
          return;
        }
        if (reason === "authority_transferred_to_relay") {
          options.onAuthorityChanged?.(reason);
        }
        enterFallbackOrConflict("room_closed", reason, true);
        return;
      }
    }
  };

  const scheduleReconnect = (errorMessage: string) => {
    if (disposed || state.kind === "snapshot_only" || state.kind === "conflict_fallback") return;
    detachAndCloseSocket();
    const prevAttempt =
      state.kind === "reconnecting" || state.kind === "connecting" ? state.attempt : 0;
    if (prevAttempt >= maxReconnectAttempts) {
      enterConflict("room_closed", errorMessage || "reconnect_exhausted", true);
      return;
    }
    const nowMs = now();
    dispatch({
      type: "connection_lost",
      error: errorMessage,
      nowMs,
      hydrated: docHydrated,
      baseBackoffMs: reconnectBaseMs,
      maxBackoffMs: reconnectMaxMs,
    });
    const nextAfterLoss = currentState();
    if (nextAfterLoss.kind !== "reconnecting") return;
    const delay = Math.max(0, nextAfterLoss.nextRetryAtMs - nowMs);
    clearReconnectTimer();
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      void openAttempt();
    }, delay);
  };

  const openAttempt = async () => {
    if (disposed || state.kind === "snapshot_only" || state.kind === "conflict_fallback") return;
    const attemptNonce = ++connectionAttemptNonce;
    initialSynced = false;
    lastUpdateSentAtMs = 0;
    selfServerActorId = null;
    pendingServerStateVector = null;
    pendingInitialPeers = null;
    hasPublishedPresence = false;
    lastSentCursorX = null;
    lastSentCursorY = null;
    lastSentSelectedElementId = null;
    chunkReassembler.reset();
    dispatch({ type: "connect", authority: options.authority, hydrated: docHydrated });

    let descriptor: CanvasLiveConnectionDescriptor;
    try {
      descriptor = await options.resolveConnection();
    } catch (error) {
      if (disposed || attemptNonce !== connectionAttemptNonce) return;
      scheduleReconnect(error instanceof Error ? error.message : "connection_resolve_failed");
      return;
    }

    if (disposed || attemptNonce !== connectionAttemptNonce) return;
    const latestAfterResolve = currentState();
    if (
      latestAfterResolve.kind === "snapshot_only" ||
      latestAfterResolve.kind === "conflict_fallback"
    ) {
      return;
    }

    if (!descriptor.ok) {
      if (descriptor.terminal) {
        enterFallbackOrConflict(
          descriptor.reason,
          descriptor.message,
          descriptor.downgradedToReadOnly ?? true,
        );
      } else {
        scheduleReconnect(descriptor.message);
      }
      return;
    }

    activeCanWrite = descriptor.canWrite;
    activeRole = descriptor.role;
    if (descriptor.localActorId) {
      activeLocalActorId = descriptor.localActorId;
    }

    let ws: CanvasRoomWebSocketLike;
    try {
      ws = options.createWebSocket
        ? options.createWebSocket(descriptor.url, descriptor.protocols)
        : (new WebSocket(
            descriptor.url,
            descriptor.protocols ? [...descriptor.protocols] : undefined,
          ) as unknown as CanvasRoomWebSocketLike);
      ws.binaryType = "arraybuffer";
    } catch (error) {
      scheduleReconnect(error instanceof Error ? error.message : "websocket_open_failed");
      return;
    }

    socket = ws;

    ws.onopen = () => {
      if (disposed || socket !== ws) return;
      // Request missing server updates using our current state vector (empty on fresh join).
      sendRaw(
        encodeCanvasRoomFrame({
          type: "sync_step_1",
          stateVector: encodeCanvasYDocStateVector(ydoc),
        }),
      );
    };

    ws.onmessage = (event) => {
      if (disposed || socket !== ws) return;
      if (event.data instanceof Uint8Array) {
        handleDecodedBinary(event.data);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        handleDecodedBinary(new Uint8Array(event.data));
        return;
      }
      void normalizeBinaryPayload(event.data).then((bytes) => {
        if (disposed || socket !== ws || bytes === null) return;
        handleDecodedBinary(bytes);
      });
    };

    ws.onerror = () => {
      // onclose immediately follows onerror in browsers and handles transition cleanly.
    };

    ws.onclose = (event) => {
      if (disposed || socket !== ws) return;
      socket = null;
      chunkReassembler.reset();
      if (state.kind === "snapshot_only" || state.kind === "conflict_fallback") return;
      const code = event.code ?? 1006;
      const reason = event.reason ?? "";
      const terminalConflict = classifyCanvasCloseCodeToConflict(code, reason);
      if (terminalConflict !== null) {
        enterFallbackOrConflict(
          terminalConflict.reason,
          reason || `close_${code}`,
          terminalConflict.downgradedToReadOnly,
        );
        return;
      }
      scheduleReconnect(reason || `close_${code}`);
    };
  };

  return {
    start() {
      if (disposed) return;
      if (state.kind === "connecting" || state.kind === "synced_live") return;
      clearReconnectTimer();
      dispatch({ type: "connect", authority: options.authority, hydrated: docHydrated });
      void openAttempt();
    },
    stop(reason: CanvasSnapshotOnlyReason = "inactive") {
      flushPendingOutboundUpdatesNow();
      disposed = true;
      connectionAttemptNonce += 1;
      clearReconnectTimer();
      clearAwarenessTimer();
      detachAndCloseSocket(CANVAS_ROOM_CLOSE_CODES.NORMAL, "Client left room");
      undoManager.destroy();
      ydoc.destroy();
      dispatch({ type: "disconnect", reason });
    },
    getState() {
      return state;
    },
    getDocument() {
      return safeReadDoc();
    },
    flushPendingUpdates() {
      if (disposed) return;
      flushPendingOutboundUpdatesNow();
    },
    applyLocalDocument(nextDoc, baseDoc) {
      if (disposed) return false;
      if (!docHydrated) return false;
      if (state.kind === "conflict_fallback" || state.kind === "snapshot_only") return false;
      if (state.kind === "synced_live" && !state.canWrite) return false;
      if ((state.kind === "reconnecting" || state.kind === "connecting") && !activeCanWrite) {
        return false;
      }
      const update = baseDoc
        ? applyThreeWayCanvasPatchCapturingUpdate(ydoc, baseDoc, nextDoc, localOrigin)
        : applyCanvasDocumentDiffCapturingUpdate(ydoc, nextDoc, localOrigin);
      if (update === null || update.byteLength === 0) return false;
      try {
        lastValidDoc = readCanvasFromYDoc(ydoc);
      } catch (error) {
        rejoinFromServerState(
          "validation_failed",
          error instanceof Error ? error.message : "validation_failed",
        );
        return false;
      }
      queueOutboundUpdate(update);
      return true;
    },
    undo() {
      if (disposed || !docHydrated) return false;
      if (state.kind === "conflict_fallback" || state.kind === "snapshot_only") return false;
      if (state.kind === "synced_live" && !state.canWrite) return false;
      if ((state.kind === "reconnecting" || state.kind === "connecting") && !activeCanWrite) {
        return false;
      }
      flushPendingOutboundUpdatesNow();
      let result: ReturnType<typeof undoActorCanvasYDoc>;
      try {
        result = undoActorCanvasYDoc(ydoc, undoManager);
      } catch (error) {
        rejoinFromServerState(
          "undo_conflict",
          error instanceof Error ? error.message : "undo_conflict",
        );
        return false;
      }
      if (!result.applied || result.document === null) return false;
      lastValidDoc = result.document;
      if (result.update && state.kind === "synced_live" && activeCanWrite) {
        lastUpdateSentAtMs = now();
        sendYjsPayload(result.update, "update");
      }
      options.onDocumentSync(result.document, "undo");
      return true;
    },
    redo() {
      if (disposed || !docHydrated) return false;
      if (state.kind === "conflict_fallback" || state.kind === "snapshot_only") return false;
      if (state.kind === "synced_live" && !state.canWrite) return false;
      if ((state.kind === "reconnecting" || state.kind === "connecting") && !activeCanWrite) {
        return false;
      }
      flushPendingOutboundUpdatesNow();
      let result: ReturnType<typeof redoActorCanvasYDoc>;
      try {
        result = redoActorCanvasYDoc(ydoc, undoManager);
      } catch (error) {
        rejoinFromServerState(
          "redo_conflict",
          error instanceof Error ? error.message : "redo_conflict",
        );
        return false;
      }
      if (!result.applied || result.document === null) return false;
      lastValidDoc = result.document;
      if (result.update && state.kind === "synced_live" && activeCanWrite) {
        lastUpdateSentAtMs = now();
        sendYjsPayload(result.update, "update");
      }
      options.onDocumentSync(result.document, "redo");
      return true;
    },
    canUndo() {
      return undoManager.undoStack.length > 0;
    },
    canRedo() {
      return undoManager.redoStack.length > 0;
    },
    publishPresence(input) {
      if (disposed) return;
      if (input.cursor !== undefined) {
        latestCursor = input.cursor;
      }
      if (input.selectedElementId !== undefined) {
        latestSelectedElementId = input.selectedElementId;
      }
      if (state.kind !== "synced_live") return;
      const elapsed = now() - lastPresenceSentAtMs;
      if (elapsed >= awarenessThrottleMs) {
        clearAwarenessTimer();
        flushPresenceNow();
      } else if (!pendingPresenceFlush) {
        pendingPresenceFlush = true;
        awarenessTimer = setTimer(() => {
          awarenessTimer = null;
          flushPresenceNow();
        }, awarenessThrottleMs - elapsed);
      }
    },
  };
}
