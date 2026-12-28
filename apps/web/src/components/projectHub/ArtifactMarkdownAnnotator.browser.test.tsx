import {
  extractArtifactCommentAnchorSelector,
  reanchorArtifactComment,
  type ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts/artifactCommentAnchors";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import { projectMarkdownToAnchorText } from "@t3tools/shared/artifactCommentText";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { render } from "../../../test/render";
import "../../index.css";
import {
  collectAnnotatableTextNodes,
  collectLegacyAnnotatableTextNodes,
  selectionRangeToAnchorSelector,
} from "./artifactCommentDom";
import { ArtifactMarkdownAnnotator } from "./ArtifactMarkdownAnnotator";

const ENV_ID = EnvironmentId.make("env-annotator");
const PROJECT_ID = ProjectId.make("proj-annotator");
const now = "2026-11-28T22:00:00.000Z";

const MARKDOWN = [
  "Read the [deployment guide](https://example.com/guide) before shipping.",
  "",
  "Rollbacks restore the previous release automatically.",
].join("\n");
const RENDERED = [
  "Read the deployment guide before shipping.",
  "Rollbacks restore the previous release automatically.",
].join("\n");

function makeThread(id: string, quote: string): ProjectArtifactCommentThread {
  const start = RENDERED.indexOf(quote);
  const selector = extractArtifactCommentAnchorSelector(RENDERED, start, start + quote.length)!;
  return {
    anchor: {
      id,
      projectId: PROJECT_ID,
      artifactId: "art-links",
      artifactVersion: 1,
      rootPostId: `post-${id}`,
      ...selector,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: now,
      updatedAt: now,
    },
    rootPost: {
      id: `post-${id}`,
      projectId: PROJECT_ID,
      channelId: "chan-reviews",
      taskId: null,
      authorKind: "user",
      authorThreadId: null,
      authorLabel: "You",
      kind: "review",
      body: "Comment",
      artifactIds: ["art-links"],
      mentions: [],
      createdAt: now,
    },
    replies: [],
  };
}

function overlayFor(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-artifact-comment-highlight="true"][data-artifact-comment-id="${id}"]`,
  );
}

it("keeps Markdown links clickable under a covering highlight while plain highlighted text still opens its comment", async () => {
  await page.viewport(1280, 800);
  const onSelectThread = vi.fn();
  const threads = [
    makeThread("link-comment", "Read the deployment guide before shipping."),
    makeThread("plain-comment", "Rollbacks restore the previous release"),
  ];

  await using screen = await render(
    <ArtifactMarkdownAnnotator
      artifactKey="art-links:1"
      artifactVersion={1}
      markdown={MARKDOWN}
      cwd={undefined}
      environmentId={ENV_ID}
      threads={threads}
      showResolved={false}
      activeThreadId={null}
      scrollTarget={null}
      pendingDraftAnchor={null}
      canComment
      onStartComment={() => {}}
      onSelectThread={onSelectThread}
      onAnchorsResolved={() => {}}
    />,
  );

  await expect.poll(() => overlayFor("link-comment")).not.toBeNull();
  await expect.poll(() => overlayFor("plain-comment")).not.toBeNull();

  const link = screen.container.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/guide"]',
  )!;
  expect(link).not.toBeNull();
  const linkRect = link.getBoundingClientRect();
  const linkCenter = {
    x: linkRect.left + linkRect.width / 2,
    y: linkRect.top + linkRect.height / 2,
  };
  const coveringOverlay = Array.from(
    document.querySelectorAll<HTMLElement>('[data-artifact-comment-id="link-comment"]'),
  ).find((el) => {
    const rect = el.getBoundingClientRect();
    return (
      rect.left <= linkCenter.x &&
      rect.right >= linkCenter.x &&
      rect.top <= linkCenter.y &&
      rect.bottom >= linkCenter.y
    );
  });
  expect(coveringOverlay).toBeDefined();

  // Hit-testing the covered link reaches the link, not the overlay.
  expect(link.contains(document.elementFromPoint(linkCenter.x, linkCenter.y))).toBe(true);

  const linkClicks: Array<EventTarget | null> = [];
  const recordLinkClick = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest("a") === link) {
      linkClicks.push(event.target);
      event.preventDefault();
    }
  };
  window.addEventListener("click", recordLinkClick);
  try {
    await userEvent.click(page.elementLocator(link));
  } finally {
    window.removeEventListener("click", recordLinkClick);
  }
  expect(linkClicks).toHaveLength(1);
  expect(onSelectThread).not.toHaveBeenCalled();

  // Clicking highlighted plain text (outside any link) still opens that comment.
  const plainRect = overlayFor("plain-comment")!.getBoundingClientRect();
  const plainPoint = {
    x: plainRect.left + plainRect.width / 2,
    y: plainRect.top + plainRect.height / 2,
  };
  const plainTarget = document.elementFromPoint(plainPoint.x, plainPoint.y);
  expect(plainTarget?.closest("[data-artifact-highlight-layer]")).toBeNull();
  plainTarget!.dispatchEvent(
    new MouseEvent("click", { bubbles: true, clientX: plainPoint.x, clientY: plainPoint.y }),
  );
  expect(onSelectThread).toHaveBeenCalledWith("plain-comment");

  // The covered link's comment stays reachable from its keyboard-focusable highlight.
  const linkOverlay = overlayFor("link-comment")!;
  expect(linkOverlay.getAttribute("role")).toBe("button");
  linkOverlay.focus();
  await userEvent.keyboard("{Enter}");
  expect(onSelectThread).toHaveBeenCalledWith("link-comment");

  // Assistive activation dispatches a coordinate-less click on the highlight itself.
  onSelectThread.mockClear();
  linkOverlay.click();
  expect(onSelectThread).toHaveBeenCalledExactlyOnceWith("link-comment");
});

it("re-measures highlight geometry on resize without re-anchoring the comments", async () => {
  await page.viewport(1280, 800);
  const onAnchorsResolved = vi.fn();
  const threads = [makeThread("plain-comment", "Rollbacks restore the previous release")];
  const annotator = (width: number, nextThreads = threads) => (
    <div style={{ width }}>
      <ArtifactMarkdownAnnotator
        artifactKey="art-links:1"
        artifactVersion={1}
        markdown={MARKDOWN}
        cwd={undefined}
        environmentId={ENV_ID}
        threads={nextThreads}
        showResolved={false}
        activeThreadId={null}
        scrollTarget={null}
        pendingDraftAnchor={null}
        canComment
        onStartComment={() => {}}
        onSelectThread={() => {}}
        onAnchorsResolved={onAnchorsResolved}
      />
    </div>
  );
  const highlightCount = () =>
    document.querySelectorAll('[data-artifact-comment-id="plain-comment"]').length;

  await using screen = await render(annotator(900));
  await expect.poll(highlightCount).toBe(1);
  const anchoredCalls = onAnchorsResolved.mock.calls.length;

  // A narrow column wraps the quote onto several lines.
  await screen.rerender(annotator(140));
  await expect.poll(highlightCount).toBeGreaterThan(1);
  expect(onAnchorsResolved).toHaveBeenCalledTimes(anchoredCalls);

  // New threads still re-anchor.
  await screen.rerender(annotator(140, [...threads]));
  await expect.poll(() => onAnchorsResolved.mock.calls.length).toBeGreaterThan(anchoredCalls);
});

it("matches shared projectMarkdownToAnchorText identically in rendered Chromium DOM across edge-case Markdown", async () => {
  await page.viewport(1280, 800);
  const edgeMarkdown = [
    "# R&amp;D Spec",
    "",
    "| Metric | Target |",
    "| --- | --- |",
    "| Pipe | `a \\| b` |",
    "| Budget | &lt; $50k |",
    "",
    "Outside tables, **Caf&eacute; | &euro;** keeps literal pipes, &#39;quotes&#x27;, and [the spec](https://example.com/a_(b)).",
    "",
    "See ![broken diagram](https://invalid.example.test/missing.png) and ~~draft~~ *notes*.",
    "",
    "> [!NOTE]",
    "> Alert body with `R&amp;D` inline code.",
    "",
    "- Parent item",
    "  - Nested child",
    "- [x] Completed task with &#x1F36E;",
    "",
    "Soft",
    "break and hard  ",
    "break.",
    "",
    "```ts",
    "const label = 'R&amp;D';",
    "const pipe = 'x | y';",
    "```",
  ].join("\n");

  const sharedProjected = projectMarkdownToAnchorText(edgeMarkdown);
  const quotes = [
    ["pipe-comment", "Caf\u00e9 | \u20ac keeps literal pipes, 'quotes', and the spec."],
    ["table-comment", "Pipe a | b"],
    ["alert-comment", "Alert body with R&amp;D inline code."],
    ["task-comment", "Completed task with \ud83c\udf6e"],
    ["code-comment", "const pipe = 'x | y';"],
  ] as const;

  const threads: Array<ProjectArtifactCommentThread> = quotes.map(([id, quote]) => {
    const start = sharedProjected.indexOf(quote);
    expect(start).toBeGreaterThanOrEqual(0);
    const selector = extractArtifactCommentAnchorSelector(
      sharedProjected,
      start,
      start + quote.length,
    )!;
    return {
      anchor: {
        id,
        projectId: PROJECT_ID,
        artifactId: "art-parity",
        artifactVersion: 1,
        rootPostId: `post-${id}`,
        ...selector,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: now,
        updatedAt: now,
      },
      rootPost: {
        id: `post-${id}`,
        projectId: PROJECT_ID,
        channelId: "chan-reviews",
        taskId: null,
        authorKind: "user",
        authorThreadId: null,
        authorLabel: "You",
        kind: "review",
        body: "Parity check",
        artifactIds: ["art-parity"],
        mentions: [],
        createdAt: now,
      },
      replies: [],
    };
  });

  let latestResolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor> = new Map();

  await using screen = await render(
    <ArtifactMarkdownAnnotator
      artifactKey="art-parity:1"
      artifactVersion={1}
      markdown={edgeMarkdown}
      cwd={undefined}
      environmentId={ENV_ID}
      threads={threads}
      showResolved={false}
      activeThreadId={null}
      scrollTarget={null}
      pendingDraftAnchor={null}
      canComment
      onStartComment={() => {}}
      onSelectThread={() => {}}
      onAnchorsResolved={(resolved) => {
        latestResolved = resolved;
      }}
    />,
  );

  // Wait for Shiki syntax highlighting and comment overlays to settle.
  await expect.poll(() => screen.container.querySelector(".chat-markdown-shiki")).not.toBeNull();
  for (const [id] of quotes) {
    await expect.poll(() => overlayFor(id)).not.toBeNull();
  }

  const contentEl = screen.container.querySelector<HTMLElement>(
    '[data-artifact-key="art-parity:1"]',
  )!;
  expect(contentEl).not.toBeNull();

  const { plainText, segments } = collectAnnotatableTextNodes(contentEl);
  expect(plainText).toBe(sharedProjected);

  for (const [id, quote] of quotes) {
    const resolved = latestResolved.get(id);
    const expectedStart = sharedProjected.indexOf(quote);
    expect(resolved).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: expectedStart,
      endOffset: expectedStart + quote.length,
      matchedText: quote,
    });
  }

  // Selecting text in the rendered Chromium DOM produces an anchor that resolves via exact_offset on mobile's projection.
  const taskSeg = segments.find((seg) => (seg.node.nodeValue ?? "").includes("Completed task"))!;
  expect(taskSeg).toBeDefined();
  const range = document.createRange();
  range.setStart(taskSeg.node, taskSeg.nodeStart);
  range.setEnd(taskSeg.node, taskSeg.nodeEnd);
  const domSelector = selectionRangeToAnchorSelector(contentEl, range);
  expect(domSelector).not.toBeNull();
  expect(
    reanchorArtifactComment(sharedProjected, domSelector!, { onRecordedVersion: true }),
  ).toMatchObject({
    status: "anchored",
    matchKind: "exact_offset",
    startOffset: domSelector!.startOffset,
    endOffset: domSelector!.endOffset,
    matchedText: "Completed task with \ud83c\udf6e",
  });

  // Selecting via element boundaries (e.g. triple-click across a paragraph) resolves identically.
  const noteParagraph = Array.from(contentEl.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").includes("Alert body"),
  )!;
  expect(noteParagraph).toBeDefined();
  const elementRange = document.createRange();
  elementRange.setStart(noteParagraph, 0);
  elementRange.setEnd(noteParagraph, noteParagraph.childNodes.length);
  const elementSelector = selectionRangeToAnchorSelector(contentEl, elementRange);
  expect(elementSelector).not.toBeNull();
  expect(elementSelector!.quote).toBe("Alert body with R&amp;D inline code.");
  expect(
    reanchorArtifactComment(sharedProjected, elementSelector!, { onRecordedVersion: true }),
  ).toMatchObject({
    status: "anchored",
    matchKind: "exact_offset",
    startOffset: elementSelector!.startOffset,
    endOffset: elementSelector!.endOffset,
    matchedText: "Alert body with R&amp;D inline code.",
  });
});

it("keeps a legacy comment on A<br>B anchored on the first paragraph instead of jumping to a later AB paragraph", async () => {
  await page.viewport(1280, 800);
  const markdown = "A<br>B\n\nAB";

  // Pre-shared-projection DOM projected `<p>A<br>B</p>\n<p>AB</p>` as `AB\nAB` (or `ABAB`).
  const legacySelector = {
    quote: "AB",
    prefixContext: "",
    suffixContext: "\nAB",
    startOffset: 0,
    endOffset: 2,
  };
  const legacyThread: ProjectArtifactCommentThread = {
    anchor: {
      id: "legacy-br",
      projectId: PROJECT_ID,
      artifactId: "art-legacy-br",
      artifactVersion: 1,
      rootPostId: "post-legacy-br",
      ...legacySelector,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: now,
      updatedAt: now,
    },
    rootPost: {
      id: "post-legacy-br",
      projectId: PROJECT_ID,
      channelId: "chan-reviews",
      taskId: null,
      authorKind: "user",
      authorThreadId: null,
      authorLabel: "You",
      kind: "review",
      body: "Legacy break comment",
      artifactIds: ["art-legacy-br"],
      mentions: [],
      createdAt: now,
    },
    replies: [],
  };

  let latestResolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor> = new Map();

  await using screen = await render(
    <ArtifactMarkdownAnnotator
      artifactKey="art-legacy-br:1"
      artifactVersion={1}
      markdown={markdown}
      cwd={undefined}
      environmentId={ENV_ID}
      threads={[legacyThread]}
      showResolved={false}
      activeThreadId={null}
      scrollTarget={null}
      pendingDraftAnchor={null}
      canComment
      onStartComment={() => {}}
      onSelectThread={() => {}}
      onAnchorsResolved={(resolved) => {
        latestResolved = resolved;
      }}
    />,
  );

  await expect.poll(() => overlayFor("legacy-br")).not.toBeNull();

  const contentEl = screen.container.querySelector<HTMLElement>(
    '[data-artifact-key="art-legacy-br:1"]',
  )!;
  const legacyPlain = collectLegacyAnnotatableTextNodes(contentEl).plainText;
  expect(legacyPlain.slice(0, 2)).toBe("AB");

  expect(latestResolved.get("legacy-br")).toMatchObject({
    status: "anchored",
    matchKind: "exact_offset",
    startOffset: 0,
    endOffset: 3,
    matchedText: "A\nB",
  });

  const paragraphs = Array.from(contentEl.querySelectorAll("p"));
  expect(paragraphs).toHaveLength(2);
  const firstRect = paragraphs[0]!.getBoundingClientRect();
  const secondRect = paragraphs[1]!.getBoundingClientRect();
  const overlays = Array.from(
    document.querySelectorAll<HTMLElement>('[data-artifact-comment-id="legacy-br"]'),
  );
  expect(overlays.length).toBeGreaterThanOrEqual(1);
  for (const overlay of overlays) {
    const rect = overlay.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(firstRect.top - 2);
    expect(rect.bottom).toBeLessThanOrEqual(firstRect.bottom + 2);
    expect(rect.bottom).toBeLessThan(secondRect.top);
  }
});

it("keeps math, <details> body selections, and mermaid blocks aligned with shared projection", async () => {
  await page.viewport(1280, 800);
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...previousSettings, mathRenderingEnabled: true });

  try {
    const markdown = [
      "before $x^2$ after",
      "",
      "<details><summary>Summary</summary>Body inside details.</details>",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "After details quote.",
    ].join("\n");
    const sharedProjected = projectMarkdownToAnchorText(markdown);
    expect(sharedProjected).toBe("before $x^2$ after\nBody inside details.\nAfter details quote.");

    const quotes = [
      ["math-comment", "before $x^2$ after"],
      ["details-body-comment", "Body inside details."],
      ["after-details", "After details quote."],
    ] as const;
    const threads: Array<ProjectArtifactCommentThread> = quotes.map(([id, quote]) => {
      const start = sharedProjected.indexOf(quote);
      const selector = extractArtifactCommentAnchorSelector(
        sharedProjected,
        start,
        start + quote.length,
      )!;
      return {
        anchor: {
          id,
          projectId: PROJECT_ID,
          artifactId: "art-math-details",
          artifactVersion: 1,
          rootPostId: `post-${id}`,
          ...selector,
          resolvedAt: null,
          resolvedBy: null,
          createdAt: now,
          updatedAt: now,
        },
        rootPost: {
          id: `post-${id}`,
          projectId: PROJECT_ID,
          channelId: "chan-reviews",
          taskId: null,
          authorKind: "user",
          authorThreadId: null,
          authorLabel: "You",
          kind: "review",
          body: "Parity check",
          artifactIds: ["art-math-details"],
          mentions: [],
          createdAt: now,
        },
        replies: [],
      };
    });

    let latestResolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor> = new Map();

    await using screen = await render(
      <ArtifactMarkdownAnnotator
        artifactKey="art-math-details:1"
        artifactVersion={1}
        markdown={markdown}
        cwd={undefined}
        environmentId={ENV_ID}
        threads={threads}
        showResolved={false}
        activeThreadId={null}
        scrollTarget={null}
        pendingDraftAnchor={null}
        canComment
        onStartComment={() => {}}
        onSelectThread={() => {}}
        onAnchorsResolved={(resolved) => {
          latestResolved = resolved;
        }}
      />,
    );

    await expect.poll(() => overlayFor("math-comment")).not.toBeNull();
    await expect.poll(() => overlayFor("after-details")).not.toBeNull();

    const contentEl = screen.container.querySelector<HTMLElement>(
      '[data-artifact-key="art-math-details:1"]',
    )!;
    expect(contentEl.querySelector("[data-markdown-math]")).toBeNull();
    expect(collectAnnotatableTextNodes(contentEl).plainText).toBe(sharedProjected);
    for (const [id, quote] of quotes) {
      const expectedStart = sharedProjected.indexOf(quote);
      expect(latestResolved.get(id)).toMatchObject({
        status: "anchored",
        matchKind: "exact_offset",
        startOffset: expectedStart,
        endOffset: expectedStart + quote.length,
        matchedText: quote,
      });
    }

    // Expand <details> and verify the body can be selected, highlighted, and keeps offsets invariant.
    const summaryButton = contentEl.querySelector<HTMLButtonElement>(
      "[data-markdown-details-summary]",
    )!;
    expect(summaryButton).not.toBeNull();
    await userEvent.click(page.elementLocator(summaryButton));
    await expect.poll(() => overlayFor("details-body-comment")).not.toBeNull();

    expect(collectAnnotatableTextNodes(contentEl).plainText).toBe(sharedProjected);
    const detailsContent = contentEl.querySelector<HTMLElement>("[data-markdown-details-content]")!;
    const bodyTextNode = Array.from(detailsContent.childNodes).find(
      (n): n is Text =>
        n.nodeType === Node.TEXT_NODE && (n.nodeValue ?? "").includes("Body inside"),
    )!;
    expect(bodyTextNode).toBeDefined();
    const detailsRange = document.createRange();
    detailsRange.setStart(bodyTextNode, 0);
    detailsRange.setEnd(bodyTextNode, bodyTextNode.nodeValue!.length);
    const detailsSelector = selectionRangeToAnchorSelector(contentEl, detailsRange);
    expect(detailsSelector).not.toBeNull();
    expect(detailsSelector!.quote).toBe("Body inside details.");
    expect(
      reanchorArtifactComment(sharedProjected, detailsSelector!, { onRecordedVersion: true }),
    ).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      matchedText: "Body inside details.",
    });

    // Toggle Mermaid diagram to "Show code" and verify offsets remain identical.
    const showCodeButton = contentEl.querySelector<HTMLButtonElement>(
      'button[aria-label="Show code"]',
    )!;
    expect(showCodeButton).not.toBeNull();
    await userEvent.click(page.elementLocator(showCodeButton));
    await expect
      .poll(() => contentEl.querySelector('button[aria-label="Show diagram"]'))
      .not.toBeNull();
    expect(collectAnnotatableTextNodes(contentEl).plainText).toBe(sharedProjected);
    for (const [id, quote] of quotes) {
      const expectedStart = sharedProjected.indexOf(quote);
      expect(latestResolved.get(id)).toMatchObject({
        status: "anchored",
        matchKind: "exact_offset",
        startOffset: expectedStart,
        endOffset: expectedStart + quote.length,
        matchedText: quote,
      });
    }
  } finally {
    __resetClientSettingsPersistenceForTests();
  }
});
