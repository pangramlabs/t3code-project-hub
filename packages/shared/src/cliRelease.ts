import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compareSemverVersions } from "./semver.ts";

const UPSTREAM_CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";
// Widened to string: a fork's build replaces the value, and the comparison below must still compile.
export const CLI_RELEASE_REPOSITORY: string = UPSTREAM_CLI_RELEASE_REPOSITORY;
/** Only upstream also publishes `t3` to npm; a fork's releases exist only on GitHub. */
export const CLI_RELEASES_ON_NPM = CLI_RELEASE_REPOSITORY === UPSTREAM_CLI_RELEASE_REPOSITORY;

/** Legacy repository slugs that now redirect to a renamed release repository. */
const CLI_RELEASE_REPOSITORY_ALIASES: ReadonlyMap<string, string> = new Map([
  ["bglick13/t3code-project-hub", "pangramlabs/t3code-project-hub"],
]);

/** The repository a server installs and updates from. Older servers do not report one; they are upstream's. */
export function cliReleaseRepositoryOf(reported: string | undefined): string {
  return (reported ?? UPSTREAM_CLI_RELEASE_REPOSITORY).toLowerCase();
}

function canonicalCliReleaseRepository(repository: string): string {
  return CLI_RELEASE_REPOSITORY_ALIASES.get(repository) ?? repository;
}

/**
 * The repository a server installs from when a version resolved from `releaseRepository` is not
 * published there, or null when both are the same. A fork and upstream publish different versions,
 * so every path that sends a server a version or a track checks this with the server's own report.
 */
export function foreignCliReleaseRepository(
  serverRepository: string | undefined,
  releaseRepository: string | undefined,
): string | null {
  const repository = cliReleaseRepositoryOf(serverRepository);
  return canonicalCliReleaseRepository(repository) ===
    canonicalCliReleaseRepository(cliReleaseRepositoryOf(releaseRepository))
    ? null
    : repository;
}
/** `repository`'s public releases page; this build's own by default. */
export function cliReleasesPageUrl(repository: string = CLI_RELEASE_REPOSITORY): string {
  return `https://github.com/${repository}/releases`;
}
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
/** A fork release's stand-in for its npm manifest: `version` and `t3code.databaseMigration`. */
export const CLI_RELEASE_MANIFEST_FILE = "t3-manifest.json";
export const CLI_RELEASE_BASE_URL_ENV = "T3CODE_RELEASE_BASE_URL";

// Keep archive keys aligned with the Linux matrix, Windows ARM64 build, and cli_archive rows in release.yml,
// and with the SSH runner's host check in packages/ssh/src/tunnel.ts.
// Node single-executables do not support darwin-x64 and segfault at startup.
const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/** Use System32 bsdtar on Windows; Git-for-Windows GNU tar cannot open zip archives. */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `t3-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return `${(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL).replace(/\/+$/, "")}/v${version}`;
}

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
export function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/** A file of release `version`, from `baseUrl` laid out as GitHub's release downloads. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL, `v${version}`, fileName);
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** Whether updating between these versions crosses Stable and Nightly. Preview builds cross nothing.
 * Hosts refuse a crossing outside a track switch, which checks the database first. */
export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  const from = cliReleaseChannelOf(fromVersion);
  const to = cliReleaseChannelOf(toVersion);
  return from !== to && from !== "preview" && to !== "preview";
}

/** The desktop update track a build belongs to. Preview builds have no feed and read as Stable. */
export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

export function desktopDownloadPage(channel: "latest" | "nightly"): string {
  return channel === "nightly"
    ? "https://t3.codes/download?channel=nightly"
    : "https://t3.codes/download";
}

/**
 * The update feed file a desktop app on this platform reads, which an update mirror publishes at
 * its root beside the release's CLI archives.
 */
export function updateFeedFileName(
  channel: "latest" | "nightly",
  platform: NodeJS.Platform,
  arch: string,
): string {
  if (platform === "darwin") return `${channel}-mac.yml`;
  if (platform === "linux")
    return arch === "arm64" ? `${channel}-linux-arm64.yml` : `${channel}-linux.yml`;
  return `${channel}.yml`;
}

/** Whether a track switch may install `found` after its database check cleared `checked`: any build
 * on the switch's track at least as new, since later releases only add migrations. */
export function acceptsTrackSwitchRelease(
  found: string,
  channel: "latest" | "nightly",
  checked: string,
): boolean {
  return (
    cliReleaseChannelOf(found) === (channel === "nightly" ? "nightly" : "stable") &&
    compareSemverVersions(found, checked) >= 0
  );
}

export const CLI_RELEASE_INDEX_PAGE_SIZE = 100;

/** Read every page before picking: GitHub lists by creation date, and a backfill can bury the highest
 * version past the first page that has any match. */
export function cliReleaseIndexPageUrl(
  page: number,
  repository: string = CLI_RELEASE_REPOSITORY,
  pageSize = CLI_RELEASE_INDEX_PAGE_SIZE,
): string {
  return `https://api.github.com/repos/${repository}/releases?per_page=${pageSize}&page=${page}`;
}

/** Draft assets are not publicly downloadable; include them only when authenticated. Highest, not first: a backfilled older release lists first. */
export function newestCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
  }>,
  channel: CliReleaseChannel,
  options?: { readonly includeDrafts?: boolean },
): string | undefined {
  let newest: string | undefined;
  for (const release of releases) {
    if (release.draft && options?.includeDrafts !== true) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined || cliReleaseChannelOf(version) !== channel) continue;
    if (newest === undefined || compareSemverVersions(version, newest) > 0) newest = version;
  }
  return newest;
}

const NpmReleaseMigrationManifest = Schema.Struct({
  t3code: Schema.Struct({ databaseMigration: Schema.Int }),
});
const decodeNpmReleaseMigrationManifest = Schema.decodeUnknownOption(NpmReleaseMigrationManifest);

/** Highest database migration a release's server knows, from its npm `t3` manifest. */
export function npmReleaseDatabaseMigration(manifest: unknown): number | undefined {
  return Option.getOrUndefined(decodeNpmReleaseMigrationManifest(manifest))?.t3code
    .databaseMigration;
}
