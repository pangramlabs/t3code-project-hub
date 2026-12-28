import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FORK_RELEASE_REPOSITORY } from "@t3tools/shared/forkNotice";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ConnectRelayNotice,
  HUB_SERVER_SWITCH_COMMAND,
  shouldShowHubServerSwitchNotice,
  UpstreamServerUpgradeNotice,
} from "./forkNotice";

it("names the environment's linked relay rather than the build's", async () => {
  await using screen = await render(
    <ConnectRelayNotice linkedRelayUrl="https://relay.selfhosted.example" />,
  );

  await expect
    .element(screen.getByText(/self-hosted relay \(relay\.selfhosted\.example\)/))
    .toBeVisible();
  await expect.element(screen.getByText(/T3 Tools, Inc/)).not.toBeInTheDocument();
});

describe("UpstreamServerUpgradeNotice", () => {
  it("shows the switch notice for standalone Linux/macOS non-Hub hosts and excludes Hub, desktop-managed, and local desktop hosts", () => {
    const base = {
      environmentId: EnvironmentId.make("env-1"),
      label: "devbox",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.1.10",
      capabilities: { repositoryIdentity: true },
    };
    const remoteAuth = {
      policy: "remote-reachable" as const,
      bootstrapMethods: ["one-time-token" as const],
    };

    expect(shouldShowHubServerSwitchNotice(null)).toBe(false);
    expect(shouldShowHubServerSwitchNotice(undefined)).toBe(false);
    expect(shouldShowHubServerSwitchNotice({ environment: base, auth: remoteAuth })).toBe(true);
    expect(
      shouldShowHubServerSwitchNotice({
        environment: {
          ...base,
          platform: { os: "darwin", arch: "arm64" },
          capabilities: { repositoryIdentity: true, projectHub: false },
        },
        auth: remoteAuth,
      }),
    ).toBe(true);

    // Hub builds and legacy Hub builds (identified by releaseRepository or version marker) are excluded.
    expect(
      shouldShowHubServerSwitchNotice({
        environment: { ...base, capabilities: { repositoryIdentity: true, projectHub: true } },
        auth: remoteAuth,
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        environment: { ...base, releaseRepository: FORK_RELEASE_REPOSITORY },
        auth: remoteAuth,
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        environment: { ...base, serverVersion: "0.1.10-hub.1" },
        auth: remoteAuth,
      }),
    ).toBe(false);

    // Desktop-managed, local Electron desktop, and Windows hosts must not be shown `t3 service install`.
    expect(
      shouldShowHubServerSwitchNotice(
        { environment: base, auth: remoteAuth },
        { isLocalDesktopBackend: true },
      ),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        environment: {
          ...base,
          capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
        },
        auth: remoteAuth,
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        environment: base,
        auth: { policy: "desktop-managed-local", bootstrapMethods: ["desktop-bootstrap"] },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        environment: { ...base, platform: { os: "windows", arch: "x64" } },
        auth: remoteAuth,
      }),
    ).toBe(false);
  });

  it("renders neutral legacy copy and copies the B3 Project Hub upgrade command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      await using screen = await render(
        <UpstreamServerUpgradeNotice serverLabel="devbox" serverVersion="0.1.10" />,
      );

      await expect
        .element(screen.getByText(/This host \(0\.1\.10\) doesn't advertise Project Hub support/))
        .toBeVisible();
      await expect
        .element(screen.getByText(/Switch devbox to B3 Project Hub to enable Project Hub/))
        .toBeVisible();
      await expect.element(screen.getByText(HUB_SERVER_SWITCH_COMMAND)).toBeVisible();

      await page.getByRole("button", { name: "Copy" }).click();
      expect(writeText).toHaveBeenCalledWith(HUB_SERVER_SWITCH_COMMAND);
      await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
