import {
  shareHasEditorAccess,
  type ActiveShareAccessMode,
  type ArtifactShareGrant,
  type ShareEffectiveRole,
  type ShareRole,
} from "@t3tools/contracts/artifactShares";
import type { B3CanvasTrustLevel } from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_CLOSE_CODES,
  MAX_RELAY_CANVAS_EXTERNAL_PEERS,
  MAX_YJS_DOC_BYTES,
  MAX_YJS_FRAME_BYTES,
  type CanvasPresenceActor,
  type CanvasRelaySocketRole,
  type CanvasRoomErrorCode,
} from "@t3tools/contracts/projectHubCanvasLive";
import {
  CanvasChunkReassembler,
  applyVerifiedCanvasYjsUpdate,
  createEmptyCanvasYDoc,
  decodeCanvasRoomFrame,
  decodeCanvasYDocFromState,
  encodeCanvasRoomFrame,
  encodeCanvasSyncPayloadFrames,
  encodeCanvasYDocDiff,
  encodeCanvasYDocState,
  encodeCanvasYDocStateVector,
  readCanvasFromYDoc,
  stageAndValidateCanvasYjsUpdate,
} from "@t3tools/shared/canvasYjs";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as SharedArtifactObjects from "./SharedArtifactObjects.ts";

type CanvasYDoc = ReturnType<typeof createEmptyCanvasYDoc>;

const EXTERNAL_RATE_LIMIT_BURST = 30;
const EXTERNAL_RATE_LIMIT_PER_SECOND = 10;
const PRIVILEGED_RATE_LIMIT_BURST = 60;
const PRIVILEGED_RATE_LIMIT_PER_SECOND = 30;
const DEFAULT_R2_CHECKPOINT_IDLE_MS = 60_000;
const MAX_LABEL_CHARS = 64;
const MAX_COLOR_CHARS = 32;
const MAX_STATUS_LABEL_CHARS = 128;
const MAX_SELECTED_ELEMENT_CHARS = 256;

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

const SHARE_ROLE_RANK: Readonly<Record<ShareRole, number>> = {
  viewer: 0,
  commenter: 1,
  editor: 2,
};

export interface CanvasRoomSocketAttachment {
  readonly peerId: string;
  readonly shareId: string;
  readonly role: CanvasRelaySocketRole;
  readonly trustLevel: B3CanvasTrustLevel;
  readonly canWrite: boolean;
  readonly actorId: string;
  readonly actorLabel: string;
  readonly color: string;
  readonly email: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
  readonly verifiedDomains: ReadonlyArray<string>;
  readonly grantEpoch: number;
  readonly expMs: number;
  readonly tokens: number;
  readonly lastRefillMs: number;
}

export interface CanvasRoomWebSocket {
  readonly send: (data: Uint8Array) => Effect.Effect<void>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
  readonly serializeAttachment: (attachment: CanvasRoomSocketAttachment) => void;
  readonly deserializeAttachment: () => CanvasRoomSocketAttachment | null;
}

export interface CanvasRoomHostAdapter {
  readonly getWebSockets: () => Effect.Effect<ReadonlyArray<CanvasRoomWebSocket>>;
  readonly scheduleAlarm: (atMs: number) => Effect.Effect<void>;
  readonly deleteAlarm: () => Effect.Effect<void>;
}

export interface CanvasRoomAccessPolicy {
  readonly reason: "config_updated" | "token_rotated";
  readonly kind: string;
  readonly ownerUserId: string;
  readonly accessMode: ActiveShareAccessMode;
  readonly defaultRole: ShareRole;
  readonly grants: ReadonlyArray<ArtifactShareGrant>;
}

export interface CanvasRoomSeedInput {
  readonly shareId: string;
  readonly ownerUserId: string;
  readonly environmentId: string;
  readonly yjsState: Uint8Array;
  readonly baseVersion: number;
}

export interface CanvasRoomSeedResult {
  readonly shareId: string;
  readonly revision: number;
  readonly grantEpoch: number;
  readonly yjsState: Uint8Array;
}

export interface CanvasRoomPullStateResult {
  readonly shareId: string;
  readonly initialized: boolean;
  readonly revision: number;
  readonly grantEpoch: number;
  readonly yjsState: Uint8Array | null;
  readonly canonicalDocumentJson: string | null;
  readonly hasExternalEdits: boolean;
  readonly terminatedReason: string | null;
}

export interface CanvasRoomConnectRequest {
  readonly shareId: string;
  readonly peerId: string;
  readonly role: CanvasRelaySocketRole;
  readonly actorId: string;
  readonly actorLabel: string;
  readonly email: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
  readonly verifiedDomains: ReadonlyArray<string>;
  readonly grantEpoch: number;
  readonly jti: string;
  readonly expMs: number;
}

export type CanvasRoomConnectResult =
  | { readonly ok: true; readonly attachment: CanvasRoomSocketAttachment }
  | { readonly ok: false; readonly status: number; readonly reason: string };

export interface CanvasRoomEnforceResult {
  readonly grantEpoch: number;
  readonly evictedCount: number;
  readonly downgradedCount: number;
}

export interface CanvasRoomEngineOptions {
  readonly maxExternalPeers?: number;
  readonly maxFrameBytes?: number;
  readonly maxDocBytes?: number;
  readonly r2CheckpointIdleMs?: number;
  readonly externalRateLimitBurst?: number;
  readonly externalRateLimitPerSecond?: number;
  readonly privilegedRateLimitBurst?: number;
  readonly privilegedRateLimitPerSecond?: number;
}

interface RoomStateRow {
  readonly id: number;
  readonly share_id: string;
  readonly owner_user_id: string;
  readonly environment_id: string;
  readonly grant_epoch: number;
  readonly revision: number;
  readonly base_version: number;
  readonly r2_checkpoint_key: string | null;
  readonly yjs_state: Uint8Array | Buffer;
  readonly has_external_edits: number;
  readonly dirty_r2: number;
  readonly terminated_reason: string | null;
  readonly updated_at: string;
}

export const r2KeyForCanvasRoomCheckpoint = (ownerUserId: string, shareId: string): string =>
  `shares/${encodeURIComponent(ownerUserId)}/${shareId}/canvas-room-checkpoint.bin`;

function toUint8Array(value: Uint8Array | ArrayBuffer | Buffer): Uint8Array {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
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

function higherShareRole(a: ShareRole | null, b: ShareRole): ShareRole {
  if (a === null) return b;
  return SHARE_ROLE_RANK[b] > SHARE_ROLE_RANK[a] ? b : a;
}

export function evaluateCanvasPolicyRoleForAttachment(
  policy: CanvasRoomAccessPolicy,
  attachment: Pick<CanvasRoomSocketAttachment, "actorId" | "verifiedEmails" | "verifiedDomains">,
): ShareEffectiveRole | null {
  if (attachment.actorId === policy.ownerUserId) {
    return "owner";
  }
  const emails = new Set(attachment.verifiedEmails.map((email) => email.trim().toLowerCase()));
  const domains = new Set(attachment.verifiedDomains.map((domain) => domain.trim().toLowerCase()));

  let emailRole: ShareRole | null = null;
  for (const grant of policy.grants) {
    if (grant.grantType === "email" && emails.has(grant.principal.trim().toLowerCase())) {
      emailRole = higherShareRole(emailRole, grant.role);
    }
  }
  if (emailRole !== null) return emailRole;

  let domainRole: ShareRole | null = null;
  for (const grant of policy.grants) {
    if (grant.grantType === "domain" && domains.has(grant.principal.trim().toLowerCase())) {
      domainRole = higherShareRole(domainRole, grant.role);
    }
  }
  if (domainRole !== null) return domainRole;

  if (policy.accessMode === "public") {
    return policy.defaultRole;
  }
  return null;
}

const isoFromMs = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS canvas_room_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      share_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      grant_epoch INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 0,
      base_version INTEGER NOT NULL DEFAULT 1,
      r2_checkpoint_key TEXT,
      yjs_state BLOB NOT NULL,
      has_external_edits INTEGER NOT NULL DEFAULT 0,
      dirty_r2 INTEGER NOT NULL DEFAULT 0,
      terminated_reason TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS canvas_room_used_jtis (
      jti TEXT PRIMARY KEY,
      expires_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_canvas_room_used_jtis_exp
      ON canvas_room_used_jtis (expires_at_ms)
  `;
});

export interface CanvasRoomEngine {
  readonly getGrantEpoch: () => Effect.Effect<number | null>;
  readonly getState: () => Effect.Effect<CanvasRoomPullStateResult>;
  readonly seedOrSync: (
    input: CanvasRoomSeedInput,
  ) => Effect.Effect<
    CanvasRoomSeedResult,
    { readonly _tag: "CanvasRoomValidationError"; readonly message: string }
  >;
  readonly validateConnect: (
    req: CanvasRoomConnectRequest,
  ) => Effect.Effect<CanvasRoomConnectResult>;
  readonly acceptConnectedSocket: (
    ws: CanvasRoomWebSocket,
    attachment: CanvasRoomSocketAttachment,
  ) => Effect.Effect<void>;
  readonly connectSocket: (
    ws: CanvasRoomWebSocket,
    req: CanvasRoomConnectRequest,
  ) => Effect.Effect<CanvasRoomConnectResult>;
  readonly handleWebSocketMessage: (
    ws: CanvasRoomWebSocket,
    message: string | ArrayBuffer | Uint8Array,
  ) => Effect.Effect<void>;
  readonly handleWebSocketClose: (ws: CanvasRoomWebSocket) => Effect.Effect<void>;
  readonly handleWebSocketError: (ws: CanvasRoomWebSocket) => Effect.Effect<void>;
  readonly enforceAccessUpdate: (
    policy: CanvasRoomAccessPolicy,
  ) => Effect.Effect<CanvasRoomEnforceResult>;
  readonly terminate: (reason: string) => Effect.Effect<void>;
  readonly handleAlarm: () => Effect.Effect<void>;
}

/**
 * Pure Effect room engine backed by DO SQLite + optional R2 checkpoints + hibernatable WebSockets.
 * Every handler rehydrates from SQLite on wake and reads peer identity from socket attachments,
 * so the DO can hibernate freely between messages without losing state or access metadata.
 */
export const makeCanvasRoomEngine = Effect.fn("CanvasRoomStore.makeEngine")(function* (input: {
  readonly host: CanvasRoomHostAdapter;
  readonly objects?: SharedArtifactObjects.SharedArtifactObjects["Service"] | undefined;
  readonly options?: CanvasRoomEngineOptions | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const host = input.host;
  const objects = input.objects;

  const maxExternalPeers = input.options?.maxExternalPeers ?? MAX_RELAY_CANVAS_EXTERNAL_PEERS;
  const maxFrameBytes = input.options?.maxFrameBytes ?? MAX_YJS_FRAME_BYTES;
  const maxDocBytes = input.options?.maxDocBytes ?? MAX_YJS_DOC_BYTES;
  const r2CheckpointIdleMs = input.options?.r2CheckpointIdleMs ?? DEFAULT_R2_CHECKPOINT_IDLE_MS;
  const externalRateLimitBurst = input.options?.externalRateLimitBurst ?? EXTERNAL_RATE_LIMIT_BURST;
  const externalRateLimitPerSecond =
    input.options?.externalRateLimitPerSecond ?? EXTERNAL_RATE_LIMIT_PER_SECOND;
  const privilegedRateLimitBurst =
    input.options?.privilegedRateLimitBurst ?? PRIVILEGED_RATE_LIMIT_BURST;
  const privilegedRateLimitPerSecond =
    input.options?.privilegedRateLimitPerSecond ?? PRIVILEGED_RATE_LIMIT_PER_SECOND;

  yield* migrate.pipe(Effect.orDie);

  let hydratedDoc: CanvasYDoc | null = null;
  let hydratedRow: RoomStateRow | null = null;
  let nextTransferId = 1;
  const chunkReassemblers = new WeakMap<CanvasRoomWebSocket, CanvasChunkReassembler>();
  const ephemeralPresence = new Map<string, CanvasPresenceActor>();

  const readStateRow = sql<RoomStateRow>`
    SELECT
      id,
      share_id,
      owner_user_id,
      environment_id,
      grant_epoch,
      revision,
      base_version,
      r2_checkpoint_key,
      yjs_state,
      has_external_edits,
      dirty_r2,
      terminated_reason,
      updated_at
    FROM canvas_room_state
    WHERE id = 1
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows[0] ?? null),
    Effect.orDie,
  );

  const ensureHydrated = Effect.gen(function* () {
    if (hydratedRow !== null && hydratedDoc !== null) {
      return { row: hydratedRow, ydoc: hydratedDoc };
    }
    const row = yield* readStateRow;
    if (row === null) {
      return null;
    }
    hydratedRow = row;
    if (row.terminated_reason !== null) {
      return { row, ydoc: null as CanvasYDoc | null };
    }
    let stateBytes = toUint8Array(row.yjs_state);
    if (stateBytes.byteLength === 0 && row.r2_checkpoint_key && objects !== undefined) {
      const fromR2 = yield* objects
        .get(row.r2_checkpoint_key)
        .pipe(Effect.orElseSucceed(() => null));
      if (fromR2 !== null) {
        stateBytes = fromR2;
      }
    }
    hydratedDoc = decodeCanvasYDocFromState(stateBytes, maxDocBytes);
    return { row, ydoc: hydratedDoc };
  });

  const persistDocToSqlite = Effect.fnUntraced(function* (params: {
    readonly ydoc: CanvasYDoc;
    readonly markExternal: boolean;
  }) {
    if (hydratedRow === null) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const yjsBytes = encodeCanvasYDocState(params.ydoc);
    const nextRevision = Number(hydratedRow.revision) + 1;
    const nextHasExternal =
      params.markExternal || Number(hydratedRow.has_external_edits) !== 0 ? 1 : 0;
    const updatedAt = isoFromMs(nowMs);
    yield* sql`
      UPDATE canvas_room_state
      SET
        revision = ${nextRevision},
        yjs_state = ${yjsBytes},
        has_external_edits = ${nextHasExternal},
        dirty_r2 = 1,
        updated_at = ${updatedAt}
      WHERE id = 1
    `.pipe(Effect.orDie);
    hydratedRow = {
      ...hydratedRow,
      revision: nextRevision,
      yjs_state: yjsBytes,
      has_external_edits: nextHasExternal,
      dirty_r2: 1,
      updated_at: updatedAt,
    };
    yield* host.scheduleAlarm(nowMs + r2CheckpointIdleMs);
  });

  const sendSafe = (ws: CanvasRoomWebSocket, bytes: Uint8Array) =>
    ws.send(bytes).pipe(Effect.ignoreCause);

  const closeSafe = (ws: CanvasRoomWebSocket, code: number, reason: string) =>
    ws.close(code, reason.slice(0, 120)).pipe(Effect.ignoreCause);

  const sendErrorFrame = Effect.fnUntraced(function* (
    ws: CanvasRoomWebSocket,
    code: CanvasRoomErrorCode,
    message: string,
    fatal: boolean,
    closeCode?: number,
  ) {
    const encoded = encodeCanvasRoomFrame(
      { type: "error", payload: { code, message, fatal } },
      maxFrameBytes,
    );
    yield* sendSafe(ws, encoded);
    if (fatal) {
      yield* closeSafe(ws, closeCode ?? CANVAS_ROOM_CLOSE_CODES.POLICY_VIOLATION, message);
    }
  });

  const sendSyncPayload = Effect.fnUntraced(function* (
    sockets: ReadonlyArray<CanvasRoomWebSocket>,
    payload: Uint8Array,
    kind: "sync_step_2" | "update",
  ) {
    if (sockets.length === 0) return;
    nextTransferId += 1;
    const encodedResult = yield* Effect.try({
      try: () =>
        encodeCanvasSyncPayloadFrames(payload, {
          kind,
          transferId: nextTransferId,
          maxFrameBytes,
          maxDocBytes,
        }),
      catch: (cause) => ({
        _tag: "CanvasFrameEncodeError" as const,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    }).pipe(Effect.result);
    if (encodedResult._tag === "Failure") {
      for (const socket of sockets) {
        yield* sendErrorFrame(
          socket,
          "frame_too_large",
          "Canvas sync payload exceeds maximum allowed size.",
          true,
          CANVAS_ROOM_CLOSE_CODES.MESSAGE_TOO_BIG,
        );
      }
      return;
    }
    const frames = encodedResult.success;
    for (const socket of sockets) {
      for (const frame of frames) {
        yield* sendSafe(socket, frame);
      }
    }
  });

  const buildPresenceSnapshot = Effect.fnUntraced(function* () {
    const nowIso = isoFromMs(yield* Clock.currentTimeMillis);
    const sockets = yield* host.getWebSockets();
    const actors: Array<CanvasPresenceActor> = [];
    const seenIds = new Set<string>();
    for (const socket of sockets) {
      const att = socket.deserializeAttachment();
      if (att === null || att.role === "hub_bridge") continue;
      const existing = ephemeralPresence.get(att.peerId);
      if (existing !== undefined) {
        actors.push(existing);
      } else {
        actors.push({
          actorId: att.actorId,
          actorKind: "human",
          label: att.actorLabel,
          color: att.color,
          trustLevel: att.trustLevel,
          updatedAt: nowIso,
        });
      }
      seenIds.add(att.peerId);
    }
    for (const [key, actor] of ephemeralPresence) {
      if (key.startsWith("agent:") && !seenIds.has(key)) {
        actors.push(actor);
      }
    }
    return actors;
  });

  const broadcastAwareness = Effect.fnUntraced(function* (excludeWs?: CanvasRoomWebSocket) {
    const sockets = yield* host.getWebSockets();
    const targets = excludeWs ? sockets.filter((s) => s !== excludeWs) : sockets;
    if (targets.length === 0) return;
    const actors = yield* buildPresenceSnapshot();
    const frame = encodeCanvasRoomFrame({ type: "awareness", snapshot: { actors } }, maxFrameBytes);
    for (const socket of targets) {
      yield* sendSafe(socket, frame);
    }
  });

  const consumeTicketJti = Effect.fnUntraced(function* (
    jti: string,
    expiresAtMs: number,
    nowMs: number,
  ) {
    yield* sql`DELETE FROM canvas_room_used_jtis WHERE expires_at_ms <= ${nowMs}`;
    const inserted = yield* sql<{ readonly jti: string }>`
        INSERT OR IGNORE INTO canvas_room_used_jtis (jti, expires_at_ms)
        VALUES (${jti}, ${expiresAtMs})
        RETURNING jti
      `;
    return inserted.length > 0;
  }, Effect.orDie);

  const encodeCanonicalDocJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

  const getGrantEpoch: CanvasRoomEngine["getGrantEpoch"] = Effect.fn(
    "CanvasRoomEngine.getGrantEpoch",
  )(function* () {
    const row = yield* readStateRow;
    if (row === null) return 1;
    if (row.terminated_reason !== null) return null;
    return Number(row.grant_epoch);
  });

  const getState: CanvasRoomEngine["getState"] = Effect.fn("CanvasRoomEngine.getState")(
    function* () {
      const hydrated = yield* ensureHydrated;
      if (hydrated === null) {
        return {
          shareId: "",
          initialized: false,
          revision: 0,
          grantEpoch: 1,
          yjsState: null,
          canonicalDocumentJson: null,
          hasExternalEdits: false,
          terminatedReason: null,
        };
      }
      if (hydrated.ydoc === null || hydrated.row.terminated_reason !== null) {
        return {
          shareId: hydrated.row.share_id,
          initialized: false,
          revision: Number(hydrated.row.revision),
          grantEpoch: Number(hydrated.row.grant_epoch),
          yjsState: null,
          canonicalDocumentJson: null,
          hasExternalEdits: Number(hydrated.row.has_external_edits) !== 0,
          terminatedReason: hydrated.row.terminated_reason,
        };
      }
      const yjsState = encodeCanvasYDocState(hydrated.ydoc);
      const canonicalDoc = readCanvasFromYDoc(hydrated.ydoc);
      const canonicalDocumentJson = yield* encodeCanonicalDocJson(canonicalDoc).pipe(Effect.orDie);
      return {
        shareId: hydrated.row.share_id,
        initialized: true,
        revision: Number(hydrated.row.revision),
        grantEpoch: Number(hydrated.row.grant_epoch),
        yjsState,
        canonicalDocumentJson,
        hasExternalEdits: Number(hydrated.row.has_external_edits) !== 0,
        terminatedReason: null,
      };
    },
  );

  const seedOrSync: CanvasRoomEngine["seedOrSync"] = Effect.fn("CanvasRoomEngine.seedOrSync")(
    function* (seedInput) {
      const validatedDoc = yield* Effect.try({
        try: () => {
          const doc = decodeCanvasYDocFromState(seedInput.yjsState, maxDocBytes);
          readCanvasFromYDoc(doc);
          return doc;
        },
        catch: (error) => ({
          _tag: "CanvasRoomValidationError" as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      });

      const nowMs = yield* Clock.currentTimeMillis;
      const updatedAt = isoFromMs(nowMs);
      const r2Key = r2KeyForCanvasRoomCheckpoint(seedInput.ownerUserId, seedInput.shareId);
      const existing = yield* ensureHydrated;

      if (existing === null || existing.ydoc === null || existing.row.terminated_reason !== null) {
        const nextEpoch = existing !== null ? Number(existing.row.grant_epoch) + 1 : 1;
        const encoded = encodeCanvasYDocState(validatedDoc);
        if (hydratedDoc !== null) {
          hydratedDoc.destroy();
        }
        hydratedDoc = validatedDoc;
        yield* sql`
          INSERT INTO canvas_room_state (
            id,
            share_id,
            owner_user_id,
            environment_id,
            grant_epoch,
            revision,
            base_version,
            r2_checkpoint_key,
            yjs_state,
            has_external_edits,
            dirty_r2,
            terminated_reason,
            updated_at
          ) VALUES (
            1,
            ${seedInput.shareId},
            ${seedInput.ownerUserId},
            ${seedInput.environmentId},
            ${nextEpoch},
            1,
            ${seedInput.baseVersion},
            ${r2Key},
            ${encoded},
            0,
            1,
            NULL,
            ${updatedAt}
          )
          ON CONFLICT(id) DO UPDATE SET
            share_id = excluded.share_id,
            owner_user_id = excluded.owner_user_id,
            environment_id = excluded.environment_id,
            grant_epoch = excluded.grant_epoch,
            revision = 1,
            base_version = excluded.base_version,
            r2_checkpoint_key = excluded.r2_checkpoint_key,
            yjs_state = excluded.yjs_state,
            has_external_edits = 0,
            dirty_r2 = 1,
            terminated_reason = NULL,
            updated_at = excluded.updated_at
        `.pipe(Effect.orDie);
        hydratedRow = {
          id: 1,
          share_id: seedInput.shareId,
          owner_user_id: seedInput.ownerUserId,
          environment_id: seedInput.environmentId,
          grant_epoch: nextEpoch,
          revision: 1,
          base_version: seedInput.baseVersion,
          r2_checkpoint_key: r2Key,
          yjs_state: encoded,
          has_external_edits: 0,
          dirty_r2: 1,
          terminated_reason: null,
          updated_at: updatedAt,
        };
        yield* host.scheduleAlarm(nowMs + r2CheckpointIdleMs);
        return {
          shareId: seedInput.shareId,
          revision: 1,
          grantEpoch: nextEpoch,
          yjsState: encoded,
        };
      }

      // Already initialized: merge incoming Hub state into existing Y.Doc as trusted_owner.
      validatedDoc.destroy();
      const staged = stageAndValidateCanvasYjsUpdate(existing.ydoc, seedInput.yjsState, {
        actorTrustLevel: "trusted_owner",
        maxDocBytes,
        mode: "full_state",
      });
      if (!staged.ok) {
        return yield* Effect.fail({
          _tag: "CanvasRoomValidationError" as const,
          message: staged.message,
        });
      }
      applyVerifiedCanvasYjsUpdate(existing.ydoc, staged.appliedUpdate, "hub:seed");
      yield* persistDocToSqlite({ ydoc: existing.ydoc, markExternal: false });

      const sockets = yield* host.getWebSockets();
      yield* sendSyncPayload(sockets, staged.appliedUpdate, "update");
      return {
        shareId: existing.row.share_id,
        revision: Number(hydratedRow!.revision),
        grantEpoch: Number(hydratedRow!.grant_epoch),
        yjsState: encodeCanvasYDocState(existing.ydoc),
      };
    },
  );

  const validateConnect: CanvasRoomEngine["validateConnect"] = Effect.fn(
    "CanvasRoomEngine.validateConnect",
  )(function* (req) {
    const nowMs = yield* Clock.currentTimeMillis;
    const hydrated = yield* ensureHydrated;
    if (hydrated === null) {
      return { ok: false, status: 404, reason: "Canvas live room is not initialized." };
    }
    if (hydrated.row.terminated_reason !== null || hydrated.ydoc === null) {
      return { ok: false, status: 403, reason: "Canvas live room has been terminated." };
    }
    if (req.shareId !== hydrated.row.share_id) {
      return { ok: false, status: 403, reason: "Share ID mismatch." };
    }
    if (req.expMs <= nowMs) {
      return { ok: false, status: 401, reason: "Canvas room session ticket expired." };
    }
    const currentEpoch = Number(hydrated.row.grant_epoch);
    if (req.role !== "hub_bridge" && req.grantEpoch !== currentEpoch) {
      return { ok: false, status: 403, reason: "Canvas room access grant has changed." };
    }

    const existingSockets = yield* host.getWebSockets();
    if (req.role !== "hub_bridge") {
      let externalCount = 0;
      for (const existingWs of existingSockets) {
        const att = existingWs.deserializeAttachment();
        if (att !== null && att.role !== "hub_bridge") {
          externalCount += 1;
        }
      }
      if (externalCount >= maxExternalPeers) {
        return {
          ok: false,
          status: 429,
          reason: `Canvas room reached maximum of ${maxExternalPeers} connected peers.`,
        };
      }
    }

    const freshJti = yield* consumeTicketJti(req.jti, req.expMs, nowMs);
    if (!freshJti) {
      return { ok: false, status: 401, reason: "Canvas room upgrade ticket was already used." };
    }

    const isPrivileged = req.role === "hub_bridge" || req.role === "owner";
    const canWrite = req.role === "hub_bridge" || req.role === "owner" || req.role === "editor";
    // Only the Ed25519-authenticated hub_bridge may originate trusted_owner transitions
    // (submitted/sent_to_agent/linkedAnchorId); all browser sockets on Relay are untrusted_external.
    const trustLevel: B3CanvasTrustLevel =
      req.role === "hub_bridge" ? "trusted_owner" : "untrusted_external";
    const attachment: CanvasRoomSocketAttachment = {
      peerId: req.peerId,
      shareId: req.shareId,
      role: req.role,
      trustLevel,
      canWrite,
      actorId: req.actorId,
      actorLabel: sanitizeLabel(req.actorLabel, "Collaborator", MAX_LABEL_CHARS),
      color: colorForPeerId(req.peerId),
      email: req.email,
      verifiedEmails: [...req.verifiedEmails],
      verifiedDomains: [...req.verifiedDomains],
      grantEpoch: currentEpoch,
      expMs: req.expMs,
      tokens: isPrivileged ? privilegedRateLimitBurst : externalRateLimitBurst,
      lastRefillMs: nowMs,
    };
    return { ok: true, attachment };
  });

  const acceptConnectedSocket: CanvasRoomEngine["acceptConnectedSocket"] = Effect.fn(
    "CanvasRoomEngine.acceptConnectedSocket",
  )(function* (ws, attachment) {
    const hydrated = yield* ensureHydrated;
    if (hydrated === null || hydrated.ydoc === null || hydrated.row.terminated_reason !== null) {
      yield* closeSafe(ws, CANVAS_ROOM_CLOSE_CODES.REVOKED, "Canvas room is unavailable");
      return;
    }
    if (attachment.role === "hub_bridge") {
      const existingSockets = yield* host.getWebSockets();
      for (const existingWs of existingSockets) {
        if (existingWs === ws) continue;
        const att = existingWs.deserializeAttachment();
        if (att?.role === "hub_bridge") {
          yield* closeSafe(
            existingWs,
            CANVAS_ROOM_CLOSE_CODES.NORMAL,
            "Superseded by new Hub bridge",
          );
        }
      }
    }

    ws.serializeAttachment(attachment);

    // Send initial Yjs SYNC_STEP_1, SYNC_STEP_2 (chunked if needed), and current awareness.
    const stateVector = encodeCanvasYDocStateVector(hydrated.ydoc);
    const fullState = encodeCanvasYDocState(hydrated.ydoc);
    yield* sendSafe(ws, encodeCanvasRoomFrame({ type: "sync_step_1", stateVector }, maxFrameBytes));
    yield* sendSyncPayload([ws], fullState, "sync_step_2");

    const actors = yield* buildPresenceSnapshot();
    yield* sendSafe(
      ws,
      encodeCanvasRoomFrame({ type: "awareness", snapshot: { actors } }, maxFrameBytes),
    );
    yield* broadcastAwareness(ws);
  });

  const connectSocket: CanvasRoomEngine["connectSocket"] = Effect.fn(
    "CanvasRoomEngine.connectSocket",
  )(function* (ws, req) {
    const validated = yield* validateConnect(req);
    if (!validated.ok) return validated;
    yield* acceptConnectedSocket(ws, validated.attachment);
    return validated;
  });

  const applyIncomingUpdate = Effect.fnUntraced(function* (
    ws: CanvasRoomWebSocket,
    attachment: CanvasRoomSocketAttachment,
    ydoc: CanvasYDoc,
    updateBytes: Uint8Array,
    mode: "incremental" | "full_state",
  ) {
    if (updateBytes.byteLength === 0) return;

    const staged = stageAndValidateCanvasYjsUpdate(ydoc, updateBytes, {
      actorTrustLevel: attachment.trustLevel,
      maxDocBytes,
      mode,
    });
    if (!staged.ok) {
      const fatal = staged.code === "doc_too_large";
      yield* sendErrorFrame(
        ws,
        staged.code,
        staged.message,
        fatal,
        fatal ? CANVAS_ROOM_CLOSE_CODES.QUOTA_EXCEEDED : undefined,
      );
      return;
    }

    applyVerifiedCanvasYjsUpdate(ydoc, staged.appliedUpdate, attachment.peerId);
    yield* persistDocToSqlite({
      ydoc,
      markExternal: attachment.trustLevel === "untrusted_external",
    });

    const sockets = yield* host.getWebSockets();
    const targets = staged.normalized ? sockets : sockets.filter((candidate) => candidate !== ws);
    yield* sendSyncPayload(targets, staged.appliedUpdate, "update");
  });

  const handleWebSocketMessage: CanvasRoomEngine["handleWebSocketMessage"] = Effect.fn(
    "CanvasRoomEngine.webSocketMessage",
  )(function* (ws, rawMessage) {
    const attachment = ws.deserializeAttachment();
    if (attachment === null) {
      yield* sendErrorFrame(
        ws,
        "invalid_frame",
        "Missing WebSocket session attachment.",
        true,
        CANVAS_ROOM_CLOSE_CODES.POLICY_VIOLATION,
      );
      return;
    }

    const hydrated = yield* ensureHydrated;
    if (hydrated === null || hydrated.ydoc === null || hydrated.row.terminated_reason !== null) {
      yield* sendErrorFrame(
        ws,
        "revoked",
        "Canvas room has been closed.",
        true,
        CANVAS_ROOM_CLOSE_CODES.REVOKED,
      );
      return;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (attachment.role !== "hub_bridge") {
      if (attachment.grantEpoch !== Number(hydrated.row.grant_epoch)) {
        yield* sendErrorFrame(
          ws,
          "revoked",
          "Your canvas share access has changed.",
          true,
          CANVAS_ROOM_CLOSE_CODES.REVOKED,
        );
        return;
      }
      if (nowMs > attachment.expMs) {
        yield* sendErrorFrame(
          ws,
          "revoked",
          "Canvas room session expired. Reconnect to refresh access.",
          true,
          CANVAS_ROOM_CLOSE_CODES.REVOKED,
        );
        return;
      }
    }

    const isPrivileged = attachment.role === "hub_bridge" || attachment.role === "owner";
    const burst = isPrivileged ? privilegedRateLimitBurst : externalRateLimitBurst;
    const rate = isPrivileged ? privilegedRateLimitPerSecond : externalRateLimitPerSecond;
    const elapsedSec = Math.max(0, (nowMs - attachment.lastRefillMs) / 1_000);
    const refilledTokens = Math.min(burst, attachment.tokens + elapsedSec * rate);
    if (refilledTokens < 1) {
      ws.serializeAttachment({
        ...attachment,
        tokens: refilledTokens,
        lastRefillMs: nowMs,
      });
      yield* sendErrorFrame(
        ws,
        "rate_limited",
        "Too many canvas room messages.",
        true,
        CANVAS_ROOM_CLOSE_CODES.RATE_LIMITED,
      );
      return;
    }
    ws.serializeAttachment({
      ...attachment,
      tokens: refilledTokens - 1,
      lastRefillMs: nowMs,
    });

    if (typeof rawMessage === "string") {
      yield* sendErrorFrame(ws, "invalid_frame", "Canvas room expects binary frames.", false);
      return;
    }

    const bytes = toUint8Array(rawMessage);
    const decoded = decodeCanvasRoomFrame(bytes, maxFrameBytes);
    if (!decoded.ok) {
      const isTooLarge = decoded.reason === "frame_too_large";
      yield* sendErrorFrame(
        ws,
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
        yield* sendSafe(ws, encodeCanvasRoomFrame({ type: "pong" }, maxFrameBytes));
        return;
      }
      case "pong":
      case "error":
      case "room_closed":
        return;
      case "sync_step_1": {
        const currentYdoc = hydrated.ydoc;
        const diffResult = yield* Effect.try({
          try: () => encodeCanvasYDocDiff(currentYdoc, frame.stateVector),
          catch: (cause) => ({
            _tag: "CanvasStateVectorError" as const,
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        }).pipe(Effect.result);
        if (diffResult._tag === "Failure") {
          yield* sendErrorFrame(
            ws,
            "invalid_frame",
            "Malformed Yjs state vector in SYNC_STEP_1.",
            false,
          );
          return;
        }
        yield* sendSyncPayload([ws], diffResult.success, "sync_step_2");
        return;
      }
      case "sync_step_2_chunk": {
        if (!attachment.canWrite) {
          yield* sendErrorFrame(ws, "read_only", "Read-only session cannot modify canvas.", false);
          return;
        }
        let reassembler = chunkReassemblers.get(ws);
        if (reassembler === undefined) {
          reassembler = new CanvasChunkReassembler(maxDocBytes);
          chunkReassemblers.set(ws, reassembler);
        }
        const result = reassembler.push(frame);
        if (result.status === "incomplete") return;
        if (result.status === "error") {
          const isTooLarge = result.message.includes("exceeds");
          yield* sendErrorFrame(
            ws,
            isTooLarge ? "doc_too_large" : "invalid_frame",
            result.message,
            isTooLarge,
            isTooLarge ? CANVAS_ROOM_CLOSE_CODES.QUOTA_EXCEEDED : undefined,
          );
          return;
        }
        yield* applyIncomingUpdate(ws, attachment, hydrated.ydoc, result.update, "full_state");
        return;
      }
      case "sync_step_2":
      case "update": {
        if (!attachment.canWrite) {
          yield* sendErrorFrame(ws, "read_only", "Read-only session cannot modify canvas.", false);
          return;
        }
        yield* applyIncomingUpdate(
          ws,
          attachment,
          hydrated.ydoc,
          frame.update,
          frame.type === "sync_step_2" ? "full_state" : "incremental",
        );
        return;
      }
      case "awareness": {
        const incoming = frame.snapshot.actors[0];
        if (incoming === undefined) return;
        const updatedAt = isoFromMs(nowMs);
        if (attachment.role === "hub_bridge" && incoming.actorKind === "agent") {
          const agentKey = `agent:${sanitizeLabel(incoming.actorId, "coordinator", MAX_LABEL_CHARS)}`;
          ephemeralPresence.set(agentKey, {
            actorId: agentKey,
            actorKind: "agent",
            label: sanitizeLabel(incoming.label, "Coordinator", MAX_LABEL_CHARS),
            color: sanitizeLabel(incoming.color, "#8b5cf6", MAX_COLOR_CHARS),
            trustLevel: "trusted_owner",
            ...(incoming.cursor !== undefined ? { cursor: incoming.cursor } : {}),
            ...(incoming.selectedElementId !== undefined
              ? {
                  selectedElementId:
                    incoming.selectedElementId === null
                      ? null
                      : sanitizeLabel(incoming.selectedElementId, "", MAX_SELECTED_ELEMENT_CHARS) ||
                        null,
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
          });
        } else {
          ephemeralPresence.set(attachment.peerId, {
            actorId: attachment.actorId,
            actorKind: "human",
            label: sanitizeLabel(incoming.label, attachment.actorLabel, MAX_LABEL_CHARS),
            color: sanitizeLabel(incoming.color, attachment.color, MAX_COLOR_CHARS),
            trustLevel: attachment.trustLevel,
            ...(incoming.cursor !== undefined ? { cursor: incoming.cursor } : {}),
            ...(incoming.selectedElementId !== undefined
              ? {
                  selectedElementId:
                    incoming.selectedElementId === null
                      ? null
                      : sanitizeLabel(incoming.selectedElementId, "", MAX_SELECTED_ELEMENT_CHARS) ||
                        null,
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
          });
        }
        yield* broadcastAwareness(ws);
        return;
      }
    }
  });

  const cleanupSocket = Effect.fnUntraced(function* (ws: CanvasRoomWebSocket) {
    chunkReassemblers.delete(ws);
    const attachment = ws.deserializeAttachment();
    if (attachment !== null) {
      ephemeralPresence.delete(attachment.peerId);
    }
    yield* broadcastAwareness(ws);
  });

  const handleWebSocketClose: CanvasRoomEngine["handleWebSocketClose"] = (ws) => cleanupSocket(ws);
  const handleWebSocketError: CanvasRoomEngine["handleWebSocketError"] = (ws) => cleanupSocket(ws);

  const enforceAccessUpdate: CanvasRoomEngine["enforceAccessUpdate"] = Effect.fn(
    "CanvasRoomEngine.enforceAccessUpdate",
  )(function* (policy) {
    const nowMs = yield* Clock.currentTimeMillis;
    const updatedAt = isoFromMs(nowMs);
    const row = yield* readStateRow;
    const nextEpoch = row !== null ? Number(row.grant_epoch) + 1 : 2;

    if (row !== null) {
      yield* sql`
        UPDATE canvas_room_state
        SET grant_epoch = ${nextEpoch}, updated_at = ${updatedAt}
        WHERE id = 1
      `.pipe(Effect.orDie);
      if (hydratedRow !== null) {
        hydratedRow = {
          ...hydratedRow,
          grant_epoch: nextEpoch,
          updated_at: updatedAt,
        };
      }
    }

    const editorEnabled = shareHasEditorAccess(policy);
    const sockets = yield* host.getWebSockets();
    let evictedCount = 0;
    let downgradedCount = 0;

    for (const socket of sockets) {
      const att = socket.deserializeAttachment();
      if (att === null) {
        yield* closeSafe(socket, CANVAS_ROOM_CLOSE_CODES.REVOKED, "Session invalidated");
        evictedCount += 1;
        continue;
      }
      if (att.role === "hub_bridge") {
        if (!editorEnabled && policy.reason !== "token_rotated") {
          yield* sendSafe(
            socket,
            encodeCanvasRoomFrame(
              { type: "room_closed", payload: { reason: "editor_disabled" } },
              maxFrameBytes,
            ),
          );
          yield* closeSafe(socket, CANVAS_ROOM_CLOSE_CODES.NORMAL, "Live editing disabled");
          evictedCount += 1;
        }
        continue;
      }

      if (policy.reason === "token_rotated") {
        yield* sendErrorFrame(
          socket,
          "revoked",
          "Share link was rotated; reconnect with the new link.",
          true,
          CANVAS_ROOM_CLOSE_CODES.REVOKED,
        );
        ephemeralPresence.delete(att.peerId);
        evictedCount += 1;
        continue;
      }

      if (!editorEnabled) {
        yield* sendErrorFrame(
          socket,
          "role_downgraded",
          "Live editing was disabled for this shared canvas.",
          true,
          CANVAS_ROOM_CLOSE_CODES.REVOKED,
        );
        ephemeralPresence.delete(att.peerId);
        downgradedCount += 1;
        continue;
      }

      const nextRole = evaluateCanvasPolicyRoleForAttachment(policy, att);
      if (nextRole === null) {
        yield* sendErrorFrame(
          socket,
          "revoked",
          "Your access to this shared canvas was revoked.",
          true,
          CANVAS_ROOM_CLOSE_CODES.REVOKED,
        );
        ephemeralPresence.delete(att.peerId);
        evictedCount += 1;
        continue;
      }

      if (nextRole !== att.role) {
        yield* sendErrorFrame(
          socket,
          "role_downgraded",
          "Your role on this shared canvas changed; reconnect to continue.",
          true,
          CANVAS_ROOM_CLOSE_CODES.REVOKED,
        );
        ephemeralPresence.delete(att.peerId);
        downgradedCount += 1;
        continue;
      }

      // Role unchanged: advance attachment grantEpoch so this peer stays connected seamlessly.
      socket.serializeAttachment({
        ...att,
        grantEpoch: nextEpoch,
      });
    }

    return {
      grantEpoch: nextEpoch,
      evictedCount,
      downgradedCount,
    };
  });

  const terminate: CanvasRoomEngine["terminate"] = Effect.fn("CanvasRoomEngine.terminate")(
    function* (reason) {
      const nowMs = yield* Clock.currentTimeMillis;
      const updatedAt = isoFromMs(nowMs);
      const row = yield* readStateRow;
      const nextEpoch = row !== null ? Number(row.grant_epoch) + 1 : 2;
      const r2Key = row?.r2_checkpoint_key ?? null;

      if (row !== null) {
        yield* sql`
          UPDATE canvas_room_state
          SET
            grant_epoch = ${nextEpoch},
            yjs_state = ${new Uint8Array(0)},
            dirty_r2 = 0,
            terminated_reason = ${reason},
            updated_at = ${updatedAt}
          WHERE id = 1
        `.pipe(Effect.orDie);
      }
      yield* sql`DELETE FROM canvas_room_used_jtis`.pipe(Effect.orDie);
      yield* host.deleteAlarm();

      if (r2Key && objects !== undefined) {
        yield* objects.delete([r2Key]).pipe(Effect.ignore);
      }

      const sockets = yield* host.getWebSockets();
      const closedFrame = encodeCanvasRoomFrame(
        { type: "room_closed", payload: { reason } },
        maxFrameBytes,
      );
      for (const socket of sockets) {
        yield* sendSafe(socket, closedFrame);
        yield* closeSafe(socket, CANVAS_ROOM_CLOSE_CODES.REVOKED, reason);
      }

      ephemeralPresence.clear();
      if (hydratedDoc !== null) {
        hydratedDoc.destroy();
        hydratedDoc = null;
      }
      if (hydratedRow !== null) {
        hydratedRow = {
          ...hydratedRow,
          grant_epoch: nextEpoch,
          yjs_state: new Uint8Array(0),
          dirty_r2: 0,
          terminated_reason: reason,
          updated_at: updatedAt,
        };
      }
    },
  );

  const handleAlarm: CanvasRoomEngine["handleAlarm"] = Effect.fn("CanvasRoomEngine.alarm")(
    function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* sql`DELETE FROM canvas_room_used_jtis WHERE expires_at_ms <= ${nowMs}`.pipe(
        Effect.orDie,
      );

      const row = yield* readStateRow;
      if (row !== null && row.terminated_reason === null && Number(row.dirty_r2) !== 0) {
        if (objects !== undefined && row.r2_checkpoint_key) {
          const bytes = toUint8Array(row.yjs_state);
          const putResult = yield* objects
            .put(row.r2_checkpoint_key, bytes, { contentType: "application/octet-stream" })
            .pipe(Effect.result);
          if (putResult._tag === "Success") {
            const updatedAt = isoFromMs(nowMs);
            yield* sql`
              UPDATE canvas_room_state
              SET dirty_r2 = 0, updated_at = ${updatedAt}
              WHERE id = 1
            `.pipe(Effect.orDie);
            if (hydratedRow !== null) {
              hydratedRow = { ...hydratedRow, dirty_r2: 0, updated_at: updatedAt };
            }
          } else {
            // Retry R2 checkpoint on next alarm if R2 was transiently unavailable.
            yield* host.scheduleAlarm(nowMs + r2CheckpointIdleMs);
          }
        }
      }

      // Free in-memory Y.Doc when idle with zero active sockets.
      const sockets = yield* host.getWebSockets();
      if (sockets.length === 0 && hydratedDoc !== null) {
        hydratedDoc.destroy();
        hydratedDoc = null;
        hydratedRow = null;
      }
    },
  );

  return {
    getGrantEpoch,
    getState,
    seedOrSync,
    validateConnect,
    acceptConnectedSocket,
    connectSocket,
    handleWebSocketMessage,
    handleWebSocketClose,
    handleWebSocketError,
    enforceAccessUpdate,
    terminate,
    handleAlarm,
  } satisfies CanvasRoomEngine;
});
