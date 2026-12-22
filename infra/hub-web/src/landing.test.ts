// oxlint-disable effecttsgo/node-builtin-import -- Reads checked-in files synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { forkNoticeText, FORK_PRODUCT_NAME } from "@t3tools/shared/forkNotice";
import { buildT3ProjectFileJsonSchema } from "@t3tools/shared/t3ProjectFile";
import { describe, expect, it } from "vite-plus/test";

import {
  parseHubChangelog,
  validateHubChangelog,
} from "../../../scripts/projectHub/release-changelog.ts";
import { renderChangelogDocument, renderChangelogHtml } from "../scripts/build-changelog.ts";
import { LANDING_ASSETS_CONFIG, LANDING_HEADERS, stageLandingAssets } from "./landingAssets.ts";
import landingWorker, {
  SHARE_REDIRECT_HEADERS,
  SHARE_SHORT_LINK_APP_ORIGIN,
  extractValidShareShortLinkToken,
} from "./landingWorker.ts";

const readText = (relativePath: string) =>
  NodeFS.readFileSync(new URL(relativePath, import.meta.url), "utf8");

const plainText = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ");

const landing = readText("../landing/index.html");
const startPage = readText("../landing/start/index.html");
const changelogPage = readText("../landing/changelog/index.html");
const privacyPage = readText("../landing/privacy-policy/index.html");
const legalPage = readText("../landing/legal/index.html");
const hubChangelogMarkdown = readText("../../../HUB_CHANGELOG.md");
const alchemyConfig = readText("../alchemy.run.ts");
const securityTxt = readText("../landing/.well-known/security.txt");
const brand = JSON.parse(readText("../../../brand/brand.json")) as {
  readonly urls: { readonly releases: string; readonly repository: string };
};

describe("b3hub.dev landing page", () => {
  const text = plainText(landing);

  it("names the fork and states the unofficial notice TRADEMARK.md requires", () => {
    expect(landing).toContain(`<title>${FORK_PRODUCT_NAME}</title>`);
    expect(text).toContain(forkNoticeText());
  });

  it("links /start, the hosted app, and the releases page from the hero actions", () => {
    const heroNav = landing.match(/<nav class="actions"[\s\S]*?<\/nav>/u)?.[0] ?? "";
    expect(heroNav).toContain('href="/start"');
    expect(heroNav).toContain('href="https://app.b3hub.dev"');
    expect(heroNav).toContain(`href="${brand.urls.releases}"`);
    expect(landing).not.toContain("/releases/latest");
  });

  it("describes the actual published release targets without advertising unavailable desktop installers", () => {
    expect(text).toContain("Apple Silicon macOS (.dmg)");
    expect(text).toContain("Linux x64/arm64 CLI/server archives");
    expect(text).toContain("app.b3hub.dev");
    expect(text).not.toMatch(/Desktop builds for macOS, Windows, and Linux/iu);
    expect(text).not.toMatch(/\bWindows\b/iu);
  });

  it("stays compatible with the strict static-asset CSP", () => {
    expect(landing).not.toMatch(/<script\b/iu);
    expect(landing).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(landing).not.toMatch(/<img\b/iu);
  });
});

describe("b3hub.dev /start get-started guide", () => {
  const text = plainText(startPage);
  const stepText = (id: string) => {
    const match = startPage.match(
      new RegExp(
        `<li class="step" id="${id}">[\\s\\S]*?<\\/li>(?=\\s*(?:<li class="step"|<\\/ol>))`,
        "u",
      ),
    );
    return plainText(match?.[0] ?? "");
  };

  it("names the fork, states the unofficial notice, and supports light and dark mode", () => {
    expect(startPage).toContain(`<title>Get Started — ${FORK_PRODUCT_NAME}</title>`);
    expect(text).toContain(forkNoticeText());
    expect(startPage).toContain("color-scheme: light dark");
    expect(startPage).toContain("@media (prefers-color-scheme: dark)");
    expect(startPage).toContain('href="/"');
    expect(startPage).toContain('href="https://app.b3hub.dev"');
  });

  it("links directly to GitHub Releases instead of /releases/latest", () => {
    expect(startPage).toContain(`href="${brand.urls.releases}"`);
    expect(startPage).not.toContain("/releases/latest");
  });

  it("includes a 30-second mental model primer before Step 1", () => {
    const beforeSteps = startPage.split('<ol class="steps">')[0] ?? "";
    const primerMatch = beforeSteps.match(
      /<section class="primer" id="how-b3-works"[\s\S]*?<\/section>/u,
    );
    expect(primerMatch).not.toBeNull();
    const primer = plainText(primerMatch?.[0] ?? "");
    expect(startPage).toContain('href="#how-b3-works"');
    expect(primer).toContain("How B3 works (30-second mental model)");
    expect(primer).toContain("Environment (Machine)");
    expect(primer).toContain("Project & Standalone Threads");
    expect(primer).toContain("Project Hub");
    expect(primer).toContain("Coordinator");
    expect(primer).toContain("Chief of Staff");
    expect(primer).toContain("Memory");
    expect(primer).toContain("Board");
    expect(primer).toContain("Artifacts");
    expect(primer).toContain("Inbox");
    expect(primer).toContain("Two practical rules of thumb");
    expect(primer).toContain("Run each Project Hub on one machine");
    expect(primer).toContain("Settings → Threads");
    expect(primer).toContain("Project Hub settings");
    expect(primer).toContain("internal MCP");
  });

  it("covers all six onboarding steps in product language", () => {
    // 1. Desktop app download, accurate platform matrix, notarized macOS guidance, and in-app updater
    const downloadStep = stepText("download");
    expect(downloadStep).toContain("Apple Silicon macOS ( .dmg )");
    expect(downloadStep).toContain("Linux x64 / arm64 CLI/server archives");
    expect(downloadStep).toContain("newest release at the top");
    expect(downloadStep).toContain("app.b3hub.dev");
    expect(downloadStep).not.toMatch(/desktop build for macOS, Windows, or Linux/iu);
    expect(downloadStep).toContain("Developer ID signed and notarized");
    expect(downloadStep).toContain("B3 Project Hub.app");
    expect(downloadStep).toContain("Applications");
    expect(downloadStep).not.toMatch(/unsigned build/iu);
    expect(downloadStep).not.toContain("xattr -cr");
    expect(downloadStep).toContain("Update");

    // 2. B3 sign-in, B3 Connect / B3 Relay, and free public beta limits
    expect(startPage).toContain('href="https://accounts.b3hub.dev"');
    expect(text).toContain("B3 Connect");
    // TRADEMARK.md protects upstream's "T3 Connect"; our relay is B3 Connect.
    expect(startPage).not.toContain("T3 Connect");
    expect(text).toContain("relay.b3hub.dev");
    expect(text).toContain("b3tunnels.dev");
    const signInStep = stepText("sign-in");
    expect(signInStep).toContain("open to public sign-ups during free beta");
    expect(signInStep).toContain("3 active managed tunnels");
    expect(signInStep).toContain("20 linked environments");

    // 3. Remote Linux devbox over SSH + enabling B3 Connect on the remote devbox + phone access
    const remoteStep = stepText("remote-and-phone");
    expect(remoteStep).toContain("Remote Linux devbox over SSH");
    expect(remoteStep).not.toContain("Remote Linux or Mac devbox");
    expect(remoteStep).toContain("Linux x64 / arm64 devbox");
    expect(remoteStep).toContain("Settings → Environments");
    expect(remoteStep).toContain("Enable B3 Connect on the remote devbox itself");
    expect(remoteStep).toContain("SSH connects only your Mac desktop app");
    expect(remoteStep).toContain("1-click setup (recommended)");
    expect(remoteStep).toContain("Turn on B3 Connect");
    expect(remoteStep).toContain("no SSH terminal commands or manual restart needed");
    expect(remoteStep).toContain("inherited from upstream T3 Code");
    expect(remoteStep).toContain("~/.local/bin/b3 → t3");
    expect(remoteStep).toContain("b3 connect");
    expect(remoteStep).toContain("t3 connect");
    expect(remoteStep).toContain("live-applies immediately");
    expect(remoteStep).toContain("Already running upstream t3 on this devbox?");
    expect(remoteStep).toContain("t3code.service");
    expect(remoteStep).toContain(
      "curl -fsSL https://b3hub.dev/install.sh | T3CODE_CHANNEL=nightly sh && ~/.local/bin/t3 service install",
    );
    expect(remoteStep).toContain("Settings → Sharing & access");
    expect(remoteStep).toContain("Showing access for");
    expect(remoteStep).toContain("TestFlight");
    expect(remoteStep).toContain("app.b3hub.dev");
    expect(remoteStep.indexOf("1-click setup (recommended)")).toBeLessThan(
      remoteStep.indexOf("CLI fallback"),
    );
    expect(remoteStep.indexOf("Enable B3 Connect on the remote devbox itself")).toBeLessThan(
      remoteStep.indexOf("Already running upstream t3 on this devbox?"),
    );
    expect(remoteStep.indexOf("Already running upstream t3 on this devbox?")).toBeLessThan(
      remoteStep.indexOf("Phone access"),
    );

    // 4. Claude.ai / MCP connector setup (with remote devbox B3 Connect prerequisite)
    const mcpStep = stepText("connect-claude");
    expect(mcpStep).toContain("Settings → Sharing & access");
    expect(mcpStep).toContain("B3 Connect on that remote devbox first");
    expect(mcpStep).toContain("MCP URL");
    expect(mcpStep).toContain("Copy MCP URL");
    expect(startPage).toContain('href="https://claude.ai"');
    expect(mcpStep).toContain("Add custom connector");

    // 5. Project Hub enablement, MCP bootstrap, and core concepts
    const hubStep = stepText("project-hub");
    expect(hubStep).not.toMatch(/switch to the Project Hub tab/iu);
    expect(hubStep).toContain("right-hand project panel");
    expect(hubStep).toContain("Project Settings");
    expect(hubStep).toContain("Cmd+K");
    expect(hubStep).toContain("orbit icon");
    expect(hubStep).toContain("Enable Project Hub");
    expect(hubStep).toContain("bootstrap_project");
    expect(hubStep).toContain("From an in-app thread");
    expect(hubStep).toContain("Full access");
    expect(hubStep).toContain("Plan mode");
    expect(hubStep).toContain("From Claude.ai or another MCP client");
    expect(hubStep).toContain("Coordinator");
    expect(hubStep).toContain("Memory");
    expect(hubStep).toContain("Artifacts");
    expect(hubStep).toContain("Board");

    // 6. Help, automatic agent feedback note, and fork attribution
    const helpStep = stepText("help");
    expect(helpStep).toContain("GitHub Issues");
    expect(startPage).toContain(`href="${brand.urls.repository}/issues"`);
    expect(helpStep).toContain("Automatic agent feedback");
    expect(helpStep).toContain("In configured B3 Project Hub releases");
    expect(helpStep).toContain("upgrading an install without an explicit saved setting");
    expect(helpStep).toContain("Settings → Labs");
    expect(helpStep).toContain("To opt out");
    expect(helpStep).toContain("When I ask");
    expect(helpStep).toContain("Off");
    expect(helpStep).toContain("PostHog");
    expect(helpStep).toContain("t3 feedback submits a report (requires Automatic )");
    expect(helpStep).toContain("t3 feedback list inspects locally saved reports");
    expect(startPage).toContain(`href="${brand.urls.repository}"`);
  });

  it("stays compatible with the strict static-asset CSP", () => {
    expect(startPage).not.toMatch(/<script\b/iu);
    expect(startPage).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(startPage).not.toMatch(/<img\b/iu);
  });
});

describe("b3hub.dev public beta messaging on / and /start", () => {
  const TESTFLIGHT_URL = "https://testflight.apple.com/join/13ycxvTs";
  const stepHtml = (id: string) =>
    startPage.match(
      new RegExp(
        `<li class="step" id="${id}">[\\s\\S]*?<\\/li>(?=\\s*(?:<li class="step"|<\\/ol>))`,
        "u",
      ),
    )?.[0] ?? "";

  it.each([
    ["/", landing],
    ["/start", startPage],
  ])(
    "%s describes the free public beta, keeps local pairing no-account, and links TestFlight",
    (_route, page) => {
      const text = plainText(page);
      expect(page).not.toContain("accounts.b3hub.dev/waitlist");
      expect(text).not.toMatch(/invite-only/iu);
      expect(page).toContain(`href="${TESTFLIGHT_URL}"`);
      expect(page).toContain('href="https://accounts.b3hub.dev"');
      expect(text).toMatch(/desktop app and direct pairing over your local network or Tailscale/u);
      expect(text).toContain("with no account");
      expect(text).toContain("app.b3hub.dev");
      expect(text).toContain("relay.b3hub.dev");
      expect(text).toContain("b3tunnels.dev");
      expect(text).toContain("3 active managed tunnels");
      expect(text).toContain("20 linked environments");
    },
  );

  it("links the public TestFlight URL from the landing hero and /start intro, phone, and help steps", () => {
    const heroNav = landing.match(/<nav class="actions"[\s\S]*?<\/nav>/u)?.[0] ?? "";
    expect(heroNav).toContain(`href="${TESTFLIGHT_URL}"`);

    const introBeforeSteps = startPage.split('<ol class="steps">')[0] ?? "";
    expect(introBeforeSteps).toContain(`href="${TESTFLIGHT_URL}"`);
    expect(stepHtml("remote-and-phone")).toContain(`href="${TESTFLIGHT_URL}"`);
    expect(stepHtml("help")).toContain(`href="${TESTFLIGHT_URL}"`);
  });

  // Public visitors have no way to reach a maintainer by name; keep personal contact copy out.
  it.each([
    ["/", landing],
    ["/start", startPage],
  ])("%s carries no insider contact copy", (_route, page) => {
    expect(plainText(page)).not.toMatch(/\b(?:ping|ask|to) Ben\b/iu);
    expect(plainText(page)).not.toMatch(/\bBen\b/u);
  });
});

describe("b3hub.dev /privacy-policy and /legal pages", () => {
  it("serve privacy policy and legal notices with fork attribution and strict-CSP HTML", () => {
    for (const [page, title] of [
      [privacyPage, `Privacy Policy — ${FORK_PRODUCT_NAME}`],
      [legalPage, `Legal — ${FORK_PRODUCT_NAME}`],
    ] as const) {
      const text = plainText(page);
      expect(page).toContain(`<title>${title}</title>`);
      expect(text).toContain(forkNoticeText());
      expect(page).not.toMatch(/<script\b/iu);
      expect(page).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
      expect(page).not.toMatch(/<img\b/iu);
      expect(page).not.toContain("t3.codes");
    }

    expect(privacyPage).toContain("relay.b3hub.dev");
    expect(privacyPage).toContain("DO_NOT_TRACK=1");
    expect(legalPage).toContain('href="/privacy-policy"');
    expect(legalPage).toContain(`href="${brand.urls.repository}/blob/main/LICENSE"`);
    expect(landing).toContain('href="/privacy-policy"');
    expect(landing).toContain('href="/legal"');
  });

  it("names every processor, documents automatic agent feedback, and covers retention, deletion, and security contact", () => {
    const text = plainText(privacyPage);
    for (const processor of [
      "Clerk",
      "Cloudflare",
      "PlanetScale",
      "Axiom",
      "PostHog",
      "Apple APNs",
    ]) {
      expect(text, processor).toContain(processor);
    }
    expect(text).toContain("accounts.b3hub.dev");
    expect(text).toContain("b3tunnels.dev");
    expect(text).toContain("Product usage analytics");
    expect(text).toContain("Automatic agent feedback");
    expect(text).toContain("anonymous structured metadata");
    expect(text).toContain("conversation outline");
    expect(text).toContain("Server builds compiled from source");
    expect(text).toContain("Settings → Labs");
    expect(text).toContain("Settings → Diagnostics");
    expect(text).toContain("DO_NOT_TRACK=1");
    expect(text).toContain("Retention:");
    expect(text).toContain("Unlinking environments and devices:");
    expect(text).toContain("Deleting your account:");
    expect(text).toContain("deletion record");
    expect(text).toContain("keep personal details and secrets out of public issues");
    expect(privacyPage).toContain('href="https://accounts.b3hub.dev/user"');
    expect(privacyPage).toContain(`href="${brand.urls.repository}"`);
    expect(privacyPage).toContain(`href="${brand.urls.repository}/security/advisories/new"`);
    expect(privacyPage).toContain('href="/.well-known/security.txt"');
  });
});

describe("b3hub.dev social preview card and metadata", () => {
  it("ships a valid 1200x630 PNG at landing/og-image.png under 120 KB", () => {
    const png = NodeFS.readFileSync(new URL("../landing/og-image.png", import.meta.url));
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(0, 8).equals(pngSignature)).toBe(true);
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
    expect(png.byteLength).toBeGreaterThan(5_000);
    expect(png.byteLength).toBeLessThan(120_000);
    expect(LANDING_HEADERS).toContain("img-src 'self'");
    expect(LANDING_HEADERS).toContain("/og-image.png");
  });

  it.each([
    ["/", landing, "https://b3hub.dev/"],
    ["/start", startPage, "https://b3hub.dev/start"],
    ["/changelog", changelogPage, "https://b3hub.dev/changelog"],
    ["/privacy-policy", privacyPage, "https://b3hub.dev/privacy-policy"],
    ["/legal", legalPage, "https://b3hub.dev/legal"],
  ])(
    "%s includes canonical, OpenGraph, and Twitter Card metadata",
    (_route, page, canonicalUrl) => {
      expect(page).toContain(`<link rel="canonical" href="${canonicalUrl}" />`);
      expect(page).toContain('<meta property="og:type" content="website" />');
      expect(page).toContain(`<meta property="og:site_name" content="${FORK_PRODUCT_NAME}" />`);
      expect(page).toMatch(/<meta\s+property="og:title"\s+content="[^"]+"\s*\/>/u);
      expect(page).toMatch(/<meta\s+property="og:description"\s+content="[^"]+"\s*\/>/u);
      expect(page).toContain(`<meta property="og:url" content="${canonicalUrl}" />`);
      expect(page).toContain(
        '<meta property="og:image" content="https://b3hub.dev/og-image.png" />',
      );
      expect(page).toContain('<meta property="og:image:width" content="1200" />');
      expect(page).toContain('<meta property="og:image:height" content="630" />');
      expect(page).toMatch(/<meta\s+property="og:image:alt"\s+content="[^"]+"\s*\/>/u);
      expect(page).toContain('<meta name="twitter:card" content="summary_large_image" />');
      expect(page).toMatch(/<meta\s+name="twitter:title"\s+content="[^"]+"\s*\/>/u);
      expect(page).toMatch(/<meta\s+name="twitter:description"\s+content="[^"]+"\s*\/>/u);
      expect(page).toContain(
        '<meta name="twitter:image" content="https://b3hub.dev/og-image.png" />',
      );
      expect(page).toMatch(/<meta\s+name="twitter:image:alt"\s+content="[^"]+"\s*\/>/u);
    },
  );
});

describe("b3hub.dev static asset routing config", () => {
  it("serves /start cleanly and redirects /start/ to /start with landing security headers", () => {
    expect(LANDING_ASSETS_CONFIG).toEqual({
      htmlHandling: "drop-trailing-slash",
      headers: LANDING_HEADERS,
      runWorkerFirst: ["/s", "/s/*"],
    });
    expect(LANDING_HEADERS).toContain("Content-Security-Policy:");
    expect(LANDING_HEADERS).toContain("X-Content-Type-Options: nosniff");
    expect(LANDING_HEADERS).toContain("Referrer-Policy: strict-origin-when-cross-origin");
    expect(alchemyConfig).toContain("...LANDING_ASSETS_CONFIG");
  });

  it("publishes /schema/t3.json matching buildT3ProjectFileJsonSchema() and points root t3.json at it", () => {
    const publishedSchema = JSON.parse(readText("../landing/schema/t3.json")) as Record<
      string,
      unknown
    >;
    const liveSchema = buildT3ProjectFileJsonSchema();
    expect(publishedSchema).toEqual(liveSchema);
    expect(publishedSchema.$id).toBe("https://b3hub.dev/schema/t3.json");

    const rootProjectFile = JSON.parse(readText("../../../t3.json")) as {
      readonly $schema?: string;
    };
    expect(rootProjectFile.$schema).toBe("https://b3hub.dev/schema/t3.json");
  });
});

describe("b3hub.dev /changelog page", () => {
  const text = plainText(changelogPage);

  it("validates HUB_CHANGELOG.md and keeps landing/changelog/index.html byte-for-byte in sync", () => {
    expect(validateHubChangelog(hubChangelogMarkdown)).toEqual([]);
    expect(changelogPage).toBe(renderChangelogHtml(hubChangelogMarkdown));
  });

  it("includes fork attribution, strict CSP compatibility, light/dark tokens, and no t3.codes or Unreleased leak", () => {
    expect(changelogPage).toContain(`<title>Changelog — ${FORK_PRODUCT_NAME}</title>`);
    expect(text).toContain(forkNoticeText());
    expect(changelogPage).toContain("color-scheme: light dark");
    expect(changelogPage).toContain("@media (prefers-color-scheme: dark)");
    expect(changelogPage).not.toMatch(/<script\b/iu);
    expect(changelogPage).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(changelogPage).not.toMatch(/<img\b/iu);
    expect(changelogPage).not.toContain("t3.codes");
    expect(text).not.toMatch(/\bUnreleased\b/iu);

    const parsed = parseHubChangelog(hubChangelogMarkdown);
    for (const release of parsed.changelog.releases) {
      expect(changelogPage).toContain(`id="${release.tag}"`);
      expect(changelogPage).toContain(`href="#${release.tag}"`);
      expect(changelogPage).toContain(`href="${brand.urls.releases}/tag/${release.tag}"`);
      expect(changelogPage).toContain(`datetime="${release.date}"`);
    }
  });

  it("omits ## Unreleased entries from the rendered public page", () => {
    const synthetic = `# B3 Project Hub Changelog

## Unreleased

Secret unshipped summary.

### New

- Secret unshipped feature.

## v0.1.13-hub.1 — 2026-12-03

Public stable release.

### Fixed

- Public fix.
`;
    const html = renderChangelogHtml(synthetic);
    expect(html).not.toContain("Secret unshipped");
    expect(html).not.toContain("Unreleased");
    expect(html).toContain("Public stable release.");
    expect(html).toContain("badge-stable");
    expect(html).toContain(">Stable<");
  });

  it("links to /changelog from /, /start, /legal, and /privacy-policy", () => {
    expect(landing).toContain('href="/changelog"');
    expect(startPage).toContain('href="/changelog"');
    expect(legalPage).toContain('href="/changelog"');
    expect(privacyPage).toContain('href="/changelog"');
    expect(changelogPage).toContain('href="/start"');
    expect(changelogPage).toContain('href="https://app.b3hub.dev"');
    expect(changelogPage).toContain(`href="${brand.urls.repository}"`);
  });

  it("escapes malicious HTML and rejects unsafe javascript: or data: links", () => {
    const withHtmlPayload = `# B3 Project Hub Changelog

## v0.1.13-hub.1 — 2026-12-03

Summary with <script>alert(1)</script> and <img src=x onerror=alert(1)>.

### Fixed

- Escapes **<script>boom()</script>** and \`<svg onload=1>\`.
`;
    const rendered = renderChangelogHtml(withHtmlPayload);
    expect(rendered).not.toMatch(/<script\b/iu);
    expect(rendered).not.toMatch(/<img\b/iu);
    expect(rendered).not.toMatch(/<svg\b/iu);
    expect(rendered).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(rendered).toContain("&lt;img src=x onerror=alert(1)&gt;");

    const withUnsafeLinks = `# B3 Project Hub Changelog

## v0.1.13-hub.1 — 2026-12-03

### Fixed

- Bad [js](javascript:alert(1)) and [data](data:text/html,xss).
`;
    expect(() => renderChangelogHtml(withUnsafeLinks)).toThrow(/disallowed link URL/u);

    const parsedUnsafe = parseHubChangelog(withUnsafeLinks);
    const renderedFallback = renderChangelogDocument(parsedUnsafe.changelog);
    expect(renderedFallback).not.toContain('href="javascript:');
    expect(renderedFallback).not.toContain('href="data:');
  });
});

describe("b3hub.dev /.well-known/security.txt", () => {
  const fields = securityTxt
    .split("\n")
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => {
      const separator = line.indexOf(": ");
      return [line.slice(0, separator), line.slice(separator + 2)] as const;
    });
  const values = (name: string) => fields.filter(([key]) => key === name).map(([, v]) => v);

  it("routes reports to B3 Project Hub private vulnerability reporting with RFC 9116 fields", () => {
    expect(values("Contact")).toEqual([
      "https://github.com/pangramlabs/t3code-project-hub/security/advisories/new",
    ]);
    expect(values("Policy")).toEqual([
      "https://github.com/pangramlabs/t3code-project-hub/blob/main/SECURITY.md",
    ]);
    expect(values("Canonical")).toEqual(["https://b3hub.dev/.well-known/security.txt"]);
    expect(values("Preferred-Languages")).toEqual(["en"]);
    expect(fields.every(([key]) => /^[A-Za-z-]+$/u.test(key))).toBe(true);
  });

  it("has exactly one Expires, at most a year after it was last issued", () => {
    // Bump both dates together when renewing; RFC 9116 §2.5.5 keeps Expires under a year out.
    const issuedAt = Date.parse("2026-12-06T00:00:00.000Z");
    const expires = values("Expires");
    expect(expires).toHaveLength(1);
    expect(expires[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
    const expiresAt = Date.parse(expires[0] ?? "");
    expect(expiresAt).toBeGreaterThan(issuedAt);
    expect(expiresAt - issuedAt).toBeLessThan(365 * 24 * 60 * 60 * 1000);
    expect(securityTxt.endsWith("\n")).toBe(true);
  });

  it("never points researchers at upstream T3 Code contacts", () => {
    expect(securityTxt).not.toContain("t3.codes");
    expect(securityTxt).not.toContain("mailto:");
  });

  it("is served as UTF-8 plain text from the staged landing asset directory", () => {
    expect(LANDING_HEADERS).toContain(
      "/.well-known/security.txt\n  Content-Type: text/plain; charset=utf-8",
    );
    expect(alchemyConfig).toContain("stageLandingAssets()");
    expect(alchemyConfig).toContain("directory: landingDirectory");
  });
});

describe("b3hub.dev /install.sh and /install.ps1", () => {
  it("stages the canonical scripts/install.{sh,ps1} with pangramlabs/t3code-project-hub defaults and plain-text cache headers", () => {
    const stagedDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hub-web-landing-"));
    try {
      expect(stageLandingAssets(stagedDir)).toBe(stagedDir);

      const canonicalSh = readText("../../../scripts/install.sh");
      const canonicalPs1 = readText("../../../scripts/install.ps1");
      const stagedSh = NodeFS.readFileSync(NodePath.join(stagedDir, "install.sh"), "utf8");
      const stagedPs1 = NodeFS.readFileSync(NodePath.join(stagedDir, "install.ps1"), "utf8");

      expect(stagedSh).toBe(canonicalSh);
      expect(stagedPs1).toBe(canonicalPs1);
      expect(stagedSh).toContain('repo="pangramlabs/t3code-project-hub"');
      expect(stagedPs1).toContain('$repo = "pangramlabs/t3code-project-hub"');
      expect(NodeFS.existsSync(NodePath.join(stagedDir, "index.html"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(stagedDir, "start/index.html"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(stagedDir, ".well-known/security.txt"))).toBe(true);
    } finally {
      NodeFS.rmSync(stagedDir, { recursive: true, force: true });
    }

    expect(LANDING_HEADERS).toContain(
      "/install.sh\n  Content-Type: text/plain; charset=utf-8\n  Cache-Control: public, max-age=300",
    );
    expect(LANDING_HEADERS).toContain(
      "/install.ps1\n  Content-Type: text/plain; charset=utf-8\n  Cache-Control: public, max-age=300",
    );
  });
});

describe("b3hub.dev /s/<token> short-link redirect", () => {
  const makeEnv = () => {
    const fetchedUrls: string[] = [];
    return {
      fetchedUrls,
      env: {
        ASSETS: {
          fetch: async (request: Request) => {
            fetchedUrls.push(request.url);
            return new Response("landing-asset", { status: 200 });
          },
        },
      },
    };
  };

  it("wires landingWorker.ts in alchemy.run.ts and routes /s/* to the worker first", () => {
    expect(alchemyConfig).toContain("src/landingWorker.ts");
    expect(LANDING_ASSETS_CONFIG.runWorkerFirst).toEqual(["/s", "/s/*"]);
  });

  it("emits a 302 redirect to app.b3hub.dev/s/<token> with strict no-store, no-referrer, and noindex headers", async () => {
    const token = "AbCdEfGhIjKlMnOpQrStUv";
    const { env, fetchedUrls } = makeEnv();

    for (const method of ["GET", "HEAD"] as const) {
      const response = await landingWorker.fetch(
        new Request(`https://b3hub.dev/s/${token}`, { method }),
        env,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(`${SHARE_SHORT_LINK_APP_ORIGIN}/s/${token}`);
      expect(response.headers.get("Cache-Control")).toBe(SHARE_REDIRECT_HEADERS["Cache-Control"]);
      expect(response.headers.get("Referrer-Policy")).toBe(
        SHARE_REDIRECT_HEADERS["Referrer-Policy"],
      );
      expect(response.headers.get("X-Robots-Tag")).toBe(SHARE_REDIRECT_HEADERS["X-Robots-Tag"]);
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    expect(fetchedUrls).toEqual([]);
  });

  it("strips query parameters from valid short links instead of forwarding untrusted params", async () => {
    const token = "ValidToken_1234567890-ab";
    const { env } = makeEnv();
    const response = await landingWorker.fetch(
      new Request(`https://b3hub.dev/s/${token}?redirect=https://evil.example&foo=bar`),
      env,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`${SHARE_SHORT_LINK_APP_ORIGIN}/s/${token}`);
  });

  it("rejects open-redirect, path-traversal, CRLF, and malformed /s/* tokens with 404 and no Location", async () => {
    const { env, fetchedUrls } = makeEnv();
    // Raw unnormalized dot-segments and backslashes are rejected before normalization.
    expect(
      extractValidShareShortLinkToken("https://b3hub.dev/s/../s/AbCdEfGhIjKlMnOpQrStUv"),
    ).toBeNull();
    expect(
      extractValidShareShortLinkToken("https://b3hub.dev/s/AbCdEfGhIjKlMnOpQrStUv\\extra"),
    ).toBeNull();

    const invalidUrls = [
      "https://b3hub.dev/s",
      "https://b3hub.dev/s/",
      "https://b3hub.dev/s/tooshort",
      `https://b3hub.dev/s/${"a".repeat(129)}`,
      "https://b3hub.dev/s/..%2Fetc/passwd",
      "https://b3hub.dev/s/..%2f..%2fadmin",
      "https://b3hub.dev/s/%2e%2e%2fs%2fAbCdEfGhIjKlMnOpQrStUv",
      "https://b3hub.dev/s/@evil.example",
      "https://b3hub.dev/s//evil.example/AbCdEfGhIjKlMnOpQrStUv",
      "https://b3hub.dev/s/https://evil.example",
      "https://b3hub.dev/s/AbCdEfGhIjKlMnOpQrStUv/extra",
      "https://b3hub.dev/s/AbCdEfGhIjKlMnOpQrStUv/",
      "https://b3hub.dev/s/AbCdEfGhIjKlMnOpQrStUv%0d%0aSet-Cookie:a=1",
      "https://b3hub.dev/s/AbCdEfGhIjKlMnOp.QrStUv",
    ];

    for (const url of invalidUrls) {
      expect(extractValidShareShortLinkToken(url)).toBeNull();
      const response = await landingWorker.fetch(new Request(url), env);
      expect(response.status, `expected 404 for ${url}`).toBe(404);
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
    }
    expect(fetchedUrls).toEqual([]);
  });

  it("returns 405 Method Not Allowed for non-GET/HEAD requests to /s/<token>", async () => {
    const { env } = makeEnv();
    const response = await landingWorker.fetch(
      new Request("https://b3hub.dev/s/AbCdEfGhIjKlMnOpQrStUv", { method: "POST" }),
      env,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect(response.headers.get("Location")).toBeNull();
  });

  it("delegates non-/s/* paths to static landing assets", async () => {
    const { env, fetchedUrls } = makeEnv();
    const response = await landingWorker.fetch(new Request("https://b3hub.dev/start"), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("landing-asset");
    expect(fetchedUrls).toEqual(["https://b3hub.dev/start"]);
  });
});
