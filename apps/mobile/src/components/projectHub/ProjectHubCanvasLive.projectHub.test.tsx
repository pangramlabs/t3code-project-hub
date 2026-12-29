import type { CanvasRoomWebSocketLike } from "@t3tools/client-runtime/project-hub-canvas-live";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactContent, ProjectArtifactMeta } from "@t3tools/contracts/projectHub";
import {
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
  type B3CanvasDocumentV1,
  type B3CanvasNodeElement,
} from "@t3tools/contracts/projectHubCanvas";
import { createCanvasTemplate } from "@t3tools/shared/canvasSchema";
import {
  applyCanvasDocumentDiffCapturingUpdate,
  createCanvasYDoc,
  encodeCanvasRoomFrame,
  encodeCanvasYDocState,
} from "@t3tools/shared/canvasYjs";
import * as Option from "effect/Option";
import React, { act, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV_ID = EnvironmentId.make("env-mobile-live");
const PROJECT_ID = ProjectId.make("proj-mobile-live");
const NOW = "2026-12-29T22:00:00.000Z";

const mockState = {
  supportsCanvas: true,
  supportsCanvasLive: true,
  relaySession: null as { readonly accountId: string } | null,
  injectedScripts: [] as Array<string>,
  publishCalls: [] as Array<Record<string, unknown>>,
  lastWebViewOnLoadEnd: null as (() => void) | null,
};

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("react-native", () => {
  const ReactLib = require("react") as typeof React;
  return {
    Platform: { OS: "ios", select: (obj: Record<string, unknown>) => obj.ios ?? obj.default },
    View: ({ children, testID, ...rest }: Record<string, unknown>) =>
      ReactLib.createElement(
        "div",
        { "data-testid": testID, ...rest },
        children as React.ReactNode,
      ),
    Text: ({ children, testID, ...rest }: Record<string, unknown>) =>
      ReactLib.createElement(
        "span",
        { "data-testid": testID, ...rest },
        children as React.ReactNode,
      ),
    Pressable: ({
      children,
      onPress,
      disabled,
      accessibilityLabel,
      testID,
    }: Record<string, unknown>) =>
      ReactLib.createElement(
        "button",
        {
          type: "button",
          disabled: Boolean(disabled),
          "aria-label": accessibilityLabel,
          "data-testid": testID,
          onClick: disabled ? undefined : (onPress as () => void),
        },
        children as React.ReactNode,
      ),
    Modal: ({ visible, children }: { visible?: boolean; children?: React.ReactNode }) =>
      visible ? ReactLib.createElement("div", { "data-testid": "modal" }, children) : null,
    ScrollView: ({ children }: { children?: React.ReactNode }) =>
      ReactLib.createElement("div", null, children),
    Share: { share: vi.fn(async () => ({ action: "sharedAction" })) },
    StyleSheet: { create: <T,>(styles: T): T => styles },
  };
});

vi.mock("react-native-webview", () => {
  const ReactLib = require("react") as typeof React;
  const WebView = ReactLib.forwardRef(function MockWebView(
    props: {
      readonly testID?: string;
      readonly source?: { readonly html?: string };
      readonly onLoadEnd?: () => void;
    },
    ref: React.ForwardedRef<{ readonly injectJavaScript: (script: string) => void }>,
  ) {
    mockState.lastWebViewOnLoadEnd = props.onLoadEnd ?? null;
    useImperativeHandle(ref, () => ({
      injectJavaScript: (script: string) => {
        mockState.injectedScripts.push(script);
      },
    }));
    return ReactLib.createElement("div", {
      "data-testid": props.testID ?? "webview",
      "data-html-length": props.source?.html?.length ?? 0,
    });
  });
  return { WebView };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../features/layout/useSplitPage", () => ({
  useSplitPage: () => ({ mode: "single", horizontalSafeInsetLeft: 0, horizontalSafeInsetRight: 0 }),
}));
vi.mock("../../features/layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => ({ bottomClearance: 0 }),
}));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () => null,
  useNativeLayoutMetrics: () => null,
}));
vi.mock("../ui/useControlTheme", () => ({
  useControlTheme: () => ({ colorScheme: "dark" }),
}));
vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => {
  const ReactLib = require("react") as typeof React;
  return {
    AppText: ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
      ReactLib.createElement("span", { "data-testid": testID }, children),
    AppTextInput: ({ value, onChangeText, placeholder }: Record<string, unknown>) =>
      ReactLib.createElement("input", {
        value: String(value ?? ""),
        placeholder: String(placeholder ?? ""),
        onChange: (e: { target: { value: string } }) =>
          (onChangeText as ((v: string) => void) | undefined)?.(e.target.value),
      }),
  };
});
vi.mock("../ui/Button", () => {
  const ReactLib = require("react") as typeof React;
  return {
    Button: ({ label, onPress, disabled }: Record<string, unknown>) =>
      ReactLib.createElement(
        "button",
        {
          type: "button",
          disabled: Boolean(disabled),
          onClick: disabled ? undefined : (onPress as () => void),
        },
        String(label ?? ""),
      ),
  };
});
vi.mock("../ui/Chip", () => {
  const ReactLib = require("react") as typeof React;
  return {
    Chip: ({ label, selected, onPress, disabled }: Record<string, unknown>) =>
      ReactLib.createElement(
        "button",
        {
          type: "button",
          "aria-pressed": Boolean(selected),
          disabled: Boolean(disabled),
          onClick: disabled ? undefined : (onPress as () => void),
        },
        String(label ?? ""),
      ),
  };
});
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/Notice", () => {
  const ReactLib = require("react") as typeof React;
  return {
    Notice: ({ title, message }: { title?: string; message?: string }) =>
      ReactLib.createElement("div", null, `${title ?? ""} ${message ?? ""}`),
  };
});
vi.mock("../ui/ThemedSwitch", () => {
  const ReactLib = require("react") as typeof React;
  return {
    ThemedSwitch: ({ value, onValueChange }: Record<string, unknown>) =>
      ReactLib.createElement("input", {
        type: "checkbox",
        checked: Boolean(value),
        onChange: (e: { target: { checked: boolean } }) =>
          (onValueChange as ((v: boolean) => void) | undefined)?.(e.target.checked),
      }),
  };
});
vi.mock("./ProjectHubCanvasDiffView", () => ({ ProjectHubCanvasDiffView: () => null }));
vi.mock("./ProjectHubCanvasInspectorSheet", () => ({ ProjectHubCanvasInspectorSheet: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({
  tryCopyTextWithHaptic: vi.fn(async () => true),
}));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () => Option.some({ httpBaseUrl: "https://hub.example" }),
}));
vi.mock("@t3tools/client-runtime/relay", () => ({
  managedRelaySessionAtom: { __kind: "relay-session" },
}));
vi.mock("@effect/atom-react", () => ({
  RegistryContext: React.createContext({}),
  useAtomValue: (atom: { readonly __kind?: string }) => {
    if (atom?.__kind === "server-config") {
      return {
        environment: {
          capabilities: {
            projectHub: true,
            projectHubCanvas: mockState.supportsCanvas,
            projectHubCanvasLive: mockState.supportsCanvasLive,
          },
        },
      };
    }
    if (atom?.__kind === "relay-session") {
      return mockState.relaySession;
    }
    return true;
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async () => ({
    _tag: "Success",
    value: { share: null, relayConnected: true },
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ __kind: "server-config" }),
    projectHubCanvasPatch: { permissionAtom: () => ({}) },
    projectHubCanvasSubmitProposals: { permissionAtom: () => ({}) },
    projectHubCanvasResolveProposal: { permissionAtom: () => ({}) },
    projectHubArtifactCreateComment: { permissionAtom: () => ({}) },
    projectHubArtifactReplyComment: { permissionAtom: () => ({}) },
    projectHubArtifactResolveComment: { permissionAtom: () => ({}) },
    projectHubArtifactShareGet: { permissionAtom: () => ({}) },
    projectHubArtifactSharePublish: { permissionAtom: () => ({}), __kind: "publish" },
    projectHubArtifactShareUpdate: { permissionAtom: () => ({}) },
    projectHubArtifactShareRotate: { permissionAtom: () => ({}) },
    projectHubArtifactShareRevoke: { permissionAtom: () => ({}) },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (cmd: { readonly __kind?: string }) =>
    async (payload: { readonly input?: Record<string, unknown> }) => {
      if (cmd?.__kind === "publish") {
        mockState.publishCalls.push(payload.input ?? {});
        return {
          _tag: "Success",
          value: {
            status: "published",
            share: {
              shareId: "share-m-1",
              artifactId: String(payload.input?.artifactId ?? "art-1"),
              shareUrl: "https://app.b3hub.dev/s/tok-m-1",
              accessMode: payload.input?.accessMode ?? "email_list",
              defaultRole: payload.input?.defaultRole ?? "viewer",
              grants: payload.input?.grants ?? [],
              publishedVersion: 1,
              snapshotSeq: 1,
              notifyMode: "digest",
              showOwnerName: false,
              createdAt: NOW,
              updatedAt: NOW,
            },
          },
        };
      }
      return { _tag: "Success", value: {} };
    },
}));

import { ArtifactShareModal } from "./ArtifactShareModal";
import { ProjectHubCanvasViewer } from "./ProjectHubCanvasViewer";

class MobileFakeSocket implements CanvasRoomWebSocketLike {
  binaryType = "arraybuffer";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
  emitOpen(): void {
    this.onopen?.({});
  }
  emitFrame(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }
}

function makeDoc(): B3CanvasDocumentV1 {
  const base = createCanvasTemplate("freeform");
  return {
    ...base,
    elements: {
      "node-1": {
        id: "node-1",
        type: "node",
        shape: "card",
        title: "Initial Mobile Card",
        x: 20,
        y: 20,
        w: 220,
        h: 110,
      },
    },
    zOrder: ["node-1"],
  };
}

function makeLoaded(doc: B3CanvasDocumentV1): ProjectArtifactContent {
  const content = JSON.stringify(doc);
  return {
    artifact: {
      id: "art-mobile-1",
      projectId: PROJECT_ID,
      slug: "mobile-board",
      title: "Mobile Board",
      kind: "canvas",
      mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
      summary: "Board",
      tags: [],
      pinned: false,
      currentVersion: 1,
      sourceThreadId: null,
      sourceRunId: null,
      sourcePath: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
    version: {
      id: "ver-m-1",
      artifactId: "art-mobile-1",
      version: 1,
      sha256: "sha-m-1",
      byteSize: content.length,
      changeNote: "Initial",
      createdByThreadId: null,
      createdByRunId: null,
      createdAt: NOW,
    },
    content,
  };
}

describe("Mobile ProjectHubCanvasViewer live presence & ArtifactShareModal Editor gating", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockState.supportsCanvas = true;
    mockState.supportsCanvasLive = true;
    mockState.relaySession = null;
    mockState.injectedScripts = [];
    mockState.publishCalls = [];
    mockState.lastWebViewOnLoadEnd = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("stays in SnapshotOnly with zero WebSockets when projectHubCanvasLive capability is absent", async () => {
    mockState.supportsCanvasLive = false;
    const createWs = vi.fn();
    const doc = makeDoc();

    await act(async () => {
      root.render(
        <ProjectHubCanvasViewer
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          loaded={makeLoaded(doc)}
          versions={[makeLoaded(doc).version]}
          comments={[]}
          onCanvasMutated={() => {}}
          onCommentsChanged={() => {}}
          onOpenThread={() => {}}
          createLiveWebSocket={createWs}
        />,
      );
    });

    expect(createWs).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="canvas-live-presence-pill"]')).toBeNull();
  });

  it("shows themed OLED presence pills only when peers/agent are active and refreshes SVG seamlessly in place", async () => {
    const doc = makeDoc();
    const serverYDoc = createCanvasYDoc(doc, "server:init");
    const socket = new MobileFakeSocket();

    await act(async () => {
      root.render(
        <ProjectHubCanvasViewer
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          loaded={makeLoaded(doc)}
          versions={[makeLoaded(doc).version]}
          comments={[]}
          onCanvasMutated={() => {}}
          onCommentsChanged={() => {}}
          onOpenThread={() => {}}
          resolveLiveRoomConnection={async () => ({
            ok: true,
            authority: "local",
            url: "wss://hub.example/api/project-hub/canvas-room",
            canWrite: false,
            role: "viewer",
          })}
          createLiveWebSocket={() => socket}
        />,
      );
    });

    await act(async () => {
      socket.emitOpen();
      socket.emitFrame(
        encodeCanvasRoomFrame({ type: "sync_step_2", update: encodeCanvasYDocState(serverYDoc) }),
      );
    });

    // Solo: no normal-state presence pill shown.
    expect(container.querySelector('[data-testid="canvas-live-presence-pill"]')).toBeNull();

    // Active agent + human peer appear -> OLED pills render.
    await act(async () => {
      socket.emitFrame(
        encodeCanvasRoomFrame({
          type: "awareness",
          snapshot: {
            actors: [
              {
                actorId: "agent-coord",
                actorKind: "agent",
                label: "Coordinator",
                color: "#8b5cf6",
                trustLevel: "trusted_owner",
                updatedAt: NOW,
              },
              {
                actorId: "peer-maya",
                actorKind: "human",
                label: "Maya",
                color: "#10b981",
                trustLevel: "untrusted_external",
                updatedAt: NOW,
              },
            ],
          },
        }),
      );
    });

    expect(
      container.querySelector('[data-testid="canvas-mobile-agent-editing-pill"]')?.textContent,
    ).toContain("Agent is editing...");
    expect(
      container.querySelector('[data-testid="canvas-mobile-peers-pill"]')?.textContent,
    ).toContain("Maya");

    // Live Yjs update refreshes the SVG inside the WebView via updateSvg without remounting!
    const updatedDoc: B3CanvasDocumentV1 = {
      ...doc,
      elements: {
        ...doc.elements,
        "node-1": {
          ...(doc.elements["node-1"] as B3CanvasNodeElement),
          title: "Live Updated Card Title",
        },
      },
    };
    const delta = applyCanvasDocumentDiffCapturingUpdate(serverYDoc, updatedDoc, "agent:coord");
    await act(async () => {
      socket.emitFrame(encodeCanvasRoomFrame({ type: "update", update: delta! }));
    });

    expect(
      mockState.injectedScripts.some(
        (script) => script.includes("updateSvg") && script.includes("Live Updated Card Title"),
      ),
    ).toBe(true);

    // P2-5: after WebView load/restart/theme change, onLoadEnd re-injects the latest live SVG (not stale snapshot).
    mockState.injectedScripts = [];
    await act(async () => {
      mockState.lastWebViewOnLoadEnd?.();
    });
    expect(
      mockState.injectedScripts.some(
        (script) => script.includes("updateSvg") && script.includes("Live Updated Card Title"),
      ),
    ).toBe(true);

    serverYDoc.destroy();
  });

  it("P2-4: stays cleanly in snapshot_only without local 409 reconnect storm on Relay-owned Editor share when Relay session is absent", async () => {
    const doc = makeDoc();
    const createWs = vi.fn();

    await act(async () => {
      root.render(
        <ProjectHubCanvasViewer
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          loaded={makeLoaded(doc)}
          versions={[makeLoaded(doc).version]}
          comments={[]}
          activeShare={{
            shareId: "share-editor-1",
            artifactId: "art-mobile-1",
            shareUrl: "https://app.b3hub.dev/s/tok-editor-1",
            accessMode: "email_list",
            defaultRole: "editor",
            grants: [],
            publishedVersion: 1,
            snapshotSeq: 1,
            notifyMode: "digest",
            showOwnerName: false,
            createdAt: NOW,
            updatedAt: NOW,
          }}
          onCanvasMutated={() => {}}
          onCommentsChanged={() => {}}
          onOpenThread={() => {}}
          createLiveWebSocket={createWs}
        />,
      );
    });

    expect(createWs).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="canvas-mobile-reconnecting-pill"]')).toBeNull();
  });

  it("gates Editor role in Mobile ArtifactShareModal to canvas + email_list only and downgrades on switch to public", async () => {
    const canvasArtifact: ProjectArtifactMeta = {
      id: "art-canvas-m",
      projectId: PROJECT_ID,
      slug: "canvas-m",
      title: "Canvas Mobile",
      kind: "canvas",
      mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
      summary: "",
      tags: [],
      pinned: false,
      currentVersion: 1,
      sourceThreadId: null,
      sourceRunId: null,
      sourcePath: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };

    await act(async () => {
      root.render(
        <ArtifactShareModal
          visible={true}
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          artifact={canvasArtifact}
          share={null}
          relayConnected={true}
          onShareChanged={() => {}}
        />,
      );
    });

    const findButton = (text: string) =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);

    // Editor chip IS present on canvas + Invited emails.
    const editorChip = findButton("Editor");
    expect(editorChip).toBeDefined();
    expect(container.textContent).toContain("never automatically wake the Coordinator");

    await act(async () => {
      editorChip!.click();
    });
    expect(findButton("Editor")?.getAttribute("aria-pressed")).toBe("true");

    // Switching to Anyone with link hides Editor and downgrades draft defaultRole to commenter!
    await act(async () => {
      findButton("Anyone with link")!.click();
    });
    expect(findButton("Editor")).toBeUndefined();

    await act(async () => {
      findButton("Create share link")!.click();
    });
    expect(mockState.publishCalls).toHaveLength(1);
    expect(mockState.publishCalls[0]).toMatchObject({
      accessMode: "public",
      defaultRole: "commenter",
    });
  });
});
