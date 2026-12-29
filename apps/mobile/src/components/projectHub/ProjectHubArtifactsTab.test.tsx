import { expect, it } from "@effect/vitest";
import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectArtifactCommentThread,
  type ProjectArtifactContent,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-artifacts");
const PROJECT_ID = ProjectId.make("proj-mobile-artifacts");
const NOW = "2026-12-01T12:00:00.000Z";

const HTML_ARTIFACT: ProjectArtifactContent = {
  artifact: {
    id: "art-mobile-html",
    projectId: PROJECT_ID,
    slug: "mobile-report",
    title: "Mobile Interactive Report",
    kind: "html",
    mimeType: "text/html",
    summary: "Charts and metrics",
    tags: ["report"],
    pinned: false,
    currentVersion: 2,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  },
  version: {
    id: "ver-mobile-html-2",
    artifactId: "art-mobile-html",
    version: 2,
    sha256: "sha-mobile-2",
    byteSize: 64,
    changeNote: "Latest charts",
    createdByThreadId: null,
    createdByRunId: null,
    createdAt: NOW,
  },
  content: "<!doctype html><html><body><h1>Mobile Chart v2</h1></body></html>",
};

const HTML_ARTIFACT_V1: ProjectArtifactContent = {
  artifact: HTML_ARTIFACT.artifact,
  version: {
    ...HTML_ARTIFACT.version,
    id: "ver-mobile-html-1",
    version: 1,
    sha256: "sha-mobile-1",
    changeNote: "Initial charts",
  },
  content: "<!doctype html><html><body><h1>Mobile Chart v1</h1></body></html>",
};

const mockState = vi.hoisted(() => ({
  canOpenInBrowser: true,
  canManageShare: true,
  canModerateShareComment: true,
  httpBaseUrl: "https://hub.b3hub.dev:3773" as string | null,
  createBrowserPreviewUrl: vi.fn(),
  tryOpenExternalUrl: vi.fn(),
  tryCopyTextWithHaptic: vi.fn<(...args: Array<unknown>) => Promise<boolean>>(async () => true),
  nativeShare: vi.fn<(...args: Array<unknown>) => Promise<{ action: string }>>(async () => ({
    action: "sharedAction",
  })),
  dialogAlert: vi.fn(),
  versions: [] as Array<ProjectArtifactContent["version"]>,
  shares: [] as Array<ArtifactShareSummary>,
  comments: [] as Array<ProjectArtifactCommentThread>,
  nextPublishReturnsWarning: false,
  listSharesCalls: 0,
  listCommentsCalls: 0,
  publishShareCalls: [] as Array<Record<string, unknown>>,
  updateShareCalls: [] as Array<Record<string, unknown>>,
  rotateShareCalls: [] as Array<Record<string, unknown>>,
  revokeShareCalls: [] as Array<Record<string, unknown>>,
  replyCommentCalls: [] as Array<Record<string, unknown>>,
  moderateCommentCalls: [] as Array<Record<string, unknown>>,
  readVersionOverride: null as
    | ((input: { readonly version?: number }) => Promise<
        | {
            readonly _tag: "Success";
            readonly value: ProjectArtifactContent;
          }
        | {
            readonly _tag: "Failure";
            readonly cause: Cause.Cause<unknown>;
          }
      >)
    | null,
}));

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div data-rn="view">{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  const Image = ({ accessibilityLabel }: { accessibilityLabel?: string }) => (
    <img alt={accessibilityLabel ?? ""} />
  );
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
    Image,
    KeyboardAvoidingView: View,
    Modal,
    Platform: { OS: "ios" },
    Pressable,
    ScrollView,
    Share: { share: (...args: unknown[]) => mockState.nativeShare(...args) },
    Text: View,
    View,
  };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="mobile-spinner" />,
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
vi.mock("../ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
    disabled,
  }: {
    value?: boolean;
    onValueChange?: (next: boolean) => void;
    disabled?: boolean;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(value)}
      disabled={disabled}
      onChange={(event) => onValueChange?.(event.target.checked)}
    />
  ),
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({
  tryCopyTextWithHaptic: (...args: unknown[]) => mockState.tryCopyTextWithHaptic(...args),
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => <div data-md>{markdown}</div>,
}));
vi.mock("./ProjectHubCanvasViewer", () => ({
  ProjectHubCanvasViewer: () => <div data-canvas-viewer />,
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: (...args: unknown[]) => mockState.tryOpenExternalUrl(...args),
}));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () =>
    mockState.httpBaseUrl === null
      ? Option.none()
      : Option.some({ httpBaseUrl: mockState.httpBaseUrl }),
}));

vi.mock("@effect/atom-react", () => ({
  RegistryContext: { _currentValue: {} },
  useAtomValue: (atom: { readonly __kind?: string }) => {
    if (atom?.__kind === "open-browser") return mockState.canOpenInBrowser;
    if (atom?.__kind === "share-publish") return mockState.canManageShare;
    if (atom?.__kind === "share-moderate") return mockState.canModerateShareComment;
    return true;
  },
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async (
    _registry: unknown,
    command: { readonly __kind?: string },
    payload?: { readonly input?: { readonly version?: number } },
  ) => {
    if (command?.__kind === "read") {
      if (mockState.readVersionOverride !== null) {
        return await mockState.readVersionOverride(payload?.input ?? {});
      }
      return {
        _tag: "Success" as const,
        value: payload?.input?.version === 1 ? HTML_ARTIFACT_V1 : HTML_ARTIFACT,
      };
    }
    if (command?.__kind === "history") {
      return { _tag: "Success" as const, value: { versions: mockState.versions } };
    }
    if (command?.__kind === "list-comments") {
      mockState.listCommentsCalls += 1;
      return { _tag: "Success" as const, value: { comments: [...mockState.comments] } };
    }
    if (command?.__kind === "share-list") {
      mockState.listSharesCalls += 1;
      return {
        _tag: "Success" as const,
        value: { shares: [...mockState.shares], relayConnected: true },
      };
    }
    if (command?.__kind === "share-get") {
      const artifactId = (payload?.input as { readonly artifactId?: string } | undefined)
        ?.artifactId;
      const share = mockState.shares.find((item) => item.artifactId === artifactId) ?? null;
      return { _tag: "Success" as const, value: { share, relayConnected: true } };
    }
    return { _tag: "Success" as const, value: { artifacts: [], comments: [] } };
  },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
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
    projectHubArtifactCreateComment: {
      __kind: "create-comment",
      permissionAtom: () => ({ __kind: "create-comment" }),
    },
    projectHubArtifactReplyComment: {
      __kind: "reply",
      permissionAtom: () => ({ __kind: "reply" }),
    },
    projectHubArtifactResolveComment: {
      __kind: "resolve",
      permissionAtom: () => ({ __kind: "resolve" }),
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
    projectHubArtifactShareUpdate: {
      __kind: "share-update",
      permissionAtom: () => ({ __kind: "share-update" }),
    },
    projectHubArtifactShareRotate: {
      __kind: "share-rotate",
      permissionAtom: () => ({ __kind: "share-rotate" }),
    },
    projectHubArtifactShareRevoke: {
      __kind: "share-revoke",
      permissionAtom: () => ({ __kind: "share-revoke" }),
    },
    projectHubArtifactShareSyncComments: {
      __kind: "share-sync",
      permissionAtom: () => ({ __kind: "share-sync" }),
    },
    projectHubArtifactShareModerateComment: {
      __kind: "share-moderate",
      permissionAtom: () => ({ __kind: "share-moderate" }),
    },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { readonly __kind?: string }) =>
    async (payload: { readonly input?: Record<string, unknown> }) => {
      const input = payload?.input ?? {};
      if (command?.__kind === "open-browser") {
        return await mockState.createBrowserPreviewUrl(payload);
      }
      if (command?.__kind === "share-get") {
        const share = mockState.shares.find((item) => item.artifactId === input.artifactId) ?? null;
        return { _tag: "Success" as const, value: { share, relayConnected: true } };
      }
      if (command?.__kind === "share-publish") {
        mockState.publishShareCalls.push(input);
        const warningSha = "f".repeat(64);
        if (
          mockState.nextPublishReturnsWarning &&
          input.acknowledgedSnapshotSha256 !== warningSha
        ) {
          return {
            _tag: "Success" as const,
            value: {
              status: "secret_warning",
              snapshotSha256: warningSha,
              warnings: [
                {
                  ruleId: "aws_access_key",
                  label: "AWS Access Key ID",
                  line: 2,
                  snippet: "AKIAIO…MPLE",
                },
              ],
            },
          };
        }
        const created: ArtifactShareSummary = {
          shareId: "share-mobile-1",
          artifactId: String(input.artifactId),
          shareUrl: "https://app.b3hub.dev/s/MobileShareToken123456",
          accessMode: (input.accessMode as "email_list" | "public") ?? "email_list",
          defaultRole: (input.defaultRole as "viewer" | "commenter") ?? "viewer",
          grants: (input.grants as ArtifactShareSummary["grants"]) ?? [],
          publishedVersion: 2,
          snapshotSeq: 1,
          notifyMode: "digest",
          showOwnerName: Boolean(input.showOwnerName),
          createdAt: NOW,
          updatedAt: NOW,
        };
        mockState.shares = [
          created,
          ...mockState.shares.filter((item) => item.artifactId !== created.artifactId),
        ];
        return { _tag: "Success" as const, value: { status: "published", share: created } };
      }
      if (command?.__kind === "share-update") {
        mockState.updateShareCalls.push(input);
        const existing = mockState.shares.find((item) => item.artifactId === input.artifactId);
        const updated: ArtifactShareSummary = {
          ...(existing ?? {
            shareId: "share-mobile-1",
            artifactId: String(input.artifactId),
            shareUrl: "https://app.b3hub.dev/s/MobileShareToken123456",
            accessMode: "email_list",
            defaultRole: "viewer",
            grants: [],
            publishedVersion: 1,
            snapshotSeq: 1,
            notifyMode: "digest",
            showOwnerName: false,
            createdAt: NOW,
            updatedAt: NOW,
          }),
          publishedVersion: input.republishSnapshot ? 2 : (existing?.publishedVersion ?? 1),
          snapshotSeq: (existing?.snapshotSeq ?? 1) + 1,
        };
        mockState.shares = [
          updated,
          ...mockState.shares.filter((item) => item.artifactId !== updated.artifactId),
        ];
        return { _tag: "Success" as const, value: { status: "updated", share: updated } };
      }
      if (command?.__kind === "share-rotate") {
        mockState.rotateShareCalls.push(input);
        const existing = mockState.shares.find((item) => item.artifactId === input.artifactId)!;
        const rotated: ArtifactShareSummary = {
          ...existing,
          shareUrl: "https://app.b3hub.dev/s/MobileRotatedToken9999",
        };
        mockState.shares = [
          rotated,
          ...mockState.shares.filter((item) => item.artifactId !== rotated.artifactId),
        ];
        return { _tag: "Success" as const, value: { share: rotated } };
      }
      if (command?.__kind === "share-revoke") {
        mockState.revokeShareCalls.push(input);
        mockState.shares = mockState.shares.filter((item) => item.artifactId !== input.artifactId);
        return { _tag: "Success" as const, value: { revoked: true } };
      }
      if (command?.__kind === "reply") {
        mockState.replyCommentCalls.push(input);
        const target = mockState.comments.find((t) => t.anchor.id === input.anchorId);
        return { _tag: "Success" as const, value: target ?? {} };
      }
      if (command?.__kind === "share-moderate") {
        mockState.moderateCommentCalls.push(input);
        return { _tag: "Success" as const, value: { ok: true, thread: null } };
      }
      if (command?.__kind === "share-sync") {
        return {
          _tag: "Success" as const,
          value: { syncedCount: 0, updatedCount: 0, latestSeq: 1 },
        };
      }
      return { _tag: "Success" as const, value: {} };
    },
}));

import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";

function makeSnapshot(): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship expanded artifacts",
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
    artifacts: [HTML_ARTIFACT.artifact],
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
    revision: 1,
  };
}

function resetMocks() {
  mockState.canOpenInBrowser = true;
  mockState.httpBaseUrl = "https://hub.b3hub.dev:3773";
  mockState.versions = [HTML_ARTIFACT.version];
  mockState.readVersionOverride = null;
  mockState.createBrowserPreviewUrl.mockReset();
  mockState.tryOpenExternalUrl.mockReset();
  mockState.dialogAlert.mockReset();
}

it("opens HTML artifacts in the device browser via signed preview URL and renders a single Open in browser action in the expanded modal (Nit 11)", async () => {
  resetMocks();
  mockState.createBrowserPreviewUrl.mockResolvedValue({
    _tag: "Success",
    value: {
      path: "/api/project-hub/artifacts/preview/mobile-signed-token.sig",
      expiresAt: "2026-12-01T12:30:00.000Z",
    },
  });
  mockState.tryOpenExternalUrl.mockResolvedValue(true);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const openBrowserButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(openBrowserButton).toBeTruthy();

    await act(async () => {
      openBrowserButton!.click();
      await Promise.resolve();
    });

    expect(mockState.createBrowserPreviewUrl).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        artifactId: HTML_ARTIFACT.artifact.id,
        version: 2,
      },
    });
    expect(mockState.tryOpenExternalUrl).toHaveBeenCalledWith(
      "https://hub.b3hub.dev:3773/api/project-hub/artifacts/preview/mobile-signed-token.sig",
      "artifact-preview",
    );

    // Open the full-screen expanded reader modal and verify only ONE Open in browser button exists.
    expect(container.querySelector('[data-rn="modal"]')).toBeNull();
    const expandButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Expand",
    );
    expect(expandButton).toBeTruthy();
    await act(async () => {
      expandButton!.click();
    });

    const modal = container.querySelector('[data-rn="modal"]');
    expect(modal).not.toBeNull();
    const modalOpenButtons = Array.from(modal!.querySelectorAll("button")).filter(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(modalOpenButtons).toHaveLength(1);

    const closeButton = Array.from(modal!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Close",
    );
    expect(closeButton).toBeTruthy();
    await act(async () => {
      closeButton!.click();
    });
    expect(container.querySelector('[data-rn="modal"]')).toBeNull();
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("P2-10: gates Expand and Open in browser while switching versions so stale versions cannot render or open", async () => {
  resetMocks();
  mockState.versions = [HTML_ARTIFACT.version, HTML_ARTIFACT_V1.version];
  let resolveV1!: (value: {
    readonly _tag: "Success";
    readonly value: ProjectArtifactContent;
  }) => void;
  mockState.readVersionOverride = (input) => {
    if (input.version === 1) {
      return new Promise((resolve) => {
        resolveV1 = resolve;
      });
    }
    return Promise.resolve({ _tag: "Success", value: HTML_ARTIFACT });
  };
  mockState.createBrowserPreviewUrl.mockResolvedValue({
    _tag: "Success",
    value: {
      path: "/api/project-hub/artifacts/preview/v1-signed.sig",
      expiresAt: "2026-12-01T12:30:00.000Z",
    },
  });
  mockState.tryOpenExternalUrl.mockResolvedValue(true);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    expect(
      Array.from(container.querySelectorAll("button")).some((btn) => btn.textContent === "Expand"),
    ).toBe(true);

    // Tap v1 version chip -> while v1 is loading, Expand and Open in browser must be gated behind a spinner.
    const v1Chip = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "v1",
    );
    expect(v1Chip).toBeTruthy();
    await act(async () => {
      v1Chip!.click();
    });

    expect(container.querySelector('[data-testid="mobile-spinner"]')).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll("button")).some((btn) => btn.textContent === "Expand"),
    ).toBe(false);
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (btn) => btn.textContent === "Open in browser",
      ),
    ).toBe(false);

    // Once v1 finishes loading, Expand and Open in browser return and target v1.
    await act(async () => {
      resolveV1({ _tag: "Success", value: HTML_ARTIFACT_V1 });
      await Promise.resolve();
    });

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.createBrowserPreviewUrl).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        artifactId: HTML_ARTIFACT.artifact.id,
        version: 1,
      },
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("P2-6: rejects spoofed or cross-origin preview paths returned by RPC without opening an external URL", async () => {
  resetMocks();
  mockState.createBrowserPreviewUrl.mockResolvedValue({
    _tag: "Success",
    value: {
      path: "https://evil.example/api/project-hub/artifacts/preview/payload.sig",
      expiresAt: "2026-12-01T12:30:00.000Z",
    },
  });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(openBtn).toBeTruthy();

    await act(async () => {
      openBtn!.click();
      await Promise.resolve();
    });

    expect(mockState.tryOpenExternalUrl).not.toHaveBeenCalled();
    expect(mockState.dialogAlert).toHaveBeenCalledWith(
      "Failed to open artifact in browser",
      "Could not resolve the preview URL for this environment.",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("shows error and Retry button inside the expanded modal when a refresh fails and recovers on Retry", async () => {
  resetMocks();
  const HTML_ARTIFACT_V3: ProjectArtifactContent = {
    artifact: {
      ...HTML_ARTIFACT.artifact,
      currentVersion: 3,
    },
    version: {
      ...HTML_ARTIFACT.version,
      id: "ver-mobile-html-3",
      version: 3,
      sha256: "sha-mobile-3",
      changeNote: "Refreshed charts",
    },
    content: "<!doctype html><html><body><h1>Mobile Chart v3</h1></body></html>",
  };

  let failV3Once = true;
  mockState.readVersionOverride = (input) => {
    if (input.version === 3) {
      if (failV3Once) {
        failV3Once = false;
        return Promise.resolve({
          _tag: "Failure",
          cause: Cause.fail(new Error("Temporary network timeout")),
        });
      }
      return Promise.resolve({ _tag: "Success", value: HTML_ARTIFACT_V3 });
    }
    return Promise.resolve({ _tag: "Success", value: HTML_ARTIFACT });
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const onOpenThread = vi.fn();

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={onOpenThread}
        />,
      );
      await Promise.resolve();
    });

    // Open expanded modal while v2 is loaded.
    const expandButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Expand",
    );
    expect(expandButton).toBeTruthy();
    await act(async () => {
      expandButton!.click();
    });
    expect(container.querySelector('[data-rn="modal"]')).not.toBeNull();

    // Push a snapshot update to v3 whose first read fails while expanded modal is open.
    const updatedSnapshot: ProjectHubSnapshot = {
      ...makeSnapshot(),
      revision: 2,
      artifacts: [HTML_ARTIFACT_V3.artifact],
    };
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={updatedSnapshot}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={onOpenThread}
        />,
      );
      await Promise.resolve();
    });

    const modal = container.querySelector('[data-rn="modal"]')!;
    expect(modal).not.toBeNull();
    // Must not spin indefinitely: show error text and Retry button inside the expanded modal.
    expect(modal.querySelector('[data-testid="mobile-spinner"]')).toBeNull();
    expect(modal.textContent).toContain("Temporary network timeout");
    const retryButton = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Retry",
    );
    expect(retryButton).toBeTruthy();

    // Tap Retry inside the modal and confirm clean recovery to v3.
    await act(async () => {
      retryButton!.click();
      await Promise.resolve();
    });

    expect(modal.textContent).not.toContain("Temporary network timeout");
    expect(modal.querySelector('[data-testid="mobile-spinner"]')).toBeNull();
    const rawButton = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Raw",
    );
    expect(rawButton).toBeTruthy();
    await act(async () => {
      rawButton!.click();
    });
    expect(modal.textContent).toContain("Mobile Chart v3");
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("supports mobile Share modal lifecycle (grants, webmail block, secret warning, copy, OS Share Sheet, rotate, revoke)", async () => {
  mockState.shares = [];
  mockState.comments = [];
  mockState.versions = [HTML_ARTIFACT.version];
  mockState.readVersionOverride = null;
  mockState.nextPublishReturnsWarning = true;
  mockState.publishShareCalls = [];
  mockState.rotateShareCalls = [];
  mockState.revokeShareCalls = [];
  mockState.tryCopyTextWithHaptic.mockClear();
  mockState.nativeShare.mockClear();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const shareTrigger = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Share",
    );
    expect(shareTrigger).toBeTruthy();

    await act(async () => {
      shareTrigger!.click();
      await Promise.resolve();
    });

    const modal = container.querySelector('[data-rn="modal"]')!;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain("Share artifact");

    const grantInput = modal.querySelector(
      'input[aria-label="Invite email or domain"]',
    ) as HTMLInputElement;
    expect(grantInput).not.toBeNull();
    const setInputValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setInputValue(grantInput, "@gmail.com");
    });
    const addButton = () =>
      Array.from(modal.querySelectorAll("button")).find((btn) => btn.textContent === "Add invite");
    await act(async () => {
      addButton()!.click();
    });
    expect(modal.textContent).toContain("Consumer webmail domains cannot be added");

    await act(async () => {
      setInputValue(grantInput, "alice@acme.com");
    });
    await act(async () => {
      addButton()!.click();
    });
    expect(modal.textContent).toContain("alice@acme.com");

    const createBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Create share link",
    );
    await act(async () => {
      createBtn!.click();
      await Promise.resolve();
    });
    expect(modal.textContent).toContain("Potential secrets detected in artifact");

    const confirmBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Publish anyway",
    );
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.publishShareCalls).toHaveLength(2);
    expect(mockState.publishShareCalls[1]?.acknowledgedSnapshotSha256).toBe("f".repeat(64));
    expect(modal.textContent).toContain("https://app.b3hub.dev/s/MobileShareToken123456");

    const copyBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Copy link",
    );
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.tryCopyTextWithHaptic).toHaveBeenCalledWith(
      "https://app.b3hub.dev/s/MobileShareToken123456",
      { target: "share-link" },
    );

    const osShareBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Share",
    );
    await act(async () => {
      osShareBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.nativeShare).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://app.b3hub.dev/s/MobileShareToken123456",
      }),
    );

    const rotateBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Rotate link",
    );
    await act(async () => {
      rotateBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.rotateShareCalls).toHaveLength(1);
    expect(modal.textContent).toContain("https://app.b3hub.dev/s/MobileRotatedToken9999");

    const revokeBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Revoke",
    );
    await act(async () => {
      revokeBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.revokeShareCalls).toHaveLength(1);
  } finally {
    mockState.nextPublishReturnsWarning = false;
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("surfaces external comment badges, owner-only email, Reply to shared thread, and Hide/Delete moderation on mobile", async () => {
  mockState.shares = [
    {
      shareId: "share-mobile-ext",
      artifactId: HTML_ARTIFACT.artifact.id,
      shareUrl: "https://app.b3hub.dev/s/ExtShareToken1234567",
      accessMode: "email_list",
      defaultRole: "commenter",
      grants: [{ grantType: "email", principal: "reviewer@acme.com", role: "commenter" }],
      publishedVersion: 2,
      snapshotSeq: 1,
      notifyMode: "digest",
      showOwnerName: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  mockState.comments = [
    {
      anchor: {
        id: "anchor-ext-1",
        projectId: PROJECT_ID,
        artifactId: HTML_ARTIFACT.artifact.id,
        artifactVersion: 2,
        anchorKind: "document",
        rootPostId: "post-ext-1",
        quote: "",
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
        id: "post-ext-1",
        projectId: PROJECT_ID,
        channelId: "chan-reviews",
        taskId: null,
        authorKind: "external",
        authorThreadId: null,
        authorLabel: "Jane Reviewer (Shared)",
        kind: "review",
        body: "Looks great overall!",
        artifactIds: [HTML_ARTIFACT.artifact.id],
        mentions: [],
        createdAt: NOW,
      },
      replies: [],
      sharedThread: {
        shareId: "share-mobile-ext",
        shareActive: true,
        rootCloudCommentId: "cloud-comment-1",
        hiddenAt: null,
        hiddenBy: null,
        deletedAt: null,
        commentsByPostId: {
          "post-ext-1": {
            cloudCommentId: "cloud-comment-1",
            shareId: "share-mobile-ext",
            origin: "external",
            authorUserId: null,
            authorEmail: "reviewer@acme.com",
            hiddenAt: null,
            hiddenBy: null,
            deletedAt: null,
          },
        },
      },
    },
  ];
  mockState.replyCommentCalls = [];
  mockState.moderateCommentCalls = [];

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("External · Shared link");
    expect(container.textContent).toContain("Document comment");
    expect(container.textContent).toContain("reviewer@acme.com");
    expect(container.textContent).toContain("Your reply will be visible on the shared link.");
    expect(container.textContent).not.toContain("@coordinator");

    const hideBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Hide",
    );
    expect(hideBtn).toBeTruthy();
    await act(async () => {
      hideBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.moderateCommentCalls).toContainEqual(
      expect.objectContaining({ cloudCommentId: "cloud-comment-1", action: "hide" }),
    );

    const replyInput = container.querySelector(
      'input[aria-label="Reply to shared thread"]',
    ) as HTMLInputElement;
    expect(replyInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(replyInput, "Thanks for the feedback!");
      replyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const replyBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Reply to shared thread",
    );
    expect(replyBtn).toBeTruthy();
    await act(async () => {
      replyBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.replyCommentCalls).toContainEqual(
      expect.objectContaining({
        anchorId: "anchor-ext-1",
        body: "Thanks for the feedback!",
        publishToShare: true,
      }),
    );

    // P2 #4: Revoking the share invalidates comment threads and immediately removes "Reply to shared thread".
    const commentsCallsBeforeRevoke = mockState.listCommentsCalls;
    const sharedChip = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Shared",
    );
    expect(sharedChip).toBeTruthy();
    await act(async () => {
      sharedChip!.click();
      await Promise.resolve();
    });
    const modal = container.querySelector('[data-rn="modal"]')!;
    expect(modal).not.toBeNull();
    const revokeBtn = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Revoke",
    );
    expect(revokeBtn).toBeTruthy();
    await act(async () => {
      revokeBtn!.click();
      await Promise.resolve();
    });

    expect(mockState.listCommentsCalls).toBeGreaterThan(commentsCallsBeforeRevoke);
    expect(container.querySelector('input[aria-label="Reply to shared thread"]')).toBeNull();
    expect(container.textContent).not.toContain("Your reply will be visible on the shared link.");
  } finally {
    mockState.shares = [];
    mockState.comments = [];
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("refreshes mobile Shared list when switching to the Shared filter", async () => {
  mockState.shares = [];
  mockState.listSharesCalls = 0;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    expect(mockState.listSharesCalls).toBe(1);

    mockState.shares = [
      {
        shareId: "share-mobile-fresh",
        artifactId: HTML_ARTIFACT.artifact.id,
        shareUrl: "https://app.b3hub.dev/s/MobileFresh123456",
        accessMode: "email_list",
        defaultRole: "viewer",
        grants: [],
        publishedVersion: 2,
        snapshotSeq: 1,
        notifyMode: "digest",
        showOwnerName: false,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];

    const sharedFilterBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Shared",
    );
    expect(sharedFilterBtn).toBeTruthy();
    await act(async () => {
      sharedFilterBtn!.click();
      await Promise.resolve();
    });

    expect(mockState.listSharesCalls).toBe(2);
    expect(container.textContent).toContain("Mobile Interactive Report");
  } finally {
    mockState.shares = [];
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("disables Studio dataset freeze while viewing an older version on mobile and resets opt-in on revoke", async () => {
  mockState.shares = [];
  mockState.comments = [];
  mockState.versions = [HTML_ARTIFACT.version, HTML_ARTIFACT_V1.version];
  mockState.publishShareCalls = [];
  mockState.revokeShareCalls = [];
  mockState.nextPublishReturnsWarning = false;
  mockState.readVersionOverride = async ({ version }) => ({
    _tag: "Success" as const,
    value:
      version === 1
        ? {
            ...HTML_ARTIFACT_V1,
            content:
              "<!doctype html><html><head><!-- t3-studio-sources: old-v1-mobile --></head><body><script>window.__T3_ARTIFACT_STUDIO__.getData();</script></body></html>",
          }
        : {
            ...HTML_ARTIFACT,
            content:
              "<!doctype html><html><head><!-- t3-studio-sources: latest-v2-mobile --></head><body><script>window.__T3_ARTIFACT_STUDIO__.getData();</script></body></html>",
          },
  });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    // Switch to older v1 and open Share modal: freeze toggle must be disabled.
    const v1Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.startsWith("v1"),
    );
    await act(async () => {
      v1Btn!.click();
      await Promise.resolve();
    });
    const shareTrigger = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Share",
    );
    await act(async () => {
      shareTrigger!.click();
      await Promise.resolve();
    });

    const modalOnV1 = container.querySelector('[data-rn="modal"]')!;
    expect(modalOnV1.textContent).toContain(
      "Viewing v1; sharing publishes the latest version (v2).",
    );
    expect(modalOnV1.textContent).toContain(
      "Switch to the latest version (v2) to freeze declared JSON datasets.",
    );
    expect(modalOnV1.textContent).not.toContain("old-v1-mobile");
    const v1Switches = Array.from(
      modalOnV1.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(v1Switches[v1Switches.length - 1]!.disabled).toBe(true);

    // Close modal, switch back to latest v2, opt into freeze, publish, and verify revoke resets it.
    const closeBtn = Array.from(modalOnV1.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Close",
    );
    await act(async () => {
      closeBtn!.click();
      await Promise.resolve();
    });
    const v2Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.startsWith("v2"),
    );
    await act(async () => {
      v2Btn!.click();
      await Promise.resolve();
    });
    await act(async () => {
      shareTrigger!.click();
      await Promise.resolve();
    });

    const modalOnV2 = container.querySelector('[data-rn="modal"]')!;
    expect(modalOnV2.textContent).toContain("latest-v2-mobile");
    const v2Switches = Array.from(
      modalOnV2.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    const freezeSwitch = v2Switches[v2Switches.length - 1]!;
    expect(freezeSwitch.disabled).toBe(false);
    await act(async () => {
      freezeSwitch.click();
    });
    expect(freezeSwitch.checked).toBe(true);

    const createBtn = Array.from(modalOnV2.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Create share link",
    );
    await act(async () => {
      createBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.publishShareCalls).toHaveLength(1);
    expect(mockState.publishShareCalls[0]?.freezeStudioDatasets).toBe(true);
    expect(mockState.publishShareCalls[0]?.expectedArtifactVersion).toBe(2);

    const revokeBtn = Array.from(modalOnV2.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Revoke",
    );
    await act(async () => {
      revokeBtn!.click();
      await Promise.resolve();
    });
    const switchesAfterRevoke = Array.from(
      modalOnV2.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(switchesAfterRevoke[switchesAfterRevoke.length - 1]!.checked).toBe(false);
  } finally {
    mockState.readVersionOverride = null;
    mockState.shares = [];
    mockState.comments = [];
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
