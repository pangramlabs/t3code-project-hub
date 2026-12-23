import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { Element, Root } from "hast";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  ARTIFACT_LINK_PROTOCOL,
  artifactLinkHref,
  formatArtifactLink,
  parseArtifactLinkHref,
} from "./artifactLinks.ts";
import { CHAT_MARKDOWN_REHYPE_PLUGINS, CHAT_MARKDOWN_REMARK_PLUGINS } from "./markdownPipeline.ts";

function extractAnchorHrefs(markdown: string): Array<string | undefined> {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(processor.parse(markdown)) as Root;
  const hrefs: Array<string | undefined> = [];
  const visit = (node: Root | Element | { readonly children?: ReadonlyArray<unknown> }) => {
    if ("tagName" in node && node.tagName === "a") {
      hrefs.push(typeof node.properties?.href === "string" ? node.properties.href : undefined);
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && typeof child === "object") {
          visit(child as Element);
        }
      }
    }
  };
  visit(tree);
  return hrefs;
}

describe("artifactLinks", () => {
  it("round-trips artifact deep links including special characters and markdown-escaped titles", () => {
    const ref = {
      environmentId: EnvironmentId.make("env-1.local/host"),
      projectId: ProjectId.make("mcp:a7b50503-887f-4317-aa2c-839b662181a9"),
      artifactId: "art_2026(v1).html",
    };

    const href = artifactLinkHref(ref);
    expect(href.startsWith(`${ARTIFACT_LINK_PROTOCOL}://v1/`)).toBe(true);
    expect(href).not.toMatch(/[()<>\\?\s#]/);
    expect(parseArtifactLinkHref(href)).toEqual(ref);

    const formatted = formatArtifactLink(ref, "Q4 [Summary] (Draft) *v1*");
    expect(formatted).toBe(`[Q4 \\[Summary\\] (Draft) \\*v1\\*](${href})`);
    expect(formatArtifactLink(ref)).toBe(`<${href}>`);
  });

  it("rejects malformed, wrong-scheme, wrong-version, and traversal artifact URLs", () => {
    const invalid = [
      "",
      "https://example.com/v1/env/proj/art",
      "javascript:alert(1)",
      "t3-thread://v2/env/thread",
      "t3-artifact:javascript:alert(1)",
      "t3-artifact://v2/env/proj/art",
      "t3-artifact://v1/env/proj",
      "t3-artifact://v1/env/proj/art/extra",
      "t3-artifact://v1//proj/art",
      "t3-artifact://v1/env/proj/art?foo=bar",
      "t3-artifact://v1/env/proj/art#section",
      "t3-artifact://v1/env/proj/%ZZ",
      "t3-artifact://v1/env/proj/..",
      "t3-artifact://v1/env/proj/.",
      "t3-artifact://v1/env/proj/art%00id",
      "t3-artifact://v1/env/proj/art%0Aid",
      "t3-artifact://v1/env/proj/art with spaces",
    ];
    for (const candidate of invalid) {
      expect(parseArtifactLinkHref(candidate), candidate).toBeNull();
    }
  });

  it("preserves valid t3-artifact links through markdownPipeline and strips malformed ones", () => {
    const ref = {
      environmentId: EnvironmentId.make("env-local"),
      projectId: ProjectId.make("mcp:proj-1"),
      artifactId: "art-123",
    };
    const validMd = formatArtifactLink(ref, "Release Report");
    expect(extractAnchorHrefs(validMd)).toEqual([artifactLinkHref(ref)]);

    expect(extractAnchorHrefs("[Bad](t3-artifact://v2/env/proj/art)")).toEqual([""]);
    expect(extractAnchorHrefs("[Bad](t3-artifact:javascript:alert(1))")).toEqual([""]);
    expect(extractAnchorHrefs("[Bad](t3-artifact://v1/env/proj)")).toEqual([""]);
    expect(extractAnchorHrefs("[XSS](javascript:alert(1))")).toEqual([undefined]);
  });
});
