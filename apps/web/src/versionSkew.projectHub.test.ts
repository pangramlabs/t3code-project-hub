import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);
const cliReleaseState = vi.hoisted(() => ({ releaseRepository: undefined as string | undefined }));
vi.mock("@t3tools/shared/cliRelease", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/shared/cliRelease")>();
  return {
    ...actual,
    get CLI_RELEASE_REPOSITORY() {
      return cliReleaseState.releaseRepository ?? actual.CLI_RELEASE_REPOSITORY;
    },
  };
});

import {
  manualServerUpdateCommand,
  resolveServerConfigVersionMismatch,
  resolveVersionMismatch,
} from "./versionSkew";

describe("versionSkew", () => {
  it("gives a fork's version a GitHub-release install command, since it is not on npm", () => {
    const fork = "pangramlabs/t3code-project-hub";
    const install =
      "curl -fsSL 'https://raw.githubusercontent.com/pangramlabs/t3code-project-hub/main/scripts/install.sh' | T3CODE_VERSION='0.1.13-hub.10' T3CODE_RELEASE_BASE_URL='https://github.com/pangramlabs/t3code-project-hub/releases/download' sh";
    // A standalone host, such as an SSH runtime launched directly, reports no installation.
    expect(manualServerUpdateCommand("0.1.13-hub.10", undefined, fork)).toBe(install);
    expect(
      manualServerUpdateCommand("0.1.13-hub.10", { kind: "npm-global", prefix: "/opt/node" }, fork),
    ).toBe(install);
    // The launcher downloads from the repository it was built for.
    expect(
      manualServerUpdateCommand(
        "0.1.13-hub.10",
        { kind: "t3-launcher", launcher: "t3", baseDir: "/home/u/.t3" },
        fork,
      ),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.1.13-hub.10");
    expect(manualServerUpdateCommand("0.0.45", undefined, "pingdotgg/t3code")).toBe(
      "npx t3@0.0.45",
    );
  });

  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
    cliReleaseState.releaseRepository = undefined;
  });

  it("warns when a fork server is behind a fork client on the same core release", () => {
    branding.APP_VERSION = "0.1.13-hub.10";
    expect(resolveVersionMismatch("0.1.13-hub.2")).toMatchObject({
      serverVersion: "0.1.13-hub.2",
    });
    expect(resolveVersionMismatch("0.1.13-hub.10")).toBeNull();
    expect(resolveVersionMismatch("0.1.13-hub.11")).toBeNull();
  });

  it("reports no mismatch for a server on another release repository", () => {
    const config = (releaseRepository?: string) => ({
      environment: {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        platform: { os: "linux" as const, arch: "x64" as const },
        serverVersion: "0.0.30",
        ...(releaseRepository === undefined ? {} : { releaseRepository }),
        capabilities: { repositoryIdentity: true },
      },
    });
    // This build installs from upstream, so a fork server cannot take its version.
    expect(resolveServerConfigVersionMismatch(config("pangramlabs/t3code-project-hub"))).toBeNull();
    expect(resolveServerConfigVersionMismatch(config("bglick13/t3code-project-hub"))).toBeNull();
    expect(resolveServerConfigVersionMismatch(config())).toMatchObject({
      serverVersion: "0.0.30",
    });
  });

  it("recognizes legacy bglick13/t3code-project-hub servers as same train for pangramlabs/t3code-project-hub builds", () => {
    branding.APP_VERSION = "0.1.13-nightly.20261207.29";
    cliReleaseState.releaseRepository = "pangramlabs/t3code-project-hub";
    const config = (serverVersion: string, releaseRepository?: string) => ({
      environment: {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        platform: { os: "linux" as const, arch: "x64" as const },
        serverVersion,
        ...(releaseRepository === undefined ? {} : { releaseRepository }),
        capabilities: { repositoryIdentity: true },
      },
    });
    expect(
      resolveServerConfigVersionMismatch(
        config("0.1.13-nightly.20261206.28", "bglick13/t3code-project-hub"),
      ),
    ).toMatchObject({
      clientVersion: "0.1.13-nightly.20261207.29",
      serverVersion: "0.1.13-nightly.20261206.28",
    });
    expect(
      resolveServerConfigVersionMismatch(
        config("0.1.13-nightly.20261206.28", "pangramlabs/t3code-project-hub"),
      ),
    ).toMatchObject({
      clientVersion: "0.1.13-nightly.20261207.29",
      serverVersion: "0.1.13-nightly.20261206.28",
    });
    expect(
      resolveServerConfigVersionMismatch(config("0.1.13-nightly.20261206.28", "pingdotgg/t3code")),
    ).toBeNull();
    expect(resolveServerConfigVersionMismatch(config("0.1.13-nightly.20261206.28"))).toBeNull();
  });

  // regression: #7579 versions were compared as strings, not semver
});
