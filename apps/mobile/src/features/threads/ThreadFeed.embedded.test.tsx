import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, createElement, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const keyboardDismissSpy = vi.fn();
let capturedListProps: Record<string, unknown> | null = null;
let listMountCount = 0;
let mockedColumnTopInset = 116;

vi.mock("react-native", () => {
  const View = ({
    children,
    style,
    accessibilityState,
  }: {
    children?: ReactNode;
    style?: Record<string, unknown>;
    accessibilityState?: { expanded?: boolean };
  }) =>
    createElement(
      "div",
      {
        "data-rn": "view",
        "data-style": style ? JSON.stringify(style) : undefined,
        "data-expanded":
          accessibilityState?.expanded !== undefined
            ? String(accessibilityState.expanded)
            : undefined,
      },
      children,
    );
  const Text = ({ children }: { children?: ReactNode }) => createElement("span", null, children);
  return {
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => true,
      addEventListener: () => ({ remove() {} }),
    },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Keyboard: { dismiss: () => keyboardDismissSpy() },
    Platform: { OS: "ios", Version: 18 },
    Pressable: View,
    ScrollView: View,
    StyleSheet: {
      absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
      create: <T,>(styles: T) => styles,
    },
    Text,
    View,
    useWindowDimensions: () => ({ width: 402, height: 874 }),
  };
});

vi.mock("@react-navigation/elements", async () => {
  const { createContext } = await import("react");
  return { HeaderHeightContext: createContext<number | undefined>(undefined) };
});

vi.mock("@react-navigation/native", () => ({
  createNavigationContainerRef: () => ({ isReady: () => false }),
  useFocusEffect: () => {},
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: vi.fn(), dispatch: vi.fn() }),
  useRoute: () => ({ name: "Thread", params: {} }),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => ({
    width: 402,
    height: 874,
    safeArea: { top: mockedColumnTopInset, right: 0, bottom: 34, left: 0 },
  }),
  useNativeLayoutMetrics: () => null,
}));

vi.mock("../../components/ui/useToolbarLayout", () => ({
  useToolbarLayout: () => ({ paddingTop: 0, height: 44, paddingBottom: 0 }),
}));

vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));

vi.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeMailSearchToolbar: () => false,
}));

vi.mock("@legendapp/list/keyboard", () => ({
  KeyboardAwareLegendList: (props: Record<string, unknown>) => {
    capturedListProps = props;
    useEffect(() => {
      listMountCount += 1;
    }, []);
    return createElement(
      "div",
      { "data-testid": "keyboard-aware-legend-list" },
      props.ListHeaderComponent as ReactNode,
      props.ListFooterComponent as ReactNode,
    );
  },
}));

vi.mock("@legendapp/list/react-native", () => ({
  useViewabilityAmount: () => {},
}));

vi.mock("react-native-reanimated", () => {
  const transition = { delay: () => transition, duration: () => transition };
  return {
    default: {
      View: ({ children }: { children?: ReactNode }) => children,
      ScrollView: ({ children }: { children?: ReactNode }) => children,
    },
    FadeIn: transition,
    FadeInDown: transition,
    FadeInUp: transition,
  };
});

vi.mock("expo", () => ({
  requireNativeModule: () => ({ is24HourFormat: () => true }),
  requireOptionalNativeModule: () => null,
  useEvent: (_player: unknown, _event: unknown, initial: unknown) => initial,
}));
vi.mock("expo-audio", () => ({
  AudioModule: {},
  useAudioPlayer: () => ({}),
  createAudioPlayer: () => ({}),
  useAudioPlayerStatus: () => ({}),
  setAudioModeAsync: async () => {},
  setIsAudioActiveAsync: async () => {},
}));
vi.mock("expo-video", () => ({
  useVideoPlayer: () => ({}),
  VideoView: () => null,
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("react-native-nitro-modules", () => ({
  NitroModules: { hasHybridObject: () => false },
}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("expo/fetch", () => ({}));
vi.mock("react-native-svg", () => ({}));
vi.mock("uniwind", () => ({}));
vi.mock("../../components/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
vi.mock("../../components/VideoThumbnailImage", () => ({ VideoThumbnailImage: () => null }));
vi.mock("../../components/MediaActionsMenu", () => ({
  MediaActionsMenu: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label?: string; onPress?: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, label),
}));
vi.mock("../../state/mediaActions", () => ({
  useMediaActions: () => ({ sharing: false, actions: [] }),
}));
vi.mock("../../lib/videoAudioSession", () => ({
  useMediaAudioSessionHold() {},
  useFullscreenVideoOpen: () => false,
}));
vi.mock("../../components/ui/Toast", () => ({ Toast: () => null }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("../../components/ui/NativePresentation", () => ({
  PresentationSource: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/VideoPreviewModal", () => ({ VideoPreviewModal: () => null }));
vi.mock("../../components/ComposerContextSheet", () => ({}));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../../native/useMarkdownImageSource", () => ({
  useMarkdownImageSource: () => vi.fn(),
}));
vi.mock("../../native/useEnrichedLinkVariants", () => ({
  enrichedThreadLinkCustomization: () => undefined,
  enrichedContextLinkCustomization: () => undefined,
  withChipIcon: (value: unknown) => value,
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../layout/workspace-content-width", () => ({
  useWorkspaceSettledContentWidth: () => null,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { baseFontSize: 14 },
    themeAppearance: "dark",
    fontFamilies: { regular: "System", medium: "System", bold: "System" },
    monoFontFamily: "ui-monospace",
  }),
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => new Proxy({}, { get: () => "#000000" }),
}));
vi.mock("../../lib/composerContextClipboard", () => ({}));
vi.mock("../../lib/copyTextWithHaptic", () => ({}));
vi.mock("../../lib/openExternalUrl", () => ({}));
vi.mock("../../lib/attachmentDownload", () => ({}));
vi.mock("../../lib/uuid", () => ({}));
vi.mock("./thread-context-divider", () => ({}));
vi.mock("./thread-handoff-row", () => ({ ThreadModelSwitchDivider: () => null }));
vi.mock("./ThreadGuestShareBar", () => ({ useThreadGuestShare: () => null }));
vi.mock("./SecretRequestCard", () => ({}));
vi.mock("./LinkRequestCard", () => ({ LinkRequestCard: () => null }));
vi.mock("./worktree-setup-card", () => ({}));
vi.mock("./CopyTextButton", () => ({ CopyTextButton: () => null }));
vi.mock("./thread-work-log", () => ({
  THREAD_DISCLOSURE_TRANSITION_MS: 100,
  ThreadDisclosureChevron: () => null,
}));
vi.mock("./CollapsibleUserMessageBody", () => ({
  CollapsibleUserMessageBody: (props: { children: ReactNode }) => props.children,
}));
vi.mock("./HtmlRenderWebView", () => ({}));
vi.mock("./McpAppWebView", () => ({}));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useWorkspacePaneState: () => ({ fileInspector: { supported: false } }),
}));
vi.mock("./thread-workflow-opening", () => ({ useWorkflowOpening: () => null }));
vi.mock("./useFileChipShare", () => ({ useFileChipShare: () => vi.fn() }));
vi.mock("./ZoomableImagePressable", () => ({
  ZoomableImagePressable: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../review/ReviewCommentCard", () => ({ useReviewCommentColors: () => ({}) }));
vi.mock("../prompt-links/prompt-link-actions", () => ({}));
vi.mock("../read-aloud/ReadAloudButton", () => ({
  ReadAloudButton: () => null,
  useReadAloudHighlight: () => null,
}));
vi.mock("../read-aloud/ReadAloudMarkdownText", () => ({
  ReadAloudMarkdownText: () => null,
}));
vi.mock("../read-aloud/playback", () => ({
  readAloudController: {
    getSnapshot: () => ({ id: null }),
    subscribe: () => () => {},
    isReading: () => false,
    stop: vi.fn(),
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: () => Promise.resolve() },
}));
vi.mock("expo-crypto", () => ({
  getRandomBytes: (size: number) => new Uint8Array(size),
  digest: async () => new ArrayBuffer(32),
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ buttonSize: 28, smallIconSize: 13 }),
}));
vi.mock("../../state/assets", () => ({
  useRefreshAssetUrl: () => vi.fn(),
  useAssetUrlState: () => ({ _tag: "Initial" }),
  assetEnvironment: {},
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { searchEntries: vi.fn(), fileMetadata: vi.fn() },
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const emptyConfigAtom = Atom.make(null);
  return { serverEnvironment: { configValueAtom: () => emptyConfigAtom } };
});
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://example.com" } }),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/threads", () => ({ environmentThreadShells: {}, threadEnvironment: {} }));
vi.mock("../../state/entities", () => ({
  useLiveThreadLinkLabels: (text: string) => text,
  useThreadChipIcons: () => new Map(),
  useEnvironmentPreviewTunnelOff: () => false,
}));
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("./useOpenThreadLink", () => ({ useOpenThreadLink: () => vi.fn() }));
vi.mock("./useThreadChipIcons", () => ({ useThreadChipIcons: () => new Map() }));
vi.mock("./useForkFromRun", () => ({ useForkFromRun: () => ({ forking: false, fork: vi.fn() }) }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: undefined, isPending: false, isSuccess: false, error: null }),
}));
vi.mock("./HandoffRequestCard", () => ({ HandoffRequestCard: () => null }));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: null }),
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({}));
vi.mock("../../state/v2-item-support", () => ({}));
vi.mock("../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: () => null,
}));
vi.mock("../../lib/fileChipShare", () => ({
  useFileChipShare: () => vi.fn(),
}));
vi.mock("../../lib/mediaPlayback", () => ({
  useMediaAudioSessionHold() {},
  useFullscreenVideoOpen: () => false,
}));
vi.mock("../perf/PerfProbeContext", () => ({
  PerfContentMark: () => null,
  usePerfProbe: () => null,
}));
vi.mock("../layout/ColumnWidth", () => ({
  useColumnWidth: () => 402,
}));

import { ThreadFeed } from "./ThreadFeed";
import { useDismissKeyboardOnSuspend } from "./threadSuspension";

const ENV_ID = EnvironmentId.make("env-feed-embedded");
const THREAD_ID = ThreadId.make("thread-feed-embedded");

function makeBaseFeedProps(
  overrides: Partial<Parameters<typeof ThreadFeed>[0]> = {},
): Parameters<typeof ThreadFeed>[0] {
  return {
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    detailRef: null,
    threadTitle: "Coordinator",
    workspaceRoot: "/repo",
    feed: [
      {
        type: "message",
        id: "msg-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        message: {
          id: MessageId.make("msg-1"),
          role: "user",
          text: "Hello coordinator",
          attachments: [],
          runId: null,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          streaming: false,
        },
      },
    ],
    queuedMessages: [],
    dispatchingMessageId: null,
    onEditPendingMessage: null,
    contentPresentation: { kind: "ready" },
    latestRun: null,
    activeWorkStartedAt: null,
    listRef: { current: null },
    freeze: { value: false } as Parameters<typeof ThreadFeed>[0]["freeze"],
    contentInsetEndAdjustment: { value: 0 } as Parameters<
      typeof ThreadFeed
    >[0]["contentInsetEndAdjustment"],
    anchorMessageId: MessageId.make("msg-1"),
    keyboardOffset: 0,
    ...overrides,
  };
}

beforeEach(() => {
  keyboardDismissSpy.mockClear();
  capturedListProps = null;
  listMountCount = 0;
  mockedColumnTopInset = 116;
});

describe("embedded ThreadFeed suspension, insets, and scroll-to-top ownership", () => {
  it("keeps suspension freeze independent of LegendList scrollFreeze and updates scrollsToTop without remounting", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const scrollFreeze = { value: true } as Parameters<typeof ThreadFeed>[0]["freeze"];
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              freeze: scrollFreeze,
              suspended: false,
              registerWithNativeHeader: false,
              usesAutomaticContentInsets: false,
              topInsetOverride: 0,
            }),
          ),
        );
      });

      expect(listMountCount).toBe(1);
      expect(capturedListProps?.freeze).toBe(scrollFreeze);
      expect(capturedListProps?.scrollsToTop).toBe(true);

      // Suspend pane while a scrollMessageToEnd freeze is still active.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              freeze: scrollFreeze,
              suspended: true,
              registerWithNativeHeader: false,
              usesAutomaticContentInsets: false,
              topInsetOverride: 0,
            }),
          ),
        );
      });

      expect(listMountCount).toBe(1);
      expect(capturedListProps?.freeze).toBe(true);
      expect(capturedListProps?.scrollsToTop).toBe(false);

      // Simulate scrollMessageToEnd settling while hidden: clearing scrollFreeze must NOT unfreeze.
      scrollFreeze.value = false;
      expect(capturedListProps?.freeze).toBe(true);

      // Returning to visible hands the shared value back and restores scrollsToTop without remount.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              freeze: scrollFreeze,
              suspended: false,
              registerWithNativeHeader: false,
              usesAutomaticContentInsets: false,
              topInsetOverride: 0,
            }),
          ),
        );
      });

      expect(listMountCount).toBe(1);
      expect(capturedListProps?.freeze).toBe(scrollFreeze);
      expect((capturedListProps?.freeze as { value: boolean } | undefined)?.value).toBe(false);
      expect(capturedListProps?.scrollsToTop).toBe(true);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("applies explicit zero top inset for embedded feeds even when native column inset > 0, while standalone feeds keep column inset", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockedColumnTopInset = 116;
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      // Embedded feed overrides inherited native column inset (116) to 0.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              usesAutomaticContentInsets: false,
              registerWithNativeHeader: false,
              topInsetOverride: 0,
            }),
          ),
        );
      });

      expect(capturedListProps?.scrollIndicatorInsets).toEqual({ top: 0, bottom: 0 });
      expect((capturedListProps?.anchoredEndSpace as { anchorOffset?: number })?.anchorOffset).toBe(
        16,
      );
      const embeddedHeaderSpacer = container.querySelector("[data-style='{\"height\":0}']");
      expect(embeddedHeaderSpacer).not.toBeNull();

      // Standalone feed (no override) preserves inherited native column inset on iOS (116); Android uses 0.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              usesAutomaticContentInsets: false,
              registerWithNativeHeader: true,
            }),
          ),
        );
      });

      const expectedStandaloneTopInset =
        process.env.T3_MOBILE_TEST_PLATFORM === "android" ? 0 : 116;
      expect(capturedListProps?.scrollIndicatorInsets).toEqual({
        top: expectedStandaloneTopInset,
        bottom: 0,
      });
      expect((capturedListProps?.anchoredEndSpace as { anchorOffset?: number })?.anchorOffset).toBe(
        expectedStandaloneTopInset + 16,
      );
      const standaloneHeaderSpacer = container.querySelector(
        `[data-style='{"height":${expectedStandaloneTopInset}}']`,
      );
      expect(standaloneHeaderSpacer).not.toBeNull();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("blurs the composer, dismisses the keyboard, and blocks deferred focus once suspended without clearing draft or scroll state", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const blurSpy = vi.fn();
    const focusCheckRef: { current: (() => boolean) | null } = { current: null };

    function Harness(props: { readonly suspended: boolean }) {
      const [draft] = useState("keep this draft");
      const [scrollOffset] = useState(1420);
      const checkFocus = useDismissKeyboardOnSuspend({
        suspended: props.suspended,
        onBlurInput: blurSpy,
      });
      useEffect(() => {
        focusCheckRef.current = checkFocus;
      }, [checkFocus]);
      return createElement("div", {
        "data-testid": "harness",
        "data-draft": draft,
        "data-scroll": String(scrollOffset),
      });
    }

    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Harness, { suspended: false }));
      });
      expect(blurSpy).not.toHaveBeenCalled();
      expect(keyboardDismissSpy).not.toHaveBeenCalled();
      expect(focusCheckRef.current?.()).toBe(true);

      // Capture the callback before a pane switch (simulating an in-flight queued-message edit).
      const checkBeforeSwitch = focusCheckRef.current;
      expect(checkBeforeSwitch).not.toBeNull();

      await act(async () => {
        root.render(createElement(Harness, { suspended: true }));
      });
      expect(blurSpy).toHaveBeenCalledTimes(1);
      expect(keyboardDismissSpy).toHaveBeenCalledTimes(1);
      expect(checkBeforeSwitch?.()).toBe(false);
      expect(container.querySelector('[data-testid="harness"]')?.getAttribute("data-draft")).toBe(
        "keep this draft",
      );
      expect(container.querySelector('[data-testid="harness"]')?.getAttribute("data-scroll")).toBe(
        "1420",
      );

      // Returning to visible re-enables focus without spuriously dismissing again.
      await act(async () => {
        root.render(createElement(Harness, { suspended: false }));
      });
      expect(blurSpy).toHaveBeenCalledTimes(1);
      expect(keyboardDismissSpy).toHaveBeenCalledTimes(1);
      expect(checkBeforeSwitch?.()).toBe(true);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("expands both the background group and the folded Coordinator prompt card when jumpToMessageId targets it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const inboxMessageId = MessageId.make("coord-bg-inbox-1");
    const inboxRunId = RunId.make("run-coord-bg-inbox-1");
    const inboxPromptText = [
      "<project_inbox_batch>",
      "You have 1 coalesced project event to process:",
      '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:01:00Z): {"title":"JUMP_REVEAL_TIMER_TITLE"}',
      "</project_inbox_batch>",
    ].join("\n");

    const feed: Parameters<typeof ThreadFeed>[0]["feed"] = [
      {
        type: "message",
        id: "coord-human-1",
        createdAt: "2026-12-04T12:00:00Z",
        message: {
          id: MessageId.make("coord-human-1"),
          role: "user",
          text: "Keep watching the build.",
          attachments: [],
          runId: RunId.make("run-coord-human-1"),
          streaming: false,
          createdBy: "user",
          creationSource: "mobile",
          visibility: "local",
          sourceThreadId: THREAD_ID,
          createdAt: "2026-12-04T12:00:00Z",
          updatedAt: "2026-12-04T12:00:00Z",
        },
      },
      {
        type: "message",
        id: inboxMessageId,
        createdAt: "2026-12-04T12:01:00Z",
        message: {
          id: inboxMessageId,
          role: "user",
          text: inboxPromptText,
          attachments: [],
          runId: inboxRunId,
          streaming: false,
          createdBy: "system",
          creationSource: "server",
          visibility: "local",
          sourceThreadId: THREAD_ID,
          createdAt: "2026-12-04T12:01:00Z",
          updatedAt: "2026-12-04T12:01:00Z",
        },
      },
      {
        type: "message",
        id: "coord-bg-reply-1",
        createdAt: "2026-12-04T12:01:05Z",
        message: {
          id: MessageId.make("coord-bg-reply-1"),
          role: "assistant",
          text: "Checked timer silently.",
          attachments: [],
          runId: inboxRunId,
          streaming: false,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          createdAt: "2026-12-04T12:01:05Z",
          updatedAt: "2026-12-04T12:01:05Z",
        },
      },
    ];

    const container = document.createElement("div");
    const root = createRoot(container);
    const rowContainer = document.createElement("div");
    const rowRoot = createRoot(rowContainer);

    try {
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              feed,
              coordinatorViewMode: "for_me",
              jumpToMessageId: inboxMessageId,
            }),
          ),
        );
      });

      // Simulate LegendList's onReady so jumpReady becomes true.
      const onReady = capturedListProps?.onReady as (() => void) | undefined;
      expect(onReady).toBeTypeOf("function");
      await act(async () => {
        onReady?.();
      });

      const data = capturedListProps?.data as ReadonlyArray<{ id: string; type: string }>;
      const renderItem = capturedListProps?.renderItem as (info: {
        item: unknown;
        index: number;
      }) => ReactNode;

      // Both the background group AND the target folded prompt row are present in data.
      expect(data.some((row) => row.type === "coordinator-background-group")).toBe(true);
      const targetIndex = data.findIndex((row) => row.id === inboxMessageId);
      expect(targetIndex).toBeGreaterThanOrEqual(0);

      await act(async () => {
        rowRoot.render(renderItem({ item: data[targetIndex], index: targetIndex }));
      });

      const toggle = rowContainer.querySelector('[data-expanded="true"]');
      expect(toggle).not.toBeNull();
      expect(rowContainer.textContent).toContain("JUMP_REVEAL_TIMER_TITLE");
    } finally {
      act(() => {
        rowRoot.unmount();
        root.unmount();
      });
      vi.unstubAllGlobals();
    }
  });

  it("shows For me empty-state guidance on fresh and background-only Coordinator feeds and switches to All activity", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onShowAllCoordinatorActivity = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    const bgRunId = RunId.make("run-bg-empty-hint");
    const backgroundOnlyFeed: Parameters<typeof ThreadFeed>[0]["feed"] = [
      {
        id: "msg-bg-only-inbox",
        type: "message",
        createdAt: "2026-12-04T12:01:00Z",
        message: {
          id: MessageId.make("msg-bg-only-inbox"),
          role: "user",
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:01:00Z): {"title":"Nightly check"}',
            "</project_inbox_batch>",
          ].join("\n"),
          runId: bgRunId,
          streaming: false,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          attachments: [],
          createdAt: "2026-12-04T12:01:00Z",
          updatedAt: "2026-12-04T12:01:00Z",
          createdBy: "system",
          creationSource: "server",
        },
      },
      {
        id: "msg-bg-only-reply",
        type: "message",
        createdAt: "2026-12-04T12:01:05Z",
        message: {
          id: MessageId.make("msg-bg-only-reply"),
          role: "assistant",
          text: "Checked quietly.",
          runId: bgRunId,
          streaming: false,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          attachments: [],
          createdAt: "2026-12-04T12:01:05Z",
          updatedAt: "2026-12-04T12:01:05Z",
        },
      },
    ];

    try {
      // 1. Fresh Coordinator thread in For me mode shows tailored empty placeholder.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              feed: [],
              isCoordinatorThread: true,
              coordinatorViewMode: "for_me",
              onShowAllCoordinatorActivity,
            }),
          ),
        );
      });
      expect(container.textContent).toContain("No messages for you yet");
      expect(container.textContent).toContain("All activity");

      // 2. Background-only Coordinator feed collapses into a group pill and shows the switch hint.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              feed: backgroundOnlyFeed,
              isCoordinatorThread: true,
              coordinatorViewMode: "for_me",
              onShowAllCoordinatorActivity,
            }),
          ),
        );
      });
      const forMeData = capturedListProps?.data as ReadonlyArray<{ id: string; type: string }>;
      expect(forMeData.map((row) => row.type)).toEqual(["coordinator-background-group"]);
      expect(container.textContent).toContain("No messages for you yet");
      expect(container.textContent).toContain("Background updates are collapsed above.");

      const switchButton = Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Switch to All activity"),
      );
      expect(switchButton).toBeDefined();
      await act(async () => {
        switchButton!.click();
      });
      expect(onShowAllCoordinatorActivity).toHaveBeenCalledTimes(1);

      // 3. Switching to All activity displays the system turns directly without the For me hint.
      await act(async () => {
        root.render(
          createElement(
            ThreadFeed,
            makeBaseFeedProps({
              feed: backgroundOnlyFeed,
              isCoordinatorThread: true,
              coordinatorViewMode: "all",
              onShowAllCoordinatorActivity,
            }),
          ),
        );
      });
      const allData = capturedListProps?.data as ReadonlyArray<{ id: string; type: string }>;
      expect(allData.some((row) => row.type === "coordinator-background-group")).toBe(false);
      expect(allData.some((row) => row.id === "msg-bg-only-reply")).toBe(true);
      expect(container.textContent).not.toContain("Background updates are collapsed above.");
    } finally {
      act(() => {
        root.unmount();
      });
      vi.unstubAllGlobals();
    }
  });
});
