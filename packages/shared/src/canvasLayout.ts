import {
  Graph,
  layout as dagreLayout,
  type EdgeLabel,
  type GraphLabel,
  type NodeLabel,
} from "@dagrejs/dagre";
import type {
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

function runDagreOnNodes(
  nodes: ReadonlyArray<B3CanvasNodeElement>,
  edges: ReadonlyArray<B3CanvasEdgeElement>,
  rankdir: "LR" | "TB",
  originX: number,
  originY: number,
): Map<string, { readonly x: number; readonly y: number }> {
  const result = new Map<string, { readonly x: number; readonly y: number }>();
  if (nodes.length === 0) return result;

  const nodeIds = new Set(nodes.map((node) => node.id));
  const graph = new Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true });
  graph.setGraph({
    rankdir,
    nodesep: NODE_SEP,
    ranksep: RANK_SEP,
    marginx: 0,
    marginy: 0,
    acyclicer: "greedy",
  });
  graph.setDefaultEdgeLabel(() => ({}));

  for (const node of nodes) {
    graph.setNode(node.id, { width: node.w, height: node.h });
  }
  for (const edge of edges) {
    if (nodeIds.has(edge.fromId) && nodeIds.has(edge.toId) && edge.fromId !== edge.toId) {
      graph.setEdge(edge.fromId, edge.toId, {}, edge.id);
    }
  }

  dagreLayout(graph);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  const rawPositions = new Map<string, { readonly x: number; readonly y: number }>();

  for (const node of nodes) {
    const placed = graph.node(node.id);
    const x = (placed?.x ?? node.w / 2) - node.w / 2;
    const y = (placed?.y ?? node.h / 2) - node.h / 2;
    rawPositions.set(node.id, { x, y });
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
  children: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }>,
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

  // Record sticky offsets relative to their attached targets before moving anything.
  const stickyOffsets: Array<StickyOffset> = [];
  for (const el of Object.values(doc.elements)) {
    if (el.type === "sticky" && el.attachedToId) {
      const target = doc.elements[el.attachedToId];
      if (target !== undefined && target.type !== "edge") {
        stickyOffsets.push({
          stickyId: el.id,
          targetId: target.id,
          dx: el.x - target.x,
          dy: el.y - target.y,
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

  const affectedFrameIds = new Set<string>();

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
        ? runDagreOnNodes(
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
    affectedFrameIds.add(scope.frameId);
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
      if (frameNodes.length === 0) {
        elements[frame.id] = { ...frame, x: Math.round(laneX), y: ORIGIN_Y };
        laneX += frame.w + FRAME_GAP_X;
      } else {
        syncAttachedStickies(elements, stickyOffsets);
        const children = Object.values(elements).filter(
          (el): el is B3CanvasNodeElement | B3CanvasStickyElement =>
            (el.type === "node" || el.type === "sticky") && el.frameId === frame.id,
        );
        const fitted = fitFrameBounds(frame, children);
        elements[frame.id] = fitted;
        laneX = fitted.x + fitted.w + FRAME_GAP_X;
      }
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
        if (frameNodes.length === 0) {
          elements[frame.id] = { ...frame, x: Math.round(frameX), y: ORIGIN_Y };
          frameX += frame.w + FRAME_GAP_X;
          maxFrameBottom = Math.max(maxFrameBottom, ORIGIN_Y + frame.h);
        } else {
          syncAttachedStickies(elements, stickyOffsets);
          const children = Object.values(elements).filter(
            (el): el is B3CanvasNodeElement | B3CanvasStickyElement =>
              (el.type === "node" || el.type === "sticky") && el.frameId === frame.id,
          );
          const fitted = fitFrameBounds(frame, children);
          elements[frame.id] = fitted;
          frameX = fitted.x + fitted.w + FRAME_GAP_X;
          maxFrameBottom = Math.max(maxFrameBottom, fitted.y + fitted.h);
        }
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
    // dag_lr or dag_tb across the whole canvas
    const rankdir = algorithm === "dag_lr" ? "LR" : "TB";
    const positions = runDagreOnNodes(allNodes, allEdges, rankdir, ORIGIN_X, ORIGIN_Y);
    for (const node of allNodes) {
      const pos = positions.get(node.id);
      if (pos !== undefined) {
        elements[node.id] = { ...node, x: pos.x, y: pos.y };
      }
    }
    for (const frame of allFrames) {
      affectedFrameIds.add(frame.id);
    }
  }

  // First snap stickies attached to moved nodes so frame-fitting accounts for them too.
  syncAttachedStickies(elements, stickyOffsets);

  for (const frameId of affectedFrameIds) {
    const frame = elements[frameId];
    if (frame === undefined || frame.type !== "frame") continue;
    const children = Object.values(elements).filter(
      (el): el is B3CanvasNodeElement | B3CanvasStickyElement =>
        (el.type === "node" || el.type === "sticky") && el.frameId === frameId,
    );
    if (children.length > 0) {
      const fitted = fitFrameBounds(frame, children);
      if (scope !== "all") {
        // Keep the scoped frame's top-left anchored when laying out only one frame.
        const nextRight = Math.max(frame.x + frame.w, fitted.x + fitted.w);
        const nextBottom = Math.max(frame.y + frame.h, fitted.y + fitted.h);
        const nextX = Math.min(frame.x, fitted.x);
        const nextY = Math.min(frame.y, fitted.y);
        elements[frameId] = {
          ...frame,
          x: Math.round(nextX),
          y: Math.round(nextY),
          w: Math.round(nextRight - nextX),
          h: Math.round(nextBottom - nextY),
        };
      } else {
        elements[frameId] = fitted;
      }
    }
  }

  // Re-sync stickies attached directly to frames that moved/resized.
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
