import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  formatHostedThreadLink,
  hasThreadLinks,
  hostedThreadLink,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkRefs,
} from "./threadLinks.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];

describe("thread links", () => {
  it.each(["Release", "Release [draft]"])("keeps titled links with label %j", (label) => {
    for (const href of ["t3-thread://v2/there/t1", "https://app.b3hub.dev/threads/there/t1"]) {
      const markdown = `[${label}](${href} "Title")`;
      expect(replaceThreadLinks(markdown, () => "linked")).toBe(markdown);
    }
  });

  it.each(["", "!"])("rewrites a plain multiline label (%j)", (prefix) => {
    const markdown = `${prefix}[Release\nnotes](https://app.b3hub.dev/threads/there/t1)`;
    expect(replaceThreadLinks(markdown, (_link, label) => `{${label}}`)).toBe(
      `${prefix}{Release\nnotes}`,
    );
  });

  it.each([
    ["Release [draft]", String.raw`https://app.b3hub.dev/threads/there/task\.foo`, "task.foo"],
    ["Release [draft]", "https://app.b3hub.dev/threads/there/task&#46;foo", "task.foo"],
    ['Release <i title="][">', "https://app.b3hub.dev/threads/there/t1", "t1"],
    ["Release [draft]\nnotes", "https://app.b3hub.dev/threads/there/t1", "t1"],
    ["Release [draft]", " https://app.b3hub.dev/threads/there/t1 ", "t1"],
    ["Release `[` notes", "https://app.b3hub.dev/threads/there/t1", "t1"],
    [String.raw`Release [[draft]] \[notes\]`, "<t3-thread://v2/there/t1>", "t1"],
    ["Release [draft]", "t3-thread://v2/there/task(a)", "task(a)"],
    ["Release [draft]", "<https://app.b3hub.dev/threads/there/t1>", "t1"],
  ])("rewrites the whole link with nested label %s and destination %s", (label, href, threadId) => {
    expect(
      replaceThreadLinks(`See [${label}](${href}).`, (link, text) => `{${link.threadId}: ${text}}`),
    ).toBe(`See {${threadId}: ${label}}.`);
  });

  it.each(["", "!"])("keeps a thread URL inside an ordinary destination (%j)", (prefix) => {
    const markdown = `${prefix}[Read [draft] https://app.b3hub.dev/threads/there/t1](https://example.com)`;
    expect(replaceThreadLinks(markdown, () => "linked")).toBe(markdown);
  });

  it("rewrites a thread destination on a nested-bracket image like a flat image", () => {
    const markdown = "![Release [draft]](https://app.b3hub.dev/threads/there/t1)";
    expect(replaceThreadLinks(markdown, (_link, label) => `{${label}}`)).toBe("!{Release [draft]}");
  });

  it("rewrites a nested label when Markdown nesting exceeds GFM's stack", () => {
    const quotes = ">".repeat(6000);
    const markdown = `${quotes} [Release [draft]](https://app.b3hub.dev/threads/there/t1)`;
    expect(replaceThreadLinks(markdown, () => "linked")).toBe(`${quotes} linked`);
  });

  it.each([
    ["4 spaces", "    ```md\n    <t3-thread://v1/abc>\n    ```", ""],
    ["tab", "\t```md\n\t<t3-thread://v1/abc>\n\t```", ""],
    ["list + 5 spaces", "-     ```md\n      <t3-thread://v1/abc>\n      ```", ""],
    ["nested list", "- a\n  -     ```md\n        <t3-thread://v1/abc>\n        ```", ""],
    ["nested list with tab", "-\t-     ~~~\n          <t3-thread://v1/abc>", ""],
    ["quote + 5 spaces", ">     ```md\n>     <t3-thread://v1/abc>\n>     ```", "> "],
    [
      "spaced nested quote + 5 spaces",
      ">    >     ```md\n>    >     <t3-thread://v1/abc>",
      ">    > ",
    ],
    ["quote + list + 5 spaces", "> -     ```md\n>       <t3-thread://v1/abc>\n>       ```", "> "],
    ["quote + space + tab + list", "> \t-     ```md\n>         <t3-thread://v1/abc>", "> "],
    [
      "quote + list after para",
      "> para\n> -     ```md\n>       <t3-thread://v1/abc>\n>       ```",
      "> ",
    ],
    ["1. after paragraph", "Intro\n1.     ```md\n       <t3-thread://v1/abc>\n       ```", ""],
    ["ordered list >= 2 after blank", "Intro\n\n2.     ```md\n       <t3-thread://v1/abc>", ""],
    [
      "quote after blank line past closer",
      "Example\n\n>       ~~~\n>       ~~~\n>       <t3-thread://v1/abc>",
      "> ",
    ],
    ["quote after autolink", "<https://example.com>\n>     ~~~\n>     <t3-thread://v1/abc>", "> "],
    ["blank line inside indented code", "    ```md\n\n    <t3-thread://v1/abc>", ""],
    ["quote after indented code", "    ```md\n>     ```\n>     <t3-thread://v1/abc>", "> "],
    ["4 spaces after closer", "    ```md\n    a\n    ```\n    <t3-thread://v1/abc>", ""],
    ["4 spaces with U+2028", "    ```\u2028<t3-thread://v1/t1>```", ""],
    ["hosted link", "    ```\n    https://app.b3hub.dev/threads/env/thr\n    ```", ""],
  ])(
    "keeps links inside fence-looking indented code blocks literal (%s)",
    (_name, block, prose) => {
      expect(replaceThreadLinks(block, () => "linked")).toBe(block);
      const after = `${block}\n${prose.trimEnd()}\n${prose}See `;
      expect(replaceThreadLinks(`${after}<t3-thread://v2/local/t>`, () => "linked")).toBe(
        `${after}linked`,
      );
    },
  );

  it("ends code where CommonMark does, so a link after it stays live", () => {
    const after = "See <t3-thread://v2/env-1/t1>";
    const hidden = "<t3-thread://v2/local/in-code>";
    for (const markdown of [
      ["```ts", 'const fence = "```";', hidden, "```", after],
      ["> ```ts", '> const fence = "```";', `> ${hidden}`, "> ```", `> ${after}`],
      ["> ```", ` > ${hidden}`, "> ```", after],
      ["- ```bash", "  echo hi", "  ```", "", after],
      ["- ```text", `  ${hidden}`, "", after],
      ["- item", "", "  ```text", `  ${hidden}`, "", after],
      ["[^note]: - ```text", "      https://app.b3hub.dev/threads/local/in-code", "", after],
      [
        "[^outer]: [^inner]: - ```text",
        "          https://app.b3hub.dev/threads/local/in-code",
        "",
        after,
      ],
      ["- > ```md", `  > ${hidden}`, "  > ```", "", after],
      [">> ```md", `> > ${hidden}`, ">> ```", `> ${after}`],
      ["> > ~~~", `>> ${hidden}`, ">> ~~~", after],
      ["1. Run:", "", "    ```bash", '    echo "```"', `    ${hidden}`, "    ```", "", after],
      ["````md", "```", hidden, "````", after],
      ["Use ~~~ to mark it.", after],
      ["> para", ">     ~~~", `>     ${after}`],
      ["> para", `>     ~~~ ${after}`],
      ["- > para", "  >     ```md", `  >     ${after}`],
      [`Intro\u2028-     ~~~ ${after}`],
      ["Intro", `2.     ~~~ ${after}`],
      ["Intro", `2. -     ~~~ ${after}`],
      [">\t-     ```md", `>       ${after}`],
      ["> para", "lazy", ">     ~~~", `>     ${after}`],
      ["> para", "> 2. >", `> 2.     ~~~ ${after}`],
      ["> para\r", ">     ~~~\r", `>     ${after}`],
      [`> para\r\r>     ~~~\r>     ${hidden}\r> ${after}`],
      ["para", "    -     ```", `    ${after}`],
      ["para", "    -     ```", `          ${after}`],
      ["    ~~~", `-   ${after}`],
      ["    ~~~md", "    ~~~", "    ~~~", after],
      ["- item", "  >     ~~~", `  >     ${hidden}`, `    ${after}`],
      ["10. >     ```md", `    >     ${hidden} \`\`\``, "", after],
      ["  - >     ```md", `    >     ${hidden} \`\`\``, "", after],
      ["> - Run this:", ">", ">     ```bash", ">   echo hi", ">", ">     ```", `>     ${after}`],
      ["Example", "", ">     ~~~", ">\t\t~~~", `>     ${hidden}`, ">\t\t~~~", `> ${after}`],
      [after, ">     ~~~", `>     ${hidden}`],
      [`1.       \`\`\`md ${hidden}`, `   \t${after}`],
      [">      ```md", `> \t${after}`],
      [">     ```md", `>\t ${after}`],
      ["```" + hidden + "``` then", after],
      ["Use ```example", hidden, "end``` then", after],
      ["Stray ` tick", "", after, "and `code`"],
      ["Stray ` tick", `# ${after}`, "and `code`"],
      ["Stray ` tick", `- ${after}`, "and `code`"],
      ["Stray ` tick", `> ${after} and \`code\``],
      ["> Stray ` tick", `> > ${after} and \`code\``],
      ["- Stray ` tick", `  > ${after} and \`code\``],
      ["> Use `example", `> ${hidden} end\``, `> ${after}`],
      ["> > Use `example", `> > ${hidden} end\``, `> > ${after}`],
      ["> Use `example", `${hidden} end\``, after],
      ["Use `example", `    > ${hidden} end\``, after],
      ["> Use `example", `>     > ${hidden} end\``, `> ${after}`],
      ["> Intro", "Use `example", `> ${hidden} end\``, `> ${after}`],
      ["> > Intro", "> Use `example", `> > ${hidden} end\``, `> > ${after}`],
      ["1. Stray ` tick", `    > ${after} and \`code\``],
      ["1. Intro", "", "    Stray ` tick", `    > ${after} and \`code\``],
      ["- Intro", "", "Use `example", `    > ${hidden} end\``, after],
      ...["- - -", "* \t* *", "___", "===", "-"].flatMap((boundary) => [
        ["Stray ` tick", boundary, `${after} and \`code\``],
        ["> Stray ` tick", `> ${boundary}`, `> ${after} and \`code\``],
      ]),
      ["Stray ` tick\r", "  ---\r", `${after} and \`code\``],
      ["> Stray ` tick", "---", `${after} and \`code\``],
      ["Use `example", "```" + hidden + "`", after],
      ["\\\\``" + after + "`"],
      [`Use \`example\r${hidden} end\`. Stray \` tick\r\r${after}\rand \`code\``],
      [`Stray \` tick\r# ${after}\rand \`code\``],
    ]) {
      const joined = markdown.join("\n");
      expect(threadLinkRefs(joined, local)).toEqual([ref("env-1", "t1")]);
      expect(relabelThreadLinks(joined, local, () => "New")).toBe(
        joined.replace("<t3-thread://v2/env-1/t1>", "[New](t3-thread://v2/env-1/t1)"),
      );
    }
  });
});

describe("hosted thread links", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("round-trips default, custom build/runtime origins, and legacy app.t3.codes links", () => {
    const thread = ref("env-1", "thread-1");

    // Default Hub origin
    const defaultLink = hostedThreadLink(thread);
    expect(defaultLink).toBe("https://app.b3hub.dev/threads/env-1/thread-1");
    expect(hasThreadLinks(defaultLink)).toBe(true);
    expect(parseThreadLinkHref(defaultLink)).toEqual({ ...thread, hosted: true });
    expect(threadLinkRefs(`See ${defaultLink}.`, local)).toEqual([thread]);

    // Legacy app.t3.codes & nightly.app.t3.codes remain readable for persisted links
    for (const legacyOrigin of ["https://app.t3.codes", "https://nightly.app.t3.codes"]) {
      const legacyLink = hostedThreadLink(thread, legacyOrigin);
      expect(legacyLink).toBe(`${legacyOrigin}/threads/env-1/thread-1`);
      expect(hasThreadLinks(legacyLink), legacyOrigin).toBe(true);
      expect(parseThreadLinkHref(legacyLink), legacyOrigin).toEqual({ ...thread, hosted: true });
      expect(threadLinkRefs(`See [Old](${legacyLink})`, local), legacyOrigin).toEqual([thread]);
      expect(
        relabelThreadLinks(
          `See ${legacyLink}.`,
          local,
          titlesIn({ "env-1": { "thread-1": "Legacy" } }),
        ),
        legacyOrigin,
      ).toBe("See [Legacy](t3-thread://v2/env-1/thread-1).");
    }

    // Explicit custom hosted origin round-trip
    const customOrigin = "https://hub.example.dev";
    const customLink = hostedThreadLink(thread, `${customOrigin}/`);
    expect(customLink).toBe("https://hub.example.dev/threads/env-1/thread-1");
    expect(parseThreadLinkHref(customLink)).toBeNull();
    expect(hasThreadLinks(customLink, customOrigin)).toBe(true);
    expect(parseThreadLinkHref(customLink, customOrigin)).toEqual({ ...thread, hosted: true });
    expect(threadLinkRefs(`See ${customLink}.`, local, customOrigin)).toEqual([thread]);
    expect(
      relabelThreadLinks(
        `See ${customLink} and https://app.t3.codes/threads/env-1/thread-1.`,
        local,
        titlesIn({ "env-1": { "thread-1": "Custom" } }),
        undefined,
        customOrigin,
      ),
    ).toBe(
      "See [Custom](t3-thread://v2/env-1/thread-1) and [Custom](t3-thread://v2/env-1/thread-1).",
    );

    // Malformed / credential-bearing overrides are ignored
    expect(parseThreadLinkHref(customLink, "https://user:pass@hub.example.dev")).toBeNull();
    expect(
      parseThreadLinkHref("https://evil.test/threads/env-1/thread-1", customOrigin),
    ).toBeNull();

    // Build-time configured custom hosted origin drives both generation and parsing
    vi.stubGlobal("__T3CODE_BUILD_HOSTED_APP_URL__", "https://build.example.dev/");
    const builtLink = hostedThreadLink(thread);
    expect(builtLink).toBe("https://build.example.dev/threads/env-1/thread-1");
    expect(hasThreadLinks(builtLink)).toBe(true);
    expect(parseThreadLinkHref(builtLink)).toEqual({ ...thread, hosted: true });
    expect(parseThreadLinkHref(defaultLink)).toEqual({ ...thread, hosted: true });
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1")).toEqual({
      ...thread,
      hosted: true,
    });
    expect(
      relabelThreadLinks(
        `See ${builtLink}.`,
        local,
        titlesIn({ "env-1": { "thread-1": "Built" } }),
      ),
    ).toBe("See [Built](t3-thread://v2/env-1/thread-1).");
  });

  it("escapes every id character a sentence or path could claim, and reads it back", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    const link = hostedThreadLink(thread);
    expect(link).toBe("https://app.b3hub.dev/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E");
    expect(parseThreadLinkHref(link)).toEqual({ ...thread, hosted: true });
    expect(hostedThreadLink(thread, "https://preview.t3.codes/")).toMatch(
      /^https:\/\/preview\.t3\.codes\/threads\//,
    );

    const literal = ref("local", "task%3A1");
    const literalUrl = hostedThreadLink(literal);
    expect(literalUrl).toBe("https://app.b3hub.dev/threads/local/task%253A1");
    expect(threadLinkCandidates(parseThreadLinkHref(literalUrl)!, local)).toEqual([literal]);
    expect(threadLinkRefs(literalUrl, local)).toEqual([literal]);
    expect(relabelThreadLinks(literalUrl, local, titlesIn({ local: { "task:1": "Other" } }))).toBe(
      "Thread no longer available",
    );
    expect(
      relabelThreadLinks(
        literalUrl,
        local,
        titlesIn({ local: { "task%3A1": "Literal", "task:1": "Other" } }),
      ),
    ).toBe("[Literal](t3-thread://v2/local/task%3A1)");
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.b3hub.dev/threads/env-1/thread-1")).toEqual({
      ...ref("env-1", "thread-1"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.b3hub.dev/threads/env.1/task.foo")).toEqual({
      ...ref("env.1", "task.foo"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.b3hub.dev/threads/local/task.")).toBeNull();
    expect(
      parseThreadLinkHref("https://app.b3hub.dev/threads/env-1/thread-1?prompt=go"),
    ).toBeNull();
    expect(parseThreadLinkHref("https://app.b3hub.dev/threads/env-1/thread-1/extra")).toBeNull();
    expect(parseThreadLinkHref("https://app.b3hub.dev/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.b3hub.dev/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("writes a copied link a reader can follow, labeled when it has a title", () => {
    expect(formatHostedThreadLink(ref("e", "t1"), "Fix [ci]")).toBe(
      "[Fix \\[ci\\]](https://app.b3hub.dev/threads/e/t1)",
    );
    expect(formatHostedThreadLink(ref("e", "t1"), " ")).toBe("https://app.b3hub.dev/threads/e/t1");
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      relabelThreadLinks(
        [
          "See https://app.b3hub.dev/threads/there/t1.",
          "See https://app.b3hub.dev/threads/local/task.foo.",
          "[old](https://app.b3hub.dev/threads/there/t1)",
          "<https://app.b3hub.dev/threads/there/t1>",
          "`https://app.b3hub.dev/threads/there/t1`",
          "https://app.b3hub.dev/threads/there/t1?prompt=go",
          "https://app.b3hub.dev/threads/local/task.foo?prompt=go",
          "https://app.b3hub.dev/threads/local/task.foo/extra",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](t3-thread://v2/there/t1).",
        "See [Dotted](t3-thread://v2/local/task.foo).",
        "[There](t3-thread://v2/there/t1)",
        "[There](t3-thread://v2/there/t1)",
        "`https://app.b3hub.dev/threads/there/t1`",
        "https://app.b3hub.dev/threads/there/t1?prompt=go",
        "https://app.b3hub.dev/threads/local/task.foo?prompt=go",
        "https://app.b3hub.dev/threads/local/task.foo/extra",
      ].join("\n"),
    );
    expect(
      relabelThreadLinks("https://app.b3hub.dev/threads/there/t1", local, () => undefined),
    ).toBe("Thread on another machine");
    expect(threadLinkRefs("Open https://app.b3hub.dev/threads/there/t%3A1", local)).toEqual([
      ref("there", "t:1"),
    ]);
    expect(threadLinkRefs("https://app.b3hub.dev/threads/local/task.foo", local)).toEqual([
      ref("local", "task.foo"),
    ]);
    expect(threadLinkRefs("https://app.b3hub.dev/threads/local/task.foo?prompt=go", local)).toEqual(
      [],
    );
  });

  it("leaves a hosted link that is part of another link as written", () => {
    const hosted = "https://app.b3hub.dev/threads/there/t1";
    const relabeled = "[There](t3-thread://v2/there/t1)";
    const title = titlesIn({ there: { t1: "There" } });
    for (const [markdown, expected] of [
      [`https://example.com/?next=${hosted}`],
      [`[Example](https://example.com/?next=${hosted})`],
      [`[ ${hosted} ](https://example.com)`],
      [`[${hosted}](<https://example.com/a b> "Title")`],
      [`[${hosted}](t3-thread://v2/local/id "Title")`],
      [`[a](https://example.com/x_(y)) ${hosted}`, `[a](https://example.com/x_(y)) ${relabeled}`],
      [`(${hosted}) **${hosted}**`, `(${relabeled}) **${relabeled}**`],
      [`[[[ [old](${hosted})`, `[[[ ${relabeled}`],
      [`\\\\[old](${hosted})`, `\\\\${relabeled}`],
      [`\\\\\\\\[old](${hosted})`, `\\\\\\\\${relabeled}`],
      [`\\[old](${hosted})`, `\\[old](${relabeled})`],
      [`\\[ ${hosted} ](https://example.com)`, `\\[ ${relabeled} ](https://example.com)`],
      ["\\[old](t3-thread://v2/there/t1) \\<t3-thread://v2/there/t1>"],
    ] as const) {
      expect(relabelThreadLinks(markdown, local, title)).toBe(expected ?? markdown);
      expect(threadLinkRefs(markdown, local)).toEqual(
        expected === undefined ? [] : [ref("there", "t1")],
      );
    }
  });

  it("keeps Markdown reference link definitions intact when relabeling", () => {
    const hosted = "https://app.b3hub.dev/threads/local/demo";
    for (const markdown of [
      `[Review][thread]\n\n[thread]: ${hosted}`,
      `[Review][thread]\n\n[thread]:${hosted}`,
      `[Review][thread]\n\n[thread]: <${hosted}>`,
      `[Review][thread]\n\n[thread]: <t3-thread://v2/local/demo>`,
      `[Review][thread]\n\n[thread]:\n  ${hosted}`,
      `[Review][thread]\n\n  [thread]: ${hosted} "Demo"`,
      `> [Review][thread]\n>\n> [thread]: ${hosted}`,
    ]) {
      for (const title of [() => "Demo", () => undefined]) {
        expect(relabelThreadLinks(markdown, local, title)).toBe(markdown);
      }
    }

    const withLiveAfter = `[Review][thread]\n\n[thread]: ${hosted}\n\nSee ${hosted}`;
    expect(relabelThreadLinks(withLiveAfter, local, () => "Demo")).toBe(
      `[Review][thread]\n\n[thread]: ${hosted}\n\nSee [Demo](t3-thread://v2/local/demo)`,
    );

    for (const markdown of [
      `[${hosted}][site]\n\n[site]: https://example.com`,
      `![${hosted}][site]\n\n[site]: https://example.com`,
    ]) {
      expect(relabelThreadLinks(markdown, local, () => "Demo")).toBe(markdown);
      expect(threadLinkRefs(markdown, local)).toEqual([]);
    }
    const labelWithLiveAfter = `[${hosted}][site]\n\n[site]: https://example.com\n\n${hosted}`;
    expect(relabelThreadLinks(labelWithLiveAfter, local, () => "Demo")).toBe(
      `[${hosted}][site]\n\n[site]: https://example.com\n\n[Demo](t3-thread://v2/local/demo)`,
    );

    const paragraphContinuation = `Intro\n[thread]: ${hosted}`;
    expect(relabelThreadLinks(paragraphContinuation, local, () => "Demo")).toBe(
      `Intro\n[thread]: [Demo](t3-thread://v2/local/demo)`,
    );
  });
});
