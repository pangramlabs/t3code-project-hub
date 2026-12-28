import {
  type ArtifactCommentAnchorSelector,
  reanchorArtifactComment,
  type ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts/artifactCommentAnchors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import { T, useGT } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import { memo, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import ChatMarkdown from "../ChatMarkdown";
import { MarkdownAnnotationContext } from "../chat/markdownAnnotationContext";
import { Button } from "../ui/button";
import {
  areHighlightOverlayRectsEqual,
  type AnnotatableTextMap,
  type ArtifactHighlightInput,
  type AnnotatableTextSegment,
  type ArtifactHighlightOverlayRect,
  collectAnnotatableTextNodes,
  collectLegacyAnnotatableTextNodes,
  computeHighlightOverlayRects,
  findCommentHighlightAtPoint,
  highlightOverlayClassForKind,
  isDocumentInteractiveTarget,
  reanchorArtifactCommentInDom,
  type ResolvedHighlightInterval,
  resolveHighlightSegments,
  selectionRangeToAnchorSelector,
} from "./artifactCommentDom";

interface FloatingSelectionTrigger {
  readonly selector: ArtifactCommentAnchorSelector;
  readonly top: number;
  readonly left: number;
}

interface ResolvedAnnotatorAnchors {
  readonly resolvedMap: ReadonlyMap<string, ResolvedArtifactCommentAnchor>;
  readonly segments: ReadonlyArray<AnnotatableTextSegment>;
  readonly intervals: ReadonlyArray<ResolvedHighlightInterval>;
}

/** Walks the rendered text and re-anchors every thread; layout changes reuse the result. */
function resolveAnnotatorAnchors(
  contentEl: HTMLDivElement,
  params: {
    readonly key: string;
    readonly text: string;
    readonly artifactVersion: number;
    readonly commentThreads: ReadonlyArray<ProjectArtifactCommentThread>;
    readonly includeResolved: boolean;
    readonly focusedThreadId: string | null;
    readonly draftAnchor: ArtifactCommentAnchorSelector | null;
  },
): ResolvedAnnotatorAnchors | null {
  if (params.text.length === 0 && params.key.length === 0) return null;
  contentEl.dataset.artifactKey = params.key;

  const canonical = collectAnnotatableTextNodes(contentEl);
  const { plainText, segments } = canonical;

  let legacyProjection: AnnotatableTextMap | null = null;
  const getLegacyProjection = () =>
    (legacyProjection ??= collectLegacyAnnotatableTextNodes(contentEl));
  let canonicalSegmentsByNode: Map<Text, Array<AnnotatableTextSegment>> | null = null;
  const getCanonicalSegmentsByNode = () => {
    if (canonicalSegmentsByNode === null) {
      canonicalSegmentsByNode = new Map<Text, Array<AnnotatableTextSegment>>();
      for (const segment of segments) {
        const list = canonicalSegmentsByNode.get(segment.node);
        if (list !== undefined) {
          list.push(segment);
        } else {
          canonicalSegmentsByNode.set(segment.node, [segment]);
        }
      }
    }
    return canonicalSegmentsByNode;
  };

  const resolvedMap = new Map<string, ResolvedArtifactCommentAnchor>();
  const highlightInputs: Array<ArtifactHighlightInput> = [];

  for (const thread of params.commentThreads) {
    if (thread.anchor.anchorKind === "document" || thread.anchor.anchorKind === "element") {
      continue;
    }
    const resolved = reanchorArtifactCommentInDom(canonical, thread.anchor, {
      onRecordedVersion: thread.anchor.artifactVersion === params.artifactVersion,
      getLegacyProjection,
      getCanonicalSegmentsByNode,
    });
    resolvedMap.set(thread.anchor.id, resolved);

    const isResolved = thread.anchor.resolvedAt !== null;
    if (isResolved && !params.includeResolved) {
      continue;
    }
    if (
      resolved.status === "anchored" &&
      resolved.startOffset !== null &&
      resolved.endOffset !== null
    ) {
      highlightInputs.push({
        id: thread.anchor.id,
        startOffset: resolved.startOffset,
        endOffset: resolved.endOffset,
        kind:
          params.focusedThreadId === thread.anchor.id ? "active" : isResolved ? "resolved" : "open",
      });
    }
  }

  if (params.draftAnchor !== null) {
    const resolvedDraft = reanchorArtifactComment(plainText, params.draftAnchor, {
      onRecordedVersion: true,
    });
    if (
      resolvedDraft.status === "anchored" &&
      resolvedDraft.startOffset !== null &&
      resolvedDraft.endOffset !== null
    ) {
      highlightInputs.push({
        id: "__draft__",
        startOffset: resolvedDraft.startOffset,
        endOffset: resolvedDraft.endOffset,
        kind: "draft",
      });
    }
  }

  const intervals = resolveHighlightSegments(plainText.length, highlightInputs);
  return { resolvedMap, segments, intervals };
}

const MemoizedMarkdownBody = memo(function MemoizedMarkdownBody({
  text,
  cwd,
  environmentId,
}: {
  readonly text: string;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
}) {
  return (
    <MarkdownAnnotationContext value={true}>
      <ChatMarkdown text={text} cwd={cwd} environmentId={environmentId} renderMath={false} />
    </MarkdownAnnotationContext>
  );
});

export function ArtifactMarkdownAnnotator({
  artifactKey,
  artifactVersion,
  markdown,
  cwd,
  environmentId,
  threads,
  showResolved,
  activeThreadId,
  scrollTarget,
  pendingDraftAnchor,
  canComment,
  onStartComment,
  onSelectThread,
  onAnchorsResolved,
}: {
  readonly artifactKey: string;
  readonly artifactVersion: number;
  readonly markdown: string;
  readonly cwd: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly showResolved: boolean;
  readonly activeThreadId: string | null;
  readonly scrollTarget: { readonly threadId: string; readonly nonce: number } | null;
  readonly pendingDraftAnchor: ArtifactCommentAnchorSelector | null;
  readonly canComment: boolean;
  readonly onStartComment: (selector: ArtifactCommentAnchorSelector) => void;
  readonly onSelectThread: (anchorId: string) => void;
  readonly onAnchorsResolved: (
    resolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor>,
  ) => void;
}) {
  const gt = useGT();
  const reportAnchorsResolved = useEffectEvent(onAnchorsResolved);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const contentHostRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const overlayLayerRef = useRef<HTMLDivElement | null>(null);

  const [selectionTrigger, setSelectionTrigger] = useState<FloatingSelectionTrigger | null>(null);
  const [overlayRects, setOverlayRects] = useState<ReadonlyArray<ArtifactHighlightOverlayRect>>([]);

  const quoteByThreadId = new Map<string, string>();
  for (const thread of threads) {
    quoteByThreadId.set(thread.anchor.id, thread.anchor.quote);
  }

  // Resolved offsets live until the content or anchors change; layout only re-measures geometry.
  const anchorsRef = useRef<ResolvedAnnotatorAnchors | null>(null);

  const measureGeometry = useEffectEvent(() => {
    const contentEl = contentRef.current;
    const hostEl = contentHostRef.current;
    const anchors = anchorsRef.current;
    if (contentEl === null || hostEl === null || anchors === null) return;
    const nextRects = computeHighlightOverlayRects(
      contentEl,
      hostEl,
      anchors.intervals,
      anchors.segments,
    );
    setOverlayRects((prev) => (areHighlightOverlayRectsEqual(prev, nextRects) ? prev : nextRects));
  });

  const applyAnchors = useEffectEvent((anchors: ResolvedAnnotatorAnchors | null) => {
    if (anchors === null) return;
    anchorsRef.current = anchors;
    measureGeometry();
    reportAnchorsResolved(anchors.resolvedMap);
  });

  const reanchorHighlights = useEffectEvent(() => {
    const contentEl = contentRef.current;
    if (contentEl === null) return;
    applyAnchors(
      resolveAnnotatorAnchors(contentEl, {
        key: artifactKey,
        text: markdown,
        artifactVersion,
        commentThreads: threads,
        includeResolved: showResolved,
        focusedThreadId: activeThreadId,
        draftAnchor: pendingDraftAnchor,
      }),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measures read-only DOM Range client rects and re-anchored offsets from rendered Markdown without mutating React-owned DOM nodes.
  useLayoutEffect(() => {
    const contentEl = contentRef.current;
    if (contentEl === null) return;
    applyAnchors(
      resolveAnnotatorAnchors(contentEl, {
        key: artifactKey,
        text: markdown,
        artifactVersion,
        commentThreads: threads,
        includeResolved: showResolved,
        focusedThreadId: activeThreadId,
        draftAnchor: pendingDraftAnchor,
      }),
    );
  }, [
    artifactKey,
    artifactVersion,
    markdown,
    threads,
    showResolved,
    activeThreadId,
    pendingDraftAnchor,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recomputes non-mutating overlay rects when layout resizes, nested containers scroll, or async Markdown rendering updates content.
  useEffect(() => {
    const hostEl = contentHostRef.current;
    if (hostEl === null) return;

    let rafId: number | null = null;
    let contentChanged = false;
    const scheduleMeasure = (reanchor: boolean) => {
      if (reanchor) contentChanged = true;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const shouldReanchor = contentChanged;
        contentChanged = false;
        if (shouldReanchor) reanchorHighlights();
        else measureGeometry();
      });
    };
    const scheduleGeometry = () => scheduleMeasure(false);

    const disconnectResize = observeResize(hostEl, () => {
      measureGeometry();
    });

    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            const overlayEl = overlayLayerRef.current;
            const hasContentMutation = records.some(
              (record) => overlayEl === null || !overlayEl.contains(record.target),
            );
            if (hasContentMutation) {
              scheduleMeasure(true);
            }
          })
        : null;
    mutationObserver?.observe(hostEl, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    window.addEventListener("resize", scheduleGeometry);
    hostEl.addEventListener("scroll", scheduleGeometry, true);

    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) scheduleGeometry();
    });

    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      disconnectResize();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleGeometry);
      hostEl.removeEventListener("scroll", scheduleGeometry, true);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scrolls the matching overlay highlight rect into view when a margin thread card is clicked.
  useEffect(() => {
    if (scrollTarget === null) return;
    const overlayEl = overlayLayerRef.current;
    if (overlayEl === null) return;
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(scrollTarget.threadId)
        : scrollTarget.threadId.replace(/["\\]/g, "\\$&");
    const highlight = overlayEl.querySelector<HTMLElement>(
      `[data-artifact-comment-highlight="true"][data-artifact-comment-id="${escapedId}"]`,
    );
    highlight?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [scrollTarget]);

  const updateSelectionTrigger = () => {
    if (!canComment) {
      setSelectionTrigger(null);
      return;
    }
    const contentEl = contentRef.current;
    const wrapperEl = wrapperRef.current;
    if (contentEl === null || wrapperEl === null) {
      setSelectionTrigger(null);
      return;
    }
    const selection = window.getSelection();
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
      setSelectionTrigger(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const selector = selectionRangeToAnchorSelector(contentEl, range);
    if (selector === null) {
      setSelectionTrigger(null);
      return;
    }
    const rangeRect = range.getBoundingClientRect();
    const wrapperRect = wrapperEl.getBoundingClientRect();
    if (rangeRect.width === 0 && rangeRect.height === 0) {
      setSelectionTrigger(null);
      return;
    }
    const rawLeft = rangeRect.left - wrapperRect.left + rangeRect.width / 2;
    const clampedLeft = Math.max(56, Math.min(Math.max(56, wrapperRect.width - 56), rawLeft));
    const preferredTop = rangeRect.top - wrapperRect.top - 36;
    const top = preferredTop >= 4 ? preferredTop : rangeRect.bottom - wrapperRect.top + 6;
    setSelectionTrigger({
      selector,
      top,
      left: clampedLeft,
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listens to browser selectionchange events to hide or update the floating comment trigger cleanly.
  useEffect(() => {
    if (!canComment) return;
    const handleSelectionChange = () => {
      const contentEl = contentRef.current;
      const selection = window.getSelection();
      if (
        contentEl === null ||
        selection === null ||
        selection.isCollapsed ||
        selection.rangeCount === 0
      ) {
        setSelectionTrigger(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!contentEl.contains(range.startContainer) || !contentEl.contains(range.endContainer)) {
        setSelectionTrigger(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectionTrigger(null);
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [canComment]);

  const handleContentClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const hostEl = contentHostRef.current;
    const contentEl = contentRef.current;
    if (hostEl === null || contentEl === null || event.defaultPrevented) return;
    if (isDocumentInteractiveTarget(event.target, contentEl)) return;
    const selection = window.getSelection();
    if (selection !== null && !selection.isCollapsed) return;
    const hostRect = hostEl.getBoundingClientRect();
    const commentId = findCommentHighlightAtPoint(
      overlayRects,
      event.clientX - hostRect.left + hostEl.scrollLeft,
      event.clientY - hostRect.top + hostEl.scrollTop,
    );
    if (commentId !== null && commentId !== "__draft__") {
      onSelectThread(commentId);
    }
  };

  // Pointer clicks pass through the overlay to the host hit test; only keyboard and assistive
  // activation (synthetic `click()` without coordinates) target the highlight itself.
  const activateOverlay = (event: React.SyntheticEvent<HTMLSpanElement>, commentId: string) => {
    if (commentId === "__draft__") return;
    event.preventDefault();
    onSelectThread(commentId);
  };

  const handleOverlayKeyDown = (event: React.KeyboardEvent<HTMLSpanElement>, commentId: string) => {
    if (event.key === "Enter" || event.key === " ") activateOverlay(event, commentId);
  };

  const handleTriggerComment = () => {
    if (selectionTrigger === null) return;
    const selector = selectionTrigger.selector;
    setSelectionTrigger(null);
    window.getSelection()?.removeAllRanges();
    onStartComment(selector);
  };

  return (
    <div
      ref={wrapperRef}
      className="relative rounded-md border border-border bg-card p-4"
      onMouseUp={updateSelectionTrigger}
      onKeyUp={updateSelectionTrigger}
    >
      {selectionTrigger !== null && canComment ? (
        <div
          data-artifact-comment-ignore="true"
          className="absolute z-20 -translate-x-1/2 rounded-md border border-border bg-popover p-0.5 shadow-md"
          style={{
            top: `${Math.round(selectionTrigger.top)}px`,
            left: `${Math.round(selectionTrigger.left)}px`,
          }}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
        >
          <Button
            size="xs"
            variant="default"
            aria-label={gt`Add inline comment on selection`}
            onClick={handleTriggerComment}
          >
            <MessageSquarePlusIcon />
            <T>Comment</T>
          </Button>
        </div>
      ) : null}

      <div ref={contentHostRef} className="relative" onClick={handleContentClick}>
        <div key={artifactKey} ref={contentRef}>
          <MemoizedMarkdownBody text={markdown} cwd={cwd} environmentId={environmentId} />
        </div>

        <div
          ref={overlayLayerRef}
          data-artifact-comment-ignore="true"
          data-artifact-highlight-layer="true"
          className="pointer-events-none absolute inset-0 z-10"
        >
          {overlayRects.map((rect) => {
            const quote = quoteByThreadId.get(rect.primaryId);
            const ariaLabel =
              rect.isPrimaryInteractive && quote
                ? gt`View comment on: ${{ quote: quote.slice(0, 80) }}`
                : undefined;
            return (
              <span
                key={rect.key}
                data-artifact-comment-highlight="true"
                data-artifact-comment-id={rect.primaryId}
                data-artifact-comment-ids={rect.ids.join(",")}
                data-artifact-comment-kind={rect.primaryKind}
                role={rect.isPrimaryInteractive ? "button" : undefined}
                tabIndex={rect.isPrimaryInteractive ? 0 : undefined}
                aria-label={ariaLabel}
                aria-hidden={rect.isPrimaryInteractive ? undefined : true}
                className={`absolute ${highlightOverlayClassForKind(rect.primaryKind)}`}
                style={{
                  top: `${rect.top}px`,
                  left: `${rect.left}px`,
                  width: `${rect.width}px`,
                  height: `${rect.height}px`,
                }}
                onKeyDown={
                  rect.isPrimaryInteractive
                    ? (event) => handleOverlayKeyDown(event, rect.primaryId)
                    : undefined
                }
                onClick={
                  rect.isPrimaryInteractive
                    ? (event) => activateOverlay(event, rect.primaryId)
                    : undefined
                }
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
