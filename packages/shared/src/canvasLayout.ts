import {
  Graph,
  layout as dagreLayout,
  type EdgeLabel,
  type GraphLabel,
  type NodeLabel,
} from "@dagrejs/dagre";
import type {
  B3CanvasAnnotationElement,
  B3CanvasDocumentV1,
  B3CanvasEdgeElement,
  B3CanvasElement,
  B3CanvasFrameElement,
  B3CanvasNodeElement,
  B3CanvasStickyElement,
  CanvasLayoutAlgorithm,
  CanvasLayoutScope,
} from "@t3tools/contracts/projectHubCanvas";

export interface LayoutCanvasResult {
  readonly document: B3CanvasDocumentV1;
  readonly movedIds: ReadonlyArray<string>;
}

const ORIGIN_X = 40;
const ORIGIN_Y = 40;
const NODE_SEP = 48;
const RANK_SEP = 80;
const GRID_GAP_X = 32;
const GRID_GAP_Y = 32;
const FRAME_PAD_X = 32;
const FRAME_HEADER_TOP = 56;
const FRAME_PAD_BOTTOM = 32;
const FRAME_GAP_X = 48;
const FRAME_GAP_Y = 48;

interface StickyOffset {
  readonly stickyId: string;
  readonly targetId: string;
  readonly dx: number;
  readonly dy: number;
}

interface UnattachedChildOffset {
  readonly elementId: string;
  readonly frameId: string;
  readonly dx: number;
  readonly dy: number;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function zOrderIndexMap(doc: B3CanvasDocumentV1): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < doc.zOrder.length; i += 1) {
    map.set(doc.zOrder[i]!, i);
  }
  return map;
}

function sortByZOrder<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  orderMap: ReadonlyMap<string, number>,
): Array<T> {
  return [...items].sort((a, b) => {
    const oa = orderMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const ob = orderMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return oa !== ob ? oa - ob : a.id.localeCompare(b.id);
  });
}

function runDagreOnBoxes(
  items: ReadonlyArray<{ readonly id: string; readonly w: number; readonly h: number }>,
  edges: ReadonlyArray<{ readonly id: string; readonly fromId: string; readonly toId: string }>,
  rankdir: "LR" | "TB",
  originX: number,
  originY: number,
  nodesep = NODE_SEP,
  ranksep = RANK_SEP,
): Map<string, { readonly x: number; readonly y: number }> {
  const result = new Map<string, { readonly x: number; readonly y: number }>();
  if (items.length === 0) return result;

  const itemIds = new Set(items.map((item) => item.id));
  const graph = new Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true });
  graph.setGraph({
    rankdir,
    nodesep,
    ranksep,
    marginx: 0,
    marginy: 0,
    acyclicer: "greedy",
  });
  graph.setDefaultEdgeLabel(() => ({}));

  for (const item of items) {
    graph.setNode(item.id, { width: item.w, height: item.h });
  }
  for (const edge of edges) {
    if (itemIds.has(edge.fromId) && itemIds.has(edge.toId) && edge.fromId !== edge.toId) {
      graph.setEdge(edge.fromId, edge.toId, {}, edge.id);
    }
  }

  dagreLayout(graph);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  const rawPositions = new Map<string, { readonly x: number; readonly y: number }>();

  for (const item of items) {
    const placed = graph.node(item.id);
    const x = (placed?.x ?? item.w / 2) - item.w / 2;
    const y = (placed?.y ?? item.h / 2) - item.h / 2;
    rawPositions.set(item.id, { x, y });
    if (x < minX) minX = x;
    if (y < minY) minY = y;
  }

  const shiftX = Number.isFinite(minX) ? originX - minX : originX;
  const shiftY = Number.isFinite(minY) ? originY - minY : originY;

  for (const [id, pos] of rawPositions) {
    result.set(id, {
      x: Math.round(pos.x + shiftX),
      y: Math.round(pos.y + shiftY),
    });
  }

  return result;
}

function runGridOnNodes(
  nodes: ReadonlyArray<B3CanvasNodeElement>,
  originX: number,
  originY: number,
  columns?: number,
): Map<string, { readonly x: number; readonly y: number }> {
  const result = new Map<string, { readonly x: number; readonly y: number }>();
  if (nodes.length === 0) return result;

  const cols = columns ?? Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  const colWidths = new Array<number>(cols).fill(0);
  const rowCount = Math.ceil(nodes.length / cols);
  const rowHeights = new Array<number>(rowCount).fill(0);

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    colWidths[col] = Math.max(colWidths[col]!, node.w);
    rowHeights[row] = Math.max(rowHeights[row]!, node.h);
  }

  const colX: Array<number> = [];
  let cursorX = originX;
  for (let c = 0; c < cols; c += 1) {
    colX.push(cursorX);
    cursorX += colWidths[c]! + GRID_GAP_X;
  }

  const rowY: Array<number> = [];
  let cursorY = originY;
  for (let r = 0; r < rowCount; r += 1) {
    rowY.push(cursorY);
    cursorY += rowHeights[r]! + GRID_GAP_Y;
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    result.set(node.id, {
      x: Math.round(colX[col]!),
      y: Math.round(rowY[row]!),
    });
  }

  return result;
}

function fitFrameBounds(
  frame: B3CanvasFrameElement,
  children: ReadonlyArray<Box>,
): B3CanvasFrameElement {
  if (children.length === 0) return frame;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const child of children) {
    if (child.x < minX) minX = child.x;
    if (child.y < minY) minY = child.y;
    if (child.x + child.w > maxX) maxX = child.x + child.w;
    if (child.y + child.h > maxY) maxY = child.y + child.h;
  }
  const x = Math.round(minX - FRAME_PAD_X);
  const y = Math.round(minY - FRAME_HEADER_TOP);
  const w = Math.max(240, Math.round(maxX - minX + FRAME_PAD_X * 2));
  const h = Math.max(180, Math.round(maxY - minY + FRAME_HEADER_TOP + FRAME_PAD_BOTTOM));
  return { ...frame, x, y, w, h };
}

function syncAttachedStickies(
  elements: Record<string, B3CanvasElement>,
  stickyOffsets: ReadonlyArray<StickyOffset>,
): void {
  for (const offset of stickyOffsets) {
    const sticky = elements[offset.stickyId];
    const target = elements[offset.targetId];
    if (sticky === undefined || sticky.type !== "sticky") continue;
    if (target === undefined || target.type === "edge") continue;
    const nextSticky: B3CanvasStickyElement = {
      ...sticky,
      x: Math.round(target.x + offset.dx),
      y: Math.round(target.y + offset.dy),
    };
    elements[sticky.id] = nextSticky;
  }
}

function translateUnattachedChildren(
  elements: Record<string, B3CanvasElement>,
  unattachedOffsets: ReadonlyArray<UnattachedChildOffset>,
  frameId: string,
): Array<Box> {
  const frame = elements[frameId];
  if (frame === undefined || frame.type !== "frame") return [];
  const translated: Array<Box> = [];
  for (const entry of unattachedOffsets) {
    if (entry.frameId !== frameId) continue;
    const el = elements[entry.elementId];
    if (el === undefined || (el.type !== "sticky" && el.type !== "annotation")) continue;
    const nextX = Math.round(frame.x + entry.dx);
    const nextY = Math.round(frame.y + entry.dy);
    const nextEl: B3CanvasStickyElement | B3CanvasAnnotationElement = {
      ...el,
      x: nextX,
      y: nextY,
    };
    elements[el.id] = nextEl;
    translated.push({ x: nextX, y: nextY, w: el.w, h: el.h });
  }
  return translated;
}

function collectAttachedFrameChildren(
  elements: Readonly<Record<string, B3CanvasElement>>,
  frameId: string,
): Array<Box> {
  const boxes: Array<Box> = [];
  for (const el of Object.values(elements)) {
    if (el.type === "node" && el.frameId === frameId) {
      boxes.push({ x: el.x, y: el.y, w: el.w, h: el.h });
    } else if (
      el.type === "sticky" &&
      el.frameId === frameId &&
      el.attachedToId &&
      el.attachedToId !== frameId
    ) {
      boxes.push({ x: el.x, y: el.y, w: el.w, h: el.h });
    }
  }
  return boxes;
}

function expandFrameRightBottom(
  frame: B3CanvasFrameElement,
  extraChildren: ReadonlyArray<Box>,
): B3CanvasFrameElement {
  let maxX = frame.x + frame.w;
  let maxY = frame.y + frame.h;
  for (const child of extraChildren) {
    maxX = Math.max(maxX, child.x + child.w + FRAME_PAD_X);
    maxY = Math.max(maxY, child.y + child.h + FRAME_PAD_BOTTOM);
  }
  const w = Math.round(maxX - frame.x);
  const h = Math.round(maxY - frame.y);
  return w === frame.w && h === frame.h ? frame : { ...frame, w, h };
}

function frameIdOfElement(el: B3CanvasElement | undefined): string | null {
  if (el === undefined) return null;
  if (el.type === "frame") return el.id;
  if (el.type === "node" || el.type === "sticky" || el.type === "annotation") {
    return el.frameId ?? null;
  }
  return null;
}

export function layoutCanvas(
  doc: B3CanvasDocumentV1,
  scope: CanvasLayoutScope,
  algorithm: CanvasLayoutAlgorithm,
): LayoutCanvasResult {
  const orderMap = zOrderIndexMap(doc);
  const elements: Record<string, B3CanvasElement> = {};
  for (const [key, value] of Object.entries(doc.elements)) {
    elements[key] = value;
  }

  // Record sticky offsets relative to their attached targets and unattached frame child offsets before moving anything.
  const stickyOffsets: Array<StickyOffset> = [];
  const unattachedOffsets: Array<UnattachedChildOffset> = [];
  for (const el of Object.values(doc.elements)) {
    if (el.type === "sticky" && el.attachedToId && el.attachedToId !== el.frameId) {
      const target = doc.elements[el.attachedToId];
      if (target !== undefined && target.type !== "edge") {
        stickyOffsets.push({
          stickyId: el.id,
          targetId: target.id,
          dx: el.x - target.x,
          dy: el.y - target.y,
        });
      }
    } else if (
      (el.type === "sticky" &&
        (!el.attachedToId || el.attachedToId === el.frameId) &&
        el.frameId) ||
      (el.type === "annotation" && el.frameId)
    ) {
      const frame = doc.elements[el.frameId];
      if (frame !== undefined && frame.type === "frame") {
        unattachedOffsets.push({
          elementId: el.id,
          frameId: frame.id,
          dx: el.x - frame.x,
          dy: el.y - frame.y,
        });
      }
    }
  }

  const allEdges = sortByZOrder(
    Object.values(doc.elements).filter((el): el is B3CanvasEdgeElement => el.type === "edge"),
    orderMap,
  );
  const allFrames = sortByZOrder(
    Object.values(doc.elements).filter((el): el is B3CanvasFrameElement => el.type === "frame"),
    orderMap,
  );
  const allNodes = sortByZOrder(
    Object.values(doc.elements).filter((el): el is B3CanvasNodeElement => el.type === "node"),
    orderMap,
  );

  if (scope !== "all") {
    const frame = elements[scope.frameId];
    if (frame === undefined || frame.type !== "frame") {
      throw new Error(`Cannot lay out unknown frame '${scope.frameId}'.`);
    }
    const frameNodes = allNodes.filter((node) => node.frameId === scope.frameId);
    const originX = frame.x + FRAME_PAD_X;
    const originY = frame.y + FRAME_HEADER_TOP;
    const positions =
      algorithm === "dag_lr" || algorithm === "dag_tb"
        ? runDagreOnBoxes(
            frameNodes,
            allEdges,
            algorithm === "dag_lr" ? "LR" : "TB",
            originX,
            originY,
          )
        : runGridOnNodes(frameNodes, originX, originY, algorithm === "swimlane" ? 1 : undefined);

    for (const node of frameNodes) {
      const pos = positions.get(node.id);
      if (pos !== undefined) {
        elements[node.id] = { ...node, x: pos.x, y: pos.y };
      }
    }
    syncAttachedStickies(elements, stickyOffsets);

    const attachedBoxes = collectAttachedFrameChildren(elements, scope.frameId);
    if (attachedBoxes.length > 0) {
      const fitted = fitFrameBounds(frame, attachedBoxes);
      // Keep the scoped frame's top-left anchored unless children shifted above/left of it.
      const nextRight = Math.max(frame.x + frame.w, fitted.x + fitted.w);
      const nextBottom = Math.max(frame.y + frame.h, fitted.y + fitted.h);
      const nextX = Math.min(frame.x, fitted.x);
      const nextY = Math.min(frame.y, fitted.y);
      const updatedFrame: B3CanvasFrameElement = {
        ...frame,
        x: Math.round(nextX),
        y: Math.round(nextY),
        w: Math.round(nextRight - nextX),
        h: Math.round(nextBottom - nextY),
      };
      elements[scope.frameId] = updatedFrame;
      const movedUnattached = translateUnattachedChildren(
        elements,
        unattachedOffsets,
        scope.frameId,
      );
      elements[scope.frameId] = expandFrameRightBottom(updatedFrame, movedUnattached);
    }
  } else if (algorithm === "swimlane") {
    let laneX = ORIGIN_X;
    for (const frame of allFrames) {
      const frameNodes = allNodes.filter((node) => node.frameId === frame.id);
      const positions = runGridOnNodes(
        frameNodes,
        laneX + FRAME_PAD_X,
        ORIGIN_Y + FRAME_HEADER_TOP,
        1,
      );
      for (const node of frameNodes) {
        const pos = positions.get(node.id);
        if (pos !== undefined) {
          elements[node.id] = { ...node, x: pos.x, y: pos.y };
        }
      }
      syncAttachedStickies(elements, stickyOffsets);

      let placedFrame: B3CanvasFrameElement;
      if (frameNodes.length === 0) {
        placedFrame = { ...frame, x: Math.round(laneX), y: ORIGIN_Y };
      } else {
        const attachedBoxes = collectAttachedFrameChildren(elements, frame.id);
        placedFrame = fitFrameBounds(frame, attachedBoxes);
      }
      elements[frame.id] = placedFrame;
      const movedUnattached = translateUnattachedChildren(elements, unattachedOffsets, frame.id);
      placedFrame = expandFrameRightBottom(placedFrame, movedUnattached);
      elements[frame.id] = placedFrame;
      laneX = placedFrame.x + placedFrame.w + FRAME_GAP_X;
    }
    const unframedNodes = allNodes.filter((node) => !node.frameId);
    if (unframedNodes.length > 0) {
      const positions = runGridOnNodes(unframedNodes, laneX, ORIGIN_Y, 1);
      for (const node of unframedNodes) {
        const pos = positions.get(node.id);
        if (pos !== undefined) {
          elements[node.id] = { ...node, x: pos.x, y: pos.y };
        }
      }
    }
  } else if (algorithm === "grid") {
    if (allFrames.length === 0) {
      const positions = runGridOnNodes(allNodes, ORIGIN_X, ORIGIN_Y);
      for (const node of allNodes) {
        const pos = positions.get(node.id);
        if (pos !== undefined) {
          elements[node.id] = { ...node, x: pos.x, y: pos.y };
        }
      }
    } else {
      let frameX = ORIGIN_X;
      let maxFrameBottom = ORIGIN_Y;
      for (const frame of allFrames) {
        const frameNodes = allNodes.filter((node) => node.frameId === frame.id);
        const positions = runGridOnNodes(
          frameNodes,
          frameX + FRAME_PAD_X,
          ORIGIN_Y + FRAME_HEADER_TOP,
        );
        for (const node of frameNodes) {
          const pos = positions.get(node.id);
          if (pos !== undefined) {
            elements[node.id] = { ...node, x: pos.x, y: pos.y };
          }
        }
        syncAttachedStickies(elements, stickyOffsets);

        let placedFrame: B3CanvasFrameElement;
        if (frameNodes.length === 0) {
          placedFrame = { ...frame, x: Math.round(frameX), y: ORIGIN_Y };
        } else {
          const attachedBoxes = collectAttachedFrameChildren(elements, frame.id);
          placedFrame = fitFrameBounds(frame, attachedBoxes);
        }
        elements[frame.id] = placedFrame;
        const movedUnattached = translateUnattachedChildren(elements, unattachedOffsets, frame.id);
        placedFrame = expandFrameRightBottom(placedFrame, movedUnattached);
        elements[frame.id] = placedFrame;
        frameX = placedFrame.x + placedFrame.w + FRAME_GAP_X;
        maxFrameBottom = Math.max(maxFrameBottom, placedFrame.y + placedFrame.h);
      }
      const unframedNodes = allNodes.filter((node) => !node.frameId);
      if (unframedNodes.length > 0) {
        const positions = runGridOnNodes(unframedNodes, ORIGIN_X, maxFrameBottom + FRAME_GAP_Y);
        for (const node of unframedNodes) {
          const pos = positions.get(node.id);
          if (pos !== undefined) {
            elements[node.id] = { ...node, x: pos.x, y: pos.y };
          }
        }
      }
    }
  } else {
    const rankdir = algorithm === "dag_lr" ? "LR" : "TB";
    if (allFrames.length === 0) {
      const positions = runDagreOnBoxes(allNodes, allEdges, rankdir, ORIGIN_X, ORIGIN_Y);
      for (const node of allNodes) {
        const pos = positions.get(node.id);
        if (pos !== undefined) {
          elements[node.id] = { ...node, x: pos.x, y: pos.y };
        }
      }
    } else {
      // Level 1: lay out nodes inside each frame and measure each frame's fitted dimensions.
      const internalNodeLocalPositions = new Map<
        string,
        Map<string, { readonly x: number; readonly y: number }>
      >();
      const frameSizes = new Map<string, { readonly w: number; readonly h: number }>();

      for (const frame of allFrames) {
        const frameNodes = allNodes.filter((node) => node.frameId === frame.id);
        const frameNodeIds = new Set(frameNodes.map((n) => n.id));
        const internalEdges = allEdges.filter(
          (e) => frameNodeIds.has(e.fromId) && frameNodeIds.has(e.toId),
        );

        const localPositions = runDagreOnBoxes(
          frameNodes,
          internalEdges,
          rankdir,
          FRAME_PAD_X,
          FRAME_HEADER_TOP,
        );

        // Include attached stickies and unattached frame children when sizing the frame block.
        const boxes: Array<Box> = [];
        let minLocalX = Number.POSITIVE_INFINITY;
        let minLocalY = Number.POSITIVE_INFINITY;
        for (const node of frameNodes) {
          const pos = localPositions.get(node.id)!;
          boxes.push({ x: pos.x, y: pos.y, w: node.w, h: node.h });
          minLocalX = Math.min(minLocalX, pos.x);
          minLocalY = Math.min(minLocalY, pos.y);
          for (const offset of stickyOffsets) {
            if (offset.targetId === node.id) {
              const sticky = doc.elements[offset.stickyId];
              if (sticky !== undefined && sticky.type === "sticky" && sticky.frameId === frame.id) {
                const sx = Math.round(pos.x + offset.dx);
                const sy = Math.round(pos.y + offset.dy);
                boxes.push({ x: sx, y: sy, w: sticky.w, h: sticky.h });
                minLocalX = Math.min(minLocalX, sx);
                minLocalY = Math.min(minLocalY, sy);
              }
            }
          }
        }

        // Shift local node positions if an attached sticky extended left/above the frame padding.
        const adjustX = Number.isFinite(minLocalX) ? Math.max(0, FRAME_PAD_X - minLocalX) : 0;
        const adjustY = Number.isFinite(minLocalY) ? Math.max(0, FRAME_HEADER_TOP - minLocalY) : 0;
        const normalizedLocal = new Map<string, { readonly x: number; readonly y: number }>();
        for (const [nodeId, pos] of localPositions) {
          normalizedLocal.set(nodeId, { x: pos.x + adjustX, y: pos.y + adjustY });
        }
        internalNodeLocalPositions.set(frame.id, normalizedLocal);

        let maxRight = frameNodes.length === 0 ? frame.w : 240;
        let maxBottom = frameNodes.length === 0 ? frame.h : 180;
        for (const box of boxes) {
          maxRight = Math.max(maxRight, box.x + adjustX + box.w + FRAME_PAD_X);
          maxBottom = Math.max(maxBottom, box.y + adjustY + box.h + FRAME_PAD_BOTTOM);
        }
        for (const entry of unattachedOffsets) {
          if (entry.frameId !== frame.id) continue;
          const child = doc.elements[entry.elementId];
          if (child !== undefined && child.type !== "edge") {
            maxRight = Math.max(maxRight, entry.dx + child.w + FRAME_PAD_X);
            maxBottom = Math.max(maxBottom, entry.dy + child.h + FRAME_PAD_BOTTOM);
          }
        }

        frameSizes.set(frame.id, {
          w: Math.round(maxRight),
          h: Math.round(maxBottom),
        });
      }

      // Level 2: lay out frames and unframed nodes as macro blocks using inter-frame edges.
      const unframedNodes = allNodes.filter((node) => !node.frameId);
      const macroItems: Array<{ readonly id: string; readonly w: number; readonly h: number }> = [
        ...allFrames.map((frame) => {
          const size = frameSizes.get(frame.id)!;
          return { id: frame.id, w: size.w, h: size.h };
        }),
        ...unframedNodes.map((node) => ({ id: node.id, w: node.w, h: node.h })),
      ];
      const macroEdges: Array<{
        readonly id: string;
        readonly fromId: string;
        readonly toId: string;
      }> = [];
      const seenMacroEdgePairs = new Set<string>();
      for (const edge of allEdges) {
        const fromMacro = frameIdOfElement(doc.elements[edge.fromId]) ?? edge.fromId;
        const toMacro = frameIdOfElement(doc.elements[edge.toId]) ?? edge.toId;
        if (fromMacro === toMacro) continue;
        const pairKey = `${fromMacro}\0${toMacro}`;
        if (!seenMacroEdgePairs.has(pairKey)) {
          seenMacroEdgePairs.add(pairKey);
          macroEdges.push({ id: edge.id, fromId: fromMacro, toId: toMacro });
        }
      }

      const macroPositions = runDagreOnBoxes(
        macroItems,
        macroEdges,
        rankdir,
        ORIGIN_X,
        ORIGIN_Y,
        FRAME_GAP_Y,
        FRAME_GAP_X,
      );

      for (const frame of allFrames) {
        const macroPos = macroPositions.get(frame.id)!;
        const size = frameSizes.get(frame.id)!;
        const placedFrame: B3CanvasFrameElement = {
          ...frame,
          x: macroPos.x,
          y: macroPos.y,
          w: size.w,
          h: size.h,
        };
        elements[frame.id] = placedFrame;

        const localPositions = internalNodeLocalPositions.get(frame.id);
        if (localPositions !== undefined) {
          for (const [nodeId, localPos] of localPositions) {
            const node = elements[nodeId];
            if (node !== undefined && node.type === "node") {
              elements[nodeId] = {
                ...node,
                x: Math.round(placedFrame.x + localPos.x),
                y: Math.round(placedFrame.y + localPos.y),
              };
            }
          }
        }
        translateUnattachedChildren(elements, unattachedOffsets, frame.id);
      }

      for (const node of unframedNodes) {
        const macroPos = macroPositions.get(node.id);
        if (macroPos !== undefined) {
          elements[node.id] = { ...node, x: macroPos.x, y: macroPos.y };
        }
      }
    }
  }

  // Final pass keeps every attached sticky snapped to its moved target node or frame.
  syncAttachedStickies(elements, stickyOffsets);

  const movedIds: Array<string> = [];
  for (const [id, nextEl] of Object.entries(elements)) {
    const prevEl = doc.elements[id];
    if (prevEl === undefined) continue;
    if (prevEl.type !== "edge" && nextEl.type !== "edge") {
      if (
        prevEl.x !== nextEl.x ||
        prevEl.y !== nextEl.y ||
        prevEl.w !== nextEl.w ||
        prevEl.h !== nextEl.h
      ) {
        movedIds.push(id);
      }
    }
  }

  const movedSet = new Set(movedIds);
  // Drop stale edge waypoints whenever an endpoint moved.
  for (const edge of allEdges) {
    if (edge.waypoints !== undefined && (movedSet.has(edge.fromId) || movedSet.has(edge.toId))) {
      const { waypoints: _removed, ...rest } = edge;
      elements[edge.id] = rest;
    }
  }

  movedIds.sort();

  return {
    document: {
      schemaVersion: doc.schemaVersion,
      preset: doc.preset,
      styleDefaults: doc.styleDefaults,
      elements,
      zOrder: [...doc.zOrder],
    },
    movedIds,
  };
}
