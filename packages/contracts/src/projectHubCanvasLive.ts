import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { B3CanvasTrustLevel } from "./projectHubCanvas.ts";

export const CANVAS_ROOM_WS_PATH = "/api/project-hub/canvas-room" as const;
export const CANVAS_ROOM_WS_SUBPROTOCOL = "t3-canvas-v1" as const;
export const CANVAS_ROOM_TICKET_SUBPROTOCOL_PREFIX = "t3-ticket." as const;
export const CANVAS_BRIDGE_PROOF_HEADER = "x-t3-canvas-bridge-proof" as const;

export const MAX_YJS_FRAME_BYTES = 256 * 1024;
export const MAX_YJS_CHUNK_BYTES = 192 * 1024;
export const MAX_YJS_SYNC_CHUNKS = 32;
export const CANVAS_ROOM_MAX_WS_PAYLOAD_BYTES = MAX_YJS_FRAME_BYTES + 4_096;
export const MAX_YJS_DOC_BYTES = 4 * 1024 * 1024;
export const MAX_CANVAS_ROOM_PEERS = 32;
export const MAX_RELAY_CANVAS_EXTERNAL_PEERS = 25;
export const CANVAS_IDLE_CHECKPOINT_MS = 120_000;
export const CANVAS_YJS_STATE_PERSIST_DEBOUNCE_MS = 5_000;
export const CANVAS_AGENT_PRESENCE_TTL_MS = 8_000;

export const CanvasRelaySocketRole = Schema.Literals([
  "hub_bridge",
  "owner",
  "editor",
  "commenter",
  "viewer",
]);
export type CanvasRelaySocketRole = typeof CanvasRelaySocketRole.Type;

export const CANVAS_ROOM_CLOSE_CODES = {
  NORMAL: 1000,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  REVOKED: 4003,
  RATE_LIMITED: 4008,
  ROOM_FULL: 4029,
  QUOTA_EXCEEDED: 4030,
} as const;

export const CANVAS_ROOM_MSG = {
  SYNC_STEP_1: 0,
  SYNC_STEP_2: 1,
  UPDATE: 2,
  AWARENESS: 3,
  PING: 4,
  PONG: 5,
  ERROR: 6,
  ROOM_CLOSED: 7,
  SYNC_STEP_2_CHUNK: 8,
} as const;
export type CanvasRoomMessageTag = (typeof CANVAS_ROOM_MSG)[keyof typeof CANVAS_ROOM_MSG];

export const CanvasLiveSyncState = Schema.Literals([
  "snapshot_only",
  "connecting",
  "synced_live",
  "reconnecting",
  "conflict_fallback",
]);
export type CanvasLiveSyncState = typeof CanvasLiveSyncState.Type;

export const CanvasRoomAuthority = Schema.Literals(["local", "promoting", "relay", "handing_back"]);
export type CanvasRoomAuthority = typeof CanvasRoomAuthority.Type;

export const CanvasRoomLifecycleState = Schema.Literals([
  "idle",
  "active",
  "checkpointing",
  "closing",
]);
export type CanvasRoomLifecycleState = typeof CanvasRoomLifecycleState.Type;

export const CanvasPresenceActorKind = Schema.Literals(["human", "agent"]);
export type CanvasPresenceActorKind = typeof CanvasPresenceActorKind.Type;

export const CanvasPresenceCursor = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
});
export type CanvasPresenceCursor = typeof CanvasPresenceCursor.Type;

export const CanvasPresenceActor = Schema.Struct({
  actorId: TrimmedNonEmptyString,
  actorKind: CanvasPresenceActorKind,
  label: TrimmedNonEmptyString,
  color: TrimmedNonEmptyString,
  trustLevel: B3CanvasTrustLevel,
  cursor: Schema.optional(CanvasPresenceCursor),
  selectedElementId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  statusLabel: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: IsoDateTime,
});
export type CanvasPresenceActor = typeof CanvasPresenceActor.Type;

export const CanvasPresenceSnapshot = Schema.Struct({
  actors: Schema.Array(CanvasPresenceActor),
});
export type CanvasPresenceSnapshot = typeof CanvasPresenceSnapshot.Type;

export const CanvasRoomErrorCode = Schema.Literals([
  "invalid_frame",
  "frame_too_large",
  "read_only",
  "rate_limited",
  "doc_too_large",
  "validation_failed",
  "provenance_violation",
  "pending_dependencies_resync_required",
  "room_full",
  "room_closed",
  "revoked",
  "role_downgraded",
  "internal_error",
]);
export type CanvasRoomErrorCode = typeof CanvasRoomErrorCode.Type;

export const CanvasRoomErrorPayload = Schema.Struct({
  code: CanvasRoomErrorCode,
  message: Schema.String,
  fatal: Schema.Boolean,
});
export type CanvasRoomErrorPayload = typeof CanvasRoomErrorPayload.Type;

export const CanvasRoomClosedPayload = Schema.Struct({
  reason: TrimmedNonEmptyString,
});
export type CanvasRoomClosedPayload = typeof CanvasRoomClosedPayload.Type;
