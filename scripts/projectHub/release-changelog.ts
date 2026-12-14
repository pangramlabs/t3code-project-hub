#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Pure Node CLI shared by CI release assembly and the b3hub.dev changelog generator.
//
// Parses and validates HUB_CHANGELOG.md and renders GitHub Release notes without external deps.
//
//   node scripts/projectHub/release-changelog.ts validate [--file HUB_CHANGELOG.md]
//   node scripts/projectHub/release-changelog.ts release-notes --tag <tag> [--file HUB_CHANGELOG.md] [--site-url https://b3hub.dev]
import * as NodeFS from "node:fs";

export const DEFAULT_CHANGELOG_FILE = "HUB_CHANGELOG.md";
export const DEFAULT_SITE_URL = "https://b3hub.dev";

export const CHANGELOG_CATEGORIES = ["New", "Improved", "Fixed"] as const;
export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number];

export type ReleaseChannel = "nightly" | "stable";

export interface ChangelogCategorySection {
  readonly category: ChangelogCategory;
  readonly items: ReadonlyArray<string>;
}

export interface ChangelogRelease {
  readonly tag: string;
  readonly date: string;
  readonly channel: ReleaseChannel;
  readonly summary: string | null;
  readonly sections: ReadonlyArray<ChangelogCategorySection>;
}

export interface ChangelogUnreleased {
  readonly summary: string | null;
  readonly sections: ReadonlyArray<ChangelogCategorySection>;
}

export interface ParsedHubChangelog {
  readonly title: string;
  readonly intro: string | null;
  readonly unreleased: ChangelogUnreleased | null;
  readonly releases: ReadonlyArray<ChangelogRelease>;
}

export interface ParseHubChangelogResult {
  readonly changelog: ParsedHubChangelog;
  readonly errors: ReadonlyArray<string>;
}

export type InlineMarkdownToken =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "strong"; readonly children: ReadonlyArray<InlineMarkdownToken> }
  | { readonly type: "link"; readonly label: string; readonly href: string };

const CATEGORY_SET = new Set<string>(CHANGELOG_CATEGORIES);
const STRICT_SEMVER_TAG_RE =
  /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/u;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const RELEASE_HEADING_RE = /^(.+?)\s+(?:—|--)\s+(\S+)$/u;

function isChangelogCategory(value: string): value is ChangelogCategory {
  return CATEGORY_SET.has(value);
}

const NIGHTLY_TAG_KEY_RE =
  /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-nightly\.(\d{8})\.([0-9]+)$/u;
const STABLE_TAG_KEY_RE =
  /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-hub\.([1-9][0-9]*)$/u;

function compareNumericTuples(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function compareSameChannelReleaseTags(a: string, b: string): number {
  const nightlyA = NIGHTLY_TAG_KEY_RE.exec(a);
  const nightlyB = NIGHTLY_TAG_KEY_RE.exec(b);
  if (nightlyA && nightlyB) {
    return compareNumericTuples(nightlyA.slice(1).map(Number), nightlyB.slice(1).map(Number));
  }
  const stableA = STABLE_TAG_KEY_RE.exec(a);
  const stableB = STABLE_TAG_KEY_RE.exec(b);
  if (stableA && stableB) {
    return compareNumericTuples(stableA.slice(1).map(Number), stableB.slice(1).map(Number));
  }
  return 0;
}

export function deriveReleaseChannel(tag: string): ReleaseChannel {
  return /-nightly\./u.test(tag) ? "nightly" : "stable";
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= maxDay;
}

export function isSafeChangelogUrl(rawUrl: string): boolean {
  if (/[\u0000-\u001F\u007F]/u.test(rawUrl)) {
    return false;
  }
  const url = rawUrl.trim();
  if (url.length === 0 || /\s/u.test(url)) {
    return false;
  }
  if (url.startsWith("/")) {
    return !url.startsWith("//") && !url.startsWith("/\\");
  }
  if (!url.startsWith("https://")) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function stripHtmlCommentsPreservingLines(markdown: string): {
  readonly text: string;
  readonly errors: ReadonlyArray<string>;
} {
  const errors: Array<string> = [];
  let output = "";
  let index = 0;
  let line = 1;

  while (index < markdown.length) {
    const open = markdown.indexOf("<!--", index);
    if (open === -1) {
      output += markdown.slice(index);
      break;
    }
    const before = markdown.slice(index, open);
    output += before;
    line += before.split("\n").length - 1;

    const close = markdown.indexOf("-->", open + 4);
    if (close === -1) {
      errors.push(`Line ${line}: unclosed HTML comment.`);
      const rest = markdown.slice(open);
      output += rest.replace(/[^\n]/gu, "");
      break;
    }
    const comment = markdown.slice(open, close + 3);
    output += comment.replace(/[^\n]/gu, "");
    line += comment.split("\n").length - 1;
    index = close + 3;
  }

  return { text: output, errors };
}

function findClosingParen(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseInlineSegment(
  text: string,
  allowStrong: boolean,
  onUnsafeUrl?: (href: string) => void,
): ReadonlyArray<InlineMarkdownToken> {
  const tokens: Array<InlineMarkdownToken> = [];
  let buffer = "";
  let index = 0;

  const flushText = () => {
    if (buffer.length > 0) {
      tokens.push({ type: "text", value: buffer });
      buffer = "";
    }
  };

  while (index < text.length) {
    const ch = text[index]!;

    if (ch === "`") {
      const close = text.indexOf("`", index + 1);
      if (close > index + 1) {
        flushText();
        tokens.push({ type: "code", value: text.slice(index + 1, close) });
        index = close + 1;
        continue;
      }
    }

    if (allowStrong && ch === "*" && text[index + 1] === "*") {
      const close = text.indexOf("**", index + 2);
      if (close > index + 2) {
        flushText();
        const inner = text.slice(index + 2, close);
        tokens.push({
          type: "strong",
          children: parseInlineSegment(inner, false, onUnsafeUrl),
        });
        index = close + 2;
        continue;
      }
    }

    if (ch === "[") {
      const closeBracket = text.indexOf("]", index + 1);
      if (closeBracket > index + 1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(index + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen).trim();
          if (isSafeChangelogUrl(href)) {
            flushText();
            tokens.push({ type: "link", label, href });
            index = closeParen + 1;
            continue;
          }
          onUnsafeUrl?.(href);
          // Leave unsafe link text as escaped literal text so it can never render as an anchor.
          buffer += text.slice(index, closeParen + 1);
          index = closeParen + 1;
          continue;
        }
      }
    }

    buffer += ch;
    index += 1;
  }

  flushText();
  return tokens;
}

export function parseInlineMarkdown(text: string): ReadonlyArray<InlineMarkdownToken> {
  return parseInlineSegment(text, true);
}

function renderInlineTokensToHtml(tokens: ReadonlyArray<InlineMarkdownToken>): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "text":
          return escapeHtml(token.value);
        case "code":
          return `<code>${escapeHtml(token.value)}</code>`;
        case "strong":
          return `<strong>${renderInlineTokensToHtml(token.children)}</strong>`;
        case "link":
          if (!isSafeChangelogUrl(token.href)) {
            return escapeHtml(`[${token.label}](${token.href})`);
          }
          return `<a href="${escapeHtml(token.href)}">${escapeHtml(token.label)}</a>`;
      }
    })
    .join("");
}

export function renderInlineMarkdownToHtml(text: string): string {
  return renderInlineTokensToHtml(parseInlineMarkdown(text));
}

function checkInlineLinks(text: string, line: number, errors: Array<string>): void {
  parseInlineSegment(text, true, (href) => {
    errors.push(
      `Line ${line}: disallowed link URL "${href}" (only https:// or root-relative / paths are allowed).`,
    );
  });
}

interface MutableSection {
  readonly kind: "unreleased" | "release";
  readonly line: number;
  readonly tag?: string;
  readonly date?: string;
  readonly summaryLines: Array<{ readonly line: number; readonly text: string }>;
  readonly categories: Array<{
    readonly category: ChangelogCategory;
    readonly line: number;
    readonly items: Array<{ readonly line: number; readonly text: string }>;
  }>;
  readonly seenCategories: Set<ChangelogCategory>;
}

export function parseHubChangelog(markdown: string): ParseHubChangelogResult {
  const normalized = markdown.replace(/\r\n?/gu, "\n");
  const stripped = stripHtmlCommentsPreservingLines(normalized);
  const errors: Array<string> = [...stripped.errors];
  const lines = stripped.text.split("\n");

  let title = "";
  const introLines: Array<{ readonly line: number; readonly text: string }> = [];
  const rawSections: Array<MutableSection> = [];
  const seenTags = new Set<string>();
  let sawUnreleased = false;
  let currentSection: MutableSection | null = null;
  let currentCategory: MutableSection["categories"][number] | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      continue;
    }

    if (/^#\s+/u.test(trimmed)) {
      if (title.length > 0 || currentSection !== null) {
        errors.push(`Line ${lineNum}: unexpected top-level heading "${trimmed}".`);
        continue;
      }
      title = trimmed.replace(/^#\s+/u, "").trim();
      if (title.length === 0) {
        errors.push(`Line ${lineNum}: top-level heading cannot be empty.`);
      }
      continue;
    }

    if (/^##\s+/u.test(trimmed)) {
      currentCategory = null;
      const heading = trimmed.replace(/^##\s+/u, "").trim();
      if (heading === "Unreleased") {
        if (sawUnreleased) {
          errors.push(`Line ${lineNum}: duplicate "## Unreleased" section.`);
        }
        if (rawSections.some((section) => section.kind === "release")) {
          errors.push(`Line ${lineNum}: "## Unreleased" must appear before dated releases.`);
        }
        sawUnreleased = true;
        currentSection = {
          kind: "unreleased",
          line: lineNum,
          summaryLines: [],
          categories: [],
          seenCategories: new Set(),
        };
        rawSections.push(currentSection);
        continue;
      }

      const match = RELEASE_HEADING_RE.exec(heading);
      if (!match) {
        errors.push(
          `Line ${lineNum}: malformed release heading "## ${heading}" (expected "## v<semver> — YYYY-MM-DD" or "## Unreleased").`,
        );
        currentSection = null;
        continue;
      }

      const tag = match[1]!.trim();
      const date = match[2]!.trim();
      let headingValid = true;
      if (!STRICT_SEMVER_TAG_RE.test(tag)) {
        errors.push(
          `Line ${lineNum}: invalid release tag "${tag}" (expected strict v<semver> tag).`,
        );
        headingValid = false;
      }
      if (!isValidIsoDate(date)) {
        errors.push(`Line ${lineNum}: invalid calendar date "${date}" (expected YYYY-MM-DD).`);
        headingValid = false;
      }
      if (seenTags.has(tag)) {
        errors.push(`Line ${lineNum}: duplicate release tag "${tag}".`);
        headingValid = false;
      } else if (STRICT_SEMVER_TAG_RE.test(tag)) {
        seenTags.add(tag);
      }

      currentSection = {
        kind: "release",
        line: lineNum,
        tag,
        date,
        summaryLines: [],
        categories: [],
        seenCategories: new Set(),
      };
      if (headingValid) {
        rawSections.push(currentSection);
      }
      continue;
    }

    if (/^###\s+/u.test(trimmed)) {
      if (currentSection === null) {
        errors.push(
          `Line ${lineNum}: category heading "${trimmed}" must appear inside a release or "## Unreleased" section.`,
        );
        continue;
      }
      const category = trimmed.replace(/^###\s+/u, "").trim();
      if (!isChangelogCategory(category)) {
        errors.push(
          `Line ${lineNum}: unknown category "### ${category}" (expected one of: ${CHANGELOG_CATEGORIES.join(", ")}).`,
        );
        currentCategory = null;
        continue;
      }
      if (currentSection.seenCategories.has(category)) {
        errors.push(`Line ${lineNum}: duplicate category "### ${category}" in the same section.`);
        currentCategory = null;
        continue;
      }
      currentSection.seenCategories.add(category);
      currentCategory = { category, line: lineNum, items: [] };
      currentSection.categories.push(currentCategory);
      continue;
    }

    if (/^#{1,6}(?:\s|$)/u.test(trimmed)) {
      errors.push(`Line ${lineNum}: unsupported heading "${trimmed}".`);
      continue;
    }

    if (currentSection === null) {
      if (title.length === 0) {
        errors.push(`Line ${lineNum}: expected a top-level "# ..." title before content.`);
      } else {
        checkInlineLinks(trimmed, lineNum, errors);
        introLines.push({ line: lineNum, text: trimmed });
      }
      continue;
    }

    if (currentCategory === null) {
      if (/^[-*+]\s+/u.test(trimmed)) {
        errors.push(
          `Line ${lineNum}: bullet item must appear under a category heading (${CHANGELOG_CATEGORIES.map((c) => `### ${c}`).join(", ")}).`,
        );
        continue;
      }
      checkInlineLinks(trimmed, lineNum, errors);
      currentSection.summaryLines.push({ line: lineNum, text: trimmed });
      continue;
    }

    if (/^-\s+/u.test(trimmed)) {
      const text = trimmed.replace(/^-\s+/u, "").trim();
      if (text.length === 0) {
        errors.push(`Line ${lineNum}: bullet item cannot be empty.`);
        continue;
      }
      checkInlineLinks(text, lineNum, errors);
      currentCategory.items.push({ line: lineNum, text });
      continue;
    }

    if (/^\s{2,}\S/u.test(rawLine) && currentCategory.items.length > 0) {
      checkInlineLinks(trimmed, lineNum, errors);
      const last = currentCategory.items[currentCategory.items.length - 1]!;
      currentCategory.items[currentCategory.items.length - 1] = {
        line: last.line,
        text: `${last.text} ${trimmed}`,
      };
      continue;
    }

    errors.push(
      `Line ${lineNum}: expected a "- ..." bullet item under "### ${currentCategory.category}".`,
    );
  }

  if (title.length === 0) {
    errors.push('Missing top-level "# ..." changelog title.');
  }

  let unreleased: ChangelogUnreleased | null = null;
  const releases: Array<ChangelogRelease> = [];

  for (const section of rawSections) {
    const sections: Array<ChangelogCategorySection> = [];
    for (const category of section.categories) {
      if (category.items.length === 0) {
        errors.push(`Line ${category.line}: category "### ${category.category}" has no items.`);
        continue;
      }
      sections.push({
        category: category.category,
        items: category.items.map((item) => item.text),
      });
    }

    const summary =
      section.summaryLines.length > 0
        ? section.summaryLines.map((item) => item.text).join(" ")
        : null;

    if (section.kind === "unreleased") {
      unreleased = { summary, sections };
      continue;
    }

    if (summary === null && sections.length === 0) {
      errors.push(`Line ${section.line}: release "${section.tag}" has an empty body.`);
      continue;
    }

    const tag = section.tag!;
    const date = section.date!;
    const previous = releases[releases.length - 1];
    if (
      previous &&
      (date > previous.date ||
        (date === previous.date && compareSameChannelReleaseTags(tag, previous.tag) > 0))
    ) {
      errors.push(
        `Line ${section.line}: release "${tag}" (${date}) must appear before older release "${previous.tag}" (${previous.date}) so releases stay newest-first.`,
      );
    }
    releases.push({
      tag,
      date,
      channel: deriveReleaseChannel(tag),
      summary,
      sections,
    });
  }

  if (releases.length === 0 && errors.length === 0) {
    errors.push("Changelog must contain at least one dated release section.");
  }

  const intro = introLines.length > 0 ? introLines.map((item) => item.text).join(" ") : null;

  return {
    changelog: {
      title,
      intro,
      unreleased,
      releases,
    },
    errors,
  };
}

export function validateHubChangelog(markdown: string): ReadonlyArray<string> {
  return parseHubChangelog(markdown).errors;
}

function hasReleaseBody(entry: {
  readonly summary: string | null;
  readonly sections: ReadonlyArray<ChangelogCategorySection>;
}): boolean {
  return (entry.summary !== null && entry.summary.trim().length > 0) || entry.sections.length > 0;
}

function renderInlineTokensToMarkdown(
  tokens: ReadonlyArray<InlineMarkdownToken>,
  baseSiteUrl: string,
): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "text":
          return token.value;
        case "code":
          return `\`${token.value}\``;
        case "strong":
          return `**${renderInlineTokensToMarkdown(token.children, baseSiteUrl)}**`;
        case "link": {
          const href = token.href.startsWith("/") ? `${baseSiteUrl}${token.href}` : token.href;
          return `[${token.label}](${href})`;
        }
      }
    })
    .join("");
}

function formatEntryMarkdown(
  entry: {
    readonly summary: string | null;
    readonly sections: ReadonlyArray<ChangelogCategorySection>;
  },
  baseSiteUrl: string,
  footerLink: string,
): string {
  const blocks: Array<string> = [];
  if (entry.summary) {
    blocks.push(renderInlineTokensToMarkdown(parseInlineMarkdown(entry.summary), baseSiteUrl));
  }
  for (const section of entry.sections) {
    const bullets = section.items
      .map((item) => `- ${renderInlineTokensToMarkdown(parseInlineMarkdown(item), baseSiteUrl)}`)
      .join("\n");
    blocks.push(`### ${section.category}\n\n${bullets}`);
  }
  blocks.push(`Full changelog: ${footerLink}`);
  return blocks.join("\n\n");
}

export function formatGitHubReleaseNotes(
  changelog: ParsedHubChangelog,
  options: {
    readonly tag: string;
    readonly siteUrl?: string;
  },
): string {
  const baseSiteUrl = (options.siteUrl ?? DEFAULT_SITE_URL).replace(/\/+$/u, "");
  const matched = changelog.releases.find((release) => release.tag === options.tag);
  if (matched && hasReleaseBody(matched)) {
    return formatEntryMarkdown(matched, baseSiteUrl, `${baseSiteUrl}/changelog#${matched.tag}`);
  }
  if (
    deriveReleaseChannel(options.tag) === "nightly" &&
    changelog.unreleased &&
    hasReleaseBody(changelog.unreleased)
  ) {
    return formatEntryMarkdown(
      changelog.unreleased,
      baseSiteUrl,
      `${baseSiteUrl}/changelog#${encodeURIComponent(options.tag)}`,
    );
  }
  return "";
}

type ParsedCliArgs =
  | { readonly command: "validate"; readonly file: string }
  | {
      readonly command: "release-notes";
      readonly tag: string;
      readonly file: string;
      readonly siteUrl: string;
    }
  | { readonly error: string };

function parseCliArgs(argv: ReadonlyArray<string>): ParsedCliArgs {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (!flag.startsWith("--") || value === undefined) {
      return { error: `Unknown or incomplete argument: ${flag}` };
    }
    flags[flag] = value;
  }

  if (command === "validate") {
    const allowed = new Set(["--file"]);
    for (const key of Object.keys(flags)) {
      if (!allowed.has(key)) return { error: `Unknown flag for validate: ${key}` };
    }
    return { command: "validate", file: flags["--file"] ?? DEFAULT_CHANGELOG_FILE };
  }

  if (command === "release-notes") {
    const allowed = new Set(["--tag", "--file", "--site-url"]);
    for (const key of Object.keys(flags)) {
      if (!allowed.has(key)) return { error: `Unknown flag for release-notes: ${key}` };
    }
    const tag = flags["--tag"]?.trim() ?? "";
    if (tag.length === 0) {
      return { error: "--tag is required for release-notes." };
    }
    return {
      command: "release-notes",
      tag,
      file: flags["--file"] ?? DEFAULT_CHANGELOG_FILE,
      siteUrl: flags["--site-url"] ?? DEFAULT_SITE_URL,
    };
  }

  return {
    error:
      "Usage: release-changelog.ts validate [--file HUB_CHANGELOG.md] | release-notes --tag <tag> [--file HUB_CHANGELOG.md] [--site-url https://b3hub.dev]",
  };
}

function main(argv: ReadonlyArray<string>): number {
  const args = parseCliArgs(argv);
  if ("error" in args) {
    console.error(`release-changelog: ${args.error}`);
    return 2;
  }

  if (args.command === "validate") {
    let markdown: string;
    try {
      markdown = NodeFS.readFileSync(args.file, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`release-changelog: could not read ${args.file}: ${message}`);
      return 1;
    }
    const result = parseHubChangelog(markdown);
    if (result.errors.length > 0) {
      for (const error of result.errors) {
        console.error(`release-changelog: ${error}`);
      }
      return 1;
    }
    console.log(
      `release-changelog: ${args.file} is valid (${result.changelog.releases.length} releases).`,
    );
    return 0;
  }

  // release-notes is fail-safe so a missing file or empty section never blocks an emergency release.
  let markdown: string;
  try {
    markdown = NodeFS.readFileSync(args.file, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`release-changelog: warning: could not read ${args.file}: ${message}`);
    return 0;
  }
  const result = parseHubChangelog(markdown);
  if (result.errors.length > 0) {
    for (const error of result.errors) {
      console.error(`release-changelog: warning: ${error}`);
    }
    return 0;
  }
  const notes = formatGitHubReleaseNotes(result.changelog, {
    tag: args.tag,
    siteUrl: args.siteUrl,
  });
  if (notes.length > 0) {
    process.stdout.write(`${notes}\n`);
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
