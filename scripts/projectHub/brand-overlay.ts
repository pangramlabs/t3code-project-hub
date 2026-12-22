#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot build tool over a throwaway worktree; synchronous Node APIs keep it small.
//
// Rebrands a disposable build worktree from brand/brand.json. Trunk keeps upstream's "T3 Code"
// source; only the overlaid copy says the fork's name. See the Hub artifact `rebrand-overlay-design`.
//
//   node scripts/projectHub/brand-overlay.ts apply [--worktree <dir>] [--in-place]
//   node scripts/projectHub/brand-overlay.ts verify --worktree <dir> [--skip-typecheck]
//   node scripts/projectHub/brand-overlay.ts env
//   node scripts/projectHub/brand-overlay.ts preview --out <dir>
//   node scripts/projectHub/brand-overlay.ts release-notes
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { encodePngIco, WINDOWS_ICON_SIZES } from "../lib/icon-export.ts";
import { PERSONAL_DESKTOP_OVERLAY_ENV_VARS } from "./desktop-overlay-env.ts";

export const MARKER_FILE = ".brand-overlay.json";
// Not imported from fork-safety.ts: `env` and `release-notes` run before `vp i`, without effect.
const UPSTREAM_RELEASE_REPOSITORY = "pingdotgg/t3code";

export interface BrandPatch {
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  readonly count?: number;
}

export interface BrandLiteral {
  readonly file: string;
  readonly text: string;
}

export interface BrandDesktopIdentity {
  readonly mode: "replace" | "coexist";
  readonly appId: string;
  readonly urlSchemes: ReadonlyArray<string>;
  readonly userDataDir?: string;
  readonly defaultBaseDir?: string;
}

export interface BrandManifest {
  /** These seven are read from packages/shared/src/forkNotice.ts, the one place the names and copy live. */
  readonly displayName: string;
  readonly upstreamName: string;
  readonly connectName: string;
  readonly upstreamConnectName: string;
  readonly accountName: string;
  readonly upstreamAccountName: string;
  readonly notice: string;
  readonly shortName: string;
  readonly urls: Readonly<Record<string, string>>;
  /** GitHub `owner/repo` whose Releases carry the CLI archives that installs, the SSH runner and updates download. */
  readonly releaseRepository: string;
  readonly localeVariants: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>>;
  readonly scopes: ReadonlyArray<string>;
  readonly exclude: ReadonlyArray<string>;
  readonly modelFacing: ReadonlyArray<string>;
  readonly protect: ReadonlyArray<BrandLiteral>;
  readonly sentinels: ReadonlyArray<BrandLiteral>;
  readonly patches: ReadonlyArray<BrandPatch>;
  readonly desktop: BrandDesktopIdentity;
  readonly mobile?: { readonly scheme: string };
}

export interface BrandMarker {
  readonly manifestSha256: string;
  readonly baseCommit: string;
  readonly touched: ReadonlyArray<string>;
  /** What apply wrote to each touched file, so verify catches a later edit or a restored upstream asset. */
  readonly contentSha256: Readonly<Record<string, string>>;
  readonly counts: Readonly<Record<string, number>>;
  readonly identifierShaped: ReadonlyArray<string>;
}

const readJson = (file: string): unknown => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const writeJson = (file: string, value: unknown) =>
  NodeFS.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

export const FORK_NOTICE_SOURCE = "packages/shared/src/forkNotice.ts";

/**
 * The fork's name and English notice, read from {@link FORK_NOTICE_SOURCE} as text so this CLI runs
 * before `vp i` (importing it would pull in gt-i18n). A test pins this to the module's own output.
 */
type ForkIdentityKey =
  | "displayName"
  | "upstreamName"
  | "connectName"
  | "upstreamConnectName"
  | "accountName"
  | "upstreamAccountName"
  | "notice";

export function readForkIdentity(repoRoot: string): Pick<BrandManifest, ForkIdentityKey> {
  const source = NodeFS.readFileSync(NodePath.join(repoRoot, FORK_NOTICE_SOURCE), "utf8");
  const find = (pattern: RegExp, what: string) => {
    const value = pattern.exec(source)?.[1];
    if (value === undefined) throw new Error(`${FORK_NOTICE_SOURCE}: could not read ${what}.`);
    return value;
  };
  const constant = (name: string) =>
    find(new RegExp(`\\bconst ${name} = "([^"\\\\]+)";`, "u"), name);
  const upstreamName = constant("FORK_UPSTREAM_NAME");
  const company = constant("FORK_UPSTREAM_COMPANY");
  const template = find(/\bconst FORK_NOTICE = msg`([^`\\]+)`/u, "FORK_NOTICE");
  return {
    displayName: constant("FORK_PRODUCT_NAME"),
    upstreamName,
    connectName: constant("FORK_CONNECT_NAME"),
    upstreamConnectName: constant("FORK_UPSTREAM_CONNECT_NAME"),
    accountName: constant("FORK_ACCOUNT_NAME"),
    upstreamAccountName: constant("FORK_UPSTREAM_ACCOUNT_NAME"),
    notice: template
      .replaceAll("${{ upstream: FORK_UPSTREAM_NAME }}", upstreamName)
      .replaceAll("${{ company: FORK_UPSTREAM_COMPANY }}", company),
  };
}

export function readManifest(repoRoot: string): BrandManifest {
  const manifest: BrandManifest = {
    ...(readJson(NodePath.join(repoRoot, "brand/brand.json")) as Omit<
      BrandManifest,
      ForkIdentityKey
    >),
    ...readForkIdentity(repoRoot),
  };
  if (typeof manifest.shortName !== "string" || manifest.shortName.trim() === "") {
    throw new Error("brand/brand.json: shortName must be a non-empty string.");
  }
  if (
    typeof manifest.releaseRepository !== "string" ||
    !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(manifest.releaseRepository) ||
    manifest.releaseRepository.toLowerCase() === UPSTREAM_RELEASE_REPOSITORY
  ) {
    throw new Error(
      `brand/brand.json: releaseRepository must be this fork's "owner/repo", not ${UPSTREAM_RELEASE_REPOSITORY}.`,
    );
  }
  if (brandPhrases(manifest).some(([, replacement]) => namesUpstream(replacement, manifest))) {
    throw new Error(
      "FORK_PRODUCT_NAME, FORK_CONNECT_NAME, and FORK_ACCOUNT_NAME must not contain an upstream name.",
    );
  }
  if (!manifest.desktop) {
    throw new Error("brand/brand.json: desktop is required.");
  }
  return manifest;
}

/** Fills `{{<manifest string>}}` such as `{{displayName}}`, `{{urls.<name>}}`, and `{{<key>Hyphenated}}`. */
export function renderTemplate(text: string, manifest: BrandManifest): string {
  return text.replace(/\{\{([A-Za-z.]+)\}\}/gu, (whole, key: string) => {
    const hyphenated = /^(.+)Hyphenated$/u.exec(key)?.[1];
    if (hyphenated !== undefined) {
      return renderTemplate(`{{${hyphenated}}}`, manifest).replaceAll(" ", "-");
    }
    if (key.startsWith("urls.")) {
      const url = manifest.urls[key.slice("urls.".length)];
      if (url === undefined) throw new Error(`Unknown brand template ${whole}.`);
      return url;
    }
    const value = (manifest as unknown as Record<string, unknown>)[key];
    if (typeof value !== "string") throw new Error(`Unknown brand template ${whole}.`);
    return value;
  });
}

export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      const slashAfter = pattern[index + 2] === "/";
      source += slashAfter ? "(?:.*/)?" : ".*";
      index += slashAfter ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u");
}

const matchesAny = (file: string, patterns: ReadonlyArray<RegExp>) =>
  patterns.some((pattern) => pattern.test(file));

/** Files the phrase substitution may rewrite: in a scope, not excluded, not model-facing. */
export function selectSubstitutionFiles(
  files: ReadonlyArray<string>,
  manifest: BrandManifest,
): ReadonlyArray<string> {
  const scopes = manifest.scopes.map(globToRegExp);
  const skipped = [...manifest.exclude, ...manifest.modelFacing].map(globToRegExp);
  return files.filter((file) => matchesAny(file, scopes) && !matchesAny(file, skipped));
}

export function selectModelFacingFiles(
  files: ReadonlyArray<string>,
  manifest: BrandManifest,
): ReadonlyArray<string> {
  const modelFacing = manifest.modelFacing.map(globToRegExp);
  return files.filter((file) => matchesAny(file, modelFacing));
}

const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;

/** Each upstream name the overlay replaces, with the fork's name for it. */
export function brandPhrases(
  manifest: Pick<
    BrandManifest,
    | "upstreamName"
    | "displayName"
    | "upstreamConnectName"
    | "connectName"
    | "upstreamAccountName"
    | "accountName"
  >,
): ReadonlyArray<readonly [upstream: string, replacement: string]> {
  const lowerAccount = (value: string) => value.replace(/ Account$/u, " account");
  return [
    [manifest.upstreamName, manifest.displayName],
    [manifest.upstreamConnectName, manifest.connectName],
    [manifest.upstreamAccountName, manifest.accountName],
    [lowerAccount(manifest.upstreamAccountName), lowerAccount(manifest.accountName)],
  ];
}

const namesUpstream = (text: string, manifest: BrandManifest) =>
  brandPhrases(manifest).some(([upstream]) => text.includes(upstream));

const countUpstream = (text: string, manifest: BrandManifest) =>
  brandPhrases(manifest).reduce((sum, [upstream]) => sum + countOccurrences(text, upstream), 0);

/** Upstream names a line break splits, which the literal substitution cannot see (wrapped JSX text). */
export function countSplitUpstream(text: string, manifest: BrandManifest): number {
  return brandPhrases(manifest).reduce((sum, [upstream]) => {
    const words = upstream.split(" ").map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    return sum + (text.match(new RegExp(words.join("[ \\t]*\\n\\s*"), "gu"))?.length ?? 0);
  }, 0);
}

const rebrandText = (text: string, manifest: BrandManifest) =>
  brandPhrases(manifest).reduce(
    (result, [upstream, replacement]) => result.replaceAll(upstream, replacement),
    text,
  );

// GT hashes `context` into a string's key but never shows it, so rewriting it would move keys
// whose English did not change.
const GT_CONTEXT = /(?:\$context:\s*|\bcontext:\s*|\bcontext=)(["'`])(?:(?!\1).)*\1/gu;

/** Replaces the exact upstream names, leaving this file's protected literals byte-identical. */
export function substituteText(
  text: string,
  file: string,
  manifest: BrandManifest,
): { readonly text: string; readonly count: number } {
  const literals = [
    ...manifest.protect.filter((entry) => entry.file === file).map((entry) => entry.text),
    ...new Set(text.match(GT_CONTEXT) ?? []),
  ];
  let masked = text;
  literals.forEach((literal, index) => {
    masked = masked.replaceAll(literal, `\u0000BRAND${index}\u0000`);
  });
  const count = countUpstream(masked, manifest);
  let replaced = rebrandText(masked, manifest);
  literals.forEach((literal, index) => {
    replaced = replaced.replaceAll(`\u0000BRAND${index}\u0000`, literal);
  });
  return { text: replaced, count };
}

/** An anchored find/replace that fails loudly when upstream drifts. */
export function applyPatch(text: string, patch: BrandPatch, manifest: BrandManifest): string {
  const expected = patch.count ?? 1;
  const found = countOccurrences(text, patch.find);
  if (found !== expected) {
    throw new Error(
      `Patch anchor ${JSON.stringify(patch.find)} in ${patch.file} matched ${found} times, expected ${expected}. Upstream changed; update brand/brand.json.`,
    );
  }
  return text.replaceAll(patch.find, renderTemplate(patch.replace, manifest));
}

const IDENTIFIER_SHAPED = /(?:name|title|client|agent|author|prefix|id|service)\s*[:=]/iu;

export function identifierShapedLines(
  file: string,
  text: string,
  names: ReadonlyArray<string>,
): string[] {
  return text
    .split("\n")
    .flatMap((line, index) =>
      names.some((name) => line.includes(name)) && IDENTIFIER_SHAPED.test(line)
        ? [`${file}:${index + 1}: ${line.trim()}`]
        : [],
    );
}

type Catalog = Record<string, unknown>;

/**
 * GT keys are hashes of the English text, so rewriting English moves keys. Each old brand key
 * must map to exactly one regenerated key with the substituted text; translations follow it.
 */
export function rekeyCatalogs(input: {
  readonly app: string;
  readonly oldEn: Catalog;
  readonly newEn: Catalog;
  readonly locales: Readonly<Record<string, Catalog>>;
  readonly manifest: BrandManifest;
}): { readonly locales: Record<string, Catalog>; readonly moved: number } {
  const { app, oldEn, newEn, manifest } = input;
  const subst = (json: string) => rebrandText(json, manifest);
  const newKeysByText = new Map<string, string[]>();
  for (const [key, value] of Object.entries(newEn)) {
    const text = JSON.stringify(value);
    newKeysByText.set(text, [...(newKeysByText.get(text) ?? []), key]);
  }

  const moves = new Map<string, string>();
  const problems: string[] = [];
  const oldKeysByNewText = new Map<string, string[]>();
  for (const [oldKey, value] of Object.entries(oldEn)) {
    if (Object.hasOwn(newEn, oldKey)) continue;
    const text = JSON.stringify(value);
    if (!namesUpstream(text, manifest)) {
      problems.push(`${app}: ${oldKey} ${text} left the catalog without a brand change.`);
      continue;
    }
    const newText = subst(text);
    oldKeysByNewText.set(newText, [...(oldKeysByNewText.get(newText) ?? []), oldKey]);
  }
  for (const [newText, oldKeys] of oldKeysByNewText) {
    const matches = (newKeysByText.get(newText) ?? []).filter((key) => !Object.hasOwn(oldEn, key));
    const label = `${app}: ${oldKeys.join(", ")} ${JSON.stringify(oldEn[oldKeys[0]!])}`;
    if (matches.length !== oldKeys.length) {
      problems.push(
        `${label} matched ${matches.length} regenerated keys, expected exactly ${oldKeys.length}.`,
      );
      continue;
    }
    // One English text under several keys (another GT context, or JSX and a string) can pair in
    // any order only when every locale translates those keys the same way.
    const interchangeable = Object.values(input.locales).every(
      (catalog) => new Set(oldKeys.map((key) => JSON.stringify(catalog[key]))).size === 1,
    );
    if (!interchangeable) {
      problems.push(`${label} has differing translations, so its regenerated keys are ambiguous.`);
      continue;
    }
    oldKeys.forEach((oldKey, index) => moves.set(oldKey, matches[index]!));
  }
  const movedTargets = new Set(moves.values());
  for (const key of Object.keys(newEn)) {
    if (!Object.hasOwn(oldEn, key) && !movedTargets.has(key)) {
      problems.push(`${app}: regenerated key ${key} has no source entry to inherit from.`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));

  const locales: Record<string, Catalog> = {};
  for (const [locale, catalog] of Object.entries(input.locales)) {
    const variants = manifest.localeVariants[locale] ?? [];
    const rebrand = (value: unknown) => {
      let json = subst(JSON.stringify(value));
      for (const [find, replace] of variants) {
        json = json.replaceAll(find, renderTemplate(replace, manifest));
      }
      return JSON.parse(json) as unknown;
    };
    const next: Catalog = {};
    for (const [key, value] of Object.entries(catalog)) {
      const movedTo = moves.get(key);
      if (movedTo !== undefined) {
        next[movedTo] = rebrand(value);
      } else if (Object.hasOwn(newEn, key)) {
        // A translation can name the product where its English does not; English that still
        // says the upstream name is protected, so its translation stays too.
        next[key] = namesUpstream(JSON.stringify(newEn[key]), manifest) ? value : rebrand(value);
      }
    }
    locales[locale] = next;
  }
  return { locales, moved: moves.size };
}

export interface BrandEnv {
  readonly desktop: Readonly<Record<string, string>>;
  readonly mobile: Readonly<Record<string, string>>;
}

/** The T-207/T-208 identity overlay env. Desktop overlay keys it omits must be unset. */
export function brandOverlayEnv(manifest: BrandManifest): BrandEnv {
  const { desktop, mobile } = manifest;
  const [primaryScheme, ...extraSchemes] = desktop.urlSchemes;
  const desktopEnv: Record<string, string> = {
    T3CODE_DESKTOP_COEXIST: desktop.mode === "coexist" ? "1" : "0",
    T3CODE_DESKTOP_APP_ID: desktop.appId,
    T3CODE_DESKTOP_PRODUCT_NAME: manifest.displayName,
    T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
  };
  if (primaryScheme) desktopEnv.T3CODE_DESKTOP_URL_SCHEME = primaryScheme;
  if (extraSchemes.length > 0) desktopEnv.T3CODE_DESKTOP_EXTRA_URL_SCHEMES = extraSchemes.join(",");
  if (desktop.userDataDir) desktopEnv.T3CODE_DESKTOP_USER_DATA_DIR = desktop.userDataDir;
  if (desktop.defaultBaseDir) desktopEnv.T3CODE_DESKTOP_DEFAULT_BASE_DIR = desktop.defaultBaseDir;
  const mobileEnv: Record<string, string> = mobile
    ? {
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_APP_NAME: manifest.shortName,
        T3CODE_MOBILE_URL_SCHEME: mobile.scheme,
      }
    : {};
  return { desktop: desktopEnv, mobile: mobileEnv };
}

const MOBILE_OVERLAY_ENV_VARS = [
  "T3CODE_MOBILE_PERSONAL_OVERLAY",
  "T3CODE_MOBILE_APP_NAME",
  "T3CODE_MOBILE_URL_SCHEME",
] as const;

/** Desktop overlay env keys the manifest leaves unset; callers clear them so stale shell env cannot leak in. */
export function brandOverlayClearedDesktopEnv(env: BrandEnv): ReadonlyArray<string> {
  return PERSONAL_DESKTOP_OVERLAY_ENV_VARS.filter((key) => !Object.hasOwn(env.desktop, key));
}

/** The block every fork GitHub Release body starts with (#44's release workflow prints it). */
export function releaseNotesNotice(manifest: BrandManifest): string {
  return `> **${manifest.displayName}** · ${manifest.notice}\n> Source: ${manifest.urls.repository ?? ""}\n`;
}

/** True when every uncommitted path is one this overlay wrote, so build scripts can accept the tree. */
export function isBrandOverlayOnlyDirt(
  marker: Pick<BrandMarker, "touched"> | undefined,
  porcelainPaths: ReadonlyArray<string>,
): boolean {
  if (!marker) return false;
  const touched = new Set([...marker.touched, MARKER_FILE]);
  return porcelainPaths.every((file) => touched.has(file));
}

export function readBrandMarker(repoRoot: string): BrandMarker | undefined {
  const file = NodePath.join(repoRoot, MARKER_FILE);
  return NodeFS.existsSync(file) ? (readJson(file) as BrandMarker) : undefined;
}

/** Paths from `git status --porcelain`, tolerating callers that trimmed the first status column. */
export function parsePorcelainPaths(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => /^[ MTADRCU?!]{1,2} (.+)$/u.exec(line)?.[1]?.replace(/^"|"$/gu, ""))
    .filter((file): file is string => file !== undefined && file.length > 0);
}

interface IconTarget {
  readonly path: string;
  readonly render: () => Promise<Buffer>;
}

const BRAND_INDIGO = "#4F46E5";

async function loadSharp() {
  return (await import("sharp")).default;
}

export async function iconTargets(brandDir: string): Promise<ReadonlyArray<IconTarget>> {
  const sharp = await loadSharp();
  const svg = (name: string) => NodeFS.readFileSync(NodePath.join(brandDir, name), "utf8");
  const macos = svg("icon-macos.svg");
  const square = svg("icon-square.svg");
  const glyph = svg("glyph.svg");
  const mono = glyph.replaceAll("#FBBF24", "#FFFFFF");
  // The thin orbit ring blurs the glyph at favicon sizes.
  const small = square.replace(/\s*<circle[^>]*stroke-opacity="0\.28"[^>]*\/>/u, "");
  const gradient = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${BRAND_INDIGO}"/><stop offset="1" stop-color="#0D9488"/></linearGradient></defs><rect width="1024" height="1024" fill="url(#bg)"/></svg>`;
  const png = (source: string, size: number) =>
    sharp(Buffer.from(source), { density: 300 }).resize(size, size).png().toBuffer();
  const opaque = (source: string, size: number) =>
    sharp(Buffer.from(source), { density: 300 })
      .resize(size, size)
      .flatten({ background: BRAND_INDIGO })
      .removeAlpha()
      .png()
      .toBuffer();
  const ico = async (source: string, sizes: ReadonlyArray<number>) =>
    encodePngIco(
      await Promise.all(sizes.map(async (size) => ({ size, contents: await png(source, size) }))),
    );

  const targets: IconTarget[] = [];
  for (const [dir, prefix, webPrefix] of [
    ["assets/prod", "black", "t3-black"],
    ["assets/nightly", "nightly", "nightly"],
  ] as const) {
    targets.push(
      { path: `${dir}/${prefix}-macos-1024.png`, render: () => png(macos, 1024) },
      { path: `${dir}/${prefix}-universal-1024.png`, render: () => png(macos, 1024) },
      { path: `${dir}/${prefix}-ios-1024.png`, render: () => opaque(square, 1024) },
      {
        path: `${dir}/${prefix === "black" ? "t3-black" : prefix}-windows.ico`,
        render: () => ico(macos, WINDOWS_ICON_SIZES),
      },
      { path: `${dir}/${webPrefix}-web-favicon.ico`, render: () => ico(small, [16, 32, 48]) },
      { path: `${dir}/${webPrefix}-web-favicon-16x16.png`, render: () => png(small, 16) },
      { path: `${dir}/${webPrefix}-web-favicon-32x32.png`, render: () => png(small, 32) },
      { path: `${dir}/${webPrefix}-web-apple-touch-180.png`, render: () => opaque(square, 180) },
      { path: `${dir}/${webPrefix}-web-icon-192x192.png`, render: () => png(square, 192) },
      { path: `${dir}/${webPrefix}-web-icon-512x512.png`, render: () => png(square, 512) },
    );
  }
  targets.push(
    { path: "apps/web/public/favicon.ico", render: () => ico(small, [16, 32, 48]) },
    { path: "apps/web/public/favicon-16x16.png", render: () => png(small, 16) },
    { path: "apps/web/public/favicon-32x32.png", render: () => png(small, 32) },
    { path: "apps/web/public/apple-touch-icon.png", render: () => opaque(square, 180) },
    { path: "apps/web/public/icon-192x192.png", render: () => png(square, 192) },
    { path: "apps/web/public/icon-512x512.png", render: () => png(square, 512) },
    // T-208's default personal TestFlight icon path.
    { path: "assets/personal-hub/hub-ios-1024.png", render: () => opaque(square, 1024) },
    { path: "apps/mobile/assets/android-icon-foreground.png", render: () => png(glyph, 432) },
    {
      path: "apps/mobile/assets/android-icon-background-dev.png",
      render: () => png(gradient, 432),
    },
    {
      path: "apps/mobile/assets/android-icon-background-nightly.png",
      render: () => png(gradient, 432),
    },
    { path: "apps/mobile/assets/android-icon-mark.png", render: () => png(mono, 432) },
    { path: "apps/mobile/assets/android-notification-icon.png", render: () => png(mono, 96) },
    { path: "apps/mobile/assets/android-splash-icon-dev.png", render: () => png(glyph, 1152) },
    { path: "apps/mobile/assets/android-splash-icon-nightly.png", render: () => png(glyph, 1152) },
    { path: "apps/mobile/assets/android-splash-icon-prod.png", render: () => png(glyph, 1152) },
  );
  return targets;
}

async function writeIcons(brandDir: string, root: string): Promise<string[]> {
  const written: string[] = [];
  for (const target of await iconTargets(brandDir)) {
    const destination = NodePath.join(root, target.path);
    if (!NodeFS.existsSync(NodePath.dirname(destination))) {
      throw new Error(`Icon target directory for ${target.path} is missing; upstream moved it.`);
    }
    NodeFS.writeFileSync(destination, await target.render());
    written.push(target.path);
  }
  return written;
}

/** Renders every icon PNG into `outDir` plus a labelled contact sheet for visual QA. */
export async function writeContactSheet(brandDir: string, outDir: string): Promise<string> {
  const sharp = await loadSharp();
  NodeFS.mkdirSync(outDir, { recursive: true });
  const cells: Array<{ label: string; image: Buffer; pixelated: boolean }> = [];
  for (const target of await iconTargets(brandDir)) {
    if (!target.path.endsWith(".png") || target.path.startsWith("apps/web/public")) continue;
    if (target.path.startsWith("assets/nightly")) continue;
    const image = await target.render();
    NodeFS.writeFileSync(NodePath.join(outDir, target.path.replaceAll("/", "__")), image);
    const { width } = await sharp(image).metadata();
    cells.push({
      label: `${NodePath.basename(target.path)} (${width}px)`,
      image,
      pixelated: false,
    });
    if (width <= 32) {
      cells.push({ label: `${width}px at 6x`, image, pixelated: true });
    }
  }
  const cell = 220;
  const columns = 5;
  const rows = Math.ceil(cells.length / columns);
  const composites = await Promise.all(
    cells.map(async (entry, index) => {
      const { width } = await sharp(entry.image).metadata();
      const size = entry.pixelated ? Math.min(width * 6, 180) : Math.min(width, 180);
      const input = await sharp(entry.image)
        .resize(size, size, { kernel: entry.pixelated ? "nearest" : "lanczos3" })
        .png()
        .toBuffer();
      const left = (index % columns) * cell + Math.round((cell - size) / 2);
      const top = Math.floor(index / columns) * (cell + 24) + Math.round((cell - size) / 2);
      return { input, left, top };
    }),
  );
  const labels = cells
    .map((entry, index) => {
      const x = (index % columns) * cell + cell / 2;
      const y = Math.floor(index / columns) * (cell + 24) + cell + 14;
      return `<text x="${x}" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#333" text-anchor="middle">${entry.label}</text>`;
    })
    .join("");
  const width = columns * cell;
  const height = rows * (cell + 24);
  const background = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#d9d9de"/>${labels}</svg>`;
  const sheet = NodePath.join(outDir, "contact-sheet.png");
  await sharp(Buffer.from(background)).composite(composites).png().toFile(sheet);
  return sheet;
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  options: { readonly allowFailure?: boolean } = {},
) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(
      `${command} ${args.join(" ")} failed in ${cwd} (exit ${result.status}):\n${result.stdout}${result.stderr}`,
    );
  }
  return result;
}

const git = (cwd: string, ...args: string[]) => run("git", args, cwd).stdout.trim();

const sha256 = (data: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export const hashFiles = (root: string, files: ReadonlyArray<string>) =>
  Object.fromEntries(
    files.map((file) => [file, sha256(NodeFS.readFileSync(NodePath.join(root, file)))]),
  );

export const manifestSha256 = (manifest: BrandManifest) => sha256(JSON.stringify(manifest));

const gitPath = (cwd: string, flag: string) =>
  NodeFS.realpathSync(NodePath.resolve(cwd, git(cwd, "rev-parse", flag)));

/**
 * Refuses anything but a clean, unbranded, linked worktree. `inPlace` (CI only) also accepts a
 * standalone clone with no linked worktrees, even when this script runs from it; otherwise the
 * checkout running this script and a developer's main checkout never pass.
 */
export function assertDisposableWorktree(
  target: string,
  scriptRepoRoot: string,
  options: { readonly inPlace?: boolean } = {},
): void {
  if (options.inPlace && process.env.CI !== "true") {
    throw new Error("--in-place is only for disposable CI checkouts; it needs CI=true.");
  }
  const resolved = NodeFS.realpathSync(target);
  const scriptRoot = NodeFS.realpathSync(scriptRepoRoot);
  const sameRoot = resolved === scriptRoot;
  const gitDir = gitPath(resolved, "--git-dir");
  const commonDir = gitPath(resolved, "--git-common-dir");
  if (sameRoot && !(options.inPlace && gitDir === commonDir)) {
    throw new Error(`${resolved} is the checkout running this script; pass a separate worktree.`);
  }
  if (gitDir === commonDir) {
    const hasLinkedWorktrees =
      git(resolved, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length > 1;
    if (
      !options.inPlace ||
      hasLinkedWorktrees ||
      (!sameRoot && commonDir === gitPath(scriptRoot, "--git-common-dir"))
    ) {
      throw new Error(
        `${resolved} is a main checkout. Apply the overlay only to a linked worktree (or, in CI, a standalone clone with --in-place).`,
      );
    }
  }
  if (NodeFS.existsSync(NodePath.join(resolved, MARKER_FILE))) {
    throw new Error(`${resolved} already has ${MARKER_FILE}; make a fresh worktree.`);
  }
  if (git(resolved, "status", "--porcelain").length > 0) {
    throw new Error(`${resolved} has uncommitted changes; the overlay needs a clean tree.`);
  }
}

const I18N_APPS: Record<string, readonly [string, ...string[]]> = {
  "apps/web": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/mobile": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/desktop": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
};

/** Same scan as `scripts/i18n-check.ts`: generate only the source catalog, into a temp dir. */
function generateEnglishCatalog(appDir: string): Catalog {
  const [command, ...args] =
    I18N_APPS[NodePath.relative(NodePath.resolve(appDir, "../.."), appDir)]!;
  const config = readJson(NodePath.join(appDir, "gt.config.json")) as {
    defaultLocale: string;
    files: { gt: { output: string } };
  };
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-overlay-"));
  try {
    const tmpConfig = NodePath.join(tmp, "gt.config.json");
    writeJson(tmpConfig, {
      ...config,
      locales: [],
      files: { gt: { output: `${tmp}/[locale].json` } },
    });
    run(command, [...args, "--config", tmpConfig], appDir);
    return readJson(NodePath.join(tmp, `${config.defaultLocale}.json`)) as Catalog;
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

function catalogPaths(appDir: string) {
  const config = readJson(NodePath.join(appDir, "gt.config.json")) as {
    defaultLocale: string;
    locales: string[];
    files: { gt: { output: string } };
  };
  const dir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
  return {
    en: NodePath.join(dir, `${config.defaultLocale}.json`),
    locales: Object.fromEntries(
      config.locales.map((locale) => [locale, NodePath.join(dir, `${locale}.json`)]),
    ),
  };
}

export async function applyOverlay(input: {
  readonly worktree: string;
  readonly scriptRepoRoot: string;
  readonly inPlace?: boolean;
  readonly log?: (line: string) => void;
}): Promise<BrandMarker> {
  const log = input.log ?? console.log;
  const root = NodeFS.realpathSync(input.worktree);
  assertDisposableWorktree(root, input.scriptRepoRoot, { inPlace: input.inPlace === true });
  const manifest = readManifest(root);
  if (!NodeFS.existsSync(NodePath.join(root, "node_modules"))) {
    log("Installing dependencies (vp i) so the GT catalogs can be regenerated…");
    run("vp", ["i"], root);
  }
  const touched = new Set<string>();
  const counts: Record<string, number> = {};
  const identifierShaped: string[] = [];
  const oldEnglish = Object.fromEntries(
    Object.keys(I18N_APPS).map((app) => [
      app,
      readJson(catalogPaths(NodePath.join(root, app)).en) as Catalog,
    ]),
  );

  for (const file of await writeIcons(NodePath.join(root, "brand"), root)) touched.add(file);
  counts.icons = touched.size;

  const filesDir = NodePath.join(root, "brand/files");
  const replacements = run("git", ["ls-files", "brand/files"], root)
    .stdout.split("\n")
    .filter(Boolean);
  for (const source of replacements) {
    const target = NodePath.relative("brand/files", source);
    if (!NodeFS.existsSync(NodePath.join(root, target))) {
      throw new Error(`brand/files/${target} replaces a file upstream no longer has.`);
    }
    const text = NodeFS.readFileSync(NodePath.join(filesDir, target), "utf8");
    NodeFS.writeFileSync(NodePath.join(root, target), renderTemplate(text, manifest));
    touched.add(target);
  }
  counts.replacedFiles = replacements.length;

  for (const patch of manifest.patches) {
    const file = NodePath.join(root, patch.file);
    NodeFS.writeFileSync(file, applyPatch(NodeFS.readFileSync(file, "utf8"), patch, manifest));
    touched.add(patch.file);
  }
  counts.patches = manifest.patches.length;

  const tracked = run("git", ["ls-files"], root).stdout.split("\n").filter(Boolean);
  let substituted = 0;
  for (const file of selectSubstitutionFiles(tracked, manifest)) {
    const absolute = NodePath.join(root, file);
    const text = NodeFS.readFileSync(absolute, "utf8");
    if (!namesUpstream(text, manifest)) continue;
    const result = substituteText(text, file, manifest);
    if (result.count === 0) continue;
    NodeFS.writeFileSync(absolute, result.text);
    touched.add(file);
    substituted += result.count;
    identifierShaped.push(
      ...identifierShapedLines(
        file,
        result.text,
        brandPhrases(manifest).map(([, replacement]) => replacement),
      ),
    );
  }
  counts.substitutions = substituted;

  for (const app of Object.keys(I18N_APPS)) {
    const appDir = NodePath.join(root, app);
    const paths = catalogPaths(appDir);
    const newEn = generateEnglishCatalog(appDir);
    const { locales, moved } = rekeyCatalogs({
      app,
      oldEn: oldEnglish[app]!,
      newEn,
      locales: Object.fromEntries(
        Object.entries(paths.locales).map(([locale, file]) => [locale, readJson(file) as Catalog]),
      ),
      manifest,
    });
    writeJson(paths.en, newEn);
    for (const [locale, catalog] of Object.entries(locales))
      writeJson(paths.locales[locale]!, catalog);
    for (const file of [paths.en, ...Object.values(paths.locales)]) {
      touched.add(NodePath.relative(root, file));
    }
    counts[`${app}:rekeyed`] = moved;
  }

  const sortedTouched = [...touched].toSorted();
  const marker: BrandMarker = {
    manifestSha256: manifestSha256(manifest),
    baseCommit: git(root, "rev-parse", "HEAD"),
    touched: sortedTouched,
    contentSha256: hashFiles(root, sortedTouched),
    counts,
    identifierShaped,
  };
  writeJson(NodePath.join(root, MARKER_FILE), marker);
  log(`Applied the brand overlay to ${root}.`);
  log(JSON.stringify(counts, null, 2));
  log(`Identifier-shaped substitutions to review (${identifierShaped.length}):`);
  for (const line of identifierShaped) log(`  ${line}`);
  return marker;
}

export interface VerifyReport {
  readonly problems: ReadonlyArray<string>;
  readonly residual: Readonly<Record<string, number>>;
}

/** The marker matches this HEAD and manifest, and every file still holds what apply wrote. */
export function overlayFreshnessProblems(
  root: string,
  marker: BrandMarker,
  manifest: BrandManifest,
): string[] {
  const problems: string[] = [];
  const head = git(root, "rev-parse", "HEAD");
  if (marker.baseCommit !== head) {
    problems.push(`${MARKER_FILE} was applied on ${marker.baseCommit}, but HEAD is ${head}.`);
  }
  if (marker.manifestSha256 !== manifestSha256(manifest)) {
    problems.push(`${MARKER_FILE} was applied from a different brand manifest; re-apply.`);
  }
  const hashes = marker.contentSha256 ?? {};
  for (const file of marker.touched) {
    const absolute = NodePath.join(root, file);
    const actual = NodeFS.existsSync(absolute) ? sha256(NodeFS.readFileSync(absolute)) : "missing";
    if (hashes[file] !== actual) problems.push(`${file}: differs from what apply wrote`);
  }
  return problems;
}

/** Text checks only (no child builds): freshness, applied bytes, residual phrase, sentinels, model-facing bytes, touched set. */
export function verifyOverlayText(root: string): VerifyReport {
  const manifest = readManifest(root);
  const marker = readBrandMarker(root);
  const problems: string[] = [];
  if (!marker) return { problems: [`${MARKER_FILE} is missing; run apply first.`], residual: {} };

  problems.push(...overlayFreshnessProblems(root, marker, manifest));

  const tracked = run("git", ["ls-files"], root).stdout.split("\n").filter(Boolean);
  const residual: Record<string, number> = { protected: 0 };
  for (const file of selectSubstitutionFiles(tracked, manifest)) {
    const text = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    const split = countSplitUpstream(text, manifest);
    if (split > 0) {
      problems.push(
        `${file}: ${split} upstream names split across lines; patch them in brand.json`,
      );
    }
    if (!namesUpstream(text, manifest)) continue;
    const unprotected = substituteText(text, file, manifest).count;
    residual.protected! += countUpstream(text, manifest) - unprotected;
    if (unprotected > 0) problems.push(`${file}: ${unprotected} unprotected upstream names`);
  }

  for (const app of Object.keys(I18N_APPS)) {
    const paths = catalogPaths(NodePath.join(root, app));
    const en = readJson(paths.en) as Catalog;
    for (const [locale, file] of Object.entries(paths.locales)) {
      const catalog = readJson(file) as Catalog;
      const leftovers = Object.entries(catalog).filter(
        ([key, value]) =>
          namesUpstream(JSON.stringify(value), manifest) &&
          !namesUpstream(JSON.stringify(en[key]), manifest),
      );
      if (leftovers.length > 0) {
        problems.push(`${app}/${locale}: ${leftovers.length} translations still name the upstream`);
      }
    }
    residual[`${app}:en`] = Object.values(en).filter((value) =>
      namesUpstream(JSON.stringify(value), manifest),
    ).length;
  }

  for (const entry of [...manifest.protect, ...manifest.sentinels]) {
    const file = NodePath.join(root, entry.file);
    if (!NodeFS.existsSync(file) || !NodeFS.readFileSync(file, "utf8").includes(entry.text)) {
      problems.push(`${entry.file}: protected literal ${JSON.stringify(entry.text)} changed`);
    }
  }

  const changed = parsePorcelainPaths(run("git", ["status", "--porcelain"], root).stdout);
  const modelFacing = new Set(selectModelFacingFiles(tracked, manifest));
  residual.modelFacingFiles = modelFacing.size;
  for (const file of changed) {
    if (modelFacing.has(file)) problems.push(`${file}: model-facing file changed`);
  }
  if (!isBrandOverlayOnlyDirt(marker, changed)) {
    const unexpected = changed.filter(
      (file) => !marker.touched.includes(file) && file !== MARKER_FILE,
    );
    problems.push(`Changes the overlay did not record: ${unexpected.join(", ")}`);
  }
  return { problems, residual };
}

/** For build scripts: the overlay problems that must stop a build, or none. */
const RELEASE_REPOSITORY_SOURCE = "packages/shared/src/cliRelease.ts";

/** Why `root` would not install and update servers from brand.json's release repository. Reads the
 * value itself: with unrelated edits allowed, a stale marker proves nothing. */
export function releaseRepositoryProblem(root: string): string | null {
  let manifest: BrandManifest;
  let text: string;
  try {
    manifest = readManifest(root);
    text = NodeFS.readFileSync(NodePath.join(root, RELEASE_REPOSITORY_SOURCE), "utf8");
  } catch (error) {
    return `Could not check the release repository: ${error instanceof Error ? error.message : String(error)}`;
  }
  const patch = manifest.patches.find((entry) => entry.file === RELEASE_REPOSITORY_SOURCE);
  if (patch === undefined) return `brand/brand.json has no patch for ${RELEASE_REPOSITORY_SOURCE}.`;
  // Only a live declaration counts, so comments are dropped before looking.
  const live = text
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/u, "").trim())
    .filter((line) => /^export const CLI_RELEASE_REPOSITORY\b/u.test(line));
  return live.length === 1 && live[0] === renderTemplate(patch.replace, manifest).trim()
    ? null
    : `${RELEASE_REPOSITORY_SOURCE} does not declare ${manifest.releaseRepository} as its one release repository. Apply the brand overlay again.`;
}

export function brandOverlayBuildProblems(root: string): ReadonlyArray<string> {
  return verifyOverlayText(root).problems.map((problem) => `Brand overlay: ${problem}`);
}

export function verifyOverlay(
  root: string,
  options: { readonly typecheck: boolean },
): VerifyReport {
  const report = verifyOverlayText(root);
  const problems = [...report.problems];
  const i18n = run(process.execPath, ["scripts/i18n-check.ts"], root, { allowFailure: true });
  if (i18n.status !== 0) problems.push(`i18n:check failed:\n${i18n.stdout}${i18n.stderr}`);
  if (options.typecheck) {
    const typecheck = run("vp", ["exec", "effect-tsgo", "vp", "lint"], root, {
      allowFailure: true,
    });
    if (typecheck.status !== 0) {
      problems.push(
        `typecheck failed:\n${typecheck.stdout.slice(-8000)}${typecheck.stderr.slice(-4000)}`,
      );
    }
  }
  return { problems, residual: report.residual };
}

function readFlag(argv: ReadonlyArray<string>, flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
  return value;
}

function rejectRemovedFlavorFlag(argv: ReadonlyArray<string>): void {
  if (argv.some((arg) => arg === "--flavor" || arg.startsWith("--flavor="))) {
    throw new Error("--flavor is no longer supported; there is only one app flavor.");
  }
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const scriptRepoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const [command, ...rest] = argv;
  if (command === "env") {
    rejectRemovedFlavorFlag(rest);
    if (rest.length > 0) throw new Error(`Unexpected argument for env: ${rest[0]}`);
    const env = brandOverlayEnv(readManifest(scriptRepoRoot));
    const cleared = [
      ...brandOverlayClearedDesktopEnv(env),
      ...MOBILE_OVERLAY_ENV_VARS.filter((key) => !Object.hasOwn(env.mobile, key)),
    ];
    for (const key of cleared) console.log(`unset ${key}`);
    for (const [key, value] of Object.entries({ ...env.desktop, ...env.mobile })) {
      console.log(`export ${key}=${shellQuote(value)}`);
    }
    return 0;
  }
  if (command === "release-notes") {
    process.stdout.write(releaseNotesNotice(readManifest(scriptRepoRoot)));
    return 0;
  }
  if (command === "preview") {
    const out = readFlag(rest, "--out");
    if (!out) throw new Error("Pass --out <dir>.");
    console.log(
      await writeContactSheet(NodePath.join(scriptRepoRoot, "brand"), NodePath.resolve(out)),
    );
    return 0;
  }
  if (command === "apply") {
    rejectRemovedFlavorFlag(rest);
    const inPlace = rest.includes("--in-place");
    let worktree = readFlag(rest, "--worktree");
    if (inPlace && !worktree) throw new Error("--in-place needs --worktree <clone>.");
    if (!worktree) {
      const head = git(scriptRepoRoot, "rev-parse", "--short=12", "HEAD");
      worktree = NodePath.resolve(scriptRepoRoot, "..", `t3code-brand-${head}`);
      git(scriptRepoRoot, "worktree", "add", "--detach", worktree, "HEAD");
      console.log(`Created ${worktree}. Remove it with: git worktree remove --force ${worktree}`);
    }
    await applyOverlay({ worktree, scriptRepoRoot, inPlace });
    return 0;
  }
  if (command === "verify") {
    const worktree = readFlag(rest, "--worktree");
    if (!worktree) throw new Error("Pass --worktree <dir>.");
    const report = verifyOverlay(NodePath.resolve(worktree), {
      typecheck: !rest.includes("--skip-typecheck"),
    });
    console.log(JSON.stringify(report.residual, null, 2));
    if (report.problems.length > 0) {
      console.error(report.problems.join("\n"));
      return 1;
    }
    console.log("Brand overlay verified.");
    return 0;
  }
  console.error(
    "Usage: brand-overlay.ts apply [--worktree <dir>] [--in-place] | verify --worktree <dir> [--skip-typecheck] | env | preview --out <dir> | release-notes",
  );
  return 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
