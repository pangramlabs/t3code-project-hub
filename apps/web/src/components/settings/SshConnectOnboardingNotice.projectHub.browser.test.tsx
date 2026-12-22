import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TunnelLimitAlert } from "../cloud/TunnelUsage";
import {
  resolveSshConnectOnboardingMode,
  SSH_HOST_CONNECT_COMMAND,
  SshConnectOnboardingAlert,
} from "./SshConnectOnboardingNotice";

describe("resolveSshConnectOnboardingMode", () => {
  const base = {
    cloudConfigured: true,
    turnOn: { kind: "here" as const },
    hasLinkState: true,
    managedTunnelActive: false,
    needsRelayConfiguration: false,
    isSignedIn: true as boolean | undefined,
  };

  it("picks 1-click enable, sign-in, host-command, or hidden based on Connect state", () => {
    expect(resolveSshConnectOnboardingMode(base)).toBe("enable");
    expect(resolveSshConnectOnboardingMode({ ...base, isSignedIn: false })).toBe("sign-in");
    expect(resolveSshConnectOnboardingMode({ ...base, isSignedIn: undefined })).toBeNull();
    expect(resolveSshConnectOnboardingMode({ ...base, turnOn: { kind: "on-host" } })).toBe(
      "host-command",
    );
    expect(resolveSshConnectOnboardingMode({ ...base, needsRelayConfiguration: true })).toBe(
      "host-command",
    );
    expect(resolveSshConnectOnboardingMode({ ...base, managedTunnelActive: true })).toBeNull();
    expect(resolveSshConnectOnboardingMode({ ...base, hasLinkState: false })).toBeNull();
    expect(resolveSshConnectOnboardingMode({ ...base, cloudConfigured: false })).toBeNull();
    expect(
      resolveSshConnectOnboardingMode({
        ...base,
        turnOn: { kind: "policy", reason: "Disabled by organization" },
      }),
    ).toBeNull();
  });
});

describe("SshConnectOnboardingAlert", () => {
  it("offers 1-click T3 Connect enablement when signed in with relay:configure", async () => {
    const onEnable = vi.fn();
    await using screen = await render(
      <SshConnectOnboardingAlert mode="enable" serverLabel="devbox" onEnable={onEnable} />,
    );

    await expect
      .element(screen.getByText(/Reach devbox from your phone and other devices/))
      .toBeVisible();
    await expect.element(screen.getByText(/SSH connects this desktop app only\./)).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Turn on T3 Connect" }));
    expect(onEnable).toHaveBeenCalledOnce();
  });

  it("renders tunnel-limit feedback below the alert when the relay rejects at the cap", async () => {
    const onManageTunnels = vi.fn();
    await using screen = await render(
      <SshConnectOnboardingAlert
        mode="enable"
        serverLabel="devbox"
        tunnelUsage={<TunnelLimitAlert onManageTunnels={onManageTunnels} />}
      />,
    );

    await expect
      .element(screen.getByText(/You're out of tunnels \(they cost us money\)\./))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Manage tunnels" }));
    expect(onManageTunnels).toHaveBeenCalledOnce();
  });

  it("prompts to sign in when signed out", async () => {
    const onSignIn = vi.fn();
    await using screen = await render(
      <SshConnectOnboardingAlert mode="sign-in" serverLabel="devbox" onSignIn={onSignIn} />,
    );

    await expect.element(screen.getByText(/Sign in and turn on T3 Connect/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it("falls back to copying `t3 connect` when the session cannot configure relay", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      await using screen = await render(
        <SshConnectOnboardingAlert mode="host-command" serverLabel="devbox" />,
      );

      await expect.element(screen.getByText(SSH_HOST_CONNECT_COMMAND)).toBeVisible();
      await expect.element(screen.getByText(/to turn on T3 Connect/)).toBeVisible();
      await expect.element(screen.getByText(/b3 connect/)).toBeVisible();
      await expect
        .element(screen.getByText(/It applies immediately without restarting\./))
        .toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Copy" }));
      expect(writeText).toHaveBeenCalledWith(SSH_HOST_CONNECT_COMMAND);
      await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
