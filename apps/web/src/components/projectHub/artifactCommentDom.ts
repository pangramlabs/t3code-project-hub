import {
  type ArtifactCommentAnchorSelector,
  extractArtifactCommentAnchorSelector,
  reanchorArtifactComment,
  type ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts/artifactCommentAnchors";
import {
  type AnchorTextTreeAdapter,
  isAnchorIgnoredTagName,
  projectTreeToAnchorText,
} from "@t3tools/shared/artifactCommentText";

export interface AnnotatableTextSegment {
  readonly node: Text;
  readonly nodeStart: number;
  readonly nodeEnd: number;
  readonly start: number;
  readonly end: number;
}

export interface AnnotatableTextMap {
  readonly plainText: string;
  readonly segments: ReadonlyArray<AnnotatableTextSegment>;
}

export type ArtifactHighlightKind = "active" | "draft" | "open" | "resolved";

export interface ArtifactHighlightInput {
  readonly id: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly kind: ArtifactHighlightKind;
}

export interface ResolvedHighlightInterval {
  readonly start: number;
  readonly end: number;
  readonly primaryId: string;
  readonly primaryKind: ArtifactHighlightKind;
  readonly ids: ReadonlyArray<string>;
}

export interface ArtifactHighlightOverlayRect {
  readonly key: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly primaryId: string;
  readonly primaryKind: ArtifactHighlightKind;
  readonly ids: ReadonlyArray<string>;
  readonly isPrimaryInteractive: boolean;
}

const HIGHLIGHT_KIND_PRIORITY: Record<ArtifactHighlightKind, number> = {
  active: 4,
  draft: 3,
  open: 2,
  resolved: 1,
};

function isMermaidPreDomElement(element: Element): boolean {
  if (element.tagName.toLowerCase() !== "pre") {
    return false;
  }
  const children = element.childNodes;
  if (!children || children.length !== 1) {
    return false;
  }
  const onlyChild = children[0];
  if (!onlyChild || onlyChild.nodeType !== 1) {
    return false;
  }
  const codeEl = onlyChild as Element;
  if (codeEl.tagName.toLowerCase() !== "code") {
    return false;
  }
  const className =
    typeof codeEl.getAttribute === "function" ? (codeEl.getAttribute("class") ?? "") : "";
  return /(?:^|\s)language-mermaid(?:\s|$)/.test(className);
}

function isIgnoredDomElement(element: Element): boolean {
  const getAttribute =
    typeof element.getAttribute === "function"
      ? (name: string) => element.getAttribute(name)
      : () => null;
  return (
    isAnchorIgnoredTagName(element.tagName) ||
    element.hasAttribute("data-artifact-comment-ignore") ||
    element.hasAttribute("data-thread-find-ignore") ||
    getAttribute("role") === "toolbar" ||
    getAttribute("data-language") === "mermaid" ||
    isMermaidPreDomElement(element)
  );
}

function isIgnoredElement(element: Element | null): boolean {
  let cursor: Element | null = element;
  while (cursor !== null) {
    if (isIgnoredDomElement(cursor)) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

const EMPTY_DOM_CHILDREN: ReadonlyArray<Node> = [];

const DOM_ANCHOR_TEXT_ADAPTER: AnchorTextTreeAdapter<Node> = {
  getText: (node) => (node.nodeType === 3 ? (node.nodeValue ?? "") : null),
  getTagName: (node) => (node.nodeType === 1 ? (node as Element).tagName : null),
  isIgnoredElement: (node) => node.nodeType === 1 && isIgnoredDomElement(node as Element),
  getChildren: (node) => (node.childNodes ? Array.from(node.childNodes) : EMPTY_DOM_CHILDREN),
};

export function collectAnnotatableTextNodes(root: HTMLElement): AnnotatableTextMap {
  const projected = projectTreeToAnchorText<Node>(root, DOM_ANCHOR_TEXT_ADAPTER);
  return {
    plainText: projected.plainText,
    segments: projected.segments as ReadonlyArray<AnnotatableTextSegment>,
  };
}

function isLegacyIgnoredDomElement(element: Element): boolean {
  const tag = element.tagName.toUpperCase();
  return (
    tag === "BUTTON" ||
    tag === "SCRIPT" ||
    tag === "STYLE" ||
    tag === "TEXTAREA" ||
    tag === "INPUT" ||
    element.hasAttribute("data-artifact-comment-ignore")
  );
}

/**
 * Mirrors the pre-shared-projection DOM text concatenation so existing anchors
 * recorded before the shared projection resolve on their original DOM nodes
 * instead of jumping to a later quote match.
 */
export function collectLegacyAnnotatableTextNodes(root: HTMLElement): AnnotatableTextMap {
  const segments: Array<AnnotatableTextSegment> = [];
  const chunks: Array<string> = [];
  let offset = 0;

  const visit = (node: Node, isRoot: boolean) => {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      if (value.length > 0) {
        const start = offset;
        const end = start + value.length;
        segments.push({
          node: node as Text,
          nodeStart: 0,
          nodeEnd: value.length,
          start,
          end,
        });
        chunks.push(value);
        offset = end;
      }
      return;
    }
    if (!isRoot && node.nodeType === 1 && isLegacyIgnoredDomElement(node as Element)) {
      return;
    }
    const children = node.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i]!, false);
    }
  };

  visit(root, true);
  return {
    plainText: chunks.join(""),
    segments,
  };
}

function countNonWhitespaceChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (!/\s/.test(text[i]!)) count += 1;
  }
  return count;
}

function buildCanonicalSegmentsByNode(
  segments: ReadonlyArray<AnnotatableTextSegment>,
): Map<Text, Array<AnnotatableTextSegment>> {
  const byNode = new Map<Text, Array<AnnotatableTextSegment>>();
  for (const segment of segments) {
    const list = byNode.get(segment.node);
    if (list !== undefined) {
      list.push(segment);
    } else {
      byNode.set(segment.node, [segment]);
    }
  }
  return byNode;
}

function mapLegacyRangeToCanonicalOffsets(
  legacySegments: ReadonlyArray<AnnotatableTextSegment>,
  canonicalSegmentsByNode: ReadonlyMap<Text, ReadonlyArray<AnnotatableTextSegment>>,
  legacyStart: number,
  legacyEnd: number,
): {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly partial: boolean;
  readonly coverageRatio: number;
} | null {
  let mappedStart = Number.POSITIVE_INFINITY;
  let mappedEnd = Number.NEGATIVE_INFINITY;
  let totalNonWs = 0;
  let coveredNonWs = 0;

  for (const lseg of legacySegments) {
    if (legacyStart >= lseg.end || legacyEnd <= lseg.start) continue;
    const nodeValue = lseg.node.nodeValue ?? "";
    const nodeSliceStart = lseg.nodeStart + Math.max(0, legacyStart - lseg.start);
    const nodeSliceEnd = lseg.nodeStart + Math.min(lseg.end - lseg.start, legacyEnd - lseg.start);
    if (nodeSliceEnd <= nodeSliceStart) continue;
    totalNonWs += countNonWhitespaceChars(nodeValue.slice(nodeSliceStart, nodeSliceEnd));

    const csegs = canonicalSegmentsByNode.get(lseg.node);
    if (csegs === undefined) continue;
    for (const cseg of csegs) {
      const overlapStart = Math.max(nodeSliceStart, cseg.nodeStart);
      const overlapEnd = Math.min(nodeSliceEnd, cseg.nodeEnd);
      if (overlapEnd <= overlapStart) continue;
      coveredNonWs += countNonWhitespaceChars(nodeValue.slice(overlapStart, overlapEnd));
      mappedStart = Math.min(mappedStart, cseg.start + (overlapStart - cseg.nodeStart));
      mappedEnd = Math.max(mappedEnd, cseg.start + (overlapEnd - cseg.nodeStart));
    }
  }

  if (!Number.isFinite(mappedStart) || !Number.isFinite(mappedEnd) || mappedEnd <= mappedStart) {
    return null;
  }
  const partial = totalNonWs > 0 && coveredNonWs < totalNonWs;
  const coverageRatio = totalNonWs > 0 ? coveredNonWs / totalNonWs : 1;
  return { startOffset: mappedStart, endOffset: mappedEnd, partial, coverageRatio };
}

function isExactAnchorMatch(resolved: ResolvedArtifactCommentAnchor): boolean {
  return (
    resolved.status === "anchored" &&
    ((resolved.matchKind === "exact_offset" && resolved.score === 1) ||
      resolved.matchKind === "exact_context")
  );
}

export function reanchorArtifactCommentInDom(
  canonical: AnnotatableTextMap,
  anchor: ArtifactCommentAnchorSelector,
  options: {
    readonly onRecordedVersion: boolean;
    readonly getLegacyProjection: () => AnnotatableTextMap;
    readonly getCanonicalSegmentsByNode?: () => ReadonlyMap<
      Text,
      ReadonlyArray<AnnotatableTextSegment>
    >;
  },
): ResolvedArtifactCommentAnchor {
  const canonicalResolved = reanchorArtifactComment(canonical.plainText, anchor, {
    onRecordedVersion: options.onRecordedVersion,
  });
  if (isExactAnchorMatch(canonicalResolved)) {
    return canonicalResolved;
  }
  // On edited versions, never let the legacy projection override a valid canonical match.
  if (!options.onRecordedVersion && canonicalResolved.status === "anchored") {
    return canonicalResolved;
  }

  const legacy = options.getLegacyProjection();
  if (legacy.plainText === canonical.plainText) {
    return canonicalResolved;
  }

  const legacyResolved = reanchorArtifactComment(legacy.plainText, anchor, {
    onRecordedVersion: options.onRecordedVersion,
  });
  const canRecoverDetached =
    canonicalResolved.status === "detached" &&
    canonicalResolved.detachedReason !== "ambiguous" &&
    legacyResolved.status === "anchored";
  const canOverrideOnRecordedVersion =
    options.onRecordedVersion && isExactAnchorMatch(legacyResolved);

  if (
    (canOverrideOnRecordedVersion || canRecoverDetached) &&
    legacyResolved.startOffset !== null &&
    legacyResolved.endOffset !== null
  ) {
    const segmentsByNode =
      options.getCanonicalSegmentsByNode?.() ?? buildCanonicalSegmentsByNode(canonical.segments);
    const mapped = mapLegacyRangeToCanonicalOffsets(
      legacy.segments,
      segmentsByNode,
      legacyResolved.startOffset,
      legacyResolved.endOffset,
    );
    if (mapped !== null) {
      if (mapped.partial && canonicalResolved.status === "anchored") {
        return canonicalResolved;
      }
      return {
        status: "anchored",
        matchKind: mapped.partial ? "normalized_quote" : legacyResolved.matchKind,
        startOffset: mapped.startOffset,
        endOffset: mapped.endOffset,
        matchedText: canonical.plainText.slice(mapped.startOffset, mapped.endOffset),
        score: mapped.partial
          ? Math.min(0.95, Math.max(0.5, mapped.coverageRatio))
          : legacyResolved.score,
      };
    }
  }

  return canonicalResolved;
}

function resolveBoundaryToOffset(
  segments: ReadonlyArray<AnnotatableTextSegment>,
  boundaryRange: Range,
): number {
  for (const entry of segments) {
    if (boundaryRange.comparePoint(entry.node, entry.nodeStart) >= 0) {
      return entry.start;
    }
  }
  const last = segments[segments.length - 1];
  return last !== undefined ? last.end : 0;
}

function resolveDomPointToOffset(
  root: HTMLElement,
  segments: ReadonlyArray<AnnotatableTextSegment>,
  container: Node,
  nodeOffset: number,
): number | null {
  if (!root.contains(container)) {
    return null;
  }
  if (container.nodeType === Node.TEXT_NODE) {
    const matchingSegments = segments.filter((entry) => entry.node === container);
    if (matchingSegments.length > 0) {
      for (const seg of matchingSegments) {
        if (nodeOffset < seg.nodeStart) {
          return seg.start;
        }
        if (nodeOffset <= seg.nodeEnd) {
          return seg.start + (nodeOffset - seg.nodeStart);
        }
      }
      return matchingSegments[matchingSegments.length - 1]!.end;
    }
    // Skipped structural whitespace text nodes still map to their collapsed document boundary.
    const boundaryRange = root.ownerDocument.createRange();
    const length = (container.nodeValue ?? "").length;
    boundaryRange.setStart(container, Math.max(0, Math.min(length, nodeOffset)));
    boundaryRange.collapse(true);
    return resolveBoundaryToOffset(segments, boundaryRange);
  }

  // Element node: map collapsed boundary (container, nodeOffset) to the first segment at or after it.
  const childCount = container.childNodes.length;
  const clampedOffset = Math.max(0, Math.min(childCount, nodeOffset));
  const referenceNode = clampedOffset < childCount ? container.childNodes[clampedOffset]! : null;
  const boundaryRange = root.ownerDocument.createRange();
  if (referenceNode !== null) {
    boundaryRange.setStartBefore(referenceNode);
  } else {
    boundaryRange.setStart(container, childCount);
  }
  boundaryRange.collapse(true);
  return resolveBoundaryToOffset(segments, boundaryRange);
}

export function selectionRangeToAnchorSelector(
  root: HTMLElement,
  range: Range,
): ArtifactCommentAnchorSelector | null {
  if (range.collapsed) {
    return null;
  }
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const startParent =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const endParent =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as Element)
      : range.endContainer.parentElement;
  if (isIgnoredElement(startParent) || isIgnoredElement(endParent)) {
    return null;
  }

  const { plainText, segments } = collectAnnotatableTextNodes(root);
  if (plainText.length === 0) {
    return null;
  }
  const rawStart = resolveDomPointToOffset(root, segments, range.startContainer, range.startOffset);
  const rawEnd = resolveDomPointToOffset(root, segments, range.endContainer, range.endOffset);
  if (rawStart === null || rawEnd === null || rawEnd <= rawStart) {
    return null;
  }

  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/.test(plainText[start]!)) {
    start += 1;
  }
  while (end > start && /\s/.test(plainText[end - 1]!)) {
    end -= 1;
  }
  if (end <= start) {
    return null;
  }
  return extractArtifactCommentAnchorSelector(plainText, start, end);
}

export function resolveHighlightSegments(
  textLength: number,
  highlights: ReadonlyArray<ArtifactHighlightInput>,
): ReadonlyArray<ResolvedHighlightInterval> {
  if (textLength <= 0 || highlights.length === 0) {
    return [];
  }

  const clamped = highlights
    .map((item) => ({
      ...item,
      startOffset: Math.max(0, Math.min(textLength, Math.trunc(item.startOffset))),
      endOffset: Math.max(0, Math.min(textLength, Math.trunc(item.endOffset))),
    }))
    .filter((item) => item.endOffset > item.startOffset);

  if (clamped.length === 0) {
    return [];
  }

  const boundarySet = new Set<number>();
  for (const item of clamped) {
    boundarySet.add(item.startOffset);
    boundarySet.add(item.endOffset);
  }
  const boundaries = Array.from(boundarySet).sort((a, b) => a - b);

  const intervals: Array<ResolvedHighlightInterval> = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i]!;
    const end = boundaries[i + 1]!;
    if (end <= start) continue;

    const covering = clamped.filter((item) => item.startOffset <= start && item.endOffset >= end);
    if (covering.length === 0) continue;

    covering.sort((a, b) => {
      const priorityDiff = HIGHLIGHT_KIND_PRIORITY[b.kind] - HIGHLIGHT_KIND_PRIORITY[a.kind];
      if (priorityDiff !== 0) return priorityDiff;
      if (a.startOffset !== b.startOffset) return a.startOffset - b.startOffset;
      return a.id.localeCompare(b.id);
    });

    const primary = covering[0]!;
    const ids = Array.from(new Set(covering.map((item) => item.id)));
    const prev = intervals[intervals.length - 1];
    if (
      prev !== undefined &&
      prev.end === start &&
      prev.primaryId === primary.id &&
      prev.primaryKind === primary.kind &&
      prev.ids.length === ids.length &&
      prev.ids.every((id, idx) => id === ids[idx])
    ) {
      intervals[intervals.length - 1] = {
        ...prev,
        end,
      };
    } else {
      intervals.push({
        start,
        end,
        primaryId: primary.id,
        primaryKind: primary.kind,
        ids,
      });
    }
  }
  return intervals;
}

// Overlays are purely visual so links and controls in the rendered document stay clickable;
// clicks on highlighted plain text are hit-tested with `findCommentHighlightAtPoint`.
export function highlightOverlayClassForKind(kind: ArtifactHighlightKind): string {
  switch (kind) {
    case "active":
      return "pointer-events-none rounded-[2px] bg-warning/35 ring-1 ring-warning/60 focus-visible:outline-2 focus-visible:outline-ring";
    case "draft":
      return "pointer-events-none rounded-[2px] bg-primary/20 ring-1 ring-primary/35";
    case "resolved":
      return "pointer-events-none rounded-[2px] bg-muted/65 focus-visible:outline-2 focus-visible:outline-ring";
    case "open":
      return "pointer-events-none rounded-[2px] bg-warning/20 focus-visible:outline-2 focus-visible:outline-ring";
  }
}

const DOCUMENT_INTERACTIVE_SELECTOR =
  "a[href], button, input, select, textarea, summary, label, [role='button'], [role='link'], [contenteditable='true']";

export function isDocumentInteractiveTarget(target: EventTarget | null, root: Element): boolean {
  if (!(target instanceof Element)) return false;
  const interactive = target.closest(DOCUMENT_INTERACTIVE_SELECTOR);
  return interactive !== null && root.contains(interactive);
}

/** Returns the comment id whose highlight covers a point in overlay-container coordinates. */
export function findCommentHighlightAtPoint(
  rects: ReadonlyArray<ArtifactHighlightOverlayRect>,
  x: number,
  y: number,
): string | null {
  for (const rect of rects) {
    if (rect.primaryKind === "draft") continue;
    if (
      x >= rect.left &&
      x <= rect.left + rect.width &&
      y >= rect.top &&
      y <= rect.top + rect.height
    ) {
      return rect.primaryId;
    }
  }
  return null;
}

interface RawOverlayBox {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

function roundHalfPx(value: number): number {
  return Math.round(value * 2) / 2;
}

function mergeSameLineBoxes(boxes: ReadonlyArray<RawOverlayBox>): ReadonlyArray<RawOverlayBox> {
  if (boxes.length <= 1) return boxes;
  const sorted = [...boxes].sort((a, b) => {
    if (Math.abs(a.top - b.top) >= 2) return a.top - b.top;
    return a.left - b.left;
  });
  const merged: Array<RawOverlayBox> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    const prevHeight = prev.bottom - prev.top;
    const currHeight = curr.bottom - curr.top;
    const sameLine =
      Math.abs(curr.top - prev.top) < 2 &&
      Math.abs(currHeight - prevHeight) < 3 &&
      curr.left <= prev.right + 2;
    if (sameLine) {
      merged[merged.length - 1] = {
        top: Math.min(prev.top, curr.top),
        left: Math.min(prev.left, curr.left),
        right: Math.max(prev.right, curr.right),
        bottom: Math.max(prev.bottom, curr.bottom),
      };
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/**
 * Computes positioned overlay rectangles relative to `overlayContainer` using
 * read-only `Range.getClientRects()` calls so React-owned text nodes inside
 * `contentRoot` are never mutated or replaced.
 */
export function computeHighlightOverlayRects(
  contentRoot: HTMLElement,
  overlayContainer: HTMLElement,
  intervals: ReadonlyArray<ResolvedHighlightInterval>,
  segments?: ReadonlyArray<AnnotatableTextSegment>,
): ReadonlyArray<ArtifactHighlightOverlayRect> {
  if (intervals.length === 0) {
    return [];
  }

  segments ??= collectAnnotatableTextNodes(contentRoot).segments;
  if (segments.length === 0) {
    return [];
  }

  const containerRect = overlayContainer.getBoundingClientRect();
  const offsetTop = overlayContainer.scrollTop - containerRect.top;
  const offsetLeft = overlayContainer.scrollLeft - containerRect.left;
  const doc = contentRoot.ownerDocument;

  const firstInteractiveMarked = new Set<string>();
  const overlayRects: Array<ArtifactHighlightOverlayRect> = [];

  for (const interval of intervals) {
    const rawBoxes: Array<RawOverlayBox> = [];

    for (const segment of segments) {
      if (interval.start >= segment.end || interval.end <= segment.start) {
        continue;
      }
      const segmentLength = segment.end - segment.start;
      const sliceStart = Math.max(0, interval.start - segment.start);
      const sliceEnd = Math.min(segmentLength, interval.end - segment.start);
      if (sliceEnd <= sliceStart) continue;

      const range = doc.createRange();
      range.setStart(segment.node, segment.nodeStart + sliceStart);
      range.setEnd(segment.node, segment.nodeStart + sliceEnd);

      const clientRects = range.getClientRects();
      for (let i = 0; i < clientRects.length; i += 1) {
        const rect = clientRects[i];
        if (rect === undefined || rect.width <= 0.25 || rect.height <= 0.25) continue;
        rawBoxes.push({
          top: rect.top + offsetTop,
          left: rect.left + offsetLeft,
          right: rect.right + offsetLeft,
          bottom: rect.bottom + offsetTop,
        });
      }
    }

    const mergedBoxes = mergeSameLineBoxes(rawBoxes);
    for (let idx = 0; idx < mergedBoxes.length; idx += 1) {
      const box = mergedBoxes[idx]!;
      const top = roundHalfPx(box.top);
      const left = roundHalfPx(box.left);
      const width = Math.max(1, roundHalfPx(box.right - box.left));
      const height = Math.max(1, roundHalfPx(box.bottom - box.top));
      const isPrimaryInteractive =
        interval.primaryKind !== "draft" && !firstInteractiveMarked.has(interval.primaryId);
      if (isPrimaryInteractive) {
        firstInteractiveMarked.add(interval.primaryId);
      }

      overlayRects.push({
        key: `${interval.primaryId}:${interval.start}:${interval.end}:${idx}`,
        top,
        left,
        width,
        height,
        primaryId: interval.primaryId,
        primaryKind: interval.primaryKind,
        ids: interval.ids,
        isPrimaryInteractive,
      });
    }
  }

  return overlayRects;
}

export function areHighlightOverlayRectsEqual(
  prev: ReadonlyArray<ArtifactHighlightOverlayRect>,
  next: ReadonlyArray<ArtifactHighlightOverlayRect>,
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.key !== b.key ||
      a.top !== b.top ||
      a.left !== b.left ||
      a.width !== b.width ||
      a.height !== b.height ||
      a.primaryId !== b.primaryId ||
      a.primaryKind !== b.primaryKind ||
      a.isPrimaryInteractive !== b.isPrimaryInteractive ||
      a.ids.length !== b.ids.length ||
      a.ids.some((id, idx) => id !== b.ids[idx])
    ) {
      return false;
    }
  }
  return true;
}
