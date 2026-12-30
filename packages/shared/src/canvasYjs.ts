import {
  CANVAS_SCHEMA_VERSION,
  type B3CanvasDocumentV1,
  type B3CanvasElement,
  type B3CanvasFieldValue,
  type B3CanvasNodeElement,
  type B3CanvasProposalMeta,
  type B3CanvasStickyElement,
  type B3CanvasTrustLevel,
} from "@t3tools/contracts/projectHubCanvas";
import {
  CANVAS_ROOM_MSG,
  CanvasPresenceSnapshot,
  CanvasRoomClosedPayload,
  CanvasRoomErrorPayload,
  MAX_YJS_CHUNK_BYTES,
  MAX_YJS_DOC_BYTES,
  MAX_YJS_FRAME_BYTES,
  MAX_YJS_SYNC_CHUNKS,
} from "@t3tools/contracts/projectHubCanvasLive";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";

import { validateCanvasDocument, validateCanvasSubmissionProvenance } from "./canvasSchema.ts";

const META_MAP_NAME = "meta";
const ELEMENTS_MAP_NAME = "elements";
const Z_ORDER_ARRAY_NAME = "zOrder";
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const MAX_YJS_UPDATE_CLIENTS = 4_096;
const MAX_YJS_UPDATE_STRUCTS = 65_536;
const MAX_YJS_UPDATE_DELETES = 65_536;
const MAX_YJS_FULL_STATE_CLIENTS = 32_768;
const MAX_YJS_FULL_STATE_STRUCTS = 1_048_576;
const MAX_YJS_FULL_STATE_DELETES = 1_048_576;
const FULL_STATE_STRUCTURE_LIMITS = {
  maxClients: MAX_YJS_FULL_STATE_CLIENTS,
  maxTotalStructs: MAX_YJS_FULL_STATE_STRUCTS,
  maxTotalDeletes: MAX_YJS_FULL_STATE_DELETES,
} as const;
const MAX_LIB0_ANY_DEPTH = 32;
const YJS_BIT6 = 32;
const YJS_BIT7 = 64;
const YJS_BIT8 = 128;
const YJS_BITS5 = 31;

const decodePresenceSnapshot = Schema.decodeUnknownExit(
  Schema.fromJsonString(CanvasPresenceSnapshot),
);
const encodePresenceSnapshot = Schema.encodeSync(Schema.fromJsonString(CanvasPresenceSnapshot));
const decodeErrorPayload = Schema.decodeUnknownExit(Schema.fromJsonString(CanvasRoomErrorPayload));
const encodeErrorPayload = Schema.encodeSync(Schema.fromJsonString(CanvasRoomErrorPayload));
const decodeClosedPayload = Schema.decodeUnknownExit(
  Schema.fromJsonString(CanvasRoomClosedPayload),
);
const encodeClosedPayload = Schema.encodeSync(Schema.fromJsonString(CanvasRoomClosedPayload));

export type CanvasRoomFrame =
  | { readonly type: "sync_step_1"; readonly stateVector: Uint8Array }
  | { readonly type: "sync_step_2"; readonly update: Uint8Array }
  | {
      readonly type: "sync_step_2_chunk";
      readonly transferId: number;
      readonly chunkIndex: number;
      readonly totalChunks: number;
      readonly data: Uint8Array;
    }
  | { readonly type: "update"; readonly update: Uint8Array }
  | { readonly type: "awareness"; readonly snapshot: CanvasPresenceSnapshot }
  | { readonly type: "ping" }
  | { readonly type: "pong" }
  | { readonly type: "error"; readonly payload: CanvasRoomErrorPayload }
  | { readonly type: "room_closed"; readonly payload: CanvasRoomClosedPayload };

export type DecodeCanvasRoomFrameErrorReason =
  | "empty_frame"
  | "frame_too_large"
  | "unknown_tag"
  | "malformed_frame"
  | "trailing_bytes"
  | "invalid_payload";

export type DecodeCanvasRoomFrameResult =
  | { readonly ok: true; readonly frame: CanvasRoomFrame }
  | {
      readonly ok: false;
      readonly reason: DecodeCanvasRoomFrameErrorReason;
      readonly message: string;
    };

export type CanvasYjsProvenanceResult =
  | {
      readonly ok: true;
      readonly document: B3CanvasDocumentV1;
      readonly normalized: boolean;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export type StageCanvasYjsUpdateErrorCode =
  | "invalid_frame"
  | "doc_too_large"
  | "validation_failed"
  | "provenance_violation"
  | "pending_dependencies_resync_required";

export type StageCanvasYjsUpdateResult =
  | {
      readonly ok: true;
      readonly document: B3CanvasDocumentV1;
      readonly appliedUpdate: Uint8Array;
      readonly normalized: boolean;
      readonly stateByteLength: number;
    }
  | {
      readonly ok: false;
      readonly code: StageCanvasYjsUpdateErrorCode;
      readonly message: string;
    };

export type YjsStructureValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const aRec = a as Record<string, unknown>;
    const bRec = b as Record<string, unknown>;
    const aKeys = Object.keys(aRec).filter((k) => aRec[k] !== undefined);
    const bKeys = Object.keys(bRec).filter((k) => bRec[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.hasOwn(bRec, key) || !deepEqual(aRec[key], bRec[key])) return false;
    }
    return true;
  }
  return false;
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || entry === undefined) continue;
    out[key] = cloneJsonValue(entry);
  }
  return out as T;
}

function remainingBytes(dec: decoding.Decoder): number {
  return dec.arr.byteLength - dec.pos;
}

function skipBytesChecked(dec: decoding.Decoder, count: number): void {
  if (!Number.isSafeInteger(count) || count < 0 || count > remainingBytes(dec)) {
    throw new Error("Truncated Yjs binary payload.");
  }
  dec.pos += count;
}

function skipVarBytesChecked(dec: decoding.Decoder): void {
  const len = decoding.readVarUint(dec);
  skipBytesChecked(dec, len);
}

function skipLib0AnyChecked(dec: decoding.Decoder, depth: number, maxItems: number): void {
  if (depth > MAX_LIB0_ANY_DEPTH) {
    throw new Error("Yjs value nesting exceeds maximum depth.");
  }
  const tag = decoding.readUint8(dec);
  switch (tag) {
    case 127: // undefined
    case 126: // null
    case 121: // false
    case 120: // true
      return;
    case 125: // varInt
      decoding.readVarInt(dec);
      return;
    case 124: // float32
      skipBytesChecked(dec, 4);
      return;
    case 123: // float64
    case 122: // bigInt64
      skipBytesChecked(dec, 8);
      return;
    case 119: // string
    case 116: // Uint8Array
      skipVarBytesChecked(dec);
      return;
    case 118: {
      // object<string, any>
      const len = decoding.readVarUint(dec);
      if (len > remainingBytes(dec) || len > maxItems) {
        throw new Error(`Yjs object length ${len} exceeds bounds.`);
      }
      for (let i = 0; i < len; i += 1) {
        skipVarBytesChecked(dec);
        skipLib0AnyChecked(dec, depth + 1, maxItems);
      }
      return;
    }
    case 117: {
      // array<any>
      const len = decoding.readVarUint(dec);
      if (len > remainingBytes(dec) || len > maxItems) {
        throw new Error(`Yjs array length ${len} exceeds bounds.`);
      }
      for (let i = 0; i < len; i += 1) {
        skipLib0AnyChecked(dec, depth + 1, maxItems);
      }
      return;
    }
    default:
      throw new Error(`Unsupported lib0 value tag ${tag}.`);
  }
}

/**
 * Walks a Yjs v1 binary update using lib0 before Y.applyUpdate runs, rejecting
 * impossible struct/client/delete counts before Yjs allocates arrays.
 */
export function validateYjsUpdateStructure(
  update: Uint8Array,
  options?: {
    readonly maxClients?: number;
    readonly maxTotalStructs?: number;
    readonly maxTotalDeletes?: number;
  },
): YjsStructureValidationResult {
  if (update.byteLength === 0) {
    return { ok: false, message: "Yjs update must not be empty." };
  }
  const maxClients = options?.maxClients ?? MAX_YJS_UPDATE_CLIENTS;
  const maxTotalStructs = options?.maxTotalStructs ?? MAX_YJS_UPDATE_STRUCTS;
  const maxTotalDeletes = options?.maxTotalDeletes ?? MAX_YJS_UPDATE_DELETES;

  const dec = decoding.createDecoder(update);
  try {
    const numStateUpdates = decoding.readVarUint(dec);
    if (numStateUpdates > maxClients || numStateUpdates > remainingBytes(dec)) {
      return {
        ok: false,
        message: `Yjs update client count (${numStateUpdates}) exceeds structural bounds.`,
      };
    }

    let totalStructs = 0;
    for (let c = 0; c < numStateUpdates; c += 1) {
      const numStructs = decoding.readVarUint(dec);
      if (numStructs > remainingBytes(dec)) {
        return {
          ok: false,
          message: `Yjs update struct count (${numStructs}) exceeds remaining payload bytes.`,
        };
      }
      totalStructs += numStructs;
      if (totalStructs > maxTotalStructs) {
        return {
          ok: false,
          message: `Yjs update total struct count (${totalStructs}) exceeds limit (${maxTotalStructs}).`,
        };
      }

      decoding.readVarUint(dec); // client
      decoding.readVarUint(dec); // clock

      for (let s = 0; s < numStructs; s += 1) {
        const info = decoding.readUint8(dec);
        const contentRef = info & YJS_BITS5;
        if (contentRef === 0 || contentRef === 10) {
          decoding.readVarUint(dec); // GC or Skip len
          continue;
        }
        const cantCopyParentInfo = (info & (YJS_BIT7 | YJS_BIT8)) === 0;
        if ((info & YJS_BIT8) !== 0) {
          decoding.readVarUint(dec);
          decoding.readVarUint(dec);
        }
        if ((info & YJS_BIT7) !== 0) {
          decoding.readVarUint(dec);
          decoding.readVarUint(dec);
        }
        if (cantCopyParentInfo) {
          const parentInfo = decoding.readVarUint(dec);
          if (parentInfo === 1) {
            skipVarBytesChecked(dec);
          } else if (parentInfo === 0) {
            decoding.readVarUint(dec);
            decoding.readVarUint(dec);
          } else {
            return {
              ok: false,
              message: `Invalid Yjs parentInfo flag (${parentInfo}).`,
            };
          }
        }
        if (cantCopyParentInfo && (info & YJS_BIT6) !== 0) {
          skipVarBytesChecked(dec); // parentSub
        }

        switch (contentRef) {
          case 1: // Deleted
            decoding.readVarUint(dec);
            break;
          case 2: {
            // JSON
            const len = decoding.readVarUint(dec);
            if (len > remainingBytes(dec) || len > maxTotalStructs) {
              return { ok: false, message: `Yjs ContentJSON count (${len}) exceeds bounds.` };
            }
            for (let j = 0; j < len; j += 1) skipVarBytesChecked(dec);
            break;
          }
          case 3: // Binary
          case 4: // String
          case 5: // Embed (JSON string)
            skipVarBytesChecked(dec);
            break;
          case 6: // Format (key + json string)
            skipVarBytesChecked(dec);
            skipVarBytesChecked(dec);
            break;
          case 7: {
            const typeRef = decoding.readVarUint(dec);
            if (typeRef > 6) {
              return { ok: false, message: `Invalid Yjs typeRef (${typeRef}).` };
            }
            if (typeRef === 3 || typeRef === 5) {
              skipVarBytesChecked(dec); // YXmlElement nodeName / YXmlHook hookName
            }
            break;
          }
          case 8: {
            // Any
            const len = decoding.readVarUint(dec);
            if (len > remainingBytes(dec) || len > maxTotalStructs) {
              return { ok: false, message: `Yjs ContentAny count (${len}) exceeds bounds.` };
            }
            for (let j = 0; j < len; j += 1) {
              skipLib0AnyChecked(dec, 0, maxTotalStructs);
            }
            break;
          }
          case 9:
            return {
              ok: false,
              message: "Embedded Yjs subdocs are not permitted on canvas rooms.",
            };
          default:
            return { ok: false, message: `Invalid Yjs contentRef (${contentRef}).` };
        }
      }
    }

    // DeleteSet
    const numDeleteClients = decoding.readVarUint(dec);
    if (numDeleteClients > maxClients || numDeleteClients > remainingBytes(dec)) {
      return {
        ok: false,
        message: `Yjs delete set client count (${numDeleteClients}) exceeds structural bounds.`,
      };
    }
    let totalDeletes = 0;
    for (let c = 0; c < numDeleteClients; c += 1) {
      decoding.readVarUint(dec); // client
      const numDeletes = decoding.readVarUint(dec);
      if (numDeletes > remainingBytes(dec)) {
        return {
          ok: false,
          message: `Yjs delete set count (${numDeletes}) exceeds remaining payload bytes.`,
        };
      }
      totalDeletes += numDeletes;
      if (totalDeletes > maxTotalDeletes) {
        return {
          ok: false,
          message: `Yjs delete set total entries (${totalDeletes}) exceeds limit (${maxTotalDeletes}).`,
        };
      }
      for (let d = 0; d < numDeletes; d += 1) {
        decoding.readVarUint(dec); // clock
        decoding.readVarUint(dec); // len
      }
    }

    if (decoding.hasContent(dec)) {
      return { ok: false, message: "Yjs update contains unexpected trailing bytes." };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: `Malformed Yjs update structure: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function validateYjsStateVectorStructure(
  stateVector: Uint8Array,
  maxClients: number = MAX_YJS_UPDATE_CLIENTS,
): YjsStructureValidationResult {
  if (stateVector.byteLength === 0) {
    return { ok: false, message: "Yjs state vector must not be empty." };
  }
  const dec = decoding.createDecoder(stateVector);
  try {
    const numClients = decoding.readVarUint(dec);
    if (numClients > maxClients || numClients * 2 > remainingBytes(dec)) {
      return {
        ok: false,
        message: `Yjs state vector client count (${numClients}) exceeds structural bounds.`,
      };
    }
    for (let i = 0; i < numClients; i += 1) {
      decoding.readVarUint(dec);
      decoding.readVarUint(dec);
    }
    if (decoding.hasContent(dec)) {
      return { ok: false, message: "Yjs state vector contains unexpected trailing bytes." };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: `Malformed Yjs state vector: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function readNodeFieldsMap(raw: unknown): Record<string, B3CanvasFieldValue> | undefined {
  if (raw === undefined) return undefined;
  const out: Record<string, B3CanvasFieldValue> = {};
  if (raw instanceof Y.Map) {
    raw.forEach((value, key) => {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Node contains reserved field key '${key}'.`);
      }
      out[key] = value as B3CanvasFieldValue;
    });
    return Object.keys(out).length === 0 ? undefined : out;
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Node contains reserved field key '${key}'.`);
      }
      if (value !== undefined) {
        out[key] = value as B3CanvasFieldValue;
      }
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }
  throw new Error("Node 'fields' entry must be a Y.Map or object.");
}

function syncNodeFieldsMap(
  elMap: Y.Map<unknown>,
  nextFields: Readonly<Record<string, B3CanvasFieldValue>> | undefined,
): boolean {
  let mutated = false;
  const existing = elMap.get("fields");
  let fieldsMap: Y.Map<unknown>;
  if (existing instanceof Y.Map) {
    fieldsMap = existing;
  } else {
    // Always pre-initialize the nested fields Y.Map on nodes so concurrent first-time key writes merge.
    fieldsMap = new Y.Map<unknown>();
    elMap.set("fields", fieldsMap);
    mutated = true;
  }

  const target = nextFields ?? {};
  for (const existingKey of Array.from(fieldsMap.keys())) {
    if (!Object.hasOwn(target, existingKey)) {
      fieldsMap.delete(existingKey);
      mutated = true;
    }
  }
  for (const [key, value] of Object.entries(target)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!Object.is(fieldsMap.get(key), value)) {
      fieldsMap.set(key, value);
      mutated = true;
    }
  }
  return mutated;
}

function syncElementMap(elMap: Y.Map<unknown>, nextEl: B3CanvasElement): boolean {
  let mutated = false;
  const nextRecord = nextEl as unknown as Record<string, unknown>;
  const desiredKeys = new Set<string>();
  for (const [key, value] of Object.entries(nextRecord)) {
    if (value !== undefined) {
      desiredKeys.add(key);
    }
  }
  if (nextEl.type === "node") {
    desiredKeys.add("fields");
  }

  for (const existingKey of Array.from(elMap.keys())) {
    if (!desiredKeys.has(existingKey)) {
      elMap.delete(existingKey);
      mutated = true;
    }
  }

  if (nextEl.type === "node") {
    if (syncNodeFieldsMap(elMap, nextEl.fields)) {
      mutated = true;
    }
  }

  for (const [key, value] of Object.entries(nextRecord)) {
    if (value === undefined || FORBIDDEN_KEYS.has(key)) continue;
    if (nextEl.type === "node" && key === "fields") continue;
    const current = elMap.get(key);
    if (!deepEqual(current, value)) {
      elMap.set(key, cloneJsonValue(value));
      mutated = true;
    }
  }

  return mutated;
}

function readElementFromYMap(key: string, raw: unknown): Record<string, unknown> {
  if (!(raw instanceof Y.Map)) {
    throw new Error(`Canvas element '${key}' in Y.Doc must be a Y.Map.`);
  }
  const out: Record<string, unknown> = {};
  raw.forEach((value, fieldKey) => {
    if (FORBIDDEN_KEYS.has(fieldKey)) {
      throw new Error(`Canvas element '${key}' contains reserved key '${fieldKey}'.`);
    }
    if (fieldKey === "fields") {
      const parsedFields = readNodeFieldsMap(value);
      if (parsedFields !== undefined) {
        out.fields = parsedFields;
      }
      return;
    }
    if (value instanceof Y.Text) {
      out[fieldKey] = value.toString();
      return;
    }
    if (value instanceof Y.Map || value instanceof Y.Array) {
      out[fieldKey] = cloneJsonValue(value.toJSON());
      return;
    }
    out[fieldKey] = cloneJsonValue(value);
  });
  return out;
}

function syncZOrderArray(
  zOrderArray: Y.Array<string>,
  desiredOrder: ReadonlyArray<string>,
): boolean {
  const current = zOrderArray.toArray();
  if (
    current.length === desiredOrder.length &&
    current.every((id, index) => id === desiredOrder[index])
  ) {
    return false;
  }

  // Fast path: pure append of new element IDs at the tail.
  if (
    desiredOrder.length > current.length &&
    current.every((id, index) => id === desiredOrder[index])
  ) {
    zOrderArray.push(desiredOrder.slice(current.length));
    return true;
  }

  // Fast path: pure deletion of one or more entries preserving relative order.
  const desiredSet = new Set(desiredOrder);
  const kept: Array<string> = [];
  const deleteIndices: Array<number> = [];
  const seen = new Set<string>();
  for (let i = 0; i < current.length; i += 1) {
    const id = current[i]!;
    if (desiredSet.has(id) && !seen.has(id)) {
      kept.push(id);
      seen.add(id);
    } else {
      deleteIndices.push(i);
    }
  }
  if (
    kept.length === desiredOrder.length &&
    kept.every((id, index) => id === desiredOrder[index])
  ) {
    for (let i = deleteIndices.length - 1; i >= 0; i -= 1) {
      zOrderArray.delete(deleteIndices[i]!, 1);
    }
    return true;
  }

  // General case (reordering / concurrent splice reconciliation): replace minimal changed span.
  let prefix = 0;
  while (
    prefix < current.length &&
    prefix < desiredOrder.length &&
    current[prefix] === desiredOrder[prefix]
  ) {
    prefix += 1;
  }
  let currentTail = current.length - 1;
  let desiredTail = desiredOrder.length - 1;
  while (
    currentTail >= prefix &&
    desiredTail >= prefix &&
    current[currentTail] === desiredOrder[desiredTail]
  ) {
    currentTail -= 1;
    desiredTail -= 1;
  }
  const deleteCount = currentTail - prefix + 1;
  const insertSlice = desiredOrder.slice(prefix, desiredTail + 1);
  if (deleteCount > 0) {
    zOrderArray.delete(prefix, deleteCount);
  }
  if (insertSlice.length > 0) {
    zOrderArray.insert(prefix, [...insertSlice]);
  }
  return true;
}

export function createEmptyCanvasYDoc(): Y.Doc {
  return new Y.Doc();
}

export function hydrateYDocFromCanvas(
  ydoc: Y.Doc,
  doc: B3CanvasDocumentV1,
  origin = "server:hydrate",
): void {
  applyCanvasDocumentDiffToYDoc(ydoc, doc, origin);
}

export function createCanvasYDoc(doc: B3CanvasDocumentV1, origin = "server:hydrate"): Y.Doc {
  const ydoc = new Y.Doc();
  hydrateYDocFromCanvas(ydoc, doc, origin);
  return ydoc;
}

export function readCanvasFromYDoc(ydoc: Y.Doc): B3CanvasDocumentV1 {
  const metaMap = ydoc.getMap<unknown>(META_MAP_NAME);
  const elementsMap = ydoc.getMap<unknown>(ELEMENTS_MAP_NAME);
  const zOrderArray = ydoc.getArray<unknown>(Z_ORDER_ARRAY_NAME);

  const schemaVersion = metaMap.get("schemaVersion") ?? CANVAS_SCHEMA_VERSION;
  const preset = metaMap.get("preset") ?? "freeform";
  const roughness = metaMap.get("styleRoughness") ?? 0;
  const fontFamily = metaMap.get("styleFontFamily") ?? "sans";

  const elements: Record<string, unknown> = {};
  elementsMap.forEach((rawEl, key) => {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Element id '${key}' is reserved and not permitted.`);
    }
    elements[key] = readElementFromYMap(key, rawEl);
  });

  // Reconcile zOrder deterministically: deduplicate, drop dangling IDs, append missing IDs sorted.
  const seen = new Set<string>();
  const zOrder: Array<string> = [];
  for (const rawId of zOrderArray.toArray()) {
    if (typeof rawId !== "string") continue;
    if (seen.has(rawId) || !Object.hasOwn(elements, rawId)) continue;
    seen.add(rawId);
    zOrder.push(rawId);
  }
  const missingIds: Array<string> = [];
  for (const id of Object.keys(elements)) {
    if (!seen.has(id)) {
      missingIds.push(id);
    }
  }
  missingIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const id of missingIds) {
    zOrder.push(id);
  }

  const candidate = {
    schemaVersion,
    preset,
    styleDefaults: {
      roughness,
      fontFamily,
    },
    elements,
    zOrder,
  };

  const validated = validateCanvasDocument(candidate);
  if (!validated.ok) {
    throw new Error(validated.message);
  }
  return validated.document;
}

export function applyCanvasDocumentDiffToYDoc(
  ydoc: Y.Doc,
  nextDoc: B3CanvasDocumentV1,
  origin: string,
): boolean {
  let mutated = false;
  ydoc.transact(() => {
    const metaMap = ydoc.getMap<unknown>(META_MAP_NAME);
    const elementsMap = ydoc.getMap<Y.Map<unknown>>(ELEMENTS_MAP_NAME);
    const zOrderArray = ydoc.getArray<string>(Z_ORDER_ARRAY_NAME);

    if (metaMap.get("schemaVersion") !== nextDoc.schemaVersion) {
      metaMap.set("schemaVersion", nextDoc.schemaVersion);
      mutated = true;
    }
    if (metaMap.get("preset") !== nextDoc.preset) {
      metaMap.set("preset", nextDoc.preset);
      mutated = true;
    }
    if (metaMap.get("styleRoughness") !== nextDoc.styleDefaults.roughness) {
      metaMap.set("styleRoughness", nextDoc.styleDefaults.roughness);
      mutated = true;
    }
    if (metaMap.get("styleFontFamily") !== nextDoc.styleDefaults.fontFamily) {
      metaMap.set("styleFontFamily", nextDoc.styleDefaults.fontFamily);
      mutated = true;
    }

    for (const existingId of Array.from(elementsMap.keys())) {
      if (!Object.hasOwn(nextDoc.elements, existingId)) {
        elementsMap.delete(existingId);
        mutated = true;
      }
    }

    for (const [id, nextEl] of Object.entries(nextDoc.elements)) {
      if (FORBIDDEN_KEYS.has(id)) continue;
      const existing = elementsMap.get(id);
      if (existing instanceof Y.Map) {
        if (syncElementMap(existing, nextEl)) {
          mutated = true;
        }
      } else {
        // Attach the Y.Map to ydoc before populating fields so Yjs never warns on unintegrated reads.
        const elMap = new Y.Map<unknown>();
        elementsMap.set(id, elMap);
        syncElementMap(elMap, nextEl);
        mutated = true;
      }
    }

    if (syncZOrderArray(zOrderArray, nextDoc.zOrder)) {
      mutated = true;
    }
  }, origin);

  return mutated;
}

export function applyCanvasDocumentDiffCapturingUpdate(
  ydoc: Y.Doc,
  nextDoc: B3CanvasDocumentV1,
  origin: string,
): Uint8Array | null {
  const captured: Array<Uint8Array> = [];
  const onUpdate = (update: Uint8Array) => {
    captured.push(update);
  };
  ydoc.on("update", onUpdate);
  let mutated = false;
  try {
    mutated = applyCanvasDocumentDiffToYDoc(ydoc, nextDoc, origin);
  } finally {
    ydoc.off("update", onUpdate);
  }
  if (!mutated || captured.length === 0) return null;
  return captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
}

/**
 * Applies only the fields/elements that changed between `baseDoc` and `newerDoc` into `ydoc`,
 * preserving pending CRDT edits on untouched fields/elements during checkpoint conflict reconciliation.
 */
export function applyThreeWayCanvasPatchCapturingUpdate(
  ydoc: Y.Doc,
  baseDoc: B3CanvasDocumentV1,
  newerDoc: B3CanvasDocumentV1,
  origin: string,
): Uint8Array | null {
  const captured: Array<Uint8Array> = [];
  const onUpdate = (update: Uint8Array) => {
    captured.push(update);
  };
  ydoc.on("update", onUpdate);
  let mutated = false;
  try {
    ydoc.transact(() => {
      const metaMap = ydoc.getMap<unknown>(META_MAP_NAME);
      const elementsMap = ydoc.getMap<Y.Map<unknown>>(ELEMENTS_MAP_NAME);
      const zOrderArray = ydoc.getArray<string>(Z_ORDER_ARRAY_NAME);

      if (baseDoc.preset !== newerDoc.preset && metaMap.get("preset") !== newerDoc.preset) {
        metaMap.set("preset", newerDoc.preset);
        mutated = true;
      }
      if (
        baseDoc.styleDefaults.roughness !== newerDoc.styleDefaults.roughness &&
        metaMap.get("styleRoughness") !== newerDoc.styleDefaults.roughness
      ) {
        metaMap.set("styleRoughness", newerDoc.styleDefaults.roughness);
        mutated = true;
      }
      if (
        baseDoc.styleDefaults.fontFamily !== newerDoc.styleDefaults.fontFamily &&
        metaMap.get("styleFontFamily") !== newerDoc.styleDefaults.fontFamily
      ) {
        metaMap.set("styleFontFamily", newerDoc.styleDefaults.fontFamily);
        mutated = true;
      }

      for (const baseId of Object.keys(baseDoc.elements)) {
        if (!Object.hasOwn(newerDoc.elements, baseId) && elementsMap.has(baseId)) {
          elementsMap.delete(baseId);
          mutated = true;
        }
      }

      for (const [id, newerEl] of Object.entries(newerDoc.elements)) {
        if (FORBIDDEN_KEYS.has(id)) continue;
        const baseEl = Object.hasOwn(baseDoc.elements, id) ? baseDoc.elements[id] : undefined;
        const existing = elementsMap.get(id);

        if (baseEl === undefined || baseEl.type !== newerEl.type) {
          if (existing instanceof Y.Map) {
            if (syncElementMap(existing, newerEl)) mutated = true;
          } else {
            const elMap = new Y.Map<unknown>();
            elementsMap.set(id, elMap);
            syncElementMap(elMap, newerEl);
            mutated = true;
          }
          continue;
        }

        if (!(existing instanceof Y.Map)) {
          // Preserve live deletion when the committed version left this element unchanged from base.
          if (deepEqual(baseEl, newerEl)) {
            continue;
          }
          const elMap = new Y.Map<unknown>();
          elementsMap.set(id, elMap);
          syncElementMap(elMap, newerEl);
          mutated = true;
          continue;
        }

        const baseRec = baseEl as unknown as Record<string, unknown>;
        const newerRec = newerEl as unknown as Record<string, unknown>;
        const keys = new Set<string>([...Object.keys(baseRec), ...Object.keys(newerRec)]);
        for (const key of keys) {
          if (FORBIDDEN_KEYS.has(key)) continue;
          if (newerEl.type === "node" && key === "fields") {
            const baseFields = (baseEl as B3CanvasNodeElement).fields ?? {};
            const newerFields = newerEl.fields ?? {};
            const existingFields = existing.get("fields");
            let fieldsMap: Y.Map<unknown>;
            if (existingFields instanceof Y.Map) {
              fieldsMap = existingFields;
            } else {
              fieldsMap = new Y.Map<unknown>();
              existing.set("fields", fieldsMap);
              mutated = true;
            }
            const fieldKeys = new Set<string>([
              ...Object.keys(baseFields),
              ...Object.keys(newerFields),
            ]);
            for (const fk of fieldKeys) {
              if (FORBIDDEN_KEYS.has(fk)) continue;
              const bv = Object.hasOwn(baseFields, fk) ? baseFields[fk] : undefined;
              const nv = Object.hasOwn(newerFields, fk) ? newerFields[fk] : undefined;
              if (Object.is(bv, nv)) continue;
              if (nv === undefined) {
                if (fieldsMap.has(fk)) {
                  fieldsMap.delete(fk);
                  mutated = true;
                }
              } else if (!Object.is(fieldsMap.get(fk), nv)) {
                fieldsMap.set(fk, nv);
                mutated = true;
              }
            }
            continue;
          }
          const bv = baseRec[key];
          const nv = newerRec[key];
          if (deepEqual(bv, nv)) continue;
          if (nv === undefined) {
            if (existing.has(key)) {
              existing.delete(key);
              mutated = true;
            }
          } else if (!deepEqual(existing.get(key), nv)) {
            existing.set(key, cloneJsonValue(nv));
            mutated = true;
          }
        }
      }

      // Reconcile zOrder: apply committed reorders when newerDoc changed order vs base,
      // while preserving live additions and omitting live deletions.
      const currentOrder = zOrderArray.toArray();
      const desiredOrder: Array<string> = [];
      const seen = new Set<string>();
      const committedOrderChanged = !deepEqual(baseDoc.zOrder, newerDoc.zOrder);
      const primaryOrder = committedOrderChanged ? newerDoc.zOrder : currentOrder;
      const secondaryOrder = committedOrderChanged ? currentOrder : newerDoc.zOrder;
      for (const id of primaryOrder) {
        if (!seen.has(id) && elementsMap.has(id)) {
          seen.add(id);
          desiredOrder.push(id);
        }
      }
      for (const id of secondaryOrder) {
        if (!seen.has(id) && elementsMap.has(id)) {
          seen.add(id);
          desiredOrder.push(id);
        }
      }
      if (syncZOrderArray(zOrderArray, desiredOrder)) {
        mutated = true;
      }
    }, origin);
  } finally {
    ydoc.off("update", onUpdate);
  }
  if (!mutated || captured.length === 0) return null;
  return captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
}

export function createActorUndoManager(
  ydoc: Y.Doc,
  actorOrigin: string,
  options?: { readonly captureTimeout?: number },
): Y.UndoManager {
  return new Y.UndoManager(
    [
      ydoc.getMap<unknown>(META_MAP_NAME),
      ydoc.getMap<unknown>(ELEMENTS_MAP_NAME),
      ydoc.getArray<string>(Z_ORDER_ARRAY_NAME),
    ],
    {
      trackedOrigins: new Set([actorOrigin]),
      captureTimeout: options?.captureTimeout ?? 500,
    },
  );
}

export interface CanvasActorHistoryStepResult {
  readonly applied: boolean;
  readonly update: Uint8Array | null;
  readonly document: B3CanvasDocumentV1 | null;
}

function runActorHistoryStep(
  ydoc: Y.Doc,
  undoManager: Y.UndoManager,
  direction: "undo" | "redo",
): CanvasActorHistoryStepResult {
  const stack = direction === "undo" ? undoManager.undoStack : undoManager.redoStack;
  if (stack.length === 0) {
    return { applied: false, update: null, document: null };
  }
  const captured: Array<Uint8Array> = [];
  const onUpdate = (update: Uint8Array) => {
    captured.push(update);
  };
  ydoc.on("update", onUpdate);
  try {
    if (direction === "undo") {
      undoManager.undo();
    } else {
      undoManager.redo();
    }
  } finally {
    ydoc.off("update", onUpdate);
  }
  if (captured.length === 0) {
    return { applied: false, update: null, document: null };
  }
  const update = captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
  return {
    applied: true,
    update,
    document: readCanvasFromYDoc(ydoc),
  };
}

export function undoActorCanvasYDoc(
  ydoc: Y.Doc,
  undoManager: Y.UndoManager,
): CanvasActorHistoryStepResult {
  return runActorHistoryStep(ydoc, undoManager, "undo");
}

export function redoActorCanvasYDoc(
  ydoc: Y.Doc,
  undoManager: Y.UndoManager,
): CanvasActorHistoryStepResult {
  return runActorHistoryStep(ydoc, undoManager, "redo");
}

function stickyContentChanged(prev: B3CanvasStickyElement, next: B3CanvasStickyElement): boolean {
  return (
    prev.text !== next.text ||
    prev.color !== next.color ||
    prev.status !== next.status ||
    (prev.attachedToId ?? null) !== (next.attachedToId ?? null) ||
    (prev.frameId ?? null) !== (next.frameId ?? null) ||
    (prev.linkedAnchorId ?? null) !== (next.linkedAnchorId ?? null) ||
    prev.authorLabel !== next.authorLabel ||
    prev.authorKind !== next.authorKind
  );
}

function elementSemanticPayload(el: B3CanvasElement): Record<string, unknown> {
  switch (el.type) {
    case "node":
      return {
        type: el.type,
        shape: el.shape,
        title: el.title,
        body: el.body ?? null,
        status: el.status ?? null,
        fields: el.fields ?? null,
        codeRef: el.codeRef ?? null,
        frameId: el.frameId ?? null,
        color: el.color ?? null,
        proposal: el.proposal ?? null,
      };
    case "edge":
      return {
        type: el.type,
        fromId: el.fromId,
        toId: el.toId,
        label: el.label ?? null,
        lineStyle: el.lineStyle,
        directed: el.directed,
        proposal: el.proposal ?? null,
      };
    case "sticky":
      return {
        type: el.type,
        text: el.text,
        color: el.color,
        attachedToId: el.attachedToId ?? null,
        frameId: el.frameId ?? null,
        linkedAnchorId: el.linkedAnchorId ?? null,
        status: el.status,
        authorLabel: el.authorLabel,
        authorKind: el.authorKind,
      };
    case "frame":
      return {
        type: el.type,
        title: el.title,
        color: el.color ?? null,
        tags: el.tags ?? null,
      };
    case "annotation":
      return {
        type: el.type,
        subtype: el.subtype,
        frameId: el.frameId ?? null,
        text: el.text ?? null,
        points: el.points ?? null,
        color: el.color ?? null,
        strokeWidth: el.strokeWidth ?? null,
      };
  }
}

export function validateCanvasYjsUpdateProvenance(
  previousDoc: B3CanvasDocumentV1,
  candidateDoc: B3CanvasDocumentV1,
  options: {
    readonly actorTrustLevel: B3CanvasTrustLevel;
    readonly allowServerManagedTransitions?: boolean | undefined;
  },
): CanvasYjsProvenanceResult {
  const validated = validateCanvasDocument(candidateDoc);
  if (!validated.ok) {
    return { ok: false, message: validated.message };
  }

  // Only the authenticated Hub server bridge (never a browser socket or untrusted external peer)
  // may replicate server-managed draft -> submitted / sent_to_agent / resolved transitions.
  if (!(
    options.actorTrustLevel === "trusted_owner" && options.allowServerManagedTransitions === true
  )) {
    const provenance = validateCanvasSubmissionProvenance(previousDoc, validated.document);
    if (!provenance.ok) {
      return { ok: false, message: provenance.message };
    }
  }

  if (options.actorTrustLevel !== "untrusted_external") {
    return { ok: true, document: validated.document, normalized: false };
  }

  // Decision 3A: inspect BOTH previous and candidate elements so an untrusted external actor can
  // never delete, replace, strip, or mutate carrier content of protected/trusted proposals or stickies.
  for (const [id, prevEl] of Object.entries(previousDoc.elements)) {
    const nextEl = Object.hasOwn(validated.document.elements, id)
      ? validated.document.elements[id]
      : undefined;

    if (
      prevEl.type === "sticky" &&
      (prevEl.status === "sent_to_agent" || prevEl.status === "resolved")
    ) {
      if (
        nextEl === undefined ||
        nextEl.type !== "sticky" ||
        stickyContentChanged(prevEl, nextEl)
      ) {
        return {
          ok: false,
          message: `External editor cannot delete or modify sticky '${prevEl.id}' once it is '${prevEl.status}'.`,
        };
      }
      continue;
    }

    if ((prevEl.type === "node" || prevEl.type === "edge") && prevEl.proposal !== undefined) {
      if (prevEl.proposal.state !== "draft") {
        if (
          nextEl === undefined ||
          nextEl.type !== prevEl.type ||
          !deepEqual(elementSemanticPayload(prevEl), elementSemanticPayload(nextEl))
        ) {
          return {
            ok: false,
            message: `External editor cannot delete or modify proposal '${prevEl.proposal.proposalId}' on '${prevEl.id}' once it is '${prevEl.proposal.state}'.`,
          };
        }
        continue;
      }

      if (prevEl.proposal.authorKind !== "external") {
        if (nextEl === undefined || nextEl.type !== prevEl.type || nextEl.proposal === undefined) {
          return {
            ok: false,
            message: `External editor cannot delete or strip trusted proposal '${prevEl.proposal.proposalId}' on '${prevEl.id}'.`,
          };
        }
      }
    }
  }

  let normalized = false;
  const nextElements: Record<string, B3CanvasElement> = { ...validated.document.elements };

  for (const [id, el] of Object.entries(validated.document.elements)) {
    const prevEl = Object.hasOwn(previousDoc.elements, id) ? previousDoc.elements[id] : undefined;

    if (el.type === "sticky") {
      const prevSticky = prevEl?.type === "sticky" ? prevEl : undefined;
      if (prevSticky === undefined) {
        if (
          el.authorKind !== "external" ||
          el.status !== "draft" ||
          (el.linkedAnchorId !== undefined && el.linkedAnchorId !== null)
        ) {
          nextElements[id] = {
            ...el,
            authorKind: "external",
            status: "draft",
            linkedAnchorId: null,
          };
          normalized = true;
        }
        continue;
      }

      if (!stickyContentChanged(prevSticky, el)) continue;

      if (el.status !== "draft" || el.authorKind !== "external") {
        nextElements[id] = {
          ...el,
          authorKind: "external",
          status: "draft",
          linkedAnchorId: null,
        };
        normalized = true;
      }
      continue;
    }

    if ((el.type === "node" || el.type === "edge") && el.proposal !== undefined) {
      const prevCarrier =
        prevEl !== undefined && (prevEl.type === "node" || prevEl.type === "edge")
          ? prevEl
          : undefined;
      const prevProposal = prevCarrier?.proposal;

      if (prevProposal === undefined || prevProposal.proposalId !== el.proposal.proposalId) {
        if (el.proposal.state === "accepted" || el.proposal.state === "rejected") {
          return {
            ok: false,
            message: `External editor cannot create proposal '${el.proposal.proposalId}' in state '${el.proposal.state}'.`,
          };
        }
        if (
          el.proposal.authorKind !== "external" ||
          el.proposal.state !== "draft" ||
          (el.proposal.linkedAnchorId !== undefined && el.proposal.linkedAnchorId !== null)
        ) {
          const normalizedProposal: B3CanvasProposalMeta = {
            ...el.proposal,
            authorKind: "external",
            state: "draft",
            linkedAnchorId: null,
          };
          nextElements[id] =
            el.type === "node"
              ? ({ ...el, proposal: normalizedProposal } satisfies B3CanvasNodeElement)
              : { ...el, proposal: normalizedProposal };
          normalized = true;
        }
        continue;
      }

      // Check full carrier + proposal semantic content so external carrier tampering cannot retain trusted provenance.
      if (deepEqual(elementSemanticPayload(prevCarrier!), elementSemanticPayload(el))) continue;

      if (el.proposal.state === "accepted" || el.proposal.state === "rejected") {
        return {
          ok: false,
          message: `External editor cannot transition proposal '${el.proposal.proposalId}' to '${el.proposal.state}'.`,
        };
      }
      if (el.proposal.authorKind !== "external" || el.proposal.state !== "draft") {
        const normalizedProposal: B3CanvasProposalMeta = {
          ...el.proposal,
          authorKind: "external",
          state: "draft",
          linkedAnchorId: null,
        };
        nextElements[id] =
          el.type === "node"
            ? ({ ...el, proposal: normalizedProposal } satisfies B3CanvasNodeElement)
            : { ...el, proposal: normalizedProposal };
        normalized = true;
      }
    }
  }

  if (!normalized) {
    return { ok: true, document: validated.document, normalized: false };
  }

  const revalidated = validateCanvasDocument({
    ...validated.document,
    elements: nextElements,
  });
  if (!revalidated.ok) {
    return { ok: false, message: revalidated.message };
  }
  return { ok: true, document: revalidated.document, normalized: true };
}

export function encodeCanvasYDocState(ydoc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(ydoc);
}

export function encodeCanvasYDocStateVector(ydoc: Y.Doc): Uint8Array {
  return Y.encodeStateVector(ydoc);
}

export function encodeCanvasYDocDiff(ydoc: Y.Doc, remoteStateVector: Uint8Array): Uint8Array {
  const svCheck = validateYjsStateVectorStructure(remoteStateVector);
  if (!svCheck.ok) {
    throw new Error(svCheck.message);
  }
  return Y.encodeStateAsUpdate(ydoc, remoteStateVector);
}

export function decodeCanvasYDocFromState(
  state: Uint8Array,
  maxDocBytes: number = MAX_YJS_DOC_BYTES,
): Y.Doc {
  if (state.byteLength > maxDocBytes) {
    throw new Error(
      `Persisted Yjs canvas state (${state.byteLength} bytes) exceeds limit of ${maxDocBytes} bytes.`,
    );
  }
  if (state.byteLength > 0) {
    const structCheck = validateYjsUpdateStructure(state, FULL_STATE_STRUCTURE_LIMITS);
    if (!structCheck.ok) {
      throw new Error(structCheck.message);
    }
  }
  const ydoc = new Y.Doc();
  if (state.byteLength > 0) {
    Y.applyUpdate(ydoc, state, "server:restore");
  }
  return ydoc;
}

export function applyVerifiedCanvasYjsUpdate(
  ydoc: Y.Doc,
  update: Uint8Array,
  origin: string,
): void {
  Y.applyUpdate(ydoc, update, origin);
}

export function mergeCanvasYjsUpdates(updates: ReadonlyArray<Uint8Array>): Uint8Array {
  if (updates.length === 0) return new Uint8Array(0);
  if (updates.length === 1) return updates[0]!;
  return Y.mergeUpdates([...updates]);
}

export function stageAndValidateCanvasYjsUpdate(
  liveDoc: Y.Doc,
  update: Uint8Array,
  options: {
    readonly actorTrustLevel: B3CanvasTrustLevel;
    readonly allowServerManagedTransitions?: boolean | undefined;
    readonly maxDocBytes?: number;
    readonly mode?: "incremental" | "full_state";
  },
): StageCanvasYjsUpdateResult {
  const maxDocBytes = options.maxDocBytes ?? MAX_YJS_DOC_BYTES;
  if (update.byteLength > maxDocBytes) {
    return {
      ok: false,
      code: "doc_too_large",
      message: `Canvas Yjs update (${update.byteLength} bytes) exceeds maximum of ${maxDocBytes} bytes.`,
    };
  }
  const structCheck = validateYjsUpdateStructure(
    update,
    options.mode === "full_state" ? FULL_STATE_STRUCTURE_LIMITS : undefined,
  );
  if (!structCheck.ok) {
    return {
      ok: false,
      code: "invalid_frame",
      message: structCheck.message,
    };
  }

  const baseState = Y.encodeStateAsUpdate(liveDoc);
  const baseStateVector = Y.encodeStateVector(liveDoc);
  const stagedDoc = new Y.Doc();
  try {
    if (baseState.byteLength > 0) {
      Y.applyUpdate(stagedDoc, baseState, "server:stage-base");
    }
    try {
      Y.applyUpdate(stagedDoc, update, "peer:staged");
    } catch (error) {
      return {
        ok: false,
        code: "invalid_frame",
        message: `Malformed Yjs update: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Reject out-of-order updates that leave buffered pending structs/delete-sets unintegrated.
    const store = stagedDoc.store as {
      readonly pendingStructs: unknown;
      readonly pendingDs: unknown;
    };
    if (store.pendingStructs !== null || store.pendingDs !== null) {
      return {
        ok: false,
        code: "pending_dependencies_resync_required",
        message:
          "Canvas Yjs update has unresolved causal dependencies; resync via SYNC_STEP_1 and retry.",
      };
    }

    const stagedState = Y.encodeStateAsUpdate(stagedDoc);
    if (stagedState.byteLength > maxDocBytes) {
      return {
        ok: false,
        code: "doc_too_large",
        message: `Canvas CRDT state (${stagedState.byteLength} bytes) exceeds maximum of ${maxDocBytes} bytes.`,
      };
    }
    const stagedStructure = validateYjsUpdateStructure(stagedState, FULL_STATE_STRUCTURE_LIMITS);
    if (!stagedStructure.ok) {
      return {
        ok: false,
        code: "doc_too_large",
        message: stagedStructure.message,
      };
    }

    let previousDoc: B3CanvasDocumentV1;
    try {
      previousDoc = readCanvasFromYDoc(liveDoc);
    } catch (error) {
      return {
        ok: false,
        code: "validation_failed",
        message: `Existing canvas state is invalid: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    let candidateDoc: B3CanvasDocumentV1;
    try {
      candidateDoc = readCanvasFromYDoc(stagedDoc);
    } catch (error) {
      return {
        ok: false,
        code: "validation_failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    const provenance = validateCanvasYjsUpdateProvenance(previousDoc, candidateDoc, {
      actorTrustLevel: options.actorTrustLevel,
      allowServerManagedTransitions: options.allowServerManagedTransitions,
    });
    if (!provenance.ok) {
      return {
        ok: false,
        code: "provenance_violation",
        message: provenance.message,
      };
    }

    let appliedUpdate = update;
    let finalStateBytes = stagedState.byteLength;
    if (provenance.normalized) {
      applyCanvasDocumentDiffToYDoc(stagedDoc, provenance.document, "server:normalize");
      appliedUpdate = Y.encodeStateAsUpdate(stagedDoc, baseStateVector);
      const finalState = Y.encodeStateAsUpdate(stagedDoc);
      finalStateBytes = finalState.byteLength;
      if (finalStateBytes > maxDocBytes) {
        return {
          ok: false,
          code: "doc_too_large",
          message: `Canvas CRDT state (${finalStateBytes} bytes) exceeds maximum of ${maxDocBytes} bytes.`,
        };
      }
      const finalStructure = validateYjsUpdateStructure(finalState, FULL_STATE_STRUCTURE_LIMITS);
      if (!finalStructure.ok) {
        return {
          ok: false,
          code: "doc_too_large",
          message: finalStructure.message,
        };
      }
    }

    return {
      ok: true,
      document: provenance.document,
      appliedUpdate,
      normalized: provenance.normalized,
      stateByteLength: finalStateBytes,
    };
  } finally {
    stagedDoc.destroy();
  }
}

export function encodeCanvasRoomFrame(
  frame: CanvasRoomFrame,
  maxBytes: number = MAX_YJS_FRAME_BYTES,
): Uint8Array {
  const encoder = encoding.createEncoder();
  switch (frame.type) {
    case "sync_step_1":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.SYNC_STEP_1);
      encoding.writeVarUint8Array(encoder, frame.stateVector);
      break;
    case "sync_step_2":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.SYNC_STEP_2);
      encoding.writeVarUint8Array(encoder, frame.update);
      break;
    case "sync_step_2_chunk":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.SYNC_STEP_2_CHUNK);
      encoding.writeVarUint(encoder, frame.transferId);
      encoding.writeVarUint(encoder, frame.chunkIndex);
      encoding.writeVarUint(encoder, frame.totalChunks);
      encoding.writeVarUint8Array(encoder, frame.data);
      break;
    case "update":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.UPDATE);
      encoding.writeVarUint8Array(encoder, frame.update);
      break;
    case "awareness":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.AWARENESS);
      encoding.writeVarString(encoder, encodePresenceSnapshot(frame.snapshot));
      break;
    case "ping":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.PING);
      break;
    case "pong":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.PONG);
      break;
    case "error":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.ERROR);
      encoding.writeVarString(encoder, encodeErrorPayload(frame.payload));
      break;
    case "room_closed":
      encoding.writeVarUint(encoder, CANVAS_ROOM_MSG.ROOM_CLOSED);
      encoding.writeVarString(encoder, encodeClosedPayload(frame.payload));
      break;
  }
  const bytes = encoding.toUint8Array(encoder);
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `Encoded canvas room frame (${bytes.byteLength} bytes) exceeds limit of ${maxBytes} bytes.`,
    );
  }
  return bytes;
}

export function encodeCanvasSyncPayloadFrames(
  payload: Uint8Array,
  options: {
    readonly kind: "sync_step_2" | "update";
    readonly transferId: number;
    readonly maxFrameBytes?: number;
    readonly maxChunkBytes?: number;
    readonly maxDocBytes?: number;
  },
): ReadonlyArray<Uint8Array> {
  const maxFrameBytes = options.maxFrameBytes ?? MAX_YJS_FRAME_BYTES;
  const maxChunkBytes = Math.min(options.maxChunkBytes ?? MAX_YJS_CHUNK_BYTES, maxFrameBytes - 64);
  const maxDocBytes = options.maxDocBytes ?? MAX_YJS_DOC_BYTES;

  if (payload.byteLength > maxDocBytes) {
    throw new Error(
      `Canvas sync payload (${payload.byteLength} bytes) exceeds document limit (${maxDocBytes} bytes).`,
    );
  }

  // Fast single-frame path when the encoded frame fits within MAX_YJS_FRAME_BYTES.
  if (payload.byteLength + 16 <= maxFrameBytes) {
    return [
      encodeCanvasRoomFrame(
        options.kind === "sync_step_2"
          ? { type: "sync_step_2", update: payload }
          : { type: "update", update: payload },
        maxFrameBytes,
      ),
    ];
  }

  if (maxChunkBytes <= 0) {
    throw new Error("maxFrameBytes is too small to encode chunked sync frames.");
  }
  const totalChunks = Math.ceil(payload.byteLength / maxChunkBytes);
  if (totalChunks < 1 || totalChunks > MAX_YJS_SYNC_CHUNKS) {
    throw new Error(
      `Canvas sync payload requires ${totalChunks} chunks, exceeding limit of ${MAX_YJS_SYNC_CHUNKS}.`,
    );
  }

  const frames: Array<Uint8Array> = [];
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const start = chunkIndex * maxChunkBytes;
    const end = Math.min(payload.byteLength, start + maxChunkBytes);
    frames.push(
      encodeCanvasRoomFrame(
        {
          type: "sync_step_2_chunk",
          transferId: options.transferId,
          chunkIndex,
          totalChunks,
          data: payload.subarray(start, end),
        },
        maxFrameBytes,
      ),
    );
  }
  return frames;
}

export type CanvasChunkReassembleResult =
  | { readonly status: "incomplete" }
  | { readonly status: "complete"; readonly update: Uint8Array }
  | { readonly status: "error"; readonly message: string };

export class CanvasChunkReassembler {
  private activeTransferId: number | null = null;
  private expectedTotal = 0;
  private totalBytes = 0;
  private chunks: Array<Uint8Array> = [];
  private readonly maxDocBytes: number;

  constructor(maxDocBytes: number = MAX_YJS_DOC_BYTES) {
    this.maxDocBytes = maxDocBytes;
  }

  push(chunk: {
    readonly transferId: number;
    readonly chunkIndex: number;
    readonly totalChunks: number;
    readonly data: Uint8Array;
  }): CanvasChunkReassembleResult {
    if (
      chunk.totalChunks < 1 ||
      chunk.totalChunks > MAX_YJS_SYNC_CHUNKS ||
      chunk.chunkIndex < 0 ||
      chunk.chunkIndex >= chunk.totalChunks ||
      chunk.data.byteLength === 0
    ) {
      this.reset();
      return { status: "error", message: "Invalid canvas sync chunk metadata." };
    }

    if (chunk.chunkIndex === 0) {
      this.activeTransferId = chunk.transferId;
      this.expectedTotal = chunk.totalChunks;
      this.totalBytes = 0;
      this.chunks = [];
    } else if (
      this.activeTransferId !== chunk.transferId ||
      this.expectedTotal !== chunk.totalChunks ||
      chunk.chunkIndex !== this.chunks.length
    ) {
      this.reset();
      return { status: "error", message: "Out-of-order canvas sync chunk." };
    }

    this.totalBytes += chunk.data.byteLength;
    if (this.totalBytes > this.maxDocBytes) {
      this.reset();
      return {
        status: "error",
        message: `Reassembled canvas sync payload exceeds ${this.maxDocBytes} bytes.`,
      };
    }

    this.chunks.push(chunk.data);
    if (this.chunks.length < this.expectedTotal) {
      return { status: "incomplete" };
    }

    const merged = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const part of this.chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    this.reset();
    return { status: "complete", update: merged };
  }

  reset(): void {
    this.activeTransferId = null;
    this.expectedTotal = 0;
    this.totalBytes = 0;
    this.chunks = [];
  }
}

export function decodeCanvasRoomFrame(
  raw: Uint8Array,
  maxBytes: number = MAX_YJS_FRAME_BYTES,
): DecodeCanvasRoomFrameResult {
  if (raw.byteLength === 0) {
    return {
      ok: false,
      reason: "empty_frame",
      message: "Canvas room frame must not be empty.",
    };
  }
  if (raw.byteLength > maxBytes) {
    return {
      ok: false,
      reason: "frame_too_large",
      message: `Canvas room frame (${raw.byteLength} bytes) exceeds maximum of ${maxBytes} bytes.`,
    };
  }

  let tag: number;
  const decoder = decoding.createDecoder(raw);
  try {
    tag = decoding.readVarUint(decoder);
  } catch (error) {
    return {
      ok: false,
      reason: "malformed_frame",
      message: `Failed to read canvas room frame tag: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const ensureEnd = (): DecodeCanvasRoomFrameResult | null =>
    decoding.hasContent(decoder)
      ? {
          ok: false,
          reason: "trailing_bytes",
          message: "Canvas room frame contains unexpected trailing bytes.",
        }
      : null;

  try {
    switch (tag) {
      case CANVAS_ROOM_MSG.SYNC_STEP_1: {
        const stateVector = decoding.readVarUint8Array(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        return { ok: true, frame: { type: "sync_step_1", stateVector } };
      }
      case CANVAS_ROOM_MSG.SYNC_STEP_2: {
        const update = decoding.readVarUint8Array(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        return { ok: true, frame: { type: "sync_step_2", update } };
      }
      case CANVAS_ROOM_MSG.SYNC_STEP_2_CHUNK: {
        const transferId = decoding.readVarUint(decoder);
        const chunkIndex = decoding.readVarUint(decoder);
        const totalChunks = decoding.readVarUint(decoder);
        const data = decoding.readVarUint8Array(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        if (
          totalChunks < 1 ||
          totalChunks > MAX_YJS_SYNC_CHUNKS ||
          chunkIndex >= totalChunks ||
          data.byteLength === 0 ||
          data.byteLength > MAX_YJS_CHUNK_BYTES
        ) {
          return {
            ok: false,
            reason: "invalid_payload",
            message: "Canvas sync chunk header or data length is out of bounds.",
          };
        }
        return {
          ok: true,
          frame: {
            type: "sync_step_2_chunk",
            transferId,
            chunkIndex,
            totalChunks,
            data,
          },
        };
      }
      case CANVAS_ROOM_MSG.UPDATE: {
        const update = decoding.readVarUint8Array(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        return { ok: true, frame: { type: "update", update } };
      }
      case CANVAS_ROOM_MSG.AWARENESS: {
        const json = decoding.readVarString(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        const decoded = decodePresenceSnapshot(json);
        if (Exit.isFailure(decoded)) {
          return {
            ok: false,
            reason: "invalid_payload",
            message: "Canvas awareness payload failed schema validation.",
          };
        }
        return { ok: true, frame: { type: "awareness", snapshot: decoded.value } };
      }
      case CANVAS_ROOM_MSG.PING: {
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        return { ok: true, frame: { type: "ping" } };
      }
      case CANVAS_ROOM_MSG.PONG: {
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        return { ok: true, frame: { type: "pong" } };
      }
      case CANVAS_ROOM_MSG.ERROR: {
        const json = decoding.readVarString(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        const decoded = decodeErrorPayload(json);
        if (Exit.isFailure(decoded)) {
          return {
            ok: false,
            reason: "invalid_payload",
            message: "Canvas error payload failed schema validation.",
          };
        }
        return { ok: true, frame: { type: "error", payload: decoded.value } };
      }
      case CANVAS_ROOM_MSG.ROOM_CLOSED: {
        const json = decoding.readVarString(decoder);
        const trailing = ensureEnd();
        if (trailing !== null) return trailing;
        const decoded = decodeClosedPayload(json);
        if (Exit.isFailure(decoded)) {
          return {
            ok: false,
            reason: "invalid_payload",
            message: "Canvas room_closed payload failed schema validation.",
          };
        }
        return { ok: true, frame: { type: "room_closed", payload: decoded.value } };
      }
      default:
        return {
          ok: false,
          reason: "unknown_tag",
          message: `Unknown canvas room frame tag: ${tag}.`,
        };
    }
  } catch (error) {
    return {
      ok: false,
      reason: "malformed_frame",
      message: `Malformed canvas room frame: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
