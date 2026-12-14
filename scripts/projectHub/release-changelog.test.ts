// oxlint-disable effecttsgo/node-builtin-import -- Exercises the CLI against scratch changelog files in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  deriveReleaseChannel,
  formatGitHubReleaseNotes,
  isSafeChangelogUrl,
  isValidIsoDate,
  parseHubChangelog,
  renderInlineMarkdownToHtml,
  validateHubChangelog,
} from "./release-changelog.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "release-changelog.ts");
const REPO_CHANGELOG = NodePath.join(import.meta.dirname, "../../HUB_CHANGELOG.md");

const tempDirs: Array<string> = [];

function makeTempChangelog(content: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hub-changelog-test-"));
  tempDirs.push(dir);
  const filePath = NodePath.join(dir, "HUB_CHANGELOG.md");
  NodeFS.writeFileSync(filePath, content, "utf8");
  return filePath;
}

function runCli(args: ReadonlyArray<string>) {
  return NodeChildProcess.spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseHubChangelog & validateHubChangelog", () => {
  it("validates the checked-in HUB_CHANGELOG.md cleanly", () => {
    const markdown = NodeFS.readFileSync(REPO_CHANGELOG, "utf8");
    const result = parseHubChangelog(markdown);
    expect(result.errors).toEqual([]);
    expect(result.changelog.title).toBe("B3 Project Hub Changelog");
    expect(result.changelog.releases.length).toBeGreaterThanOrEqual(11);
  });

  it("parses em-dash and double-hyphen headings, wrapped bullets, and channel badges", () => {
    const md = `# B3 Project Hub Changelog

Release notes intro.

## Unreleased

<!-- placeholder only -->

## v0.1.13-hub.2 -- 2026-12-04

Stable release summary.

### New

- **Feature one**: supports
  wrapped continuation lines and \`inline code\`.

### Fixed

- Fixed a bug from [the guide](/start).

## v0.1.13-nightly.20261203.23 — 2026-12-03

### Improved

- Faster startup.
`;
    const result = parseHubChangelog(md);
    expect(result.errors).toEqual([]);
    expect(result.changelog.unreleased).toEqual({ summary: null, sections: [] });
    expect(result.changelog.releases).toEqual([
      {
        tag: "v0.1.13-hub.2",
        date: "2026-12-04",
        channel: "stable",
        summary: "Stable release summary.",
        sections: [
          {
            category: "New",
            items: ["**Feature one**: supports wrapped continuation lines and `inline code`."],
          },
          {
            category: "Fixed",
            items: ["Fixed a bug from [the guide](/start)."],
          },
        ],
      },
      {
        tag: "v0.1.13-nightly.20261203.23",
        date: "2026-12-03",
        channel: "nightly",
        summary: null,
        sections: [{ category: "Improved", items: ["Faster startup."] }],
      },
    ]);
  });

  it("rejects malformed headings, invalid tags, impossible dates, and duplicate tags", () => {
    const md = `# Changelog

## 0.1.13-hub.1 — 2026-12-03

### New

- Missing leading v.

## v0.1.13-hub.2 — 2026-02-30

### New

- Impossible date.

## Bad Heading Without Date

### New

- Missing date separator.

## v0.1.13-hub.3 — 2026-12-03

### New

- First occurrence.

## v0.1.13-hub.3 — 2026-12-04

### Fixed

- Duplicate tag.
`;
    const errors = validateHubChangelog(md);
    expect(errors.some((e) => e.includes('invalid release tag "0.1.13-hub.1"'))).toBe(true);
    expect(errors.some((e) => e.includes('invalid calendar date "2026-02-30"'))).toBe(true);
    expect(errors.some((e) => e.includes("malformed release heading"))).toBe(true);
    expect(errors.some((e) => e.includes('duplicate release tag "v0.1.13-hub.3"'))).toBe(true);
  });

  it("rejects empty release bodies, unknown/duplicate/empty categories, and unclosed comments", () => {
    const md = `# Changelog

## v0.1.13-hub.1 — 2026-12-03

<!-- Only a comment inside this release -->

## v0.1.13-hub.2 — 2026-12-02

### Random

- Unknown category.

### New

### Fixed

- One fix.

### Fixed

- Duplicate category.

<!-- unclosed comment
`;
    const errors = validateHubChangelog(md);
    expect(errors.some((e) => e.includes('release "v0.1.13-hub.1" has an empty body'))).toBe(true);
    expect(errors.some((e) => e.includes('unknown category "### Random"'))).toBe(true);
    expect(errors.some((e) => e.includes('category "### New" has no items'))).toBe(true);
    expect(errors.some((e) => e.includes('duplicate category "### Fixed"'))).toBe(true);
    expect(errors.some((e) => e.includes("unclosed HTML comment"))).toBe(true);
  });

  it("rejects Unreleased after dated releases, duplicate Unreleased, and disallowed links", () => {
    const md = `# Changelog

## v0.1.13-hub.1 — 2026-12-03

### Fixed

- Bad link [click](javascript:alert(1)) and [data](data:text/html,hi) and [http](http://example.com) and [proto](//evil.example).

## Unreleased

### New

- Late unreleased section.

## Unreleased
`;
    const errors = validateHubChangelog(md);
    expect(errors.some((e) => e.includes('"javascript:alert(1)"'))).toBe(true);
    expect(errors.some((e) => e.includes('"data:text/html,hi"'))).toBe(true);
    expect(errors.some((e) => e.includes('"http://example.com"'))).toBe(true);
    expect(errors.some((e) => e.includes('"//evil.example"'))).toBe(true);
    expect(errors.some((e) => e.includes("must appear before dated releases"))).toBe(true);
    expect(errors.some((e) => e.includes('duplicate "## Unreleased"'))).toBe(true);
  });

  it("validates calendar dates and derives release channels accurately", () => {
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-12-03")).toBe(true);
    expect(isValidIsoDate("2026-13-01")).toBe(false);

    expect(deriveReleaseChannel("v0.1.13-nightly.20261203.23")).toBe("nightly");
    expect(deriveReleaseChannel("v0.1.13-hub.1")).toBe("stable");
    expect(deriveReleaseChannel("v1.0.0")).toBe("stable");
  });
});

describe("inline Markdown and URL safety", () => {
  it("enforces the strict https:// or root-relative / URL allowlist", () => {
    expect(isSafeChangelogUrl("https://b3hub.dev/start")).toBe(true);
    expect(isSafeChangelogUrl("/start")).toBe(true);
    expect(isSafeChangelogUrl("/changelog#v0.1.13-hub.1")).toBe(true);
    expect(isSafeChangelogUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeChangelogUrl("JAVASCRIPT:alert(1)")).toBe(false);
    expect(isSafeChangelogUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeChangelogUrl("http://b3hub.dev")).toBe(false);
    expect(isSafeChangelogUrl("//evil.example/phish")).toBe(false);
    expect(isSafeChangelogUrl("/\\evil.example")).toBe(false);
    expect(isSafeChangelogUrl("mailto:test@example.com")).toBe(false);
    expect(isSafeChangelogUrl("")).toBe(false);
  });

  it("renders safe inline Markdown and escapes HTML and unsafe URLs", () => {
    expect(
      renderInlineMarkdownToHtml(
        "See **bold `code`** and [Get started](/start) or [Releases](https://b3hub.dev/changelog).",
      ),
    ).toBe(
      'See <strong>bold <code>code</code></strong> and <a href="/start">Get started</a> or <a href="https://b3hub.dev/changelog">Releases</a>.',
    );

    const malicious =
      '<script>alert("xss")</script> [click](javascript:alert(1)) [d](data:text/html,1) `<b>tag</b>`';
    const rendered = renderInlineMarkdownToHtml(malicious);
    expect(rendered).not.toContain("<script");
    expect(rendered).not.toContain("href=");
    expect(rendered).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(rendered).toContain("<code>&lt;b&gt;tag&lt;/b&gt;</code>");
  });
});

describe("formatGitHubReleaseNotes", () => {
  it("formats a matched tag with anchor link and absolutized relative links", () => {
    const parsed = parseHubChangelog(`# B3 Project Hub Changelog

## Unreleased

### New

- Next thing.

## v0.1.13-nightly.20261203.23 — 2026-12-03

Short summary with [docs](/start).

### New

- Added \`changelog\` command and [guide](/start).

### Fixed

- Fixed **crash** on startup.
`);
    expect(parsed.errors).toEqual([]);
    expect(
      formatGitHubReleaseNotes(parsed.changelog, {
        tag: "v0.1.13-nightly.20261203.23",
        siteUrl: "https://b3hub.dev/",
      }),
    ).toBe(
      `Short summary with [docs](https://b3hub.dev/start).

### New

- Added \`changelog\` command and [guide](https://b3hub.dev/start).

### Fixed

- Fixed **crash** on startup.

Full changelog: https://b3hub.dev/changelog#v0.1.13-nightly.20261203.23`,
    );
  });

  it("falls back to non-empty Unreleased when the tag is not stamped yet", () => {
    const parsed = parseHubChangelog(`# B3 Project Hub Changelog

## Unreleased

### New

- Unstamped nightly feature.

## v0.1.13-nightly.20261203.23 — 2026-12-03

### Fixed

- Older fix.
`);
    expect(parsed.errors).toEqual([]);
    expect(
      formatGitHubReleaseNotes(parsed.changelog, {
        tag: "v0.1.13-nightly.20261204.24",
      }),
    ).toBe(`### New

- Unstamped nightly feature.

Full changelog: https://b3hub.dev/changelog#v0.1.13-nightly.20261204.24`);

    // Unstamped stable tags must not inherit nightly Unreleased notes.
    expect(
      formatGitHubReleaseNotes(parsed.changelog, {
        tag: "v0.1.13-hub.99",
      }),
    ).toBe("");
  });

  it("rejects out-of-order release dates and unsafe URLs with control chars or scheme-only https:", () => {
    const outOfOrder = parseHubChangelog(`# B3 Project Hub Changelog

## v0.1.13-nightly.20261203.23 — 2026-12-03

### Fixed

- Older entry first.

## v0.1.13-nightly.20261204.24 — 2026-12-04

### New

- Newer entry appended below.
`);
    expect(outOfOrder.errors.some((error) => error.includes("newest-first"))).toBe(true);

    const sameDayOutOfOrder = parseHubChangelog(`# B3 Project Hub Changelog

## v0.1.13-nightly.20261203.23 — 2026-12-03

### Fixed

- Earlier same-day nightly first.

## v0.1.13-nightly.20261203.24 — 2026-12-03

### New

- Newer same-day nightly appended below.
`);
    expect(sameDayOutOfOrder.errors.some((error) => error.includes("newest-first"))).toBe(true);

    expect(isSafeChangelogUrl("https://b3hub.dev/changelog")).toBe(true);
    expect(isSafeChangelogUrl("/start")).toBe(true);
    expect(isSafeChangelogUrl("https:example.org")).toBe(false);
    expect(isSafeChangelogUrl("\nhttps://b3hub.dev/start")).toBe(false);
    expect(isSafeChangelogUrl("\r/start")).toBe(false);
  });

  it("returns empty string when neither the tag nor Unreleased has entries", () => {
    const parsed = parseHubChangelog(`# B3 Project Hub Changelog

## Unreleased

<!-- Comment only -->

## v0.1.13-nightly.20261203.23 — 2026-12-03

### Fixed

- Older fix.
`);
    expect(parsed.errors).toEqual([]);
    expect(
      formatGitHubReleaseNotes(parsed.changelog, {
        tag: "v0.1.13-nightly.20261204.24",
      }),
    ).toBe("");
  });
});

describe("release-changelog CLI", () => {
  it("validates a good file and exits non-zero on a bad file", () => {
    const ok = runCli(["validate", "--file", REPO_CHANGELOG]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("is valid");

    const badFile = makeTempChangelog("# Changelog\n\n## bad-heading\n");
    const bad = runCli(["validate", "--file", badFile]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("malformed release heading");
  });

  it("prints tag notes, Unreleased fallback, or empty fail-safe output", () => {
    const fileWithUnreleased = makeTempChangelog(`# B3 Project Hub Changelog

## Unreleased

### New

- Ready for next nightly.

## v0.1.13-hub.1 — 2026-12-03

### Fixed

- Stamped fix.
`);

    const stamped = runCli([
      "release-notes",
      "--tag",
      "v0.1.13-hub.1",
      "--file",
      fileWithUnreleased,
    ]);
    expect(stamped.status).toBe(0);
    expect(stamped.stdout).toContain("- Stamped fix.");
    expect(stamped.stdout).toContain("Full changelog: https://b3hub.dev/changelog#v0.1.13-hub.1");

    const fallback = runCli([
      "release-notes",
      "--tag",
      "v0.1.13-nightly.20261204.99",
      "--file",
      fileWithUnreleased,
    ]);
    expect(fallback.status).toBe(0);
    expect(fallback.stdout).toContain("- Ready for next nightly.");
    expect(fallback.stdout).toContain(
      "Full changelog: https://b3hub.dev/changelog#v0.1.13-nightly.20261204.99\n",
    );

    const fileWithoutUnreleased = makeTempChangelog(`# B3 Project Hub Changelog

## Unreleased

<!-- placeholder -->

## v0.1.13-hub.1 — 2026-12-03

### Fixed

- Stamped fix.
`);

    const empty = runCli([
      "release-notes",
      "--tag",
      "v0.1.13-nightly.20261204.99",
      "--file",
      fileWithoutUnreleased,
    ]);
    expect(empty.status).toBe(0);
    expect(empty.stdout).toBe("");

    const malformedFile = makeTempChangelog(`# B3 Project Hub Changelog

## v0.1.13-nightly.20261203.23 — 2026-12-03

Summary line.

### Fixes

- Typo in heading name.
`);
    const malformed = runCli([
      "release-notes",
      "--tag",
      "v0.1.13-nightly.20261203.23",
      "--file",
      malformedFile,
    ]);
    expect(malformed.status).toBe(0);
    expect(malformed.stdout).toBe("");
    expect(malformed.stderr).toContain("warning:");

    const missingTag = runCli(["release-notes", "--file", fileWithoutUnreleased]);
    expect(missingTag.status).toBe(2);
  });
});
