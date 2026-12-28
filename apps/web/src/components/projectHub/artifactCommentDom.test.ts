import {
  extractArtifactCommentAnchorSelector,
  reanchorArtifactComment,
} from "@t3tools/contracts/artifactCommentAnchors";
import {
  projectHastToAnchorText,
  projectMarkdownToAnchorText,
} from "@t3tools/shared/artifactCommentText";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast, type WordsHastOptions } from "../../markdown/wordsHast";
import {
  areHighlightOverlayRectsEqual,
  collectAnnotatableTextNodes,
  collectLegacyAnnotatableTextNodes,
  computeHighlightOverlayRects,
  reanchorArtifactCommentInDom,
  resolveHighlightSegments,
} from "./artifactCommentDom";

const ARTIFACT_WORDS_OPTIONS: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  extensions: {},
};

describe("artifactCommentDom.resolveHighlightSegments", () => {
  it("returns empty array for empty input or zero text length", () => {
    expect(resolveHighlightSegments(0, [])).toEqual([]);
    expect(
      resolveHighlightSegments(0, [{ id: "a", startOffset: 0, endOffset: 5, kind: "open" }]),
    ).toEqual([]);
    expect(resolveHighlightSegments(20, [])).toEqual([]);
  });

  it("splits overlapping ranges deterministically by priority (active > draft > open > resolved)", () => {
    const intervals = resolveHighlightSegments(30, [
      { id: "resolved-1", startOffset: 0, endOffset: 20, kind: "resolved" },
      { id: "open-1", startOffset: 5, endOffset: 15, kind: "open" },
      { id: "active-1", startOffset: 8, endOffset: 12, kind: "active" },
    ]);

    expect(intervals).toEqual([
      {
        start: 0,
        end: 5,
        primaryId: "resolved-1",
        primaryKind: "resolved",
        ids: ["resolved-1"],
      },
      {
        start: 5,
        end: 8,
        primaryId: "open-1",
        primaryKind: "open",
        ids: ["open-1", "resolved-1"],
      },
      {
        start: 8,
        end: 12,
        primaryId: "active-1",
        primaryKind: "active",
        ids: ["active-1", "open-1", "resolved-1"],
      },
      {
        start: 12,
        end: 15,
        primaryId: "open-1",
        primaryKind: "open",
        ids: ["open-1", "resolved-1"],
      },
      {
        start: 15,
        end: 20,
        primaryId: "resolved-1",
        primaryKind: "resolved",
        ids: ["resolved-1"],
      },
    ]);
  });

  it("clamps out-of-bounds offsets and ignores invalid ranges", () => {
    const intervals = resolveHighlightSegments(10, [
      { id: "bad", startOffset: 6, endOffset: 4, kind: "open" },
      { id: "clamped", startOffset: -5, endOffset: 99, kind: "draft" },
    ]);

    expect(intervals).toEqual([
      {
        start: 0,
        end: 10,
        primaryId: "clamped",
        primaryKind: "draft",
        ids: ["clamped"],
      },
    ]);
  });
});

describe("artifactCommentDom.computeHighlightOverlayRects", () => {
  it("computes container-relative overlay rects via read-only Ranges without mutating text nodes", () => {
    const paragraph = {
      nodeType: 1,
      tagName: "P",
      hasAttribute: () => false,
      getAttribute: () => null,
      parentElement: null,
      childNodes: [] as Array<Node>,
    };
    const textNode = {
      nodeType: 3,
      nodeValue: "Hello SQLite WAL world",
      parentElement: paragraph,
      childNodes: [],
    } as unknown as Text;
    paragraph.childNodes.push(textNode);

    const fakeRangeCalls: Array<{
      readonly startNode: Node;
      readonly startOffset: number;
      readonly endNode: Node;
      readonly endOffset: number;
    }> = [];
    const fakeDocument = {
      createRange: () => {
        let startNode: Node = textNode;
        let startOffset = 0;
        let endNode: Node = textNode;
        let endOffset = 0;
        return {
          setStart: (node: Node, offset: number) => {
            startNode = node;
            startOffset = offset;
          },
          setEnd: (node: Node, offset: number) => {
            endNode = node;
            endOffset = offset;
            fakeRangeCalls.push({ startNode, startOffset, endNode, endOffset });
          },
          getClientRects: () => [
            {
              top: 120,
              left: 60,
              right: 160,
              bottom: 138,
              width: 100,
              height: 18,
            },
          ],
        };
      },
    };
    const contentRoot = {
      nodeType: 1,
      tagName: "DIV",
      hasAttribute: () => false,
      getAttribute: () => null,
      childNodes: [paragraph],
      ownerDocument: fakeDocument,
    } as unknown as HTMLElement;
    const overlayContainer = {
      scrollTop: 10,
      scrollLeft: 5,
      getBoundingClientRect: () => ({
        top: 100,
        left: 40,
        right: 540,
        bottom: 400,
        width: 500,
        height: 300,
      }),
    } as unknown as HTMLElement;

    const intervals = resolveHighlightSegments(22, [
      { id: "c1", startOffset: 6, endOffset: 16, kind: "open" },
    ]);
    const rects = computeHighlightOverlayRects(contentRoot, overlayContainer, intervals);

    expect(fakeRangeCalls).toEqual([
      {
        startNode: textNode,
        startOffset: 6,
        endNode: textNode,
        endOffset: 16,
      },
    ]);
    expect(rects).toEqual([
      {
        key: "c1:6:16:0",
        top: 30,
        left: 25,
        width: 100,
        height: 18,
        primaryId: "c1",
        primaryKind: "open",
        ids: ["c1"],
        isPrimaryInteractive: true,
      },
    ]);
    expect(areHighlightOverlayRectsEqual(rects, [...rects])).toBe(true);
    expect(textNode.nodeValue).toBe("Hello SQLite WAL world");
  });

  it("ignores thread-find-ignore, artifact-comment-ignore, and svg subtrees while preserving block/table separators", () => {
    const el = (
      tagName: string,
      children: Array<Node>,
      attrs: Record<string, string> = {},
    ): Element =>
      ({
        nodeType: 1,
        tagName,
        hasAttribute: (name: string) => name in attrs,
        getAttribute: (name: string) => attrs[name] ?? null,
        childNodes: children,
      }) as unknown as Element;
    const text = (nodeValue: string): Text =>
      ({
        nodeType: 3,
        nodeValue,
        childNodes: [],
      }) as unknown as Text;

    const root = el("DIV", [
      el("DIV", [text("ts")], { "data-thread-find-ignore": "" }),
      el("PRE", [el("CODE", [text("const x = 1;\n")])]),
      el("DIV", [text("overlay")], { "data-artifact-comment-ignore": "true" }),
      el("P", [text("Before "), el("svg", [text("icon")]), text("after.")]),
      el("TABLE", [el("TBODY", [el("TR", [el("TD", [text("A")]), el("TD", [text("B")])])])]),
    ]) as unknown as HTMLElement;

    const collected = collectAnnotatableTextNodes(root);
    expect(collected.plainText).toBe("const x = 1;\nBefore after.\nA B");
    for (const seg of collected.segments) {
      expect(collected.plainText.slice(seg.start, seg.end)).toBe(
        (seg.node.nodeValue ?? "").slice(seg.nodeStart, seg.nodeEnd),
      );
    }
  });

  it("keeps legacy exact-offset comments on A<br>B instead of silently jumping to a later AB paragraph", () => {
    const el = (
      tagName: string,
      children: Array<Node>,
      attrs: Record<string, string> = {},
    ): Element =>
      ({
        nodeType: 1,
        tagName,
        hasAttribute: (name: string) => name in attrs,
        getAttribute: (name: string) => attrs[name] ?? null,
        childNodes: children,
      }) as unknown as Element;
    const text = (nodeValue: string): Text =>
      ({
        nodeType: 3,
        nodeValue,
        childNodes: [],
      }) as unknown as Text;

    const textA = text("A");
    const textB = text("B");
    const textBetween = text("\n");
    const textAB = text("AB");
    const root = el("DIV", [
      el("P", [textA, el("BR", []), textB]),
      textBetween,
      el("P", [textAB]),
    ]) as unknown as HTMLElement;

    const canonical = collectAnnotatableTextNodes(root);
    const legacy = collectLegacyAnnotatableTextNodes(root);
    expect(canonical.plainText).toBe("A\nB\nAB");
    expect(legacy.plainText).toBe("AB\nAB");

    // Pre-shared-projection comment recorded on A<br>B stored quote "AB" at offset 0..2.
    const legacySelector = extractArtifactCommentAnchorSelector(legacy.plainText, 0, 2)!;
    expect(legacySelector.quote).toBe("AB");

    // Naive canonical reanchoring would jump to the later AB paragraph via unique_quote.
    expect(
      reanchorArtifactComment(canonical.plainText, legacySelector, { onRecordedVersion: true }),
    ).toMatchObject({
      status: "anchored",
      matchKind: "unique_quote",
      startOffset: 4,
      endOffset: 6,
      matchedText: "AB",
    });

    // DOM reanchoring checks the legacy projection first and maps back to A<br>B's canonical span.
    const resolved = reanchorArtifactCommentInDom(canonical, legacySelector, {
      onRecordedVersion: true,
      getLegacyProjection: () => legacy,
    });
    expect(resolved).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: 0,
      endOffset: 3,
      matchedText: "A\nB",
      score: 1,
    });

    // Even without context on the recorded version, exact legacy offset stays on A<br>B.
    const contextlessResolved = reanchorArtifactCommentInDom(
      canonical,
      { ...legacySelector, prefixContext: "", suffixContext: "" },
      {
        onRecordedVersion: true,
        getLegacyProjection: () => legacy,
      },
    );
    expect(contextlessResolved).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: 0,
      endOffset: 3,
      matchedText: "A\nB",
    });

    // Across an unrelated edit above when no duplicate AB exists (onRecordedVersion: false),
    // legacy context recovers A<br>B from a detached canonical result.
    const editedRoot = el("DIV", [
      el("P", [text("Intro")]),
      text("\n"),
      el("P", [textA, el("BR", []), textB]),
    ]) as unknown as HTMLElement;
    const editedCanonical = collectAnnotatableTextNodes(editedRoot);
    const editedLegacy = collectLegacyAnnotatableTextNodes(editedRoot);
    expect(
      reanchorArtifactCommentInDom(
        editedCanonical,
        { ...legacySelector, suffixContext: "" },
        {
          onRecordedVersion: false,
          getLegacyProjection: () => editedLegacy,
        },
      ),
    ).toMatchObject({
      status: "anchored",
      matchKind: "unique_quote",
      startOffset: 6,
      endOffset: 9,
      matchedText: "A\nB",
    });
  });

  it("does not let legacy matching override a genuinely moved quote on an edited version", () => {
    const el = (
      tagName: string,
      children: Array<Node>,
      attrs: Record<string, string> = {},
    ): Element =>
      ({
        nodeType: 1,
        tagName,
        hasAttribute: (name: string) => name in attrs,
        getAttribute: (name: string) => attrs[name] ?? null,
        childNodes: children,
      }) as unknown as Element;
    const text = (nodeValue: string): Text =>
      ({
        nodeType: 3,
        nodeValue,
        childNodes: [],
      }) as unknown as Text;

    // Original v1: "Keep AB here." -> user selected "AB".
    const v1Selector = extractArtifactCommentAnchorSelector("Keep AB here.", 5, 7)!;

    // Edited v2: original passage changed to "Keep A<br>B here." and "Moved: AB." was added elsewhere.
    const v2Root = el("DIV", [
      el("P", [text("Keep A"), el("BR", []), text("B here.")]),
      text("\n"),
      el("P", [text("Moved: AB.")]),
    ]) as unknown as HTMLElement;
    const canonical = collectAnnotatableTextNodes(v2Root);
    const legacy = collectLegacyAnnotatableTextNodes(v2Root);
    expect(canonical.plainText).toBe("Keep A\nB here.\nMoved: AB.");
    expect(legacy.plainText).toBe("Keep AB here.\nMoved: AB.");

    const resolved = reanchorArtifactCommentInDom(canonical, v1Selector, {
      onRecordedVersion: false,
      getLegacyProjection: () => legacy,
    });
    expect(resolved).toMatchObject({
      status: "anchored",
      matchKind: "unique_quote",
      startOffset: 22,
      endOffset: 24,
      matchedText: "AB",
    });
  });

  it("downgrades partial legacy ranges that lose excluded chrome instead of reporting exact_offset score 1", () => {
    const el = (
      tagName: string,
      children: Array<Node>,
      attrs: Record<string, string> = {},
    ): Element =>
      ({
        nodeType: 1,
        tagName,
        hasAttribute: (name: string) => name in attrs,
        getAttribute: (name: string) => attrs[name] ?? null,
        childNodes: children,
      }) as unknown as Element;
    const text = (nodeValue: string): Text =>
      ({
        nodeType: 3,
        nodeValue,
        childNodes: [],
      }) as unknown as Text;

    // Legacy projection included code-fence header title ("config.ts") which canonical ignores via data-thread-find-ignore.
    const root = el("DIV", [
      el("P", [text("Intro")]),
      el("DIV", [
        el("DIV", [text("config.ts")], { "data-thread-find-ignore": "" }),
        el("PRE", [el("CODE", [text("const x = 1;\n")])]),
      ]),
    ]) as unknown as HTMLElement;

    const canonical = collectAnnotatableTextNodes(root);
    const legacy = collectLegacyAnnotatableTextNodes(root);
    expect(canonical.plainText).toBe("Intro\nconst x = 1;");
    expect(legacy.plainText).toBe("Introconfig.tsconst x = 1;\n");

    const legacySelector = extractArtifactCommentAnchorSelector(
      legacy.plainText,
      0,
      "Introconfig.tsconst x = 1;".length,
    )!;
    const resolved = reanchorArtifactCommentInDom(canonical, legacySelector, {
      onRecordedVersion: true,
      getLegacyProjection: () => legacy,
    });
    expect(resolved.status).toBe("anchored");
    expect(resolved.matchKind).toBe("normalized_quote");
    expect(resolved.score).toBeLessThan(1);
    expect(resolved.matchedText).toBe("Intro\nconst x = 1;");
  });

  it("normalizes decoded CRLF in DOM text nodes and ignores mermaid blocks identically to HAST", () => {
    const el = (
      tagName: string,
      children: Array<Node>,
      attrs: Record<string, string> = {},
    ): Element =>
      ({
        nodeType: 1,
        tagName,
        hasAttribute: (name: string) => name in attrs,
        getAttribute: (name: string) => attrs[name] ?? null,
        childNodes: children,
      }) as unknown as Element;
    const text = (nodeValue: string): Text =>
      ({
        nodeType: 3,
        nodeValue,
        childNodes: [],
      }) as unknown as Text;

    const root = el("DIV", [
      el("P", [text("first\r\nsecond")]),
      el("DIV", [el("PRE", [el("CODE", [text("graph TD\nA-->B\n")])])], {
        "data-language": "mermaid",
      }),
      el("P", [text("after")]),
    ]) as unknown as HTMLElement;

    const collected = collectAnnotatableTextNodes(root);
    expect(collected.plainText).toBe("first\nsecond\nafter");
    expect(collected.segments).toHaveLength(3);
    for (const seg of collected.segments) {
      expect(collected.plainText.slice(seg.start, seg.end)).toBe(
        (seg.node.nodeValue ?? "").slice(seg.nodeStart, seg.nodeEnd),
      );
    }
  });
});

describe("wordsHast vs shared projectMarkdownToAnchorText parity", () => {
  const PARITY_FIXTURES: ReadonlyArray<readonly [name: string, markdown: string, quote: string]> = [
    [
      "table and literal pipes in the same document",
      [
        "| Metric | Target |",
        "| --- | --- |",
        "| Latency | `a \\| b` |",
        "| Cost | **5 &euro;** |",
        "",
        "Outside tables, Caf&eacute; | &euro; keeps its literal pipe.",
      ].join("\n"),
      "Caf\u00e9 | \u20ac keeps its literal pipe.",
    ],
    [
      "HTML entities and numeric character references",
      "Verify **R&amp;D** budgets &lt; $50k &mdash; it&#39;s &#x27;verified&#x27; &quot;now&quot; &notanentity; &eacute AT&T.",
      `R&D budgets < $50k \u2014 it's 'verified' "now" &notanentity; &eacute AT&T.`,
    ],
    [
      "escaped punctuation and backslashes",
      "Escaped \\*stars\\*, \\_underscores\\_, \\&amp;, \\[brackets\\], and \\\\backslash.",
      "Escaped *stars*, _underscores_, &amp;, [brackets], and \\backslash.",
    ],
    [
      "inline code spans and fenced code blocks",
      [
        "Keep `R&amp;D` and ``code ` span`` literal.",
        "",
        "```ts",
        "const label = 'R&amp;D';",
        "const pipe = 'a | b';",
        "```",
        "",
        "    indented <code>block</code>",
      ].join("\n"),
      "const pipe = 'a | b';",
    ],
    [
      "links with balanced parens, reference links, autolinks, and images",
      [
        "See [the spec](https://example.com/a_(b)) and [ref][r] and [missing][m].",
        "",
        "Auto <https://example.com/x> and ![diagram alt](https://example.com/a.png) done.",
        "",
        "[r]: https://example.com/ref",
      ].join("\n"),
      "See the spec and ref and [missing][m].",
    ],
    [
      "emphasis, strikethrough, and CJK flanking",
      "**bold** _italic_ ***both*** ~~struck~~ and **\u5df2\u8fd4\u56de\u603b\u90e8\u5de5\u4f5c\u3002**\u636e\u7f8e\u8054\u793e\u62a5\u9053",
      "\u5df2\u8fd4\u56de\u603b\u90e8\u5de5\u4f5c\u3002\u636e\u7f8e\u8054\u793e\u62a5\u9053",
    ],
    [
      "blockquotes, GitHub alerts, and nested lists with task items",
      [
        "> [!NOTE]",
        "> Alert body with **emphasis**.",
        "",
        "> Plain quote",
        ">",
        "> Second quote line",
        "",
        "- Parent item",
        "  - Nested child",
        "- [x] Completed task",
        "- [ ] Open **task**",
        "",
        "1. First ordered",
        "2. Second ordered",
      ].join("\n"),
      "Completed task",
    ],
    [
      "headings, horizontal rules, hard breaks, and soft breaks",
      [
        "# Primary Heading",
        "",
        "## Secondary Heading ##",
        "",
        "---",
        "",
        "Soft",
        "break and hard  ",
        "break\\",
        "end.",
      ].join("\n"),
      "Soft\nbreak and hard\nbreak\nend.",
    ],
    [
      "inline HTML, comments, and bare unclosed anchor placeholder",
      "Inline <span>HTML</span><!-- hidden --> and line1<br>line2 plus <a> placeholder.",
      "Inline HTML and line1\nline2 plus <a> placeholder.",
    ],
    [
      "unicode, accented entities, and emoji",
      "# Menu\n\nThe **Caf&eacute;** charges 4 &euro; for cr&egrave;me br&ucirc;l&eacute;e &#x1F36E; and \ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67\u200d\ud83d\udc66.",
      "Caf\u00e9 charges 4 \u20ac for cr\u00e8me br\u00fbl\u00e9e \ud83c\udf6e",
    ],
    [
      "leading UTF-8 BOM and CRLF line endings",
      "\uFEFF# Title\r\n\r\nFirst **line**.\r\n\r\nSecond `line`.",
      "First line.",
    ],
    [
      "internal CRLF in prose and fenced code before a comment quote",
      "first\r\nsecond\r\n\r\n```ts\r\nconst a = 1;\r\nconst b = 2;\r\n```\r\n\r\nTarget quote after CRLF.",
      "Target quote after CRLF.",
    ],
    [
      "lone CR line endings before a comment quote",
      "alpha\rbeta\r\rTarget after CR.",
      "Target after CR.",
    ],
    [
      "decoded numeric CRLF and CR references in prose",
      "first&#13;&#10;second&#13;third\n\nTarget after decoded CRLF.",
      "Target after decoded CRLF.",
    ],
    [
      "math delimiters kept literal in artifact mode",
      "before $x^2$ after and $$y^2$$ end.",
      "before $x^2$ after",
    ],
    [
      "details body projected without summary between paragraphs",
      "Before details.\n\n<details><summary>Summary</summary>Body inside details.</details>\n\nAfter details.",
      "Body inside details.",
    ],
    [
      "mermaid diagram ignored identically between paragraphs",
      "Before diagram.\n\n```mermaid\ngraph TD\n  A --> B\n```\n\nAfter diagram.",
      "After diagram.",
    ],
    [
      "GFM footnotes with repeated references",
      "Footnote[^1] and again[^1], unknown[^2].\n\n[^1]: The note\n    continues.",
      "The note\ncontinues.",
    ],
    [
      "raw HTML tables, inline entities, and stripped unsafe tags",
      "<table><tr><td>Raw &amp; A</td><td>&#x27;B&#x27;</td></tr></table>\n\n<script>alert(1)</script><style>p{color:red}</style><p>Safe <em>text</em>.</p>",
      "Raw & A 'B'",
    ],
    [
      "GFM autolinks with trailing and CJK punctuation",
      "See www.example.com/a_(b), https://x.dev/path?q=1. and \u53ef\u4ee5\u770b\u4e86\uff1a**http://localhost:18780**\uff08\u5df2\u91cd\u542f\uff09\u3002",
      "https://x.dev/path?q=1",
    ],
    [
      "Windows paths in prose and links",
      "Edit C:\\work\\src\\app.ts or [config](C:\\work\\config.json) now.",
      "C:\\work\\src\\app.ts",
    ],
    ["wide-indented list items", "-      wide\n-      [x](./x.ts) items\n\ntext", "x items"],
    [
      "null character reference and currency values",
      "Null &#0; and costs $34.58 and $15.00 total.",
      "costs $34.58 and $15.00",
    ],
  ];

  it("matches on empty and non-text Markdown documents", () => {
    for (const markdown of [
      "",
      "   \n\n  ",
      "---",
      "<!-- only comment -->",
      "![only image](https://example.com/a.png)",
      "```\n```",
      "```\n\n```",
    ]) {
      expect(projectMarkdownToAnchorText(markdown)).toBe(
        projectHastToAnchorText(wordsHast(markdown, ARTIFACT_WORDS_OPTIONS)),
      );
      expect(projectMarkdownToAnchorText(markdown)).toBe("");
    }
  });

  it.each(PARITY_FIXTURES)(
    "produces identical projected text and exact_offset resolution for %s",
    (_name, markdown, quote) => {
      const wordsProjected = projectHastToAnchorText(wordsHast(markdown, ARTIFACT_WORDS_OPTIONS));
      const sharedProjected = projectMarkdownToAnchorText(markdown);

      expect(sharedProjected).toBe(wordsProjected);

      const start = wordsProjected.indexOf(quote);
      expect(start).toBeGreaterThanOrEqual(0);
      const selector = extractArtifactCommentAnchorSelector(
        wordsProjected,
        start,
        start + quote.length,
      );
      expect(selector).not.toBeNull();

      const webResolved = reanchorArtifactComment(wordsProjected, selector!, {
        onRecordedVersion: true,
      });
      const mobileResolved = reanchorArtifactComment(sharedProjected, selector!, {
        onRecordedVersion: true,
      });
      expect(mobileResolved).toEqual(webResolved);
      expect(mobileResolved).toMatchObject({
        status: "anchored",
        matchKind: "exact_offset",
        startOffset: start,
        endOffset: start + quote.length,
        matchedText: quote,
      });
    },
  );
});
