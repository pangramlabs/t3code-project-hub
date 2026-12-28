import { RegistryContext } from "@effect/atom-react";
import { expect, it } from "@effect/vitest";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const mockedPlatform = vi.hoisted(() => ({ OS: "ios" as "ios" | "android" }));
const mockedV2Items = vi.hoisted(() => ({
  items: [] as ReadonlyArray<unknown>,
  settledCount: 0,
}));

const ENV_ID = EnvironmentId.make("env-home-empty");
const PROJECT_ID = ProjectId.make("proj-home-empty");

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div data-rn="view">{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  return {
    Platform: mockedPlatform,
    ScrollView,
    View,
    useWindowDimensions: () => ({ width: 412, height: 915, scale: 1, fontScale: 1 }),
  };
});

vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useNativeGesture: () => ({}),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
});
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("expo-crypto", () => ({
  randomUUID: () => "uuid",
  getRandomBytes: (size: number) => new Uint8Array(size),
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
  deleteItemAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../state/olderSettledShelf", () => ({ showMoreOlderSettled: vi.fn() }));

vi.mock("@legendapp/list/reanimated", () => ({
  AnimatedLegendList: ({
    data,
    ListHeaderComponent,
    ListEmptyComponent,
  }: {
    data: ReadonlyArray<unknown>;
    ListHeaderComponent?: ReactNode;
    ListEmptyComponent?: ReactNode;
  }) => (
    <div data-testid="legend-list">
      {ListHeaderComponent}
      {data.length === 0 ? ListEmptyComponent : null}
    </div>
  ),
}));

vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../components/ui/Pane", () => ({ usePaneRole: () => "sidebar" }));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => (
    <div data-testid="screen-content">{children}</div>
  ),
}));
vi.mock("../../state/active-new-task", () => ({ useActiveNewTask: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 0 }),
}));
vi.mock("../threads/threadListAnimations", () => ({ THREAD_LIST_ROW_LAYOUT: undefined }));
vi.mock("./ThreadUndoNotice", () => ({ ThreadUndoNotice: () => null }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => false,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedEnvironmentLabels: () => new Map(),
}));
vi.mock("../threads/ThreadListSelectionBar", () => ({
  useThreadListSelection: () => ({
    selectionBar: null,
    selectedKeys: new Set(),
    toggleSelection: vi.fn(),
  }),
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <div data-testid="empty-state">{title}</div>,
}));
vi.mock("../../components/ui/FloatingActionButton", () => ({
  FloatingActionButton: () => null,
}));
vi.mock("../../native/v5-workspace-context", async () => {
  const { createContext } = await import("react");
  return {
    NativePrimaryColumnContext: createContext(null),
    NativeWorkspaceTabActivityContext: createContext(true),
  };
});
vi.mock("../../native/scrollEdgeEffects", () => ({
  nativeHeaderScrollEdgeEffects: () => ({}),
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () => null,
  useNativeLayoutMetrics: () => null,
}));
vi.mock("../layout/workspace/workspace-list-insets", () => ({
  useWorkspaceListEmptyTopInset: () => 0,
}));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../state/queries", () => ({
  useThreadSearch: () => ({
    query: "",
    isPending: false,
    failed: false,
    matches: [],
  }),
}));
vi.mock("../threads/threadMessageJump", () => ({ requestThreadMessageJump: vi.fn() }));
vi.mock("../threads/useThreadListSearchMatches", () => ({
  useThreadListSearchMatches: () => ({
    search: {
      query: "",
      isPending: false,
      failed: false,
      matches: [],
    },
    searchMatches: new Map(),
    projectTitleByKey: new Map(),
    environmentLabelById: new Map(),
  }),
}));
vi.mock("./RecentSearchList", () => ({ RecentSearchList: () => null }));
vi.mock("../threads/useThreadList", () => ({
  useThreadListProjectFolders: () => [],
  useThreadList: () => ({
    layout: { settledCount: mockedV2Items.settledCount },
    items: mockedV2Items.items,
    contentOnlyThreadKeys: new Set(),
    olderSettledShelf: null,
  }),
  useThreadListSnoozePresets: () => ({
    locale: "en",
    presetsByEnvironment: new Map(),
  }),
}));
vi.mock("../threads/useSidebarRowThreadKey", () => ({ useSidebarRowThreadKey: () => null }));
vi.mock("../threads/use-thread-list-now", () => ({
  useThreadListNow: () => "2026-12-01T00:00:00.000Z",
}));
vi.mock("../layout/workspace/useSearchScrollRestoration", () => ({
  useSearchScrollRestoration: () => undefined,
}));
vi.mock("../keyboard/ThreadJumpHintBadge", () => ({
  ThreadJumpHintBadge: () => null,
}));
vi.mock("../keyboard/threadKeyboardShortcuts", () => ({
  useThreadJumpShortcuts: () => undefined,
}));
vi.mock("../../state/relay", async () => {
  const EffectAtom = await import("effect/reactivity/Atom");
  return {
    relayEnvironmentDiscovery: {
      stateValueAtom: EffectAtom.make({ refreshing: false, environments: [] }),
      getSnapshot: () => ({ environments: [], status: "idle" }),
      subscribe: () => () => undefined,
    },
  };
});
vi.mock("../../state/thread-order", () => ({ usePendingThreadOrder: () => null }));
vi.mock("../../state/presentation", async () => {
  const EffectAtom = await import("effect/reactivity/Atom");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts/baseSchemas");
  const envId = EnvId.make("env-home-empty");
  return {
    threadListEnvironmentsAtom: EffectAtom.make({
      providersByEnvironmentId: new Map(),
      machineByEnvironmentId: new Map(),
      settlementEnvironmentIds: new Set<EnvironmentId>([envId]),
      snoozeEnvironmentIds: new Set<EnvironmentId>([envId]),
      snoozePresetsByEnvironmentId: new Map(),
      pinningEnvironmentIds: new Set<EnvironmentId>(),
      autoSettleOptOutEnvironmentIds: new Set<EnvironmentId>(),
      pinReorderEnvironmentIds: new Set<EnvironmentId>(),
      activeReorderEnvironmentIds: new Set<EnvironmentId>(),
      titleRegenerationEnvironmentIds: new Set<EnvironmentId>(),
    }),
  };
});
vi.mock("../../state/thread-row-permissions-atom", async () => {
  const EffectAtom = await import("effect/reactivity/Atom");
  return {
    threadRowPermissionsAtom: EffectAtom.make(new Map()),
  };
});
vi.mock("../../state/use-thread-outbox", () => ({
  useQueuedThreadKeys: () => new Set(),
}));
vi.mock("../threads/thread-row-layout", () => ({
  useThreadRowLayout: () => ({}),
  useThreadSwipes: () => ({}),
}));
vi.mock("../threads/thread-list-items", () => ({
  renderThreadListProjectFolderRow: () => null,
  ThreadListGroupHeader: () => null,
  ThreadListPendingRow: () => null,
  ThreadListRow: () => null,
  ThreadListSettledShelfHeader: () => null,
  ThreadListShowMoreRow: () => null,
  ThreadListSnoozedShelfHeader: () => null,
  ThreadListWorkingShelfHeader: () => null,
}));
vi.mock("../threads/thread-list-shelf-anchor", () => ({
  insertThreadListShelfSpacer: <T,>(items: ReadonlyArray<T>) => items,
  ThreadListShelfSpacer: () => null,
  useThreadListShelfAnchor: () => ({
    spacerHeight: 0,
    onAnchorLayout: () => undefined,
    onListLayout: () => undefined,
  }),
}));
vi.mock("../threads/use-thread-list-scroll-anchor", () => ({
  useThreadListScrollAnchor: () => ({
    onScroll: () => undefined,
    onContentSizeChange: () => undefined,
  }),
}));
vi.mock("../threads/thread-provider-instance", () => ({
  useThreadRowProviderInstanceResolver: () => () => null,
}));
vi.mock("../threads/use-open-thread-pull-requests", () => ({
  useOpenThreadPullRequests: () => vi.fn(),
}));
vi.mock("../threads/use-thread-list-shelf-preferences", () => ({
  useThreadListShelfPreferences: () => ({
    loaded: true,
    settledShelfExpanded: false,
    snoozedShelfExpanded: false,
    workingShelfEnabled: false,
    workingShelfExpanded: false,
    toggleSettledShelf: vi.fn(),
    toggleSnoozedShelf: vi.fn(),
    toggleWorkingShelf: vi.fn(),
  }),
}));
vi.mock("./swipe-row-activation", () => ({
  createSwipeRowActivation: () => ({
    activate: vi.fn(),
    trackTouches: vi.fn(),
  }),
}));
vi.mock("./thread-swipe-actions", () => ({
  SwipeableScrollGateProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useSwipeableScrollGate: () => ({ swipeEnabled: false, scrollGateHandlers: {} }),
}));
vi.mock("./FabScrollContext", async () => {
  const { createContext } = await import("react");
  return {
    FabTopContext: createContext(null),
    useFabScroll: () => undefined,
  };
});
vi.mock("./home-launch-splash", () => ({
  holdLaunchSplashForHomeRows: () => undefined,
  settleLaunchSplashHomeRows: () => undefined,
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => null,
  useWorkspaceTabsSelector: () => undefined,
}));
vi.mock("./ThreadListFilters", () => ({ ThreadListFilters: () => null }));

import type { WorkspaceState } from "../../state/workspaceModel";
import { IDLE_THREAD_SELECTION } from "@t3tools/client-runtime/state/thread-selection";
import { HomeScreen } from "./HomeScreen";

const READY_CATALOG_STATE: WorkspaceState = {
  isLoadingConnections: false,
  hasConnections: true,
  hasLoadedShellSnapshot: true,
  hasPendingShellSnapshot: false,
  hasSyncingConnectedEnvironment: false,
  hasReadyEnvironment: true,
  hasConnectingEnvironment: false,
  connectingEnvironments: [],
  connectionState: "connected",
  connectionError: null,
  shellSnapshotError: null,
  networkStatus: "online",
};

function makeProject(): EnvironmentProject {
  return {
    environmentId: ENV_ID,
    id: PROJECT_ID,
    title: "T3 Code",
    workspaceRoot: "/repo/t3code",
    archivedAt: null,
  } as unknown as EnvironmentProject;
}

function makeThread(): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make("t-1"),
    projectId: PROJECT_ID,
    title: "Existing thread",
    archivedAt: null,
    deletedAt: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
  } as unknown as EnvironmentThreadShell;
}

const noop = () => undefined;
const noopAsync = async () => true;

it("keeps the list accessory mounted on empty thread lists and empty Android filter results", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);

  const renderHome = (threads: ReadonlyArray<EnvironmentThreadShell>, searchQuery = "") => (
    <RegistryContext.Provider value={registry}>
      <HomeScreen
        visible
        selection={IDLE_THREAD_SELECTION}
        onSelectionChange={noop}
        bulkActions={{} as never}
        onOpenThread={noop}
        projects={[makeProject()]}
        threads={threads}
        pendingTasks={[]}
        catalogState={READY_CATALOG_STATE}
        environments={[]}
        searchQuery={searchQuery}
        selectedEnvironmentId={null}
        selectedProjectKey={null}
        projectSortOrder="updated_at"
        projectGroupingMode="repository"
        onSearchQueryChange={noop}
        onEnvironmentChange={noop}
        onProjectChange={noop}
        onAddConnection={noop}
        onOpenSettings={noop}
        onStartNewTask={noop}
        onNewThreadInGroup={noop}
        onSelectThread={noop}
        onArchiveThread={noop}
        onDeleteThread={noop}
        onSettleThread={noopAsync}
        onSnoozeThread={noopAsync}
        onUnsnoozeThread={noopAsync}
        onUnsettleThread={noop}
        onPinThread={noopAsync}
        onUnpinThread={noopAsync}
        onSetThreadAutoSettle={noopAsync}
        onMoveThread={noopAsync}
        onRenameThread={noop}
        onRegenerateThreadTitle={noopAsync}
        onSelectPendingTask={noop}
        onDeletePendingTask={noop}
        onNewThreadOnBranch={noop}
        onNewThreadInProject={noop}
        listAccessory={<span data-testid="list-accessory" />}
      />
    </RegistryContext.Provider>
  );

  try {
    const isAndroidBuild = process.env.T3_MOBILE_TEST_PLATFORM === "android";
    mockedPlatform.OS = isAndroidBuild ? "android" : "ios";
    mockedV2Items.items = [];
    mockedV2Items.settledCount = 0;

    // 1. Completely empty thread list (!hasAnyThreads) still renders the list accessory above EmptyState.
    await act(async () => {
      root.render(renderHome([]));
    });
    expect(container.querySelector('[data-testid="list-accessory"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="empty-state"]')).not.toBeNull();

    // 2. Empty filter/search result (hasAnyThreads === true, threadListV2Items.length === 0)
    // still renders the list accessory on both iOS (LegendList header) and Android (early-return view).
    mockedV2Items.items = [];
    await act(async () => {
      root.render(renderHome([makeThread()], "no-such-match"));
    });
    expect(container.querySelector('[data-testid="list-accessory"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="empty-state"]')?.textContent).toBe("No results");
    if (isAndroidBuild) {
      expect(container.querySelector('[data-testid="legend-list"]')).toBeNull();
    } else {
      expect(container.querySelector('[data-testid="legend-list"]')).not.toBeNull();
    }
  } finally {
    mockedPlatform.OS = "ios";
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
