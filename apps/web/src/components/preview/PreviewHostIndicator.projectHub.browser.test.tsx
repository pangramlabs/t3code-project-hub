import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { PreviewHostIndicator } from "./PreviewHostIndicator";
import { PreviewUnreachable } from "./PreviewUnreachable";

describe("PreviewHostIndicator", () => {
  it("shows the active remote machine and switches to this computer from the host menu", async () => {
    const onSwitchHost = vi.fn();
    await using _screen = await render(
      <PreviewHostIndicator
        host={{
          kind: "remote-server",
          machineKind: "cloud",
          environmentLabel: "devbox-ben",
          localMachineKind: "laptop",
          switchTarget: "desktop",
        }}
        moving={false}
        onSwitchHost={onSwitchHost}
      />,
    );

    const hostButton = page.getByRole("button", { name: "Browser host: devbox-ben" });
    await expect.element(hostButton).toBeVisible();
    await expect.element(hostButton).toHaveAttribute("data-preview-host-kind", "remote-server");

    await userEvent.click(hostButton);
    const localOption = page.getByRole("menuitemradio", { name: "This computer" });
    await expect.element(localOption).toBeVisible();
    await userEvent.click(localOption);

    expect(onSwitchHost).toHaveBeenCalledOnce();
  });

  it("switches from this computer back to the remote environment browser", async () => {
    const onSwitchHost = vi.fn();
    await using _screen = await render(
      <PreviewHostIndicator
        host={{
          kind: "local-desktop-on-remote-thread",
          machineKind: "laptop",
          localEnvironmentLabel: "MacBook Pro",
          remoteMachineKind: "cloud",
          threadEnvironmentLabel: "devbox-ben",
          serverBrowserSupported: true,
          desktopLoadsLoopback: true,
          switchTarget: "server",
        }}
        moving={false}
        onSwitchHost={onSwitchHost}
      />,
    );

    const hostButton = page.getByRole("button", { name: "Browser host: This computer" });
    await expect.element(hostButton).toBeVisible();
    await expect
      .element(hostButton)
      .toHaveAttribute("data-preview-host-kind", "local-desktop-on-remote-thread");

    await userEvent.click(hostButton);
    await userEvent.click(page.getByRole("menuitemradio", { name: "devbox-ben" }));
    expect(onSwitchHost).toHaveBeenCalledOnce();
  });

  it("renders a static indicator when host switching is unavailable and hides single-machine local chrome", async () => {
    await using screen = await render(
      <PreviewHostIndicator
        host={{
          kind: "local-desktop-on-remote-thread",
          machineKind: "laptop",
          localEnvironmentLabel: "MacBook Pro",
          remoteMachineKind: "server",
          threadEnvironmentLabel: "legacy-box",
          serverBrowserSupported: false,
          desktopLoadsLoopback: true,
          switchTarget: null,
        }}
        moving={false}
        onSwitchHost={() => {}}
      />,
    );

    await expect.element(page.getByText("This computer")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Browser host: This computer" }))
      .not.toBeInTheDocument();

    await screen.rerender(
      <PreviewHostIndicator
        host={{
          kind: "local",
          machineKind: "laptop",
          environmentLabel: "MacBook Pro",
          showIndicator: false,
          switchTarget: null,
        }}
        moving={false}
        onSwitchHost={() => {}}
      />,
    );

    await expect.element(page.getByText("MacBook Pro")).not.toBeInTheDocument();
    await expect.element(page.getByText("This computer")).not.toBeInTheDocument();
  });

  it("offers a local-network recovery tip when PreviewUnreachable can move to this computer", async () => {
    const onMove = vi.fn();
    await using _screen = await render(
      <PreviewUnreachable
        url="https://internal.corp/"
        code={-105}
        description="ERR_NAME_NOT_RESOLVED"
        onReload={() => {}}
        move={{ label: "Open on this computer", target: "desktop", onMove }}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Details" }));
    await expect
      .element(page.getByText("Opening it on this computer, which reaches your local network"))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Open on this computer" }));
    expect(onMove).toHaveBeenCalledOnce();
  });
});
