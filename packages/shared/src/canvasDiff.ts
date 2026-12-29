import {
  DEFAULT_CANVAS_DIFF_MOVE_THRESHOLD_PX,
  type B3CanvasDocumentV1,
  type B3CanvasElement,
  type B3CanvasProposalMeta,
  type CanvasDiffBucket,
  type CanvasDiffCounts,
  type CanvasDiffFieldChange,
  type CanvasDiffFrameGroup,
  type CanvasDiffGeometryDelta,
  type CanvasDiffItem,
  type CanvasDiffResult,
} from "@t3tools/contracts/projectHubCanvas";

export interface ComputeCanvasDiffOptions {
  readonly hideGeometryOnly?: boolean;
  readonly moveThresholdPx?: number;
}

const BUCKET_ORDER: Readonly<Record<CanvasDiffBucket, number>> = {
  added: 0,
  removed: 1,
  content_changed: 2,
  reconnected: 3,
  frame_changed: 4,
  geometry_only: 5,
  unchanged: 6,
};

function emptyCounts(): Record<CanvasDiffBucket | "total", number> {
  return {
    added: 0,
    removed: 0,
    content_changed: 0,
    reconnected: 0,
    frame_changed: 0,
    geometry_only: 0,
    unchanged: 0,
    total: 0,
  };
}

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

function elementLabel(el: B3CanvasElement): string {
  switch (el.type) {
    case "frame":
      return el.title || el.id;
    case "node":
      return el.title || el.id;
    case "sticky":
      return el.text.length > 64 ? `${el.text.slice(0, 63)}…` : el.text || el.id;
    case "edge":
      return el.label && el.label.length > 0 ? el.label : `${el.fromId} → ${el.toId}`;
    case "annotation":
      return el.text && el.text.length > 0 ? el.text : `${el.subtype} (${el.id})`;
  }
}

function frameIdOf(el: B3CanvasElement, doc: B3CanvasDocumentV1): string | null {
  switch (el.type) {
    case "frame":
      return el.id;
    case "node":
    case "sticky":
    case "annotation":
      return el.frameId ?? null;
    case "edge": {
      const from = doc.elements[el.fromId];
      const to = doc.elements[el.toId];
      const fromFrame =
        from !== undefined &&
        (from.type === "node" || from.type === "sticky" || from.type === "annotation")
          ? (from.frameId ?? null)
          : from?.type === "frame"
            ? from.id
            : null;
      const toFrame =
        to !== undefined && (to.type === "node" || to.type === "sticky" || to.type === "annotation")
          ? (to.frameId ?? null)
          : to?.type === "frame"
            ? to.id
            : null;
      return fromFrame !== null && fromFrame === toFrame ? fromFrame : null;
    }
  }
}

function diffProposal(
  before: B3CanvasProposalMeta | undefined,
  after: B3CanvasProposalMeta | undefined,
  out: Array<CanvasDiffFieldChange>,
): void {
  if (before === undefined && after === undefined) return;
  if (before === undefined || after === undefined) {
    out.push({ field: "proposal", before: before ?? null, after: after ?? null });
    return;
  }
  const fields: ReadonlyArray<keyof B3CanvasProposalMeta> = [
    "proposalId",
    "state",
    "action",
    "targetElementId",
    "rationale",
    "proposedPatch",
    "linkedAnchorId",
  ];
  for (const key of fields) {
    const bv = before[key] ?? null;
    const av = after[key] ?? null;
    if (!deepEqual(bv, av)) {
      out.push({ field: `proposal.${key}`, before: bv, after: av });
    }
  }
}

function computeGeometryDelta(
  before: B3CanvasElement,
  after: B3CanvasElement,
): CanvasDiffGeometryDelta {
  if (before.type !== "edge" && after.type !== "edge") {
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    const dw = after.w - before.w;
    const dh = after.h - before.h;
    const distancePx = Math.max(Math.hypot(dx, dy), Math.hypot(dw, dh));
    return { dx, dy, dw, dh, distancePx };
  }
  if (before.type === "edge" && after.type === "edge") {
    const bPts = before.waypoints ?? [];
    const aPts = after.waypoints ?? [];
    if (bPts.length !== aPts.length) {
      return { dx: 0, dy: 0, dw: 0, dh: 0, distancePx: Number.POSITIVE_INFINITY };
    }
    let maxDist = 0;
    for (let i = 0; i < bPts.length; i += 1) {
      const dist = Math.hypot(aPts[i]![0] - bPts[i]![0], aPts[i]![1] - bPts[i]![1]);
      if (dist > maxDist) maxDist = dist;
    }
    return { dx: 0, dy: 0, dw: 0, dh: 0, distancePx: maxDist };
  }
  return { dx: 0, dy: 0, dw: 0, dh: 0, distancePx: 0 };
}

function diffExistingElement(
  before: B3CanvasElement,
  after: B3CanvasElement,
  docA: B3CanvasDocumentV1,
  docB: B3CanvasDocumentV1,
  moveThresholdPx: number,
): CanvasDiffItem {
  const previousFrameId = frameIdOf(before, docA);
  const currentFrameId = frameIdOf(after, docB);
  const fieldChanges: Array<CanvasDiffFieldChange> = [];

  if (before.type !== after.type) {
    fieldChanges.push({ field: "type", before: before.type, after: after.type });
    return {
      id: after.id,
      elementType: after.type,
      bucket: "content_changed",
      frameId: currentFrameId,
      previousFrameId,
      label: elementLabel(after),
      fieldChanges,
      before,
      after,
    };
  }

  let edgeReconnected = false;

  switch (after.type) {
    case "frame": {
      const b = before as typeof after;
      if (b.title !== after.title) {
        fieldChanges.push({ field: "title", before: b.title, after: after.title });
      }
      if ((b.color ?? null) !== (after.color ?? null)) {
        fieldChanges.push({ field: "color", before: b.color ?? null, after: after.color ?? null });
      }
      if (!deepEqual(b.tags ?? [], after.tags ?? [])) {
        fieldChanges.push({ field: "tags", before: b.tags ?? [], after: after.tags ?? [] });
      }
      break;
    }
    case "node": {
      const b = before as typeof after;
      if (b.shape !== after.shape) {
        fieldChanges.push({ field: "shape", before: b.shape, after: after.shape });
      }
      if (b.title !== after.title) {
        fieldChanges.push({ field: "title", before: b.title, after: after.title });
      }
      if ((b.body ?? null) !== (after.body ?? null)) {
        fieldChanges.push({ field: "body", before: b.body ?? null, after: after.body ?? null });
      }
      if ((b.status ?? null) !== (after.status ?? null)) {
        fieldChanges.push({
          field: "status",
          before: b.status ?? null,
          after: after.status ?? null,
        });
      }
      if ((b.color ?? null) !== (after.color ?? null)) {
        fieldChanges.push({ field: "color", before: b.color ?? null, after: after.color ?? null });
      }
      if (!deepEqual(b.codeRef ?? null, after.codeRef ?? null)) {
        fieldChanges.push({
          field: "codeRef",
          before: b.codeRef ?? null,
          after: after.codeRef ?? null,
        });
      }
      const fieldKeys = new Set<string>([
        ...Object.keys(b.fields ?? {}),
        ...Object.keys(after.fields ?? {}),
      ]);
      for (const key of Array.from(fieldKeys).sort()) {
        const bv = b.fields?.[key] ?? null;
        const av = after.fields?.[key] ?? null;
        if (!Object.is(bv, av)) {
          fieldChanges.push({ field: `fields.${key}`, before: bv, after: av });
        }
      }
      diffProposal(b.proposal, after.proposal, fieldChanges);
      break;
    }
    case "sticky": {
      const b = before as typeof after;
      if (b.text !== after.text) {
        fieldChanges.push({ field: "text", before: b.text, after: after.text });
      }
      if (b.color !== after.color) {
        fieldChanges.push({ field: "color", before: b.color, after: after.color });
      }
      if (b.status !== after.status) {
        fieldChanges.push({ field: "status", before: b.status, after: after.status });
      }
      if ((b.attachedToId ?? null) !== (after.attachedToId ?? null)) {
        fieldChanges.push({
          field: "attachedToId",
          before: b.attachedToId ?? null,
          after: after.attachedToId ?? null,
        });
      }
      if ((b.linkedAnchorId ?? null) !== (after.linkedAnchorId ?? null)) {
        fieldChanges.push({
          field: "linkedAnchorId",
          before: b.linkedAnchorId ?? null,
          after: after.linkedAnchorId ?? null,
        });
      }
      if (b.authorLabel !== after.authorLabel) {
        fieldChanges.push({
          field: "authorLabel",
          before: b.authorLabel,
          after: after.authorLabel,
        });
      }
      if (b.authorKind !== after.authorKind) {
        fieldChanges.push({
          field: "authorKind",
          before: b.authorKind,
          after: after.authorKind,
        });
      }
      break;
    }
    case "edge": {
      const b = before as typeof after;
      if (b.fromId !== after.fromId) {
        edgeReconnected = true;
        fieldChanges.push({ field: "fromId", before: b.fromId, after: after.fromId });
      }
      if (b.toId !== after.toId) {
        edgeReconnected = true;
        fieldChanges.push({ field: "toId", before: b.toId, after: after.toId });
      }
      if ((b.label ?? null) !== (after.label ?? null)) {
        edgeReconnected = true;
        fieldChanges.push({ field: "label", before: b.label ?? null, after: after.label ?? null });
      }
      if (b.lineStyle !== after.lineStyle) {
        edgeReconnected = true;
        fieldChanges.push({ field: "lineStyle", before: b.lineStyle, after: after.lineStyle });
      }
      if (b.directed !== after.directed) {
        edgeReconnected = true;
        fieldChanges.push({ field: "directed", before: b.directed, after: after.directed });
      }
      diffProposal(b.proposal, after.proposal, fieldChanges);
      break;
    }
    case "annotation": {
      const b = before as typeof after;
      if (b.subtype !== after.subtype) {
        fieldChanges.push({ field: "subtype", before: b.subtype, after: after.subtype });
      }
      if ((b.text ?? null) !== (after.text ?? null)) {
        fieldChanges.push({ field: "text", before: b.text ?? null, after: after.text ?? null });
      }
      if ((b.color ?? null) !== (after.color ?? null)) {
        fieldChanges.push({ field: "color", before: b.color ?? null, after: after.color ?? null });
      }
      if ((b.strokeWidth ?? null) !== (after.strokeWidth ?? null)) {
        fieldChanges.push({
          field: "strokeWidth",
          before: b.strokeWidth ?? null,
          after: after.strokeWidth ?? null,
        });
      }
      if (!deepEqual(b.points ?? [], after.points ?? [])) {
        fieldChanges.push({
          field: "points",
          before: (b.points ?? []).length,
          after: (after.points ?? []).length,
        });
      }
      break;
    }
  }

  const frameChanged =
    after.type !== "frame" && after.type !== "edge" && previousFrameId !== currentFrameId;
  if (frameChanged) {
    fieldChanges.push({
      field: "frameId",
      before: previousFrameId,
      after: currentFrameId,
    });
  }

  const rawGeometry = computeGeometryDelta(before, after);
  const finiteDistance = Number.isFinite(rawGeometry.distancePx)
    ? rawGeometry.distancePx
    : moveThresholdPx + 1;
  const geometryDelta: CanvasDiffGeometryDelta = {
    dx: rawGeometry.dx,
    dy: rawGeometry.dy,
    dw: rawGeometry.dw,
    dh: rawGeometry.dh,
    distancePx: finiteDistance,
  };

  let bucket: CanvasDiffBucket;
  if (edgeReconnected) {
    bucket = "reconnected";
  } else if (fieldChanges.some((change) => change.field !== "frameId")) {
    bucket = "content_changed";
  } else if (frameChanged) {
    bucket = "frame_changed";
  } else if (rawGeometry.distancePx > moveThresholdPx) {
    bucket = "geometry_only";
  } else {
    bucket = "unchanged";
  }

  return {
    id: after.id,
    elementType: after.type,
    bucket,
    frameId: currentFrameId,
    previousFrameId,
    label: elementLabel(after),
    fieldChanges,
    geometryDelta,
    before,
    after,
  };
}

export function computeCanvasDiff(
  docA: B3CanvasDocumentV1,
  docB: B3CanvasDocumentV1,
  opts?: ComputeCanvasDiffOptions,
): CanvasDiffResult {
  const hideGeometryOnly = opts?.hideGeometryOnly ?? false;
  const moveThresholdPx = opts?.moveThresholdPx ?? DEFAULT_CANVAS_DIFF_MOVE_THRESHOLD_PX;

  const allIds = new Set<string>([...Object.keys(docA.elements), ...Object.keys(docB.elements)]);
  const allItems: Array<CanvasDiffItem> = [];
  const counts = emptyCounts();

  for (const id of Array.from(allIds).sort()) {
    const before = Object.hasOwn(docA.elements, id) ? docA.elements[id] : undefined;
    const after = Object.hasOwn(docB.elements, id) ? docB.elements[id] : undefined;

    let item: CanvasDiffItem;
    if (before === undefined && after !== undefined) {
      const fid = frameIdOf(after, docB);
      item = {
        id,
        elementType: after.type,
        bucket: "added",
        frameId: fid,
        previousFrameId: null,
        label: elementLabel(after),
        fieldChanges: [],
        after,
      };
    } else if (before !== undefined && after === undefined) {
      const prevFid = frameIdOf(before, docA);
      item = {
        id,
        elementType: before.type,
        bucket: "removed",
        frameId: null,
        previousFrameId: prevFid,
        label: elementLabel(before),
        fieldChanges: [],
        before,
      };
    } else {
      item = diffExistingElement(before!, after!, docA, docB, moveThresholdPx);
    }

    counts[item.bucket] += 1;
    counts.total += 1;
    allItems.push(item);
  }

  allItems.sort((a, b) => {
    const bucketCmp = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
    return bucketCmp !== 0 ? bucketCmp : a.id.localeCompare(b.id);
  });

  const visibleItems = hideGeometryOnly
    ? allItems.filter((item) => item.bucket !== "geometry_only")
    : allItems;

  const visibleCounts = emptyCounts();
  for (const item of visibleItems) {
    visibleCounts[item.bucket] += 1;
    visibleCounts.total += 1;
  }

  const groupMap = new Map<string, Array<CanvasDiffItem>>();
  const UNGROUPED_KEY = "\0ungrouped";

  for (const item of visibleItems) {
    const groupFrameId = item.frameId ?? item.previousFrameId;
    const key = groupFrameId ?? UNGROUPED_KEY;
    let list = groupMap.get(key);
    if (list === undefined) {
      list = [];
      groupMap.set(key, list);
    }
    list.push(item);
  }

  const frameOrder = new Map<string, number>();
  let orderIdx = 0;
  for (const id of [...docB.zOrder, ...docA.zOrder]) {
    if (!frameOrder.has(id)) {
      frameOrder.set(id, orderIdx);
      orderIdx += 1;
    }
  }

  const frameGroups: Array<CanvasDiffFrameGroup> = Array.from(groupMap.entries())
    .sort(([keyA], [keyB]) => {
      if (keyA === UNGROUPED_KEY) return 1;
      if (keyB === UNGROUPED_KEY) return -1;
      const ordA = frameOrder.get(keyA) ?? Number.MAX_SAFE_INTEGER;
      const ordB = frameOrder.get(keyB) ?? Number.MAX_SAFE_INTEGER;
      return ordA !== ordB ? ordA - ordB : keyA.localeCompare(keyB);
    })
    .map(([key, items]) => {
      const frameId = key === UNGROUPED_KEY ? null : key;
      const frameEl =
        frameId !== null ? (docB.elements[frameId] ?? docA.elements[frameId]) : undefined;
      const frameTitle =
        frameId === null
          ? "Ungrouped"
          : frameEl !== undefined && frameEl.type === "frame"
            ? frameEl.title || frameEl.id
            : frameId;
      const groupCounts = emptyCounts();
      for (const item of items) {
        groupCounts[item.bucket] += 1;
        groupCounts.total += 1;
      }
      return {
        frameId,
        frameTitle,
        counts: groupCounts as CanvasDiffCounts,
        items,
      };
    });

  return {
    hideGeometryOnly,
    moveThresholdPx,
    counts: counts as CanvasDiffCounts,
    visibleCounts: visibleCounts as CanvasDiffCounts,
    items: visibleItems,
    frameGroups,
  };
}
