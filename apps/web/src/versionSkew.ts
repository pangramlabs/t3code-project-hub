import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { CLI_RELEASE_REPOSITORY, foreignCliReleaseRepository } from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import { APP_VERSION } from "./branding";
import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import type { MessageResolver } from "./i18n/messages";

export interface VersionMismatch {
  readonly clientVersion: string;
  readonly serverVersion: string;
  readonly hint: string;
}

const VERSION_MISMATCH_DISMISSALS_STORAGE_KEY = "t3code:version-mismatch-dismissals:v1";

const dismissedServerUpdateFailures = new WeakSet<ServerUpdateState>();

export function isServerUpdateFailureDismissed(state: ServerUpdateState): boolean {
  return state.status === "failed" && dismissedServerUpdateFailures.has(state);
}

export function dismissServerUpdateFailure(state: ServerUpdateState): void {
  if (state.status === "failed") dismissedServerUpdateFailures.add(state);
}

const VersionMismatchDismissalsSchema = Schema.Struct({
  keys: Schema.Array(Schema.String),
});

type VersionMismatchDismissals = typeof VersionMismatchDismissalsSchema.Type;

function normalizeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function versionCore(version: string): string {
  return version.replace(/[-+].*$/, "");
}

export function resolveVersionMismatch(
  serverVersion: string | null | undefined,
  clientVersion: string = APP_VERSION,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  const normalizedClientVersion = normalizeVersion(clientVersion);
  const normalizedServerVersion = normalizeVersion(serverVersion);
  if (!normalizedClientVersion || !normalizedServerVersion) {
    return null;
  }

  const clientCore = versionCore(normalizedClientVersion);
  const serverCore = versionCore(normalizedServerVersion);
  // Builds of one train (nightly, a fork's `hub.N`) differ only after the core. Preview builds
  // are never offered as updates, so they compare by core.
  const clientTrain = parseSemver(normalizedClientVersion)?.prerelease[0];
  const compareFullVersions =
    clientTrain !== undefined &&
    clientTrain !== "preview" &&
    clientTrain === parseSemver(normalizedServerVersion)?.prerelease[0];
  const serverIsBehind =
    parseSemver(clientCore) && parseSemver(serverCore)
      ? compareSemverVersions(
          compareFullVersions ? normalizedServerVersion : serverCore,
          compareFullVersions ? normalizedClientVersion : clientCore,
        ) < 0
      : normalizedServerVersion !== normalizedClientVersion;
  if (!serverIsBehind) {
    return null;
  }

  return {
    clientVersion: normalizedClientVersion,
    serverVersion: normalizedServerVersion,
    hint: resolve(
      msg("Version mismatch. Try syncing the client and server to the same T3 Code version."),
    ),
  };
}

/** Null for a server on another release repository: this app's version is not published for it. */
export function resolveServerConfigVersionMismatch(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  if (
    serverConfig != null &&
    foreignCliReleaseRepository(
      serverConfig.environment.releaseRepository,
      CLI_RELEASE_REPOSITORY,
    ) !== null
  ) {
    return null;
  }
  return resolveVersionMismatch(serverConfig?.environment.serverVersion, APP_VERSION, resolve);
}

export function resolveServerSelfUpdateCapability(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): ServerSelfUpdateCapability | null {
  return serverConfig?.environment.capabilities.serverSelfUpdate ?? null;
}

export function supportsDesktopAppUpdate(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig?.environment.capabilities.desktopAppUpdate === true;
}

/** `releaseRepository` is where `targetVersion` came from; this app's own repository by default. */
export function manualServerUpdateCommand(
  targetVersion: string,
  installation?: ServerInstallation,
  releaseRepository: string = CLI_RELEASE_REPOSITORY,
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  if (installation?.kind === "t3-launcher") {
    // An inherited T3CODE_HOME would otherwise send the update to a home the launcher is not in.
    return `${quote(installation.launcher)} update --base-dir ${quote(installation.baseDir)} ${targetVersion}`;
  }
  // Only upstream publishes `t3` to npm; a fork's versions install from its GitHub releases.
  const fork = foreignCliReleaseRepository(releaseRepository, undefined);
  if (fork !== null) {
    return `curl -fsSL ${quote(`https://raw.githubusercontent.com/${fork}/main/scripts/install.sh`)} | T3CODE_VERSION=${quote(targetVersion)} T3CODE_RELEASE_BASE_URL=${quote(`https://github.com/${fork}/releases/download`)} sh`;
  }
  if (installation?.kind === "npm-global") {
    return `npm install --global --prefix ${quote(installation.prefix)} t3@${targetVersion}`;
  }
  const runner =
    installation?.kind === "pnpm-dlx" ? "pnpm dlx" : installation?.kind === "bunx" ? "bunx" : "npx";
  return `${runner} t3@${targetVersion}`;
}

export function buildVersionMismatchDismissalKey(
  environmentId: EnvironmentId,
  mismatch: Pick<VersionMismatch, "clientVersion" | "serverVersion">,
): string {
  return `${environmentId}:${mismatch.clientVersion}:${mismatch.serverVersion}`;
}

function readVersionMismatchDismissals(): VersionMismatchDismissals {
  try {
    return (
      getLocalStorageItem(
        VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
        VersionMismatchDismissalsSchema,
      ) ?? { keys: [] }
    );
  } catch (error) {
    console.error("Could not read version-mismatch dismissals.", error);
    return { keys: [] };
  }
}

function writeVersionMismatchDismissals(document: VersionMismatchDismissals): void {
  try {
    setLocalStorageItem(
      VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
      document,
      VersionMismatchDismissalsSchema,
    );
  } catch (error) {
    console.error("Could not persist version-mismatch dismissals.", error);
  }
}

export function isVersionMismatchDismissed(dismissalKey: string | null | undefined): boolean {
  if (!dismissalKey) {
    return false;
  }
  return readVersionMismatchDismissals().keys.includes(dismissalKey);
}

export function dismissVersionMismatch(dismissalKey: string | null | undefined): void {
  if (!dismissalKey) {
    return;
  }
  const document = readVersionMismatchDismissals();
  if (document.keys.includes(dismissalKey)) {
    return;
  }
  writeVersionMismatchDismissals({
    keys: [...document.keys, dismissalKey],
  });
}
