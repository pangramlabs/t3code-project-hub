import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as browserTargetResolver from "~/browser/browserTargetResolver";
import {
  openFileInPreview,
  openUrlInPreview,
  type OpenPreviewMutation,
} from "~/browser/openFileInPreview";
import {
  isPreviewHostIndicatorVisible,
  resolvePreviewHostState,
} from "~/components/preview/previewHostState";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as previewStateStore from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import * as entities from "~/state/entities";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { openLinkInPreview } from "~/browser/ElectronBrowserHost";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { alternatePreviewRuntime, previewRuntimeFor } from "./previewRuntime";

const localId = EnvironmentId.make("local");
const wslId = EnvironmentId.make("wsl");
const remoteId = EnvironmentId.make("devbox");
const threadId = ThreadId.make("thread-1");

const stubSnapshot: PreviewSessionSnapshot = {
  threadId,
  tabId: "tab-1",
  navStatus: { _tag: "Loading", url: "http://127.0.0.1:41234/assets/report.html", title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-12-31T00:00:00.000Z",
};

afterEach(() => {
  vi.restoreAllMocks();
  previewStateStore.resetPreviewStateForTests();
});

describe("previewRuntimeFor", () => {
  it("aligns tunnelled remote threads to server while keeping non-tunnelled secondary local environments (WSL) native on desktop", () => {
    vi.spyOn(previewStateStore, "isPreviewSupportedInRuntime").mockReturnValue(true);
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockImplementation(
      (id) => id === localId || id === wslId || id === remoteId,
    );
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === primaryEnvironmentIdAtom ? localId : originalGet(atom),
    );
    vi.spyOn(browserTargetResolver, "tunnelsEnvironmentLoopback")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);

    expect(previewRuntimeFor(remoteId)).toBe("server");
    expect(previewRuntimeFor(wslId)).toBeUndefined();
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

describe("openFileInPreview on Desktop SSH remote environments", () => {
  it("keeps loopback-forwarded file previews on desktop runtime while normal remote URLs use server runtime", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.spyOn(previewStateStore, "isPreviewSupportedInRuntime").mockReturnValue(true);
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(true);
    vi.spyOn(browserTargetResolver, "tunnelsEnvironmentLoopback").mockReturnValue(true);

    const openPreview = vi.fn<OpenPreviewMutation<never>>(async () =>
      AsyncResult.success(stubSnapshot),
    );

    const fileResult = await openFileInPreview({
      threadRef: { environmentId: remoteId, threadId },
      filePath: "/repo/report.html",
      workspaceRoot: "/repo",
      httpBaseUrl: "http://127.0.0.1:41234",
      createAssetUrl: async () =>
        AsyncResult.success({ relativeUrl: "/assets/report.html", expiresAt: 0 }),
      openPreview,
    });

    expect(fileResult._tag).toBe("Success");
    expect(openPreview).toHaveBeenCalledTimes(1);
    expect(openPreview.mock.calls[0]?.[0]).toEqual({
      environmentId: remoteId,
      input: expect.not.objectContaining({ runtime: expect.anything() }),
    });

    const urlResult = await openUrlInPreview({
      threadRef: { environmentId: remoteId, threadId },
      url: "https://example.com/",
      openPreview,
    });

    expect(urlResult._tag).toBe("Success");
    expect(openPreview).toHaveBeenCalledTimes(2);
    expect(openPreview.mock.calls[1]?.[0]).toEqual({
      environmentId: remoteId,
      input: expect.objectContaining({ runtime: "server", url: "https://example.com/" }),
    });
  });

  it("preserves desktop runtime when a link opens from a local-desktop tab on a remote thread", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.spyOn(previewStateStore, "isPreviewSupportedInRuntime").mockReturnValue(true);
    vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(true);
    vi.spyOn(browserTargetResolver, "tunnelsEnvironmentLoopback").mockReturnValue(true);

    const remoteRef = scopeThreadRef(remoteId, threadId);
    previewStateStore.reconcilePreviewServerSessions(remoteRef, {
      sessions: [{ ...stubSnapshot, runtime: "desktop", profileId: "profile-work" }],
      serverEpoch: "server-remote",
      revision: 1,
    });

    const openPreview = vi.fn<OpenPreviewMutation<never>>(async () =>
      AsyncResult.success({ ...stubSnapshot, tabId: "tab-2", runtime: "desktop" }),
    );

    await openLinkInPreview(
      {
        tabId: previewRuntimeTabId(remoteRef, "server-remote", stubSnapshot.tabId),
        url: "https://example.com/child",
        background: false,
      },
      openPreview,
    );

    expect(openPreview).toHaveBeenCalledTimes(1);
    expect(openPreview.mock.calls[0]?.[0]).toEqual({
      environmentId: remoteId,
      input: expect.objectContaining({
        url: "https://example.com/child",
        profileId: "profile-work",
      }),
    });
    expect(openPreview.mock.calls[0]?.[0]?.input).not.toHaveProperty("runtime");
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

  it("resolves local-desktop-on-remote-thread with switch-back even when Desktop Local environment is disabled", () => {
    const host = resolvePreviewHostState({
      environmentId: remoteId,
      primaryEnvironmentId: null,
      environmentLabel: "devbox",
      environmentMachine: "cloud",
      localEnvironmentLabel: null,
      localEnvironmentMachine: "laptop",
      environmentCount: 1,
      isElectron: true,
      desktopPreviewSupported: true,
      serverBrowserSupported: true,
      desktopLoadsLoopback: true,
      snapshot: { runtime: "desktop" },
    });

    expect(host).toEqual({
      kind: "local-desktop-on-remote-thread",
      machineKind: "laptop",
      localEnvironmentLabel: null,
      remoteMachineKind: "cloud",
      threadEnvironmentLabel: "devbox",
      serverBrowserSupported: true,
      desktopLoadsLoopback: true,
      switchTarget: "server",
    });
    expect(isPreviewHostIndicatorVisible(host)).toBe(true);
  });

  it("omits redundant Server chip on a single-machine web client connected to its primary environment", () => {
    const singleWeb = resolvePreviewHostState({
      environmentId: localId,
      primaryEnvironmentId: localId,
      environmentLabel: "MacBook Pro",
      environmentMachine: "laptop",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 1,
      isElectron: false,
      desktopPreviewSupported: false,
      serverBrowserSupported: true,
      desktopLoadsLoopback: false,
      snapshot: { runtime: "server" },
    });
    expect(singleWeb).toEqual({
      kind: "local",
      machineKind: "laptop",
      environmentLabel: "MacBook Pro",
      showIndicator: false,
      switchTarget: null,
    });
    expect(isPreviewHostIndicatorVisible(singleWeb)).toBe(false);

    const multiWeb = resolvePreviewHostState({
      environmentId: localId,
      primaryEnvironmentId: localId,
      environmentLabel: "MacBook Pro",
      environmentMachine: "laptop",
      localEnvironmentLabel: "MacBook Pro",
      localEnvironmentMachine: "laptop",
      environmentCount: 2,
      isElectron: false,
      desktopPreviewSupported: false,
      serverBrowserSupported: true,
      desktopLoadsLoopback: false,
      snapshot: { runtime: "server" },
    });
    expect(multiWeb).toMatchObject({ kind: "local", showIndicator: true });
    expect(isPreviewHostIndicatorVisible(multiWeb)).toBe(true);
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
