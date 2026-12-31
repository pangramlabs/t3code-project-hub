import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  isPreviewHostIndicatorVisible,
  resolvePreviewHostState,
} from "~/components/preview/previewHostState";
import * as previewStateStore from "~/previewStateStore";
import * as entities from "~/state/entities";

import { alternatePreviewRuntime, previewRuntimeFor } from "./previewRuntime";

const localId = EnvironmentId.make("local");
const remoteId = EnvironmentId.make("devbox");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("previewRuntimeFor", () => {
  it("aligns remote threads in desktop to the thread's own server browser when supported", () => {
    vi.spyOn(previewStateStore, "isPreviewSupportedInRuntime").mockReturnValue(true);
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockImplementation(
      (id) => id === localId || id === remoteId,
    );

    expect(previewRuntimeFor(remoteId)).toBe("server");
    expect(previewRuntimeFor(localId)).toBe("server");
  });

  it("falls back to the local desktop runtime when the environment lacks server browser support", () => {
    vi.spyOn(previewStateStore, "isPreviewSupportedInRuntime").mockReturnValue(true);
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockImplementation(
      (id) => id === localId,
    );

    expect(previewRuntimeFor(remoteId)).toBeUndefined();
  });
});

describe("alternatePreviewRuntime", () => {
  it("allows moving a remote server tab to this computer only when desktop loopback tunnel is on", () => {
    vi.spyOn(previewStateStore, "isPreviewSupportedInRuntime").mockReturnValue(true);

    expect(alternatePreviewRuntime(remoteId, localId, true, true, { runtime: "server" })).toBe(
      "desktop",
    );
    expect(
      alternatePreviewRuntime(remoteId, localId, true, false, { runtime: "server" }),
    ).toBeNull();
    expect(alternatePreviewRuntime(remoteId, localId, true, true, {})).toBe("server");
    expect(alternatePreviewRuntime(remoteId, localId, false, true, {})).toBeNull();
    expect(alternatePreviewRuntime(localId, localId, true, true, { runtime: "server" })).toBeNull();
  });
});

describe("resolvePreviewHostState", () => {
  it("returns remote-server with desktop switch target for a remote thread server tab in desktop", () => {
    const host = resolvePreviewHostState({
      environmentId: remoteId,
      primaryEnvironmentId: localId,
      environmentLabel: "devbox",
      environmentMachine: "cloud",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 2,
      isElectron: true,
      desktopPreviewSupported: true,
      serverBrowserSupported: true,
      desktopLoadsLoopback: true,
      snapshot: { runtime: "server" },
    });

    expect(host).toEqual({
      kind: "remote-server",
      machineKind: "cloud",
      environmentLabel: "devbox",
      localMachineKind: "laptop",
      switchTarget: "desktop",
    });
    expect(isPreviewHostIndicatorVisible(host)).toBe(true);
  });

  it("disables switching to desktop when preview tunnel is off or outside desktop", () => {
    const tunnelOff = resolvePreviewHostState({
      environmentId: remoteId,
      primaryEnvironmentId: localId,
      environmentLabel: "devbox",
      environmentMachine: "cloud",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 2,
      isElectron: true,
      desktopPreviewSupported: true,
      serverBrowserSupported: true,
      desktopLoadsLoopback: false,
      snapshot: { runtime: "server" },
    });
    expect(tunnelOff).toMatchObject({ kind: "remote-server", switchTarget: null });

    const webClient = resolvePreviewHostState({
      environmentId: remoteId,
      primaryEnvironmentId: null,
      environmentLabel: "devbox",
      environmentMachine: "cloud",
      localEnvironmentLabel: null,
      localEnvironmentMachine: "server",
      environmentCount: 1,
      isElectron: false,
      desktopPreviewSupported: false,
      serverBrowserSupported: true,
      desktopLoadsLoopback: false,
      snapshot: { runtime: "server" },
    });
    expect(webClient).toMatchObject({
      kind: "remote-server",
      environmentLabel: "devbox",
      switchTarget: null,
    });
  });

  it("returns local-desktop-on-remote-thread when a remote thread runs in desktop browser", () => {
    const unsupported = resolvePreviewHostState({
      environmentId: remoteId,
      primaryEnvironmentId: localId,
      environmentLabel: "legacy-box",
      environmentMachine: "server",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 2,
      isElectron: true,
      desktopPreviewSupported: true,
      serverBrowserSupported: false,
      desktopLoadsLoopback: true,
      snapshot: { runtime: "desktop" },
    });

    expect(unsupported).toEqual({
      kind: "local-desktop-on-remote-thread",
      machineKind: "laptop",
      localEnvironmentLabel: "MacBook Pro",
      remoteMachineKind: "server",
      threadEnvironmentLabel: "legacy-box",
      serverBrowserSupported: false,
      desktopLoadsLoopback: true,
      switchTarget: null,
    });
    expect(isPreviewHostIndicatorVisible(unsupported)).toBe(true);
  });

  it("hides the host indicator on a single-machine local thread and shows it when multiple environments exist", () => {
    const single = resolvePreviewHostState({
      environmentId: localId,
      primaryEnvironmentId: localId,
      environmentLabel: "MacBook Pro",
      environmentMachine: "laptop",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 1,
      isElectron: true,
      desktopPreviewSupported: true,
      serverBrowserSupported: true,
      desktopLoadsLoopback: true,
      snapshot: { runtime: "server" },
    });
    expect(single).toMatchObject({ kind: "local", showIndicator: false });
    expect(isPreviewHostIndicatorVisible(single)).toBe(false);

    const multi = resolvePreviewHostState({
      environmentId: localId,
      primaryEnvironmentId: localId,
      environmentLabel: "MacBook Pro",
      environmentMachine: "laptop",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 2,
      isElectron: true,
      desktopPreviewSupported: true,
      serverBrowserSupported: true,
      desktopLoadsLoopback: true,
      snapshot: { runtime: "server" },
    });
    expect(multi).toMatchObject({ kind: "local", showIndicator: true });
    expect(isPreviewHostIndicatorVisible(multi)).toBe(true);
  });

  it("returns null for desktop tabs viewed from a web client or when snapshot is absent", () => {
    expect(
      resolvePreviewHostState({
        environmentId: remoteId,
        primaryEnvironmentId: null,
        environmentLabel: "devbox",
        environmentMachine: "cloud",
        localEnvironmentLabel: null,
        localEnvironmentMachine: "server",
        environmentCount: 1,
        isElectron: false,
        desktopPreviewSupported: false,
        serverBrowserSupported: true,
        desktopLoadsLoopback: false,
        snapshot: { runtime: "desktop" },
      }),
    ).toBeNull();

    expect(
      resolvePreviewHostState({
        environmentId: remoteId,
        primaryEnvironmentId: localId,
        environmentLabel: "devbox",
        environmentMachine: "cloud",
        localEnvironmentLabel: "MacBook Pro",
        localEnvironmentMachine: "laptop",
        environmentCount: 2,
        isElectron: true,
        desktopPreviewSupported: true,
        serverBrowserSupported: true,
        desktopLoadsLoopback: true,
        snapshot: null,
      }),
    ).toBeNull();
  });
});
