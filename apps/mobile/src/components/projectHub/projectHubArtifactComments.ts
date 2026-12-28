import {
  reanchorArtifactComment,
  type ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts/artifactCommentAnchors";
import type {
  ProjectArtifactCommentAnchor,
  ProjectArtifactCommentThread,
} from "@t3tools/contracts/projectHub";
import { projectMarkdownToAnchorText } from "@t3tools/shared/artifactCommentText";

function resolveMobileAnchorWithProjectedText(
  projectedText: string,
  markdown: string,
  artifactVersion: number,
  anchor: ProjectArtifactCommentAnchor,
): ResolvedArtifactCommentAnchor {
  const options = { onRecordedVersion: anchor.artifactVersion === artifactVersion };
  const projectedMatch = reanchorArtifactComment(projectedText, anchor, options);
  if (projectedMatch.status === "anchored" || projectedMatch.detachedReason === "ambiguous") {
    return projectedMatch;
  }
  // Raw Markdown offsets never line up with the recorded rendered-text offsets.
  return reanchorArtifactComment(markdown, anchor, { onRecordedVersion: false });
}

export function resolveMobileArtifactCommentAnchor(
  markdown: string,
  artifactVersion: number,
  anchor: ProjectArtifactCommentAnchor,
): ResolvedArtifactCommentAnchor {
  return resolveMobileAnchorWithProjectedText(
    projectMarkdownToAnchorText(markdown),
    markdown,
    artifactVersion,
    anchor,
  );
}

export interface MobileArtifactCommentEntry {
  readonly thread: ProjectArtifactCommentThread;
  readonly resolvedAnchor: ResolvedArtifactCommentAnchor;
  readonly isResolved: boolean;
}

const DOCUMENT_RESOLVED_ANCHOR: ResolvedArtifactCommentAnchor = {
  status: "anchored",
  matchKind: "exact_offset",
  startOffset: null,
  endOffset: null,
  matchedText: "",
  score: 1,
};

export function partitionAndSortMobileArtifactComments(
  threads: ReadonlyArray<ProjectArtifactCommentThread>,
  markdown: string | null,
  artifactVersion: number,
  showResolved: boolean,
): {
  readonly openCount: number;
  readonly resolvedCount: number;
  readonly visible: ReadonlyArray<MobileArtifactCommentEntry>;
} {
  let openCount = 0;
  let resolvedCount = 0;
  const entries: Array<MobileArtifactCommentEntry> = [];
  let projectedText: string | null = null;

  for (const thread of threads) {
    const isResolved = thread.anchor.resolvedAt !== null;
    if (isResolved) {
      resolvedCount += 1;
    } else {
      openCount += 1;
    }
    if (isResolved && !showResolved) {
      continue;
    }
    if (
      thread.anchor.anchorKind === "document" ||
      thread.anchor.anchorKind === "element" ||
      markdown === null
    ) {
      entries.push({
        thread,
        resolvedAnchor: DOCUMENT_RESOLVED_ANCHOR,
        isResolved,
      });
      continue;
    }
    projectedText ??= projectMarkdownToAnchorText(markdown);
    entries.push({
      thread,
      resolvedAnchor: resolveMobileAnchorWithProjectedText(
        projectedText,
        markdown,
        artifactVersion,
        thread.anchor,
      ),
      isResolved,
    });
  }

  entries.sort((a, b) => {
    const anchoredA =
      a.resolvedAnchor.status === "anchored" && a.resolvedAnchor.startOffset !== null;
    const anchoredB =
      b.resolvedAnchor.status === "anchored" && b.resolvedAnchor.startOffset !== null;
    if (anchoredA && anchoredB) {
      if (a.resolvedAnchor.startOffset! !== b.resolvedAnchor.startOffset!) {
        return a.resolvedAnchor.startOffset! - b.resolvedAnchor.startOffset!;
      }
    } else if (anchoredA !== anchoredB) {
      return anchoredA ? -1 : 1;
    }
    return a.thread.anchor.createdAt.localeCompare(b.thread.anchor.createdAt);
  });

  return {
    openCount,
    resolvedCount,
    visible: entries,
  };
}
