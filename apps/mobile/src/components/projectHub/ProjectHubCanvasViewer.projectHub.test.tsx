import { expect, it } from "@effect/vitest";
import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectArtifactCommentThread,
  type ProjectArtifactContent,
  type ProjectArtifactVersion,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import type { B3CanvasDocumentV1, CanvasDiffResult } from "@t3tools/contracts/projectHubCanvas";
import { computeCanvasDiff } from "@t3tools/shared/canvasDiff";
import * as Option from "effect/Option";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { onTestFinished, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-canvas");
const PROJECT_ID = ProjectId.make("proj-mobile-canvas");
const NOW = "2026-12-29T12:00:00.000Z";

const CANVAS_V1: B3CanvasDocumentV1 = {
  schemaVersion: 1,
  preset: "experiment_board",
  styleDefaults: { roughness: 0, fontFamily: "sans" },
  elements: {
    "frame-runs": {
      id: "frame-runs",
      type: "frame",
      title: "Active Runs",
      x: 40,
      y: 40,
      w: 440,
      h: 340,
    },
    "node-run": {
      id: "node-run",
      type: "node",
      shape: "card",
      title: "Nemotron Ultra",
      body: "Baseline run on H100",
      status: "planned",
      fields: { lr: "1e-4", step: 1000 },
      codeRef: { path: "train/run.py", symbol: "main", line: 42 },
      frameId: "frame-runs",
      x: 60,
      y: 100,
      w: 240,
      h: 120,
    },
    "node-old": {
      id: "node-old",
      type: "node",
      shape: "card",
      title: "Deprecated Probe",
      frameId: "frame-runs",
      x: 60,
      y: 240,
      w: 200,
      h: 80,
    },
    "node-moved": {
      id: "node-moved",
      type: "node",
      shape: "card",
      title: "Layout Shifted Card",
      frameId: "frame-runs",
      x: 320,
      y: 100,
      w: 140,
      h: 80,
    },
  },
  zOrder: ["frame-runs", "node-run", "node-old", "node-moved"],
};

const CANVAS_V2: B3CanvasDocumentV1 = {
  schemaVersion: 1,
  preset: "experiment_board",
  styleDefaults: { roughness: 0, fontFamily: "sans" },
  elements: {
    "frame-runs": CANVAS_V1.elements["frame-runs"]!,
    "node-run": {
      id: "node-run",
      type: "node",
      shape: "card",
      title: "Nemotron Ultra",
      body: "Baseline run on H200",
      status: "running",
      fields: { lr: "2e-4", step: 40000 },
      codeRef: { path: "train/run.py", symbol: "main", line: 42 },
      frameId: "frame-runs",
      x: 60,
      y: 100,
      w: 240,
      h: 120,
      proposal: {
        proposalId: "prop-submitted-1",
        state: "submitted",
        action: "modify",
        rationale: "Raise lr for faster convergence",
        authorLabel: "Ben",
        authorKind: "user",
        createdAt: NOW,
      },
    },
    "node-moved": {
      id: "node-moved",
      type: "node",
      shape: "card",
      title: "Layout Shifted Card",
      frameId: "frame-runs",
      x: 420,
      y: 180,
      w: 140,
      h: 80,
    },
    "sticky-owner": {
      id: "sticky-owner",
      type: "sticky",
      text: "Verify eval harness before step 50k",
      color: "yellow",
      attachedToId: "node-run",
      frameId: "frame-runs",
      status: "draft",
      authorLabel: "Ben",
      authorKind: "user",
      x: 320,
      y: 240,
      w: 180,
      h: 96,
    },
    "sticky-external": {
      id: "sticky-external",
      type: "sticky",
      text: "External reviewer draft note",
      color: "blue",
      attachedToId: "node-run",
      frameId: "frame-runs",
      status: "draft",
      authorLabel: "Maya",
      authorKind: "external",
      x: 320,
      y: 350,
      w: 180,
      h: 96,
    },
  },
  zOrder: ["frame-runs", "node-run", "node-moved", "sticky-owner", "sticky-external"],
};

const VERSIONS: ReadonlyArray<ProjectArtifactVersion> = [
  {
    id: "ver-2",
    artifactId: "art-canvas-1",
    version: 2,
    sha256: "sha-2",
    byteSize: 1024,
    changeNote: "Agent: updated Nemotron metrics",
    createdByThreadId: ThreadId.make("thread-coord"),
    createdByRunId: null,
    createdAt: NOW,
  },
  {
    id: "ver-1",
    artifactId: "art-canvas-1",
    version: 1,
    sha256: "sha-1",
    byteSize: 800,
    changeNote: "2026-W52 Monday Sync",
    createdByThreadId: null,
    createdByRunId: null,
    createdAt: NOW,
  },
];

const LOADED_V2: ProjectArtifactContent = {
  artifact: {
    id: "art-canvas-1",
    projectId: PROJECT_ID,
    slug: "experiment-board",
    title: "Experiment Board",
    kind: "canvas",
    mimeType: "application/vnd.t3.canvas+json",
    summary: "Active training runs",
    tags: ["canvas"],
    pinned: false,
    currentVersion: 2,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  },
  version: VERSIONS[0]!,
  content: JSON.stringify(CANVAS_V2),
};

const ELEMENT_COMMENT: ProjectArtifactCommentThread = {
  anchor: {
    id: "anc-node-run",
    projectId: PROJECT_ID,
    artifactId: "art-canvas-1",
    artifactVersion: 2,
    rootPostId: "post-1",
    anchorKind: "element",
    elementSelector: "canvas:el:node-run",
    quote: "Nemotron Ultra",
    prefixContext: "",
    suffixContext: "",
    startOffset: 0,
    endOffset: 0,
    resolvedAt: null,
    resolvedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
  },
  rootPost: {
    id: "post-1",
    projectId: PROJECT_ID,
    channelId: "chan-reviews",
    taskId: null,
    authorKind: "user",
    authorThreadId: null,
    authorLabel: "Ben",
    kind: "review",
    body: "Double check gradient clipping",
    artifactIds: ["art-canvas-1"],
    mentions: [],
    createdAt: NOW,
  },
  replies: [],
};

const mockState = vi.hoisted(() => ({
  supportsCanvas: true,
  lastWebViewHtml: "",
  lastWebViewOnMessage: null as ((event: { nativeEvent: { data: string } }) => void) | null,
  patchCalls: [] as Array<Record<string, unknown>>,
  submitCalls: [] as Array<Record<string, unknown>>,
  resolveCalls: [] as Array<Record<string, unknown>>,
  diffCalls: [] as Array<Record<string, unknown>>,
  replyCalls: [] as Array<Record<string, unknown>>,
  readCalls: [] as Array<Record<string, unknown>>,
  tabReadResolver: null as
    | ((version?: number) => ProjectArtifactContent | Promise<ProjectArtifactContent>)
    | null,
  tabVersions: [] as ReadonlyArray<ProjectArtifactVersion>,
  tabComments: [] as ReadonlyArray<ProjectArtifactCommentThread>,
  dialogAlert: vi.fn(),
}));

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("react-native", () => {
  const View = ({
    children,
    testID,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    style?: Record<string, unknown>;
  }) => (
    <div data-testid={testID} data-style={style ? JSON.stringify(style) : undefined}>
      {children}
    </div>
  );
  const ScrollView = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const KeyboardAvoidingView = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Modal = ({ visible, children }: { visible?: boolean; children?: ReactNode }) =>
    visible ? <div data-rn="modal">{children}</div> : null;
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  );
  return {
    Image: () => null,
    KeyboardAvoidingView,
    Modal,
    Platform: { OS: "ios" },
    Pressable,
    ScrollView,
    Text: View,
    View,
  };
});

vi.mock("react-native-webview", () => ({
  WebView: ({
    source,
    onMessage,
    testID,
  }: {
    source?: { html?: string };
    onMessage?: (event: { nativeEvent: { data: string } }) => void;
    testID?: string;
  }) => {
    mockState.lastWebViewHtml = source?.html ?? "";
    mockState.lastWebViewOnMessage = onMessage ?? null;
    return <div data-testid={testID ?? "webview"} />;
  },
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 20, left: 0 }),
}));

vi.mock("../../features/layout/useSplitPage", () => ({
  useSplitPage: () => ({ mode: "single", horizontalSafeInsetLeft: 0, horizontalSafeInsetRight: 0 }),
}));

vi.mock("../../features/layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => ({ bottomClearance: 56 }),
}));

vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => true,
}));

vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () => ({ safeArea: { left: 12, right: 64, bottom: 44 } }),
  useNativeLayoutMetrics: () => ({ safeArea: { left: 12, right: 64, bottom: 44 } }),
}));

vi.mock("../ui/useControlTheme", () => ({
  useControlTheme: () => ({ colorScheme: "dark" }),
}));

vi.mock("../ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="spinner" />,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
    placeholder,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
    accessibilityLabel?: string;
    placeholder?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({
  alert: (...args: unknown[]) => mockState.dialogAlert(...args),
}));
vi.mock("../ui/Notice", () => ({
  Notice: ({ title, message }: { title?: string; message: string }) => (
    <div data-testid="notice">
      {title ? <strong>{title}</strong> : null}
      <span>{message}</span>
    </div>
  ),
}));
vi.mock("../ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
    accessibilityLabel,
  }: {
    value?: boolean;
    onValueChange?: (next: boolean) => void;
    accessibilityLabel?: string;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      checked={Boolean(value)}
      onChange={(event) => onValueChange?.(event.target.checked)}
    />
  ),
}));
vi.mock("../StatusPill", () => ({
  StatusPill: ({
    label,
    pillClassName,
    textClassName,
  }: {
    label: string;
    pillClassName: string;
    textClassName: string;
  }) => <span data-status-pill={`${pillClassName}|${textClassName}`}>{label}</span>,
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}));
vi.mock("./ArtifactShareModal", () => ({
  ArtifactShareModal: () => null,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({
  tryCopyTextWithHaptic: vi.fn(async () => true),
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: vi.fn(async () => true),
}));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () => Option.some({ httpBaseUrl: "https://hub.example" }),
}));

vi.mock("@effect/atom-react", () => ({
  RegistryContext: { _currentValue: {} },
  useAtomValue: (atom: { readonly __kind?: string }) => {
    if (atom?.__kind === "server-config") {
      return {
        environment: {
          capabilities: {
            projectHub: true,
            projectHubCanvas: mockState.supportsCanvas,
          },
        },
      };
    }
    return true;
  },
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async (
    _registry: unknown,
    command: { readonly __kind?: string },
    payload?: { readonly input?: Record<string, unknown> },
  ) => {
    if (command?.__kind === "canvas-diff") {
      const input = payload?.input ?? {};
      mockState.diffCalls.push(input);
      const hideGeometryOnly = input.hideGeometryOnly === true;
      const diff: CanvasDiffResult = computeCanvasDiff(CANVAS_V1, CANVAS_V2, {
        hideGeometryOnly,
      });
      return {
        _tag: "Success" as const,
        value: {
          artifactId: "art-canvas-1",
          fromVersion: 1,
          toVersion: 2,
          diff,
        },
      };
    }
    if (command?.__kind === "read") {
      const input = payload?.input ?? {};
      mockState.readCalls.push(input);
      const version = typeof input.version === "number" ? input.version : undefined;
      const value = mockState.tabReadResolver
        ? await mockState.tabReadResolver(version)
        : LOADED_V2;
      return { _tag: "Success" as const, value };
    }
    if (command?.__kind === "history") {
      return {
        _tag: "Success" as const,
        value: { versions: mockState.tabVersions.length > 0 ? mockState.tabVersions : VERSIONS },
      };
    }
    if (command?.__kind === "list-comments") {
      return {
        _tag: "Success" as const,
        value: { comments: mockState.tabComments },
      };
    }
    if (command?.__kind === "share-list") {
      return { _tag: "Success" as const, value: { shares: [], relayConnected: false } };
    }
    if (command?.__kind === "list") {
      return { _tag: "Success" as const, value: { artifacts: [] } };
    }
    return { _tag: "Success" as const, value: {} };
  },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ __kind: "server-config" }),
    projectHubArtifactList: { __kind: "list" },
    projectHubArtifactRead: { __kind: "read" },
    projectHubArtifactHistory: { __kind: "history" },
    projectHubArtifactListComments: { __kind: "list-comments" },
    projectHubArtifactPin: { __kind: "pin", permissionAtom: () => ({ __kind: "pin" }) },
    projectHubArtifactArchive: {
      __kind: "archive",
      permissionAtom: () => ({ __kind: "archive" }),
    },
    projectHubArtifactBrowserPreviewUrl: {
      __kind: "open-browser",
      permissionAtom: () => ({ __kind: "open-browser" }),
    },
    projectHubArtifactShareList: {
      __kind: "share-list",
      permissionAtom: () => ({ __kind: "share-list" }),
    },
    projectHubArtifactShareGet: {
      __kind: "share-get",
      permissionAtom: () => ({ __kind: "share-get" }),
    },
    projectHubArtifactSharePublish: {
      __kind: "share-publish",
      permissionAtom: () => ({ __kind: "share-publish" }),
    },
    projectHubArtifactShareSyncComments: {
      __kind: "share-sync",
      permissionAtom: () => ({ __kind: "share-sync" }),
    },
    projectHubArtifactShareModerateComment: {
      __kind: "share-moderate",
      permissionAtom: () => ({ __kind: "share-moderate" }),
    },
    projectHubCanvasPatch: {
      __kind: "canvas-patch",
      permissionAtom: () => ({ __kind: "canvas-patch" }),
    },
    projectHubCanvasDiff: {
      __kind: "canvas-diff",
      permissionAtom: () => ({ __kind: "canvas-diff" }),
    },
    projectHubCanvasSubmitProposals: {
      __kind: "canvas-submit",
      permissionAtom: () => ({ __kind: "canvas-submit" }),
    },
    projectHubCanvasResolveProposal: {
      __kind: "canvas-resolve",
      permissionAtom: () => ({ __kind: "canvas-resolve" }),
    },
    projectHubArtifactCreateComment: {
      __kind: "create-comment",
      permissionAtom: () => ({ __kind: "create-comment" }),
    },
    projectHubArtifactReplyComment: {
      __kind: "reply-comment",
      permissionAtom: () => ({ __kind: "reply-comment" }),
    },
    projectHubArtifactResolveComment: {
      __kind: "resolve-comment",
      permissionAtom: () => ({ __kind: "resolve-comment" }),
    },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { readonly __kind?: string }) =>
    async (payload: { readonly input?: Record<string, unknown> }) => {
      const input = payload?.input ?? {};
      if (command?.__kind === "canvas-patch") {
        mockState.patchCalls.push(input);
        const nextVersion = ((input.expectedVersion as number | undefined) ?? 2) + 1;
        return {
          _tag: "Success" as const,
          value: {
            artifact: { ...LOADED_V2.artifact, currentVersion: nextVersion },
            version: { ...LOADED_V2.version, id: `ver-${nextVersion}`, version: nextVersion },
          },
        };
      }
      if (command?.__kind === "canvas-submit") {
        mockState.submitCalls.push(input);
        const nextVersion = ((input.expectedVersion as number | undefined) ?? 2) + 1;
        return {
          _tag: "Success" as const,
          value: {
            artifact: { ...LOADED_V2.artifact, currentVersion: nextVersion },
            version: { ...LOADED_V2.version, id: `ver-${nextVersion}`, version: nextVersion },
            submittedStickyIds: input.stickyIds ?? [],
            submittedProposalIds: input.proposalIds ?? [],
            anchorIds: ["anc-new"],
          },
        };
      }
      if (command?.__kind === "canvas-resolve") {
        mockState.resolveCalls.push(input);
        const nextVersion = ((input.expectedVersion as number | undefined) ?? 2) + 1;
        return {
          _tag: "Success" as const,
          value: {
            artifact: { ...LOADED_V2.artifact, currentVersion: nextVersion },
            version: { ...LOADED_V2.version, id: `ver-${nextVersion}`, version: nextVersion },
            proposalId: input.proposalId,
            decision: input.decision,
            resolvedAnchorId: null,
          },
        };
      }
      if (command?.__kind === "reply-comment") {
        mockState.replyCalls.push(input);
        return { _tag: "Success" as const, value: ELEMENT_COMMENT };
      }
      return { _tag: "Success" as const, value: {} };
    },
}));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { ProjectHubCanvasViewer } from "./ProjectHubCanvasViewer";

function resetMocks() {
  mockState.supportsCanvas = true;
  mockState.lastWebViewHtml = "";
  mockState.lastWebViewOnMessage = null;
  mockState.patchCalls = [];
  mockState.submitCalls = [];
  mockState.resolveCalls = [];
  mockState.diffCalls = [];
  mockState.replyCalls = [];
  mockState.readCalls = [];
  mockState.tabReadResolver = null;
  mockState.tabVersions = [];
  mockState.tabComments = [];
  mockState.dialogAlert.mockReset();
}

function mountViewer(overrides?: Partial<Parameters<typeof ProjectHubCanvasViewer>[0]>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const onCanvasMutated = vi.fn();
  const onCommentsChanged = vi.fn();
  const onOpenThread = vi.fn();

  act(() => {
    root.render(
      <ProjectHubCanvasViewer
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        loaded={LOADED_V2}
        versions={VERSIONS}
        comments={[ELEMENT_COMMENT]}
        onCanvasMutated={onCanvasMutated}
        onCommentsChanged={onCommentsChanged}
        onOpenThread={onOpenThread}
        {...overrides}
      />,
    );
  });

  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });

  return { container, onCanvasMutated, onCommentsChanged };
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === label,
  );
  if (!match) {
    throw new Error(`Button "${label}" not found`);
  }
  return match;
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("renders OLED dark canvas, opens Inspector Bottom Sheet on element tap with fields/codeRef/comments, and resolves submitted proposals", async () => {
  resetMocks();
  const { container, onCanvasMutated } = mountViewer();

  expect(mockState.lastWebViewHtml).toContain("background:#000000");
  expect(mockState.lastWebViewHtml).toContain('data-canvas-id="node-run"');

  // Verify native rail + bottom clearance applied to bottom draft action bar
  const draftBar = container.querySelector('[data-testid="canvas-draft-action-bar"]');
  expect(draftBar).not.toBeNull();
  const draftBarStyle = JSON.parse(draftBar!.getAttribute("data-style") ?? "{}");
  expect(draftBarStyle.paddingLeft).toBe(28);
  expect(draftBarStyle.paddingRight).toBe(80);
  expect(draftBarStyle.paddingBottom).toBe(56);

  // Tap node-run via WebView postMessage
  act(() => {
    mockState.lastWebViewOnMessage?.({
      nativeEvent: { data: JSON.stringify({ type: "select", elementId: "node-run" }) },
    });
  });

  const sheet = container.querySelector('[data-testid="canvas-inspector-sheet"]');
  expect(sheet).not.toBeNull();
  expect(sheet!.textContent).toContain("Nemotron Ultra");
  expect(sheet!.textContent).toContain("2e-4");
  expect(sheet!.textContent).toContain("40000");
  expect(sheet!.textContent).toContain("train/run.py#main:42");
  expect(sheet!.textContent).toContain("Double check gradient clipping");

  // Accept submitted proposal
  await act(async () => {
    findButton(container, "Accept").click();
  });

  expect(mockState.resolveCalls).toHaveLength(1);
  expect(mockState.resolveCalls[0]).toMatchObject({
    projectId: PROJECT_ID,
    artifactId: "art-canvas-1",
    proposalId: "prop-submitted-1",
    decision: "accept",
    expectedVersion: 2,
  });
  expect(onCanvasMutated).toHaveBeenCalledWith(
    expect.objectContaining({ id: "art-canvas-1", currentVersion: 3 }),
  );
});

it("drops a draft sticky via patch with expectedVersion and sends ONLY owner drafts in Send to Coordinator (Decision 3A)", async () => {
  resetMocks();
  const { container, onCanvasMutated } = mountViewer();

  // Tap node-run and drop a sticky note
  act(() => {
    mockState.lastWebViewOnMessage?.({
      nativeEvent: { data: JSON.stringify({ type: "select", elementId: "node-run" }) },
    });
  });

  const stickyInput = container.querySelector(
    'input[aria-label="Sticky note text"]',
  ) as HTMLInputElement;
  expect(stickyInput).not.toBeNull();
  await setInputValue(stickyInput, "Check warmup steps");

  await act(async () => {
    findButton(container, "Drop Sticky Note").click();
  });

  expect(mockState.patchCalls).toHaveLength(1);
  expect(mockState.patchCalls[0]).toMatchObject({
    projectId: PROJECT_ID,
    artifactId: "art-canvas-1",
    expectedVersion: 2,
    ops: [
      {
        op: "add_sticky",
        text: "Check warmup steps",
        attachedToId: "node-run",
        frameId: "frame-runs",
        status: "draft",
        authorKind: "user",
      },
    ],
  });
  expect(onCanvasMutated).toHaveBeenCalledWith(
    expect.objectContaining({ id: "art-canvas-1", currentVersion: 3 }),
  );

  // Close sheet and tap Send to Coordinator in bottom bar -> must exclude sticky-external!
  act(() => {
    const closeBtn = container.querySelector(
      'button[aria-label="Close inspector"]',
    ) as HTMLButtonElement;
    closeBtn.click();
  });

  await act(async () => {
    findButton(container, "Send to Coordinator").click();
  });

  expect(mockState.submitCalls).toHaveLength(1);
  expect(mockState.submitCalls[0]).toEqual({
    projectId: PROJECT_ID,
    artifactId: "art-canvas-1",
    stickyIds: ["sticky-owner"],
    expectedVersion: 2,
  });

  // Explicitly inspecting external sticky offers manual Promote & Send to Coordinator
  act(() => {
    mockState.lastWebViewOnMessage?.({
      nativeEvent: { data: JSON.stringify({ type: "select", elementId: "sticky-external" }) },
    });
  });

  await act(async () => {
    findButton(container, "Promote & Send to Coordinator").click();
  });

  expect(mockState.submitCalls).toHaveLength(2);
  expect(mockState.submitCalls[1]).toEqual({
    projectId: PROJECT_ID,
    artifactId: "art-canvas-1",
    stickyIds: ["sticky-external"],
    expectedVersion: 2,
  });
});

it("toggles to Diffs view with Hide layout-only moves ON by default and displays 7-bucket frame-grouped changelog", async () => {
  resetMocks();
  const { container } = mountViewer();

  await act(async () => {
    findButton(container, "Diffs").click();
  });

  expect(mockState.diffCalls).toHaveLength(1);
  expect(mockState.diffCalls[0]).toMatchObject({
    fromVersion: 1,
    toVersion: 2,
    hideGeometryOnly: true,
  });

  const hideSwitch = container.querySelector(
    'input[aria-label="Hide layout-only moves"]',
  ) as HTMLInputElement;
  expect(hideSwitch).not.toBeNull();
  expect(hideSwitch.checked).toBe(true);

  expect(container.textContent).toContain("Active Runs");
  expect(container.textContent).toContain("Deprecated Probe");
  expect(container.textContent).toContain("1 layout-only move hidden");
  expect(container.textContent).not.toContain("Layout Shifted Card");

  // Toggle Hide layout-only moves OFF -> reveals geometry_only item
  await act(async () => {
    hideSwitch.click();
  });

  expect(mockState.diffCalls).toHaveLength(2);
  expect(mockState.diffCalls[1]).toMatchObject({
    hideGeometryOnly: false,
  });
  expect(container.textContent).toContain("Layout Shifted Card");

  // Tap removed diff item -> opens Inspector sheet with Removed badge
  await act(async () => {
    const removedBtn = container.querySelector(
      'button[aria-label="Inspect change Deprecated Probe"]',
    ) as HTMLButtonElement;
    removedBtn.click();
  });
  const sheet = container.querySelector('[data-testid="canvas-inspector-sheet"]');
  expect(sheet).not.toBeNull();
  expect(sheet!.textContent).toContain("Deprecated Probe");
  expect(sheet!.textContent).toContain("Removed");
});

it("renders graceful mixed-version fallback and skips canvas RPCs when projectHubCanvas capability is absent", async () => {
  resetMocks();
  mockState.supportsCanvas = false;
  const { container } = mountViewer();

  expect(container.textContent).toContain("Read-only canvas preview");
  expect(container.querySelector('[data-testid="canvas-draft-action-bar"]')).toBeNull();

  // Switch to Diffs view -> shows server update notice and does NOT invoke projectHubCanvasDiff
  await act(async () => {
    findButton(container, "Diffs").click();
  });

  expect(mockState.diffCalls).toHaveLength(0);
  expect(container.textContent).toContain("Server update required");
});

function makeCanvasSnapshot(currentVersion: number, revision = 1): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship mobile canvas",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: null,
      },
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 12,
      inboxCoalesceMs: 5000,
      createdAt: NOW,
      updatedAt: NOW,
      handoffTombstone: null,
    },
    memoryFiles: [],
    artifacts: [{ ...LOADED_V2.artifact, currentVersion }],
    channels: [],
    tasks: [],
    recentPosts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    provisionalHabits: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    inboxCounts: { pending: 0, processing: 0, completed: 0, failed: 0, superseded: 0 },
    guardsOutboxAnswerRevision: true,
    supportsOutboxCustomAnswer: true,
    revision,
  };
}

function makeCanvasVersionContent(
  version: number,
  doc: B3CanvasDocumentV1,
): ProjectArtifactContent {
  return {
    artifact: { ...LOADED_V2.artifact, currentVersion: Math.max(version, 2) },
    version: {
      id: `ver-${version}`,
      artifactId: "art-canvas-1",
      version,
      sha256: `sha-${version}`,
      byteSize: 1024,
      changeNote: `Version ${version}`,
      createdByThreadId: null,
      createdByRunId: null,
      createdAt: NOW,
    },
    content: JSON.stringify(doc),
  };
}

it("P2-1 & P2-2: follows latest after canvas write, disables writes on historical versions, and preserves Inspector draft input across background v3->v4 update", async () => {
  resetMocks();
  const v3Doc: B3CanvasDocumentV1 = {
    ...CANVAS_V2,
    elements: {
      ...CANVAS_V2.elements,
      "node-run": {
        id: "node-run",
        type: "node",
        shape: "card",
        title: "Nemotron v3",
        frameId: "frame-runs",
        x: 60,
        y: 100,
        w: 240,
        h: 120,
      },
    },
  };
  const v4Doc: B3CanvasDocumentV1 = {
    ...CANVAS_V2,
    elements: {
      ...CANVAS_V2.elements,
      "node-run": {
        id: "node-run",
        type: "node",
        shape: "card",
        title: "Nemotron v4",
        frameId: "frame-runs",
        x: 60,
        y: 100,
        w: 240,
        h: 120,
      },
    },
  };
  const versionMap: Record<number, ProjectArtifactContent> = {
    1: makeCanvasVersionContent(1, CANVAS_V1),
    2: makeCanvasVersionContent(2, CANVAS_V2),
    3: makeCanvasVersionContent(3, v3Doc),
    4: makeCanvasVersionContent(4, v4Doc),
  };
  mockState.tabReadResolver = (ver) => versionMap[ver ?? 2] ?? versionMap[2]!;
  mockState.tabVersions = [
    versionMap[4]!.version,
    versionMap[3]!.version,
    versionMap[2]!.version,
    versionMap[1]!.version,
  ];
  mockState.tabComments = [ELEMENT_COMMENT];

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(2, 1)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  // Drop a sticky note on node-run -> writes v3, stays following latest (not pinned to v3)
  act(() => {
    mockState.lastWebViewOnMessage?.({
      nativeEvent: { data: JSON.stringify({ type: "select", elementId: "node-run" }) },
    });
  });
  const stickyInput = container.querySelector(
    'input[aria-label="Sticky note text"]',
  ) as HTMLInputElement;
  await setInputValue(stickyInput, "Initial sticky");
  await act(async () => {
    findButton(container, "Drop Sticky Note").click();
  });
  expect(mockState.readCalls.at(-1)).toMatchObject({ version: 3 });

  // Type a half-finished sticky note while Inspector remains open, then push background v4 snapshot
  const draftInputAfterV3 = container.querySelector(
    'input[aria-label="Sticky note text"]',
  ) as HTMLInputElement;
  expect(draftInputAfterV3).not.toBeNull();
  await setInputValue(draftInputAfterV3, "Half-typed note surviving v4");

  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(4, 2)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  // Viewer followed latest to v4 AND preserved the open Inspector + half-typed draft
  expect(mockState.readCalls.at(-1)).toMatchObject({ version: 4 });
  const sheetAfterV4 = container.querySelector('[data-testid="canvas-inspector-sheet"]');
  expect(sheetAfterV4).not.toBeNull();
  expect(sheetAfterV4!.textContent).toContain("Nemotron v4");
  const preservedInput = container.querySelector(
    'input[aria-label="Sticky note text"]',
  ) as HTMLInputElement;
  expect(preservedInput.value).toBe("Half-typed note surviving v4");

  // Switch to historical v1 via version selector chip -> read-only bar shown, write controls hidden
  act(() => {
    (container.querySelector('button[aria-label="Close inspector"]') as HTMLButtonElement).click();
  });
  await act(async () => {
    findButton(container, "v4").click();
  });
  expect(container.querySelector('[data-testid="canvas-versions-sheet"]')).not.toBeNull();
  await act(async () => {
    (container.querySelector('button[aria-label="Open version v1"]') as HTMLButtonElement).click();
  });
  expect(container.querySelector('[data-testid="canvas-historical-bar"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="canvas-draft-action-bar"]')).toBeNull();
  act(() => {
    mockState.lastWebViewOnMessage?.({
      nativeEvent: { data: JSON.stringify({ type: "select", elementId: "node-run" }) },
    });
  });
  expect(container.querySelector('input[aria-label="Sticky note text"]')).toBeNull();
});

it("P2-3: exposes version selector and comments sheet directly in Canvas preview without switching to Raw", async () => {
  resetMocks();
  const docComment: ProjectArtifactCommentThread = {
    ...ELEMENT_COMMENT,
    anchor: {
      ...ELEMENT_COMMENT.anchor,
      id: "anc-doc-1",
      anchorKind: "document",
      elementSelector: undefined,
    },
    rootPost: {
      ...ELEMENT_COMMENT.rootPost,
      id: "post-doc-1",
      body: "Overall canvas layout looks solid",
    },
  };
  mockState.tabReadResolver = () => LOADED_V2;
  mockState.tabVersions = VERSIONS;
  mockState.tabComments = [docComment];

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(2, 1)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  await act(async () => {
    findButton(container, "Comments (1)").click();
  });
  const commentsSheet = container.querySelector('[data-testid="canvas-comments-sheet"]');
  expect(commentsSheet).not.toBeNull();
  expect(commentsSheet!.textContent).toContain("Overall canvas layout looks solid");
});

it("Nit 1 & Nit 2: forwards publishToShare + Hidden badge on shared threads and opens external draft on bar tap", async () => {
  resetMocks();
  const externalOnlyDoc: B3CanvasDocumentV1 = {
    schemaVersion: 1,
    preset: "freeform",
    styleDefaults: { roughness: 0, fontFamily: "sans" },
    elements: {
      "sticky-ext-only": {
        id: "sticky-ext-only",
        type: "sticky",
        text: "Coworker feedback note",
        color: "blue",
        status: "draft",
        authorLabel: "Maya",
        authorKind: "external",
        x: 40,
        y: 40,
        w: 180,
        h: 96,
      },
    },
    zOrder: ["sticky-ext-only"],
  };
  const sharedThread: ProjectArtifactCommentThread = {
    ...ELEMENT_COMMENT,
    anchor: {
      ...ELEMENT_COMMENT.anchor,
      id: "anc-shared-ext",
      elementSelector: "canvas:el:sticky-ext-only",
    },
    rootPost: {
      ...ELEMENT_COMMENT.rootPost,
      id: "post-shared-1",
      authorKind: "external",
      authorLabel: "Maya",
      body: "Hidden external note",
    },
    sharedThread: {
      shareId: "share-1",
      shareActive: true,
      rootCloudCommentId: "cloud-1",
      hiddenAt: NOW,
      hiddenBy: "Ben",
      deletedAt: null,
      commentsByPostId: {
        "post-shared-1": {
          cloudCommentId: "cloud-1",
          shareId: "share-1",
          origin: "external",
          authorUserId: null,
          authorEmail: "maya@pangram.com",
          hiddenAt: NOW,
          hiddenBy: "Ben",
          deletedAt: null,
        },
      },
    },
  };
  const activeShare = { shareId: "share-1" } as unknown as ArtifactShareSummary;
  const { container } = mountViewer({
    loaded: { ...LOADED_V2, content: JSON.stringify(externalOnlyDoc) },
    comments: [sharedThread],
    activeShare,
  });

  // Tap the external draft bar -> opens sticky-ext-only in Inspector
  await act(async () => {
    const extBtn = container.querySelector(
      'button[aria-label="1 external draft · tap to review"]',
    ) as HTMLButtonElement;
    expect(extBtn).not.toBeNull();
    extBtn.click();
  });

  const sheet = container.querySelector('[data-testid="canvas-inspector-sheet"]');
  expect(sheet).not.toBeNull();
  expect(sheet!.textContent).toContain("Hidden");

  const replyInput = container.querySelector(
    'input[aria-label="Reply to shared thread"]',
  ) as HTMLInputElement;
  await setInputValue(replyInput, "Thanks, looking into this!");
  await act(async () => {
    findButton(container, "Reply to shared thread").click();
  });
  expect(mockState.replyCalls).toHaveLength(1);
  expect(mockState.replyCalls[0]).toMatchObject({
    anchorId: "anc-shared-ext",
    body: "Thanks, looking into this!",
    publishToShare: true,
  });
});

it("P2-A: keeps sticky input mounted without flashing read-only while following an in-flight latest version fetch", async () => {
  resetMocks();
  const v3Content = makeCanvasVersionContent(3, {
    ...CANVAS_V2,
    elements: {
      ...CANVAS_V2.elements,
      "node-run": {
        id: "node-run",
        type: "node",
        shape: "card",
        title: "Nemotron v3",
        frameId: "frame-runs",
        x: 60,
        y: 100,
        w: 240,
        h: 120,
      },
    },
  });
  let resolveV3Read: ((value: ProjectArtifactContent) => void) | null = null;
  mockState.tabReadResolver = (ver) => {
    if (ver === 3) {
      return new Promise<ProjectArtifactContent>((resolve) => {
        resolveV3Read = resolve;
      });
    }
    return LOADED_V2;
  };
  mockState.tabVersions = [v3Content.version, ...VERSIONS];
  mockState.tabComments = [];

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(2, 1)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  act(() => {
    mockState.lastWebViewOnMessage?.({
      nativeEvent: { data: JSON.stringify({ type: "select", elementId: "node-run" }) },
    });
  });
  const stickyInputBefore = container.querySelector(
    'input[aria-label="Sticky note text"]',
  ) as HTMLInputElement;
  expect(stickyInputBefore).not.toBeNull();
  await setInputValue(stickyInputBefore, "Typing while v3 loads");

  // Push v3 snapshot while v3 read remains pending
  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(3, 2)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  expect(resolveV3Read).not.toBeNull();
  // No read-only historical bar flash, and the SAME input node remains mounted with text intact
  expect(container.querySelector('[data-testid="canvas-historical-bar"]')).toBeNull();
  const stickyInputInFlight = container.querySelector(
    'input[aria-label="Sticky note text"]',
  ) as HTMLInputElement;
  expect(stickyInputInFlight).toBe(stickyInputBefore);
  expect(stickyInputInFlight.value).toBe("Typing while v3 loads");
  // Submit button is disabled while refreshing latest so stale expectedVersion cannot be sent
  expect(findButton(container, "Drop Sticky Note").disabled).toBe(true);
  expect(findButton(container, "Send to Coordinator").disabled).toBe(true);

  await act(async () => {
    resolveV3Read!(v3Content);
  });
  expect(findButton(container, "Drop Sticky Note").disabled).toBe(false);
});

it("P2-B: preserves half-typed document comment in Canvas Comments sheet across background version bump", async () => {
  resetMocks();
  const v3Content = makeCanvasVersionContent(3, CANVAS_V2);
  mockState.tabReadResolver = (ver) => (ver === 3 ? v3Content : LOADED_V2);
  mockState.tabVersions = [v3Content.version, ...VERSIONS];
  mockState.tabComments = [];

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(2, 1)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  await act(async () => {
    findButton(container, "Comments").click();
  });
  const docInputBefore = container.querySelector(
    'input[aria-label="Comment on artifact"]',
  ) as HTMLInputElement;
  expect(docInputBefore).not.toBeNull();
  await setInputValue(docInputBefore, "Half-typed document comment");

  await act(async () => {
    root.render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeCanvasSnapshot(3, 2)}
        requestedArtifactId="art-canvas-1"
        requestedArtifactNonce={1}
        onOpenThread={vi.fn()}
      />,
    );
  });

  const docInputAfter = container.querySelector(
    'input[aria-label="Comment on artifact"]',
  ) as HTMLInputElement;
  expect(docInputAfter).toBe(docInputBefore);
  expect(docInputAfter.value).toBe("Half-typed document comment");
});
