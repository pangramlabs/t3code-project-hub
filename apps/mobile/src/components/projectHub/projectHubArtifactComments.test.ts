import { extractArtifactCommentAnchorSelector } from "@t3tools/contracts/artifactCommentAnchors";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import { projectMarkdownToAnchorText } from "@t3tools/shared/artifactCommentText";
import { describe, expect, it } from "vite-plus/test";

import {
  partitionAndSortMobileArtifactComments,
  resolveMobileArtifactCommentAnchor,
} from "./projectHubArtifactComments";

const PROJECT_ID = ProjectId.make("proj-mobile-comments");
const NOW = "2026-11-28T22:00:00.000Z";

function makeThread(overrides: {
  id: string;
  quote: string;
  startOffset: number;
  resolvedAt?: string | null;
  createdAt?: string;
}): ProjectArtifactCommentThread {
  return {
    anchor: {
      id: overrides.id,
      projectId: PROJECT_ID,
      artifactId: "art-1",
      artifactVersion: 1,
      rootPostId: `post-${overrides.id}`,
      quote: overrides.quote,
      prefixContext: "",
      suffixContext: "",
      startOffset: overrides.startOffset,
      endOffset: overrides.startOffset + overrides.quote.length,
      resolvedAt: overrides.resolvedAt ?? null,
      resolvedBy: overrides.resolvedAt ? "You" : null,
      createdAt: overrides.createdAt ?? NOW,
      updatedAt: overrides.createdAt ?? NOW,
    },
    rootPost: {
      id: `post-${overrides.id}`,
      projectId: PROJECT_ID,
      channelId: "chan-reviews",
      taskId: null,
      authorKind: "user",
      authorThreadId: null,
      authorLabel: "You",
      kind: "review",
      body: "Review note",
      artifactIds: ["art-1"],
      mentions: [],
      createdAt: overrides.createdAt ?? NOW,
    },
    replies: [],
  };
}

describe("projectHubArtifactComments (mobile)", () => {
  it("matches web rendered-text quotes against raw Markdown with bold/code formatting", () => {
    const markdown = "# Plan\n\nThe **worker pool** uses `SQLite WAL` for crash recovery.";
    const thread = makeThread({
      id: "a1",
      quote: "worker pool uses SQLite WAL",
      startOffset: 10,
    });
    const resolved = resolveMobileArtifactCommentAnchor(markdown, 1, thread.anchor);
    expect(resolved.status).toBe("anchored");
  });

  it("matches web rendered-text quotes containing decoded HTML entities on the original version", () => {
    const markdown =
      "# R&amp;D Plan\n\n1. The **R&amp;D** team checks a &lt; b &amp;&amp; c &gt; d, &quot;strict&quot;, it&#39;s &#x27;verified&#x27;.";
    const thread = makeThread({
      id: "a-html-entities",
      quote: `R&D team checks a < b && c > d, "strict", it's 'verified'`,
      startOffset: 14,
    });
    const resolved = resolveMobileArtifactCommentAnchor(markdown, 1, thread.anchor);
    expect(resolved.status).toBe("anchored");
  });

  it("anchors quotes with accented, currency, and astral characters rendered from named references", () => {
    const markdown =
      "# Menu\n\nThe **Caf&eacute;** charges 4 &euro; for cr&egrave;me br&ucirc;l&eacute;e &#x1F36E;.";
    // Exactly what the web DOM records for this Markdown.
    const rendered = "Menu\nThe Café charges 4 € for crème brûlée 🍮.";
    const quote = "Café charges 4 € for crème brûlée 🍮";
    const start = rendered.indexOf(quote);
    const thread = makeThread({ id: "a-unicode", quote, startOffset: start });
    const resolved = resolveMobileArtifactCommentAnchor(markdown, 1, {
      ...thread.anchor,
      prefixContext: rendered.slice(0, start),
      suffixContext: rendered.slice(start + quote.length),
    });
    expect(resolved).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: start,
      matchedText: quote,
    });
  });

  it("keeps a rendered-text tie detached instead of letting the raw-Markdown fallback pick a copy", () => {
    const v1Markdown =
      "Workers claim leases before mutating tasks. Expired **leases** return the task to ready.";
    const v1Rendered =
      "Workers claim leases before mutating tasks. Expired leases return the task to ready.";
    const quote = "Expired leases";
    const start = v1Rendered.indexOf(quote);
    const selector = extractArtifactCommentAnchorSelector(v1Rendered, start, start + quote.length);
    expect(selector).not.toBeNull();
    const thread = makeThread({ id: "tie", quote, startOffset: start });
    const tieThread = { ...thread, anchor: { ...thread.anchor, ...selector! } };

    // v2 renders two identical passages; only the appended copy matches raw Markdown verbatim.
    const v2Markdown = `${v1Markdown}\n\n${v1Rendered}`;
    const { visible } = partitionAndSortMobileArtifactComments([tieThread], v2Markdown, 2, false);
    expect(visible[0]?.resolvedAnchor).toMatchObject({
      status: "detached",
      detachedReason: "ambiguous",
    });
  });

  it("partitions open/resolved counts, hides resolved by default, and sorts anchored before detached", () => {
    const markdown = "First paragraph about caching.\n\nSecond paragraph about retries.";
    const threads = [
      makeThread({ id: "detached", quote: "deleted passage", startOffset: 0 }),
      makeThread({ id: "second", quote: "about retries", startOffset: 40 }),
      makeThread({ id: "first", quote: "about caching", startOffset: 16 }),
      makeThread({ id: "resolved", quote: "First paragraph", startOffset: 0, resolvedAt: NOW }),
    ];

    const openOnly = partitionAndSortMobileArtifactComments(threads, markdown, 1, false);
    expect(openOnly.openCount).toBe(3);
    expect(openOnly.resolvedCount).toBe(1);
    expect(openOnly.visible.map((e) => e.thread.anchor.id)).toEqual([
      "first",
      "second",
      "detached",
    ]);
    expect(openOnly.visible[2]?.resolvedAnchor.status).toBe("detached");

    const withResolved = partitionAndSortMobileArtifactComments(threads, markdown, 1, true);
    expect(withResolved.visible).toHaveLength(4);
    expect(withResolved.visible.map((e) => e.thread.anchor.id)).toEqual([
      "resolved",
      "first",
      "second",
      "detached",
    ]);
  });

  it("anchors literal pipes outside tables when a GFM table is in the same document, plus balanced-paren links and escaped syntax", () => {
    const markdown = [
      "| Key | Value |",
      "| --- | --- |",
      "| Escaped | `a \\| b` |",
      "",
      "Outside tables: Caf&eacute; | &euro; and [the spec](https://example.com/a_(b)) plus \\*literal\\*.",
      "",
      "- [x] Task with &#39;quotes&#x27;",
      "",
      "```ts",
      "const pipe = 'x | y';",
      "```",
    ].join("\n");
    const rendered = projectMarkdownToAnchorText(markdown);

    for (const quote of [
      "Escaped a | b",
      "Caf\u00e9 | \u20ac and the spec plus *literal*.",
      "Task with 'quotes'",
      "const pipe = 'x | y';",
    ]) {
      const start = rendered.indexOf(quote);
      expect(start).toBeGreaterThanOrEqual(0);
      const selector = extractArtifactCommentAnchorSelector(rendered, start, start + quote.length)!;
      const base = makeThread({ id: `parity-${start}`, quote, startOffset: start });
      const resolved = resolveMobileArtifactCommentAnchor(markdown, 1, {
        ...base.anchor,
        ...selector,
      });
      expect(resolved).toMatchObject({
        status: "anchored",
        matchKind: "exact_offset",
        startOffset: start,
        endOffset: start + quote.length,
        matchedText: quote,
      });
    }
  });

  it("anchors quotes after internal CRLF line endings in prose and fenced code via exact_offset", () => {
    const crlfMarkdown =
      "first\r\nsecond\r\n\r\n```ts\r\nconst a = 1;\r\nconst b = 2;\r\n```\r\n\r\nAfter CRLF quote.";
    const lfRendered = "first\nsecond\nconst a = 1;\nconst b = 2;\nAfter CRLF quote.";
    const quote = "After CRLF quote.";
    const start = lfRendered.indexOf(quote);
    const selector = extractArtifactCommentAnchorSelector(lfRendered, start, start + quote.length)!;
    const base = makeThread({ id: "crlf-exact", quote, startOffset: start });
    const resolved = resolveMobileArtifactCommentAnchor(crlfMarkdown, 1, {
      ...base.anchor,
      ...selector,
    });
    expect(resolved).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: start,
      endOffset: start + quote.length,
      matchedText: quote,
    });
  });

  it("handles document-level comments for non-Markdown artifacts without marking them detached", () => {
    const docThread: ProjectArtifactCommentThread = {
      ...makeThread({ id: "doc-1", quote: "", startOffset: 0 }),
      anchor: {
        ...makeThread({ id: "doc-1", quote: "", startOffset: 0 }).anchor,
        anchorKind: "document",
      },
    };
    const result = partitionAndSortMobileArtifactComments([docThread], null, 1, false);
    expect(result.openCount).toBe(1);
    expect(result.visible).toHaveLength(1);
    expect(result.visible[0]?.resolvedAnchor.status).toBe("anchored");
  });
});
