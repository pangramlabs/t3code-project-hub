#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Static site build script for b3hub.dev/changelog.
//
// Generates infra/hub-web/landing/changelog/index.html from repo-root HUB_CHANGELOG.md.
//
//   node scripts/build-changelog.ts
//   node scripts/build-changelog.ts --check
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FORK_PRODUCT_NAME, forkNoticeText } from "@t3tools/shared/forkNotice";

import {
  escapeHtml,
  parseHubChangelog,
  renderInlineMarkdownToHtml,
  type ChangelogCategory,
  type ChangelogRelease,
  type ParsedHubChangelog,
} from "../../../scripts/projectHub/release-changelog.ts";

const PACKAGE_ROOT = NodePath.resolve(import.meta.dirname, "..");
const REPO_ROOT = NodePath.resolve(PACKAGE_ROOT, "../..");
export const DEFAULT_SOURCE_PATH = NodePath.join(REPO_ROOT, "HUB_CHANGELOG.md");
export const DEFAULT_OUTPUT_PATH = NodePath.join(PACKAGE_ROOT, "landing/changelog/index.html");

const BRAND = JSON.parse(
  NodeFS.readFileSync(NodePath.join(REPO_ROOT, "brand/brand.json"), "utf8"),
) as {
  readonly urls: { readonly releases: string; readonly repository: string };
};

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export interface RenderChangelogOptions {
  readonly repositoryUrl?: string;
  readonly releasesUrl?: string;
}

export function formatReleaseDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(isoDate);
  if (!match) return isoDate;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const month = SHORT_MONTHS[monthIndex];
  if (!month) return isoDate;
  return `${month} ${day}, ${year}`;
}

function categoryClassName(category: ChangelogCategory): string {
  switch (category) {
    case "New":
      return "category-new";
    case "Improved":
      return "category-improved";
    case "Fixed":
      return "category-fixed";
  }
}

function renderReleaseArticle(release: ChangelogRelease, releasesUrl: string): string {
  const tagEsc = escapeHtml(release.tag);
  const channelLabel = release.channel === "nightly" ? "Nightly" : "Stable";
  const channelClass = release.channel === "nightly" ? "badge-nightly" : "badge-stable";
  const dateIsoEsc = escapeHtml(release.date);
  const dateHumanEsc = escapeHtml(formatReleaseDate(release.date));
  const releaseHref = escapeHtml(`${releasesUrl.replace(/\/+$/u, "")}/tag/${release.tag}`);

  const lines: Array<string> = [
    `          <article class="release" id="${tagEsc}">`,
    `            <header class="release-header">`,
    `              <div class="release-title">`,
    `                <h2>`,
    `                  <a class="release-tag" href="#${tagEsc}">${tagEsc}</a>`,
    `                  <a class="permalink" href="#${tagEsc}" aria-label="Permalink to ${tagEsc}">#</a>`,
    `                </h2>`,
    `                <span class="badge ${channelClass}">${channelLabel}</span>`,
    `              </div>`,
    `              <time class="release-date" datetime="${dateIsoEsc}">${dateHumanEsc}</time>`,
    `            </header>`,
  ];

  if (release.summary) {
    lines.push(
      `            <p class="release-summary">${renderInlineMarkdownToHtml(release.summary)}</p>`,
    );
  }

  for (const section of release.sections) {
    lines.push(`            <section class="category-group">`);
    lines.push(
      `              <h3 class="category ${categoryClassName(section.category)}">${escapeHtml(section.category)}</h3>`,
    );
    lines.push(`              <ul class="changes">`);
    for (const item of section.items) {
      lines.push(`                <li>${renderInlineMarkdownToHtml(item)}</li>`);
    }
    lines.push(`              </ul>`);
    lines.push(`            </section>`);
  }

  lines.push(`            <div class="release-footer">`);
  lines.push(`              <a href="${releaseHref}">View release on GitHub →</a>`);
  lines.push(`            </div>`);
  lines.push(`          </article>`);
  return lines.join("\n");
}

export function renderChangelogDocument(
  changelog: ParsedHubChangelog,
  options?: RenderChangelogOptions,
): string {
  const repositoryUrl = options?.repositoryUrl ?? BRAND.urls.repository;
  const releasesUrl = options?.releasesUrl ?? BRAND.urls.releases;
  const repoHref = escapeHtml(repositoryUrl);
  const releasesHref = escapeHtml(releasesUrl);
  const productEsc = escapeHtml(FORK_PRODUCT_NAME);
  const noticeEsc = escapeHtml(forkNoticeText());

  const latest = changelog.releases[0];
  const latestBlock = latest
    ? [
        `        <div class="release-bar">`,
        `          <div class="release-bar-meta">`,
        `            <span class="release-bar-label">Latest release</span>`,
        `            <a class="release-bar-tag" href="#${escapeHtml(latest.tag)}">${escapeHtml(latest.tag)}</a>`,
        `            <span class="badge ${latest.channel === "nightly" ? "badge-nightly" : "badge-stable"}">${latest.channel === "nightly" ? "Nightly" : "Stable"}</span>`,
        `            <time datetime="${escapeHtml(latest.date)}">${escapeHtml(formatReleaseDate(latest.date))}</time>`,
        `          </div>`,
        `          <a class="release-bar-link" href="${releasesHref}">All GitHub Releases →</a>`,
        `        </div>`,
      ].join("\n")
    : "";

  const articles = changelog.releases
    .map((release) => renderReleaseArticle(release, releasesUrl))
    .join("\n\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Changelog — ${productEsc}</title>
    <meta
      name="description"
      content="Human-readable release notes for ${productEsc} across macOS desktop, remote Linux devboxes, the hosted web app, and iOS TestFlight."
    />
    <link rel="canonical" href="https://b3hub.dev/changelog" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="${productEsc}" />
    <meta property="og:title" content="Changelog — ${productEsc}" />
    <meta
      property="og:description"
      content="Human-readable release notes for ${productEsc} across macOS desktop, remote Linux devboxes, the hosted web app, and iOS TestFlight."
    />
    <meta property="og:url" content="https://b3hub.dev/changelog" />
    <meta property="og:image" content="https://b3hub.dev/og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta
      property="og:image:alt"
      content="${productEsc} — Every model. One system. Open source, free public beta for macOS, Web, and iPhone."
    />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="Changelog — ${productEsc}" />
    <meta
      name="twitter:description"
      content="Human-readable release notes for ${productEsc} across macOS desktop, remote Linux devboxes, the hosted web app, and iOS TestFlight."
    />
    <meta name="twitter:image" content="https://b3hub.dev/og-image.png" />
    <meta
      name="twitter:image:alt"
      content="${productEsc} — Every model. One system. Open source, free public beta for macOS, Web, and iPhone."
    />
    <style>
      :root {
        color-scheme: light dark;
        --bg: #fafaf9;
        --surface: #f5f5f4;
        --fg: #1c1917;
        --muted: #57534e;
        --accent: #0f766e;
        --accent-fg: #ffffff;
        --accent-soft: #f0fdfa;
        --accent-border: #99f6e4;
        --nightly-bg: #fffbeb;
        --nightly-border: #fde68a;
        --nightly-fg: #92400e;
        --line: #e7e5e4;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0c0a09;
          --surface: #1c1917;
          --fg: #f5f5f4;
          --muted: #a8a29e;
          --accent: #2dd4bf;
          --accent-fg: #042f2e;
          --accent-soft: #042f2e;
          --accent-border: #115e59;
          --nightly-bg: #1c1608;
          --nightly-border: #78350f;
          --nightly-fg: #fcd34d;
          --line: #292524;
        }
      }
      * {
        box-sizing: border-box;
      }
      body {
        margin: 0;
        background: var(--bg);
        color: var(--fg);
        font:
          16px/1.65 system-ui,
          -apple-system,
          "Segoe UI",
          sans-serif;
      }
      .skip-link {
        position: absolute;
        left: -9999px;
      }
      .skip-link:focus {
        left: 1rem;
        top: 1rem;
        z-index: 10;
        padding: 0.45rem 0.75rem;
        border-radius: 0.4rem;
        background: var(--accent);
        color: var(--accent-fg);
        text-decoration: none;
        font-weight: 600;
      }
      .page {
        max-width: 46rem;
        margin: 0 auto;
        padding: 1.5rem 1.25rem 4rem;
      }
      header.topbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding-bottom: 1.25rem;
        border-bottom: 1px solid var(--line);
        margin-bottom: 2.5rem;
        font-size: 0.925rem;
      }
      .brand-link {
        color: var(--fg);
        text-decoration: none;
        font-weight: 700;
        letter-spacing: -0.01em;
      }
      .topbar-links {
        display: flex;
        flex-wrap: wrap;
        gap: 1rem;
      }
      .topbar-links a {
        color: var(--muted);
        text-decoration: none;
        font-weight: 500;
      }
      .topbar-links a[aria-current="page"] {
        color: var(--fg);
        font-weight: 600;
      }
      .topbar-links a:hover,
      .brand-link:hover {
        color: var(--accent);
      }
      a {
        color: var(--accent);
        text-underline-offset: 0.18em;
      }
      a:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
        border-radius: 0.25rem;
      }
      h1 {
        margin: 0;
        font-size: 2.25rem;
        line-height: 1.18;
        letter-spacing: -0.025em;
      }
      .notice {
        margin: 0.55rem 0 1.25rem;
        color: var(--muted);
        font-size: 0.95rem;
      }
      .lead {
        margin: 0 0 1.5rem;
        font-size: 1.05rem;
      }
      .release-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem 1rem;
        padding: 0.85rem 1rem;
        margin: 0 0 2.25rem;
        border: 1px solid var(--line);
        border-radius: 0.65rem;
        background: var(--surface);
        font-size: 0.92rem;
      }
      .release-bar-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.55rem;
      }
      .release-bar-label {
        color: var(--muted);
        font-weight: 500;
      }
      .release-bar-tag {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 0.875rem;
        font-weight: 600;
        text-decoration: none;
      }
      .release-bar-tag:hover {
        text-decoration: underline;
      }
      .release-bar time {
        color: var(--muted);
        font-size: 0.875rem;
      }
      .release-bar-link {
        font-weight: 600;
        text-decoration: none;
      }
      .release-bar-link:hover {
        text-decoration: underline;
      }
      .releases {
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
      }
      .release {
        padding: 1.35rem 1.4rem;
        border: 1px solid var(--line);
        border-radius: 0.75rem;
        background: var(--surface);
        scroll-margin-top: 1.25rem;
      }
      .release:target {
        border-color: var(--accent);
      }
      .release-header {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        justify-content: space-between;
        gap: 0.5rem 1rem;
        padding-bottom: 0.85rem;
        border-bottom: 1px solid var(--line);
      }
      .release-title {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.6rem;
      }
      .release h2 {
        margin: 0;
        font-size: 1.15rem;
        line-height: 1.3;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        letter-spacing: -0.015em;
        display: inline-flex;
        align-items: baseline;
        gap: 0.35rem;
      }
      .release-tag {
        color: var(--fg);
        text-decoration: none;
      }
      .release-tag:hover {
        color: var(--accent);
      }
      .permalink {
        color: var(--muted);
        text-decoration: none;
        font-weight: 500;
        opacity: 0.65;
      }
      .permalink:hover,
      .permalink:focus-visible {
        color: var(--accent);
        opacity: 1;
      }
      .badge {
        display: inline-flex;
        align-items: center;
        padding: 0.12rem 0.55rem;
        border-radius: 999px;
        font-size: 0.75rem;
        font-weight: 600;
        line-height: 1.4;
        letter-spacing: 0.01em;
      }
      .badge-stable {
        background: var(--accent-soft);
        border: 1px solid var(--accent-border);
        color: var(--accent);
      }
      .badge-nightly {
        background: var(--nightly-bg);
        border: 1px solid var(--nightly-border);
        color: var(--nightly-fg);
      }
      .release-date {
        color: var(--muted);
        font-size: 0.9rem;
        font-variant-numeric: tabular-nums;
      }
      .release-summary {
        margin: 0.95rem 0 0;
        color: var(--fg);
      }
      .category-group {
        margin-top: 1.1rem;
      }
      .category {
        display: inline-block;
        margin: 0 0 0.5rem;
        padding: 0.1rem 0.5rem;
        border-radius: 0.35rem;
        border: 1px solid var(--line);
        background: var(--bg);
        font-size: 0.76rem;
        font-weight: 700;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .category-new {
        color: var(--accent);
        border-color: var(--accent-border);
        background: var(--accent-soft);
      }
      .category-improved {
        color: var(--fg);
      }
      .category-fixed {
        color: var(--muted);
      }
      ul.changes {
        margin: 0;
        padding-left: 1.25rem;
      }
      ul.changes li {
        margin-bottom: 0.45rem;
      }
      ul.changes li:last-child {
        margin-bottom: 0;
      }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 0.875em;
        padding: 0.1rem 0.34rem;
        border-radius: 0.3rem;
        background: var(--bg);
        border: 1px solid var(--line);
      }
      .release-footer {
        margin-top: 1.15rem;
        padding-top: 0.8rem;
        border-top: 1px solid var(--line);
        font-size: 0.875rem;
      }
      .release-footer a {
        text-decoration: none;
        font-weight: 500;
      }
      .release-footer a:hover {
        text-decoration: underline;
      }
      footer {
        margin-top: 3.25rem;
        border-top: 1px solid var(--line);
        padding-top: 1.25rem;
        color: var(--muted);
        font-size: 0.875rem;
      }
      footer p {
        margin: 0 0 0.5rem;
      }
      footer p:last-child {
        margin-bottom: 0;
      }
      @media (max-width: 600px) {
        .page {
          padding: 1.1rem 1rem 3rem;
        }
        h1 {
          font-size: 1.85rem;
        }
        .release {
          padding: 1.1rem 1rem;
        }
        .release h2 {
          font-size: 1rem;
        }
      }
    </style>
  </head>
  <body>
    <a class="skip-link" href="#releases">Skip to releases</a>
    <div class="page">
      <header class="topbar">
        <a class="brand-link" href="/">← ${productEsc}</a>
        <nav class="topbar-links" aria-label="Quick links">
          <a href="/start">Get started</a>
          <a href="/changelog" aria-current="page">Changelog</a>
          <a href="https://app.b3hub.dev">Web app</a>
          <a href="${repoHref}">GitHub</a>
        </nav>
      </header>

      <!-- Generated from HUB_CHANGELOG.md; run \`vp run --filter @t3tools/hub-web changelog:build\`. -->
      <!-- prettier-ignore -->
      <main id="releases">
        <h1>Changelog</h1>
        <p class="notice">${noticeEsc}</p>
        <p class="lead">
          Human-readable release notes for ${productEsc} across macOS desktop, remote Linux
          devboxes, the hosted web app, and iOS TestFlight.
        </p>

${latestBlock}

        <div class="releases">
${articles}
        </div>
      </main>

      <footer>
        <p>
          ${productEsc} is open source under the MIT License. It is not an official T3 Code
          product.
        </p>
        <p>
          <a href="/">Home</a> · <a href="/start">Get started</a> ·
          <a href="https://app.b3hub.dev">Web app</a> ·
          <a href="${releasesHref}">Releases</a> ·
          <a href="/privacy-policy">Privacy</a> · <a href="/legal">Legal</a> ·
          <a href="${repoHref}">GitHub</a>
        </p>
      </footer>
    </div>
  </body>
</html>
`;
}

export function renderChangelogHtml(markdown: string, options?: RenderChangelogOptions): string {
  const parsed = parseHubChangelog(markdown);
  if (parsed.errors.length > 0) {
    throw new Error(`Invalid HUB_CHANGELOG.md:\n${parsed.errors.join("\n")}`);
  }
  return renderChangelogDocument(parsed.changelog, options);
}

function main(argv: ReadonlyArray<string>): number {
  let checkOnly = false;
  let sourcePath = DEFAULT_SOURCE_PATH;
  let outputPath = DEFAULT_OUTPUT_PATH;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--check") {
      checkOnly = true;
      continue;
    }
    if (arg === "--source" && argv[i + 1]) {
      sourcePath = NodePath.resolve(argv[i + 1]!);
      i += 1;
      continue;
    }
    if (arg === "--out" && argv[i + 1]) {
      outputPath = NodePath.resolve(argv[i + 1]!);
      i += 1;
      continue;
    }
    console.error(`build-changelog: unknown argument "${arg}"`);
    return 2;
  }

  const markdown = NodeFS.readFileSync(sourcePath, "utf8");
  const expectedHtml = renderChangelogHtml(markdown);

  if (checkOnly) {
    const currentHtml = NodeFS.existsSync(outputPath)
      ? NodeFS.readFileSync(outputPath, "utf8")
      : null;
    if (currentHtml !== expectedHtml) {
      console.error(
        `build-changelog: ${NodePath.relative(REPO_ROOT, outputPath)} is out of date. Run: vp run --filter @t3tools/hub-web changelog:build`,
      );
      return 1;
    }
    console.log(`build-changelog: ${NodePath.relative(REPO_ROOT, outputPath)} is up to date.`);
    return 0;
  }

  NodeFS.mkdirSync(NodePath.dirname(outputPath), { recursive: true });
  NodeFS.writeFileSync(outputPath, expectedHtml, "utf8");
  console.log(`build-changelog: wrote ${NodePath.relative(REPO_ROOT, outputPath)}.`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
