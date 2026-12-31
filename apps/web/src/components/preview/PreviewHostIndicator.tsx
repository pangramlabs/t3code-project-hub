import { T, useGT } from "gt-react";
import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { textDirection } from "~/textDirection";

import { isPreviewHostIndicatorVisible, type PreviewHostState } from "./previewHostState";

interface PreviewHostIndicatorProps {
  readonly host: PreviewHostState | null;
  readonly moving: boolean;
  readonly onSwitchHost: () => void;
}

export function PreviewHostIndicator({ host, moving, onSwitchHost }: PreviewHostIndicatorProps) {
  const gt = useGT();
  const [menuOpen, setMenuOpen] = useState(false);

  if (host === null || !isPreviewHostIndicatorVisible(host)) return null;

  const thisComputerLabel = gt`This computer`;
  const serverFallbackLabel = gt`Server`;

  const displayLabel =
    host.kind === "remote-server"
      ? (host.environmentLabel ?? serverFallbackLabel)
      : host.kind === "local-desktop-on-remote-thread"
        ? thisComputerLabel
        : (host.environmentLabel ?? thisComputerLabel);

  const tooltipLabel = (() => {
    switch (host.kind) {
      case "remote-server":
        return host.environmentLabel
          ? gt`Browser running on ${{ environment: host.environmentLabel }}`
          : gt`Browser running on the server`;
      case "local-desktop-on-remote-thread":
        if (!host.serverBrowserSupported) {
          if (host.threadEnvironmentLabel && host.desktopLoadsLoopback) {
            return gt`${{ environment: host.threadEnvironmentLabel }} doesn't support a server browser. Running on this computer (localhost tunnels to ${{ environment: host.threadEnvironmentLabel }}).`;
          }
          return gt`This environment doesn't support a server browser. Running on this computer.`;
        }
        return host.threadEnvironmentLabel && host.desktopLoadsLoopback
          ? gt`Browser running on this computer (localhost tunnels to ${{ environment: host.threadEnvironmentLabel }})`
          : gt`Browser running on this computer`;
      case "local":
        return host.environmentLabel
          ? gt`Browser running on ${{ environment: host.environmentLabel }}`
          : gt`Browser running on this computer`;
    }
  })();

  if (host.switchTarget !== null) {
    const activeValue = host.kind === "remote-server" ? "server" : "desktop";
    const remoteLabel =
      host.kind === "remote-server"
        ? (host.environmentLabel ?? serverFallbackLabel)
        : (host.threadEnvironmentLabel ?? serverFallbackLabel);
    const remoteMachineKind =
      host.kind === "remote-server" ? host.machineKind : host.remoteMachineKind;
    const localMachineKind =
      host.kind === "remote-server" ? host.localMachineKind : host.machineKind;

    return (
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  variant={host.kind === "local-desktop-on-remote-thread" ? "secondary" : "outline"}
                  size="xs"
                  type="button"
                  disabled={moving}
                  className="min-w-0 max-w-28 shrink sm:max-w-36"
                  aria-label={gt`Browser host: ${{ host: displayLabel }}`}
                  data-preview-host-indicator
                  data-preview-host-kind={host.kind}
                />
              }
            />
          }
          label={tooltipLabel}
          disabled={menuOpen}
        >
          <EnvironmentMachineIcon aria-hidden kind={host.machineKind} />
          <span className="truncate" dir={textDirection(displayLabel)}>
            {displayLabel}
          </span>
          <ChevronDown aria-hidden className="size-3 opacity-60" />
        </SharedTooltipTrigger>
        <MenuPopup align="start" sideOffset={6}>
          <MenuGroup>
            <MenuGroupLabel>
              <T>Browser host</T>
            </MenuGroupLabel>
            <MenuRadioGroup
              value={activeValue}
              onValueChange={(value) => {
                if (value === host.switchTarget) onSwitchHost();
              }}
            >
              <MenuRadioItem value="server" disabled={moving}>
                <EnvironmentMachineIcon aria-hidden kind={remoteMachineKind} />
                <span className="truncate" dir={textDirection(remoteLabel)}>
                  {remoteLabel}
                </span>
              </MenuRadioItem>
              <MenuRadioItem value="desktop" disabled={moving}>
                <EnvironmentMachineIcon aria-hidden kind={localMachineKind} />
                <span className="truncate">{thisComputerLabel}</span>
              </MenuRadioItem>
            </MenuRadioGroup>
          </MenuGroup>
        </MenuPopup>
      </Menu>
    );
  }

  return (
    <SharedTooltipTrigger
      render={
        <Badge
          variant={host.kind === "local-desktop-on-remote-thread" ? "secondary" : "outline"}
          size="control"
          className="min-w-0 max-w-28 shrink sm:max-w-36"
          data-preview-host-indicator
          data-preview-host-kind={host.kind}
        />
      }
      label={tooltipLabel}
    >
      <EnvironmentMachineIcon aria-hidden kind={host.machineKind} />
      <span className="truncate" dir={textDirection(displayLabel)}>
        {displayLabel}
      </span>
    </SharedTooltipTrigger>
  );
}
