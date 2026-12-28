// B3 Project Hub (fork) copy. The brand overlay leaves `**/forkNotice.*` alone, so these keep
// naming the upstream project and company even in a rebranded build.
import type { ServerAuthDescriptor } from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  CLI_RELEASE_REPOSITORY,
  CLI_RELEASES_ON_NPM,
  cliArchivePlatformKey,
  foreignCliReleaseRepository,
} from "./cliRelease.ts";
import { isT3RelayUrl } from "./relayUrl.ts";

/** The fork's name and notice live only here; the brand overlay (brand/brand.json) reads them. */
export const FORK_PRODUCT_NAME = "B3 Project Hub";
export const FORK_UPSTREAM_NAME = "T3 Code";
/** The remote-access feature's name in branded copy, and upstream's trademarked one it replaces. */
export const FORK_CONNECT_NAME = "B3 Connect";
export const FORK_UPSTREAM_CONNECT_NAME = "T3 Connect";
/** The account label in branded copy, and upstream's label it replaces (without touching "T3 Chat"). */
export const FORK_ACCOUNT_NAME = "B3 Account";
export const FORK_UPSTREAM_ACCOUNT_NAME = "T3 Account";
// No trailing period: the notices end their sentences after it.
export const FORK_UPSTREAM_COMPANY = "T3 Tools, Inc";
export const FORK_RELEASE_REPOSITORY = "pangramlabs/t3code-project-hub";
export const HUB_SERVER_SWITCH_COMMAND =
  "curl -fsSL https://b3hub.dev/install.sh | T3CODE_CHANNEL=nightly sh && ~/.local/bin/t3 service install";
const FORK_CONNECT_RELAY_COMPANY = "T3 Tools";
const HUB_VERSION_MARKER = /(?:^hub-|-hub(?:\.|$))/iu;

export type HubServerSwitchCheckConfig = {
  readonly environment: Pick<
    ExecutionEnvironmentDescriptor,
    "capabilities" | "platform" | "releaseRepository" | "serverVersion"
  >;
  readonly auth?: Pick<ServerAuthDescriptor, "policy" | "bootstrapMethods"> | undefined;
};

export interface HubServerSwitchCheckOptions {
  readonly isLocalDesktopBackend?: boolean | undefined;
}

function isForkServerDescriptor(
  environment: Pick<
    ExecutionEnvironmentDescriptor,
    "capabilities" | "releaseRepository" | "serverVersion"
  >,
): boolean {
  if (
    environment.capabilities.projectHub === true ||
    environment.capabilities.projectHubFederation === true
  ) {
    return true;
  }
  const reportedRepository = environment.releaseRepository?.trim().toLowerCase();
  if (reportedRepository) {
    if (foreignCliReleaseRepository(reportedRepository, FORK_RELEASE_REPOSITORY) === null) {
      return true;
    }
    if (
      !CLI_RELEASES_ON_NPM &&
      foreignCliReleaseRepository(reportedRepository, CLI_RELEASE_REPOSITORY) === null
    ) {
      return true;
    }
  }
  return HUB_VERSION_MARKER.test(environment.serverVersion);
}

function isDesktopManagedServerConfig(
  serverConfig: HubServerSwitchCheckConfig,
  options?: HubServerSwitchCheckOptions,
): boolean {
  if (options?.isLocalDesktopBackend === true) {
    return true;
  }
  const { capabilities } = serverConfig.environment;
  if (
    capabilities.serverSelfUpdate === "desktop-managed" ||
    capabilities.desktopAppUpdate === true
  ) {
    return true;
  }
  const auth = serverConfig.auth;
  return (
    auth?.policy === "desktop-managed-local" ||
    auth?.bootstrapMethods.includes("desktop-bootstrap") === true
  );
}

export function shouldShowHubServerSwitchNotice(
  serverConfig: HubServerSwitchCheckConfig | null | undefined,
  options?: HubServerSwitchCheckOptions,
): boolean {
  if (serverConfig == null) return false;
  const { environment } = serverConfig;
  if (
    (environment.platform.os !== "linux" && environment.platform.os !== "darwin") ||
    cliArchivePlatformKey(environment.platform.os, environment.platform.arch) === undefined
  ) {
    return false;
  }
  if (isForkServerDescriptor(environment)) {
    return false;
  }
  if (isDesktopManagedServerConfig(serverConfig, options)) {
    return false;
  }
  return true;
}

const FORK_NOTICE = msg`An unofficial fork based on the ${{ upstream: FORK_UPSTREAM_NAME }} source code. Not affiliated with ${{ company: FORK_UPSTREAM_COMPANY }}.`;

const CONNECT_RELAY_NOTICE = msg`Uses the ${{ relay: FORK_UPSTREAM_CONNECT_NAME }} relay run by ${{ company: FORK_UPSTREAM_COMPANY }}. ${{ product: FORK_PRODUCT_NAME }} is not affiliated with ${{ shortCompany: FORK_CONNECT_RELAY_COMPANY }}.`;

export function forkNoticeText(resolve: M = mSource): string {
  return resolve(FORK_NOTICE);
}

/** The relay line for a build's configured relay origin; `null` when it has none. */
export function relayNoticeText(
  relayUrl: string | null | undefined,
  resolve: M = mSource,
): string | null {
  if (!relayUrl) return null;
  if (isT3RelayUrl(relayUrl)) return resolve(CONNECT_RELAY_NOTICE);
  let host: string;
  try {
    host = new URL(relayUrl).host;
  } catch {
    return null;
  }
  return resolve(
    msg`Uses a self-hosted relay (${{ host }}). ${{ product: FORK_PRODUCT_NAME }} is not affiliated with ${{ shortCompany: FORK_CONNECT_RELAY_COMPANY }}.`,
  );
}
