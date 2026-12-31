import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

export type PreviewHostState =
  | {
      readonly kind: "remote-server";
      readonly machineKind: EnvironmentMachineKind;
      readonly environmentLabel: string | null;
      readonly localMachineKind: EnvironmentMachineKind;
      readonly switchTarget: "desktop" | null;
    }
  | {
      readonly kind: "local-desktop-on-remote-thread";
      readonly machineKind: EnvironmentMachineKind;
      readonly localEnvironmentLabel: string | null;
      readonly remoteMachineKind: EnvironmentMachineKind;
      readonly threadEnvironmentLabel: string | null;
      readonly serverBrowserSupported: boolean;
      readonly desktopLoadsLoopback: boolean;
      readonly switchTarget: "server" | null;
    }
  | {
      readonly kind: "local";
      readonly machineKind: EnvironmentMachineKind;
      readonly environmentLabel: string | null;
      readonly showIndicator: boolean;
      readonly switchTarget: null;
    };

export interface ResolvePreviewHostStateInput {
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine: EnvironmentMachineKind;
  readonly localEnvironmentLabel: string | null;
  readonly localEnvironmentMachine: EnvironmentMachineKind;
  readonly environmentCount: number;
  readonly isElectron: boolean;
  readonly desktopPreviewSupported: boolean;
  readonly serverBrowserSupported: boolean;
  readonly desktopLoadsLoopback: boolean;
  readonly snapshot: Pick<PreviewSessionSnapshot, "runtime" | "headless"> | null;
}

export function resolvePreviewHostState(
  input: ResolvePreviewHostStateInput,
): PreviewHostState | null {
  const {
    environmentId,
    primaryEnvironmentId,
    environmentLabel,
    environmentMachine,
    localEnvironmentLabel,
    localEnvironmentMachine,
    environmentCount,
    isElectron,
    desktopPreviewSupported,
    serverBrowserSupported,
    desktopLoadsLoopback,
    snapshot,
  } = input;

  if (snapshot === null) return null;

  const isPrimaryEnvironment =
    primaryEnvironmentId !== null && environmentId === primaryEnvironmentId;
  const nativeServerTab =
    isElectron && snapshot.runtime === "server" && !snapshot.headless && isPrimaryEnvironment;
  const isServerTab = snapshot.runtime === "server" && !nativeServerTab;
  const canSwitch = serverBrowserSupported && desktopPreviewSupported && !isPrimaryEnvironment;

  if (isServerTab) {
    if (!isElectron && isPrimaryEnvironment) {
      return {
        kind: "local",
        machineKind: environmentMachine,
        environmentLabel,
        showIndicator: environmentCount > 1,
        switchTarget: null,
      };
    }
    return {
      kind: "remote-server",
      machineKind: environmentMachine,
      // On the primary environment a non-native server tab is headless, not the desktop app.
      environmentLabel: isPrimaryEnvironment ? null : environmentLabel,
      localMachineKind: localEnvironmentMachine,
      switchTarget: canSwitch && desktopLoadsLoopback ? "desktop" : null,
    };
  }

  if (!isElectron) {
    // A non-server tab viewed from a web client belongs to another desktop app.
    return null;
  }

  if (!isPrimaryEnvironment) {
    return {
      kind: "local-desktop-on-remote-thread",
      machineKind: localEnvironmentMachine,
      localEnvironmentLabel,
      remoteMachineKind: environmentMachine,
      threadEnvironmentLabel: environmentLabel,
      serverBrowserSupported,
      desktopLoadsLoopback,
      switchTarget: canSwitch ? "server" : null,
    };
  }

  return {
    kind: "local",
    machineKind: environmentMachine,
    environmentLabel,
    showIndicator: environmentCount > 1,
    switchTarget: null,
  };
}

export function isPreviewHostIndicatorVisible(host: PreviewHostState | null): boolean {
  if (host === null) return false;
  return host.kind !== "local" || host.showIndicator;
}
