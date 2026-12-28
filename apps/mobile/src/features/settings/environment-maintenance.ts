import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CLI_RELEASE_INDEX_PAGE_SIZE,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  cliReleaseRepositoryOf,
  cliReleasesPageUrl,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { getMessages, msg } from "gt-react-native";
import * as Schema from "effect/Schema";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export function canUpdateEnvironmentProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
});
const decodeRelease = Schema.decodeUnknownSync(Release);
const decodeReleases = Schema.decodeUnknownSync(Schema.Array(Release));

async function fetchReleases(url: string, accept: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { Accept: accept } });
  if (!response.ok) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  return response;
}

/** `server` is what the environment reports: its version and the repository it installs from. */
export async function findEnvironmentUpdate(
  server: { readonly serverVersion: string; readonly releaseRepository?: string | undefined },
  signal: AbortSignal,
) {
  const currentVersion = server.serverVersion;
  const repository = cliReleaseRepositoryOf(server.releaseRepository);
  const channel = cliReleaseChannelOf(currentVersion);
  const releasesPage = cliReleasesPageUrl(repository);
  // Public release pages avoid the anonymous API quota shared by devices on the same network.
  const response = await fetchReleases(
    channel === "stable" ? `${releasesPage}/latest` : `${releasesPage}.atom`,
    channel === "stable" ? "application/json" : "application/atom+xml",
    signal,
  );
  const releases =
    channel === "stable"
      ? [decodeRelease(await response.json())]
      : Array.from(
          (await response.text()).matchAll(
            /<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g,
          ),
          ([, tag_name = ""]) => ({ tag_name }),
        );
  let version = newestCliReleaseVersion(releases, channel);

  // The feed only includes ten releases, so later nightlies can displace a published preview.
  if (version === undefined) {
    const seen: Array<typeof Release.Type> = [];
    // Ten pages, as `t3 update` reads.
    for (let page = 1; page <= 10; page++) {
      const response = await fetchReleases(
        cliReleaseIndexPageUrl(page, repository),
        "application/vnd.github+json",
        signal,
      );
      const releases = decodeReleases(await response.json());
      seen.push(...releases);
      if (releases.length < CLI_RELEASE_INDEX_PAGE_SIZE) break;
    }
    version = newestCliReleaseVersion(seen, channel);
  }

  if (version === undefined)
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}
