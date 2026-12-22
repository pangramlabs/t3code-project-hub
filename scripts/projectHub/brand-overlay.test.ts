// oxlint-disable effecttsgo/node-builtin-import -- Builds throwaway git repos to exercise the worktree guards.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  FORK_ACCOUNT_NAME,
  FORK_CONNECT_NAME,
  FORK_PRODUCT_NAME,
  FORK_UPSTREAM_ACCOUNT_NAME,
  FORK_UPSTREAM_CONNECT_NAME,
  FORK_UPSTREAM_NAME,
  forkNoticeText,
  relayNoticeText,
} from "@t3tools/shared/forkNotice";
import {
  applyPatch,
  assertDisposableWorktree,
  brandOverlayClearedDesktopEnv,
  brandOverlayEnv,
  brandPhrases,
  countSplitUpstream,
  FORK_NOTICE_SOURCE,
  globToRegExp,
  hashFiles,
  isBrandOverlayOnlyDirt,
  manifestSha256,
  MARKER_FILE,
  overlayFreshnessProblems,
  parsePorcelainPaths,
  readManifest,
  rekeyCatalogs,
  releaseRepositoryProblem,
  renderTemplate,
  selectModelFacingFiles,
  selectSubstitutionFiles,
  substituteText,
  type BrandManifest,
} from "./brand-overlay.ts";
import { resolvePersonalDesktopBuildOverlay } from "./desktop-packaging-overlay.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const manifest = readManifest(repoRoot);
const tracked = NodeChildProcess.execFileSync("git", ["ls-files"], {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
})
  .split("\n")
  .filter(Boolean);

const fixture: BrandManifest = {
  ...manifest,
  protect: [
    { file: "a/peer.ts", text: 'PREFIX = "T3 Code · "' },
    { file: "a/peer.ts", text: 'label: "T3 Connect"' },
  ],
  localeVariants: {
    de: [
      ["T3-Code", "{{displayNameHyphenated}}"],
      ["T3-Connect", "{{connectNameHyphenated}}"],
    ],
  },
};

describe("substituteText", () => {
  it("replaces the exact phrase and leaves protected literals byte-identical", () => {
    const source =
      'export const PREFIX = "T3 Code · ";\nconst title = "Open T3 Code";\nt3code T3CODE_HOME';
    const result = substituteText(source, "a/peer.ts", fixture);
    expect(result.count).toBe(1);
    expect(result.text).toBe(
      'export const PREFIX = "T3 Code · ";\nconst title = "Open B3 Project Hub";\nt3code T3CODE_HOME',
    );
  });

  it("leaves GT translator context alone so keys of unchanged English stay put", () => {
    const source =
      'gt({ context: "noun, the T3 Code server" })`server`; gt("server", { $context: "noun, the T3 Code server" }); <T context="T3 Code">Open T3 Code</T>';
    expect(substituteText(source, "x.tsx", fixture).text).toBe(
      'gt({ context: "noun, the T3 Code server" })`server`; gt("server", { $context: "noun, the T3 Code server" }); <T context="T3 Code">Open B3 Project Hub</T>',
    );
  });

  it("protects literals only in their own file", () => {
    expect(substituteText('PREFIX = "T3 Code · "', "b/other.ts", fixture).count).toBe(1);
  });

  it("renames T3 Connect copy but not the CLI command, env vars, identifiers, or routes", () => {
    const source = [
      'const label = "T3 Connect";',
      'msg`Sign in to ${{ product: "T3 Connect" }}`;',
      'msg("Run `t3 connect link` to turn T3 Connect on.");',
      'T3CODE_CONNECT=1; <T3ConnectProfilePage />; path: "t3-connect"; console.error("[t3-connect]");',
      'gt({ context: "the T3 Connect relay" })`relay`;',
      'label: "T3 Connect", // protected in a/peer.ts',
    ].join("\n");
    const result = substituteText(source, "a/peer.ts", fixture);
    expect(result.count).toBe(3);
    expect(result.text).toBe(
      [
        'const label = "B3 Connect";',
        'msg`Sign in to ${{ product: "B3 Connect" }}`;',
        'msg("Run `t3 connect link` to turn B3 Connect on.");',
        'T3CODE_CONNECT=1; <T3ConnectProfilePage />; path: "t3-connect"; console.error("[t3-connect]");',
        'gt({ context: "the T3 Connect relay" })`relay`;',
        'label: "T3 Connect", // protected in a/peer.ts',
      ].join("\n"),
    );
  });
});

describe("file selection", () => {
  it("matches globs on path segments", () => {
    expect(globToRegExp("packages/provider-*/src/**").test("packages/provider-pi/src/a/b.ts")).toBe(
      true,
    );
    expect(globToRegExp("packages/provider-*/src/**").test("packages/provider-pi/test/b.ts")).toBe(
      false,
    );
    expect(globToRegExp("**/*.test.*").test("apps/web/src/a.test.tsx")).toBe(true);
    expect(globToRegExp("**/translations/**").test("apps/web/src/i18n/translations/de.json")).toBe(
      true,
    );
  });

  it("never substitutes tests, catalogs, legacy profile names, or model-facing text", () => {
    const selected = selectSubstitutionFiles(
      [
        "apps/web/src/App.tsx",
        "apps/web/src/App.test.tsx",
        "apps/web/src/i18n/translations/de.json",
        "apps/desktop/src/app/DesktopUserData.ts",
        "apps/server/src/mcp/McpHttpServer.ts",
        "packages/provider-core/src/server/runtimeInstructions.ts",
        "packages/shared/src/forkNotice.ts",
        "docs/user/index.md",
      ],
      manifest,
    );
    expect(selected).toEqual(["apps/web/src/App.tsx"]);
  });
});

describe("applyPatch", () => {
  const patch = { file: "x.ts", find: 'SUFFIX = "Code"', replace: 'SUFFIX = "{{shortName}}"' };

  it("rewrites an anchor that matches exactly once", () => {
    expect(applyPatch('const SUFFIX = "Code";', patch, manifest)).toBe(
      'const SUFFIX = "Project Hub";',
    );
  });

  it("fails loudly when upstream drops or duplicates the anchor", () => {
    expect(() => applyPatch("nothing here", patch, manifest)).toThrow(/matched 0 times/);
    expect(() => applyPatch('SUFFIX = "Code" SUFFIX = "Code"', patch, manifest)).toThrow(
      /matched 2 times/,
    );
  });
});

describe("rekeyCatalogs", () => {
  const jsx = ["Open ", { c: "T3 Code", t: "b" }, " now"];
  const oldEn = { k1: "Restart T3 Code.", k2: "Keep me", k3: jsx, k4: "Quit" };
  const newEn = {
    n1: "Restart B3 Project Hub.",
    k2: "Keep me",
    n3: ["Open ", { c: "B3 Project Hub", t: "b" }, " now"],
    k4: "Quit",
  };

  it("moves brand translations to their new keys and leaves the rest untouched", () => {
    const { locales, moved } = rekeyCatalogs({
      app: "apps/web",
      oldEn,
      newEn,
      locales: {
        de: {
          k1: "T3 Code neu starten.",
          k2: "Behalte mich",
          k3: ["Öffne ", { c: "T3-Code-App", t: "b" }],
          k4: "Beenden",
        },
        ja: { k1: "再起動してください。", k2: "残す", k3: ["開く"], k4: "T3 Code を終了" },
      },
      manifest: fixture,
    });
    expect(moved).toBe(2);
    expect(locales.de).toEqual({
      n1: "B3 Project Hub neu starten.",
      k2: "Behalte mich",
      n3: ["Öffne ", { c: "B3-Project-Hub-App", t: "b" }],
      k4: "Beenden",
    });
    // Japanese drops the name in one string and adds it in another; both end up rebranded.
    expect(locales.ja).toEqual({
      n1: "再起動してください。",
      k2: "残す",
      n3: ["開く"],
      k4: "B3 Project Hub を終了",
    });
  });

  it("refuses an ambiguous or unexplained regeneration", () => {
    expect(() =>
      rekeyCatalogs({
        app: "apps/web",
        oldEn: { k1: "Restart T3 Code." },
        newEn: { a: "Restart B3 Project Hub.", b: "Restart B3 Project Hub." },
        locales: {},
        manifest: fixture,
      }),
    ).toThrow(/matched 2 regenerated keys/);
    expect(() =>
      rekeyCatalogs({
        app: "apps/web",
        oldEn: { k1: "Gone" },
        newEn: { z: "New" },
        locales: {},
        manifest: fixture,
      }),
    ).toThrow(/without a brand change[\s\S]*no source entry/);
  });

  it("moves T3 Connect translations, including German's hyphenated compounds", () => {
    const { locales, moved } = rekeyCatalogs({
      app: "apps/mobile",
      oldEn: { k1: "Sign in to T3 Connect.", k2: "Quit" },
      newEn: { n1: "Sign in to B3 Connect.", k2: "Quit" },
      locales: {
        de: { k1: "Bei T3 Connect anmelden.", k2: "T3-Connect-Konto beenden" },
        ja: { k1: "T3 Connect にサインイン", k2: "終了" },
      },
      manifest: fixture,
    });
    expect(moved).toBe(1);
    expect(locales.de).toEqual({ n1: "Bei B3 Connect anmelden.", k2: "B3-Connect-Konto beenden" });
    expect(locales.ja).toEqual({ n1: "B3 Connect にサインイン", k2: "終了" });
  });

  it("moves one English text kept under several keys only when its translations agree", () => {
    const input = {
      app: "apps/web",
      oldEn: { k1: "Sign in to T3 Connect", k2: "Sign in to T3 Connect" },
      newEn: { n1: "Sign in to B3 Connect", n2: "Sign in to B3 Connect" },
      manifest: fixture,
    };
    const agreeing = rekeyCatalogs({
      ...input,
      locales: { de: { k1: "Bei T3 Connect anmelden", k2: "Bei T3 Connect anmelden" } },
    });
    expect(agreeing.moved).toBe(2);
    expect(agreeing.locales.de).toEqual({
      n1: "Bei B3 Connect anmelden",
      n2: "Bei B3 Connect anmelden",
    });
    expect(() =>
      rekeyCatalogs({
        ...input,
        locales: { de: { k1: "Bei T3 Connect anmelden", k2: "T3 Connect: Anmelden" } },
      }),
    ).toThrow(/differing translations/);
  });

  it("keeps translations of English that still names the upstream", () => {
    const { locales } = rekeyCatalogs({
      app: "apps/desktop",
      oldEn: { k: "Migrate T3 Code (Alpha) data" },
      newEn: { k: "Migrate T3 Code (Alpha) data" },
      locales: { de: { k: "T3 Code (Alpha) migrieren" } },
      manifest: fixture,
    });
    expect(locales.de).toEqual({ k: "T3 Code (Alpha) migrieren" });
  });
});

describe("brand/brand.json", () => {
  it("only names files and anchors that exist in this tree", () => {
    for (const pattern of manifest.modelFacing) {
      const regex = globToRegExp(pattern);
      expect(
        tracked.some((file) => regex.test(file)),
        pattern,
      ).toBe(true);
    }
    for (const entry of [...manifest.protect, ...manifest.sentinels]) {
      expect(
        NodeFS.readFileSync(NodePath.join(repoRoot, entry.file), "utf8"),
        entry.file,
      ).toContain(entry.text);
    }
    for (const patch of manifest.patches) {
      const text = NodeFS.readFileSync(NodePath.join(repoRoot, patch.file), "utf8");
      expect(() => applyPatch(text, patch, manifest), patch.file).not.toThrow();
    }
    for (const file of tracked.filter((path) => path.startsWith("brand/files/"))) {
      const target = file.slice("brand/files/".length);
      expect(NodeFS.existsSync(NodePath.join(repoRoot, target)), target).toBe(true);
      expect(() =>
        renderTemplate(NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8"), manifest),
      ).not.toThrow();
    }
  });

  it("sends CLI installs, the SSH runner's install and server updates to this fork's releases", () => {
    const file = "packages/shared/src/cliRelease.ts";
    const patched = manifest.patches
      .filter((patch) => patch.file === file)
      .reduce(
        (text, patch) => applyPatch(text, patch, manifest),
        NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8"),
      );
    expect(patched).toContain(
      `export const CLI_RELEASE_REPOSITORY: string = "${manifest.releaseRepository}";`,
    );
    // Upstream's name stays only for the comparison that turns npm lookups off.
    expect(patched.match(/pingdotgg/gu)).toHaveLength(1);
    expect(patched).toContain(
      "CLI_RELEASES_ON_NPM = CLI_RELEASE_REPOSITORY === UPSTREAM_CLI_RELEASE_REPOSITORY;",
    );
    expect(manifest.urls.releases).toBe(
      `https://github.com/${manifest.releaseRepository}/releases`,
    );
    // A second hard-coded repository in any of these would escape the overlay.
    for (const consumer of [
      "packages/ssh/src/tunnel.ts",
      "apps/desktop/src/ssh/DesktopSshEnvironment.ts",
      "apps/server/src/cloud/pinnedRuntime.ts",
      "apps/server/src/cloud/selfUpdate.ts",
      "apps/server/src/cloud/bootService.ts",
      "apps/server/src/cli/update.ts",
      "apps/mobile/src/features/settings/environment-maintenance.ts",
    ]) {
      expect(
        NodeFS.readFileSync(NodePath.join(repoRoot, consumer), "utf8"),
        consumer,
      ).not.toContain("pingdotgg");
    }
  });

  it("checks the release repository in the source itself, whatever the marker says", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-release-source-"));
    try {
      for (const file of [
        FORK_NOTICE_SOURCE,
        "brand/brand.json",
        "packages/shared/src/cliRelease.ts",
      ]) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
        NodeFS.copyFileSync(NodePath.join(repoRoot, file), NodePath.join(root, file));
      }
      expect(releaseRepositoryProblem(root)).toContain(manifest.releaseRepository);
      const source = NodePath.join(root, "packages/shared/src/cliRelease.ts");
      const patch = manifest.patches.find(
        (entry) => entry.file === "packages/shared/src/cliRelease.ts",
      )!;
      NodeFS.writeFileSync(
        source,
        applyPatch(NodeFS.readFileSync(source, "utf8"), patch, manifest),
      );
      expect(releaseRepositoryProblem(root)).toBeNull();

      // Upstream's assignment live, the fork's only in a comment, as the review reproduced.
      const upstream = NodeFS.readFileSync(
        NodePath.join(repoRoot, "packages/shared/src/cliRelease.ts"),
        "utf8",
      );
      const forkLine = renderTemplate(patch.replace, manifest);
      for (const tampered of [
        upstream.replace(patch.find, `${patch.find}\n// ${forkLine}`),
        upstream.replace(patch.find, `${patch.find}\n/*\n${forkLine}\n*/`),
        upstream.replace(patch.find, `${patch.find} // ${forkLine}`),
        // Two live declarations do not compile, and neither one is trusted.
        upstream.replace(patch.find, `${forkLine}\n${patch.find}`),
      ]) {
        NodeFS.writeFileSync(source, tampered);
        expect(releaseRepositoryProblem(root)).toContain(manifest.releaseRepository);
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a release repository that is upstream's or not an owner/repo slug", () => {
    for (const releaseRepository of [
      "pingdotgg/t3code",
      "PingDotGG/T3Code",
      "https://github.com/a/b",
      "",
    ]) {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-release-repo-"));
      try {
        NodeFS.mkdirSync(NodePath.join(root, "brand"));
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, FORK_NOTICE_SOURCE)), {
          recursive: true,
        });
        NodeFS.copyFileSync(
          NodePath.join(repoRoot, FORK_NOTICE_SOURCE),
          NodePath.join(root, FORK_NOTICE_SOURCE),
        );
        const json = JSON.parse(
          NodeFS.readFileSync(NodePath.join(repoRoot, "brand/brand.json"), "utf8"),
        ) as Record<string, unknown>;
        NodeFS.writeFileSync(
          NodePath.join(root, "brand/brand.json"),
          JSON.stringify({ ...json, releaseRepository }),
        );
        expect(() => readManifest(root), releaseRepository).toThrow(/releaseRepository/u);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("rebrands the stack-rebase author and carries no obsolete public-flavor Clerk or telemetry hacks", () => {
    const patched = (file: string) =>
      manifest.patches
        .filter((patch) => patch.file === file)
        .reduce(
          (text, patch) => applyPatch(text, patch, manifest),
          NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8"),
        );

    for (const removedPatchTarget of [
      "apps/web/src/components/clerk/clerkAppearance.ts",
      "apps/web/src/components/clerk/ElectronManagedAuthShell.tsx",
      "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
      "packages/shared/src/otelEnvironment.ts",
      "apps/web/src/cloud/publicConfig.ts",
      "apps/server/src/serverSettings.ts",
    ]) {
      expect(
        manifest.patches.some((patch) => patch.file === removedPatchTarget),
        removedPatchTarget,
      ).toBe(false);
    }

    const stackRebase = "packages/source-control-github/src/server/githubStackRebase.ts";
    expect(patched(stackRebase)).toContain(`GIT_CONFIG_VALUE_1: "${manifest.displayName}",`);
    expect(patched(stackRebase)).not.toContain("t3.codes");

    const starPrompt = "apps/web/src/components/GitHubStarPrompt.tsx";
    const starPromptOverlaid = substituteText(patched(starPrompt), starPrompt, manifest).text;
    expect(patched("packages/client-runtime/src/githubStarPrompt.ts")).toContain(
      `const GITHUB_STAR_PROMPT_REPOSITORY = "${manifest.releaseRepository}";`,
    );
    expect(starPromptOverlaid).not.toContain("pingdotgg/t3code");
    expect(starPromptOverlaid).toContain(`Enjoying ${manifest.displayName}?`);
    expect(starPromptOverlaid).toContain(`It really helps ${manifest.displayName} grow.`);

    const modelFacing = new Set(selectModelFacingFiles(tracked, manifest));
    const files = manifest.patches.map((patch) => patch.file);
    expect(files.filter((file) => modelFacing.has(file))).toEqual([]);
  });

  it("keeps every model-facing file that names the upstream out of the substitution", () => {
    const modelFacing = selectModelFacingFiles(tracked, manifest).filter((file) =>
      NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8").includes(manifest.upstreamName),
    );
    expect(modelFacing.length).toBeGreaterThan(5);
    const substituted = new Set(selectSubstitutionFiles(tracked, manifest));
    expect(modelFacing.filter((file) => substituted.has(file))).toEqual([]);
  });

  it("takes the product name and notice from the trunk fork notice, so a rename is one edit", () => {
    const raw = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, "brand/brand.json"), "utf8"),
    );
    for (const key of [
      "displayName",
      "upstreamName",
      "connectName",
      "upstreamConnectName",
      "accountName",
      "upstreamAccountName",
      "notice",
      "connectLabel",
    ]) {
      expect(raw, key).not.toHaveProperty(key);
    }
    expect(manifest.displayName).toBe(FORK_PRODUCT_NAME);
    expect(manifest.upstreamName).toBe(FORK_UPSTREAM_NAME);
    expect(brandPhrases(manifest)).toEqual([
      [FORK_UPSTREAM_NAME, FORK_PRODUCT_NAME],
      [FORK_UPSTREAM_CONNECT_NAME, FORK_CONNECT_NAME],
      [FORK_UPSTREAM_ACCOUNT_NAME, FORK_ACCOUNT_NAME],
      ["T3 account", "B3 account"],
    ]);
    expect(renderTemplate("{{connectNameHyphenated}}", manifest)).toBe("B3-Connect");
    expect(manifest.notice).toBe(forkNoticeText());
  });

  it("runs env and release-notes from a fresh checkout before `vp i`", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-nodeps-"));
    try {
      for (const path of [
        "package.json",
        "brand",
        "scripts/lib",
        "scripts/projectHub",
        FORK_NOTICE_SOURCE,
      ]) {
        NodeFS.cpSync(NodePath.join(repoRoot, path), NodePath.join(base, path), {
          recursive: true,
          filter: (source) => !source.includes("node_modules"),
        });
      }
      const cli = (...args: string[]) =>
        NodeChildProcess.spawnSync(
          process.execPath,
          ["scripts/projectHub/brand-overlay.ts", ...args],
          { cwd: base, encoding: "utf8" },
        );
      const env = cli("env");
      expect(env.stderr).toBe("");
      expect(env.status).toBe(0);
      expect(env.stdout).toContain("export T3CODE_DESKTOP_APP_ID=");
      expect(env.stdout).toContain("unset T3CODE_DESKTOP_EXTRA_URL_SCHEMES");
      const removedFlavor = cli("env", "--flavor", "public");
      expect(removedFlavor.status).toBe(1);
      expect(removedFlavor.stderr).toContain("--flavor is no longer supported");
      const notes = cli("release-notes");
      expect(notes.status).toBe(0);
      expect(notes.stdout).toContain(forkNoticeText());
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("ends each notice sentence with a single period", () => {
    for (const text of [
      forkNoticeText(),
      relayNoticeText("https://relay.t3.codes") ?? "",
      relayNoticeText("https://relay.example.test") ?? "",
    ]) {
      expect(text).not.toMatch(/\.\./u);
      expect(text).toMatch(/[^.]\.$/u);
    }
  });

  // A text the substitution would otherwise rewrite: persisted ownership markers (the t3 launcher)
  // and everything that crosses to an agent or provider (Ben's rule: those keep saying T3 Code).
  it("leaves every protected and agent-bound literal byte-identical after substitution", () => {
    const substituted = new Set(selectSubstitutionFiles(tracked, manifest));
    for (const entry of [...manifest.protect, ...manifest.sentinels]) {
      const text = NodeFS.readFileSync(NodePath.join(repoRoot, entry.file), "utf8");
      const applied = substituted.has(entry.file)
        ? substituteText(text, entry.file, manifest).text
        : text;
      expect(applied, `${entry.file}: ${entry.text}`).toContain(entry.text);
    }
    for (const file of [
      "packages/provider-acp/src/server/mcpOverAcpBridge.ts",
      "packages/provider-muse/src/server/textGeneration.ts",
      "apps/server/src/auth/McpOAuth.ts",
      "apps/server/src/feedback/FeedbackReport.ts",
      "apps/server/src/cli/acpMcpBridge.ts",
      "apps/server/src/cli/thread.ts",
    ]) {
      expect(substituted.has(file), file).toBe(false);
    }
  });

  // TRADEMARK.md protects "T3 Connect"; branded copy must not use it for this fork's relay.
  it("renames every T3 Connect a branded client shows, and keeps upstream's relay attribution", () => {
    const substituted = selectSubstitutionFiles(tracked, manifest);
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8");
    const named = substituted.filter((file) => read(file).includes(FORK_UPSTREAM_CONNECT_NAME));
    for (const prefix of ["apps/web/", "apps/mobile/", "packages/client-runtime/"]) {
      expect(named.filter((file) => file.startsWith(prefix)).length, prefix).toBeGreaterThan(5);
    }
    const cliCommands = (text: string) => text.match(/\bt3 connect\b/gu)?.length ?? 0;
    for (const file of named) {
      const before = read(file);
      const after = substituteText(before, file, manifest).text;
      expect(substituteText(after, file, manifest).count, file).toBe(0);
      expect(cliCommands(after), file).toBe(cliCommands(before));
    }

    const sessionStore = substituteText(
      read("apps/server/src/auth/SessionStore.ts"),
      "apps/server/src/auth/SessionStore.ts",
      manifest,
    ).text;
    expect(sessionStore).toContain(`CLOUD_CONNECT_DISPLAY_LABEL = "${FORK_CONNECT_NAME}"`);

    // Wrapped JSX text splits a name across lines, out of the substitution's sight.
    expect(countSplitUpstream("through T3\n      Connect. T3 Connect, T3  Code", manifest)).toBe(1);
    const patchedFiles = new Set(manifest.patches.map((patch) => patch.file));
    for (const file of substituted.filter((path) => /\bT3\s*$/mu.test(read(path)))) {
      const patched = manifest.patches
        .filter((patch) => patch.file === file)
        .reduce((text, patch) => applyPatch(text, patch, manifest), read(file));
      expect(countSplitUpstream(patched, manifest), file).toBe(0);
    }
    expect(patchedFiles).toContain("apps/web/src/components/clerk/T3ConnectUserProfilePage.tsx");

    const relayErrors = substituteText(
      read("packages/client-runtime/src/relay/errorPresentation.ts"),
      "packages/client-runtime/src/relay/errorPresentation.ts",
      manifest,
    ).text;
    expect(relayErrors).toContain("This B3 Connect relay restricts access to approved accounts.");
    expect(relayErrors).toContain("The environment's B3 Connect tunnel is still being set up.");

    // Factual attribution: the hosted T3 relay is upstream's T3 Connect, run by T3 Tools.
    expect(substituted).not.toContain(FORK_NOTICE_SOURCE);
    expect(relayNoticeText("https://relay.t3.codes")).toContain(
      `Uses the ${FORK_UPSTREAM_CONNECT_NAME} relay run by T3 Tools, Inc.`,
    );
    // Agent-bound text keeps upstream's names, like it keeps "T3 Code".
    expect(substituted).not.toContain("apps/server/src/triage/triagePrompt.ts");
    expect(read("apps/server/src/triage/triagePrompt.ts")).toContain(FORK_UPSTREAM_CONNECT_NAME);

    // T3 Account / T3 account rebrand on mobile onboarding, settings, and CLI without touching T3 Chat.
    const mobileOnboarding = substituteText(
      read("apps/mobile/src/features/cloud/ConnectOnboardingRouteScreen.tsx"),
      "apps/mobile/src/features/cloud/ConnectOnboardingRouteScreen.tsx",
      manifest,
    ).text;
    expect(mobileOnboarding).toContain(
      'Sign in to your B3 account to set up ${{ product: "B3 Connect" }}.',
    );
    expect(mobileOnboarding).not.toContain("T3 account");

    const mobileSettings = substituteText(
      read("apps/mobile/src/features/settings/SettingsRouteScreen.tsx"),
      "apps/mobile/src/features/settings/SettingsRouteScreen.tsx",
      manifest,
    ).text;
    expect(mobileSettings).toContain("B3 Account");
    expect(mobileSettings).not.toContain("T3 Account");

    const cliUp = substituteText(
      read("apps/server/src/cli/up.ts"),
      "apps/server/src/cli/up.ts",
      manifest,
    ).text;
    expect(cliUp).toContain("Allow access through B3 Connect with your B3 account.");
    expect(cliUp).not.toContain("T3 account");

    const sshNotice = substituteText(
      read("apps/web/src/components/settings/SshConnectOnboardingNotice.tsx"),
      "apps/web/src/components/settings/SshConnectOnboardingNotice.tsx",
      manifest,
    ).text;
    expect(sshNotice).toContain("Turn on B3 Connect");
    expect(sshNotice).toContain("t3 connect");
    expect(sshNotice).toContain("b3 connect");
    expect(sshNotice).not.toContain("T3 Connect");

    const managedRelay = substituteText(
      read("packages/client-runtime/src/relay/managedRelay.ts"),
      "packages/client-runtime/src/relay/managedRelay.ts",
      manifest,
    ).text;
    expect(managedRelay).toContain("Could not read linked T3 Chat account.");

    // Non-English localeVariants rebrand T3 Account / T3 account without colliding with T3 Chat.
    const rekeyed = rekeyCatalogs({
      app: "apps/mobile",
      oldEn: {
        a1: "T3 Account",
        a2: ["Sign in to your T3 account to set up ", ["product"], "."],
        c1: "Could not read linked T3 Chat account.",
      },
      newEn: {
        n1: "B3 Account",
        n2: ["Sign in to your B3 account to set up ", ["product"], "."],
        c1: "Could not read linked T3 Chat account.",
      },
      locales: {
        de: {
          a1: "T3-Konto",
          a2: ["Melde dich bei deinem T3-Konto an, um ", ["product"], " einzurichten."],
          c1: "Das verknüpfte T3-Chat-Konto konnte nicht gelesen werden.",
        },
        fr: {
          a1: "Compte T3",
          a2: ["Connectez-vous à votre compte T3 pour configurer ", ["product"], "."],
          c1: "Impossible de lire le compte T3 Chat associé.",
        },
        es: {
          a1: "Cuenta de T3",
          a2: ["Inicia sesión en tu cuenta de T3 para configurar ", ["product"], "."],
          c1: "No se pudo leer la cuenta de T3 Chat vinculada.",
        },
        pl: {
          a1: "Konto T3",
          a2: ["Zaloguj się do swojego konta T3, aby skonfigurować ", ["product"], "."],
          c1: "Nie udało się odczytać powiązanego konta T3 Chat.",
        },
        ru: {
          a1: "Аккаунт T3",
          a2: ["Войдите в аккаунт T3, чтобы настроить ", ["product"], "."],
          c1: "Не удалось прочитать привязанный аккаунт T3 Chat.",
        },
      },
      manifest,
    });
    expect(rekeyed.moved).toBe(2);
    expect(rekeyed.locales.de).toEqual({
      n1: "B3-Konto",
      n2: ["Melde dich bei deinem B3-Konto an, um ", ["product"], " einzurichten."],
      c1: "Das verknüpfte T3-Chat-Konto konnte nicht gelesen werden.",
    });
    expect(rekeyed.locales.fr).toEqual({
      n1: "Compte B3",
      n2: ["Connectez-vous à votre compte B3 pour configurer ", ["product"], "."],
      c1: "Impossible de lire le compte T3 Chat associé.",
    });
    expect(rekeyed.locales.es).toEqual({
      n1: "Cuenta de B3",
      n2: ["Inicia sesión en tu cuenta de B3 para configurar ", ["product"], "."],
      c1: "No se pudo leer la cuenta de T3 Chat vinculada.",
    });
    expect(rekeyed.locales.pl).toEqual({
      n1: "Konto B3",
      n2: ["Zaloguj się do swojego konta B3, aby skonfigurować ", ["product"], "."],
      c1: "Nie udało się odczytać powiązanego konta T3 Chat.",
    });
    expect(rekeyed.locales.ru).toEqual({
      n1: "Аккаунт B3",
      n2: ["Войдите в аккаунт B3, чтобы настроить ", ["product"], "."],
      c1: "Не удалось прочитать привязанный аккаунт T3 Chat.",
    });
  });

  it("keeps the t3 launcher marker, so the rebranded app takes over the launcher Nightly wrote", () => {
    const file = "apps/desktop/src/app/DesktopCliShim.ts";
    const marker = (source: string) => /export const MARKER = (".*");/u.exec(source)?.[1];
    const trunk = NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8");
    const overlaid = substituteText(trunk, file, manifest).text;
    expect(overlaid).not.toBe(trunk);
    // Nightly's launcher embeds trunk's marker; install() and isOurLink() test `includes(MARKER)`.
    const nightlyLauncher = `#!/bin/sh\n# ${JSON.parse(marker(trunk)!)}\nexec nightly\n`;
    expect(nightlyLauncher.includes(JSON.parse(marker(overlaid)!))).toBe(true);
  });
});

describe("brandOverlayEnv", () => {
  it("names the desktop overlay keys the single flavor clears", () => {
    expect(brandOverlayClearedDesktopEnv(brandOverlayEnv(manifest))).toEqual([
      "T3CODE_DESKTOP_USER_DATA_DIR",
      "T3CODE_DESKTOP_DEFAULT_BASE_DIR",
      "T3CODE_DESKTOP_EXTRA_URL_SCHEMES",
    ]);
  });

  it("produces desktop env with replace mode and only the projecthub URL scheme", () => {
    const env = brandOverlayEnv(manifest);
    const desktopOverlay = resolvePersonalDesktopBuildOverlay({
      ...env.desktop,
      HOME: "/Users/dev",
    });
    expect(desktopOverlay).toMatchObject({
      mode: "replace",
      appId: "com.bglick13.projecthub",
      productName: "B3 Project Hub",
      urlSchemes: ["projecthub"],
      runtimeOverlay: {
        mode: "replace",
        appId: "com.bglick13.projecthub",
        productName: "B3 Project Hub",
        urlScheme: "projecthub",
      },
    });
    expect(desktopOverlay?.runtimeOverlay?.extraUrlSchemes).toBeUndefined();
    expect(env.mobile).toMatchObject({
      T3CODE_MOBILE_URL_SCHEME: "projecthub",
      T3CODE_MOBILE_APP_NAME: "Project Hub",
    });
  });
});

describe("worktree guards", () => {
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

  const makeRepo = (base: string, name: string) => {
    const dir = NodePath.join(base, name);
    NodeFS.mkdirSync(dir);
    git(dir, "init", "-q");
    NodeFS.writeFileSync(NodePath.join(dir, "a.txt"), "a");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a");
    return dir;
  };

  const withCi = (value: string | undefined, body: () => void) => {
    const previous = process.env.CI;
    if (value === undefined) delete process.env.CI;
    else process.env.CI = value;
    try {
      body();
    } finally {
      if (previous === undefined) delete process.env.CI;
      else process.env.CI = previous;
    }
  };

  it("accepts a main checkout only with --in-place under CI, and never the invoking or primary one", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-guard-"));
    try {
      const clone = makeRepo(base, "clone");
      const primary = makeRepo(base, "primary");
      const linked = NodePath.join(base, "primary-linked");
      git(primary, "worktree", "add", "-q", "--detach", linked);

      withCi("true", () => {
        // CI=true alone no longer opens the guard.
        expect(() => assertDisposableWorktree(clone, repoRoot)).toThrow(/main checkout/);
        expect(() => assertDisposableWorktree(clone, repoRoot, { inPlace: true })).not.toThrow();
        // A disposable CI clone brands itself: the script runs from the clone it rewrites.
        expect(() => assertDisposableWorktree(clone, clone, { inPlace: true })).not.toThrow();
        expect(() => assertDisposableWorktree(clone, clone)).toThrow(/running this script/);
        // A checkout with linked worktrees is someone's primary checkout, not a CI clone.
        expect(() => assertDisposableWorktree(primary, repoRoot, { inPlace: true })).toThrow(
          /main checkout/,
        );
        expect(() => assertDisposableWorktree(primary, primary, { inPlace: true })).toThrow(
          /main checkout/,
        );
        expect(() => assertDisposableWorktree(linked, linked, { inPlace: true })).toThrow(
          /running this script/,
        );
        // Nor the main checkout of the repository the script runs from.
        expect(() => assertDisposableWorktree(primary, linked, { inPlace: true })).toThrow(
          /running this script|main checkout/,
        );
      });
      withCi(undefined, () => {
        expect(() => assertDisposableWorktree(clone, repoRoot, { inPlace: true })).toThrow(
          /needs CI=true/,
        );
        expect(() => assertDisposableWorktree(clone, clone, { inPlace: true })).toThrow(
          /needs CI=true/,
        );
      });
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects a stale overlay or one whose applied files changed", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-fresh-"));
    try {
      const repo = makeRepo(base, "repo");
      NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "branded");
      const marker = {
        manifestSha256: manifestSha256(manifest),
        baseCommit: git(repo, "rev-parse", "HEAD").trim(),
        touched: ["a.txt"],
        contentSha256: hashFiles(repo, ["a.txt"]),
        counts: {},
        identifierShaped: [],
      };
      expect(overlayFreshnessProblems(repo, marker, manifest)).toEqual([]);

      // e.g. an upstream Dock icon restored over the generated one.
      NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "a");
      expect(overlayFreshnessProblems(repo, marker, manifest)).toEqual([
        "a.txt: differs from what apply wrote",
      ]);
      NodeFS.rmSync(NodePath.join(repo, "a.txt"));
      expect(overlayFreshnessProblems(repo, marker, manifest)).toEqual([
        "a.txt: differs from what apply wrote",
      ]);
      NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "branded");

      expect(
        overlayFreshnessProblems(repo, marker, { ...manifest, shortName: "Hub" }).join("\n"),
      ).toMatch(/different brand manifest/);
      expect(
        overlayFreshnessProblems(repo, { ...marker, baseCommit: "0".repeat(40) }, manifest).join(
          "\n",
        ),
      ).toMatch(/but HEAD is/);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("accepts only a clean, unbranded linked worktree", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-guard-"));
    try {
      const main = makeRepo(base, "main");
      expect(() => assertDisposableWorktree(main, repoRoot)).toThrow(/main checkout/);

      const linked = NodePath.join(base, "linked");
      git(main, "worktree", "add", "-q", "--detach", linked);
      expect(() => assertDisposableWorktree(linked, linked)).toThrow(/running this script/);
      expect(() => assertDisposableWorktree(linked, repoRoot)).not.toThrow();

      NodeFS.writeFileSync(NodePath.join(linked, "a.txt"), "changed");
      expect(() => assertDisposableWorktree(linked, repoRoot)).toThrow(/uncommitted/);
      git(linked, "checkout", "--", "a.txt");
      NodeFS.writeFileSync(NodePath.join(linked, MARKER_FILE), "{}");
      expect(() => assertDisposableWorktree(linked, repoRoot)).toThrow(/already has/);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("lets build scripts accept only dirt the overlay recorded", () => {
    const marker = { touched: ["apps/web/src/a.ts"] };
    expect(isBrandOverlayOnlyDirt(marker, ["apps/web/src/a.ts", MARKER_FILE])).toBe(true);
    expect(isBrandOverlayOnlyDirt(marker, ["apps/web/src/b.ts"])).toBe(false);
    expect(isBrandOverlayOnlyDirt(undefined, [])).toBe(false);
    expect(parsePorcelainPaths("M apps/a.ts\n M apps/b.ts\n?? .brand-overlay.json\n")).toEqual([
      "apps/a.ts",
      "apps/b.ts",
      ".brand-overlay.json",
    ]);
  });
});
