import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  rememberedSettingsPage,
  workspaceSelectionsIn,
  workspaceTabNavigationState,
} from "../layout/workspace/workspace-tab-navigation";
import { SETTINGS_PAGE_TARGETS } from "./components/settings-page-targets";
import { filterSettingsSections } from "./settings-search";

const mocks = vi.hoisted(() => ({
  selectedTargets: [] as Array<{ readonly environmentId: EnvironmentId }>,
  openSettings: vi.fn(),
  navigation: { navigate: vi.fn(), dispatch: vi.fn() },
  renderedRows: [] as Array<{
    readonly label: string;
    readonly target?: string;
    readonly disabled?: boolean;
  }>,
  paletteItems: [] as Array<{
    readonly key: string;
    readonly title: string;
    readonly run: () => void;
  }>,
}));

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Modal: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    value?: string;
    onChangeText?: (text: string) => void;
    placeholder?: string;
  }) => (
    <input
      placeholder={placeholder}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
  useWindowDimensions: () => ({ width: 800, height: 1000 }),
}));

vi.mock("../layout/workspace/workspace-selection-store", () => ({
  currentWorkspaceSelections: () => ({}),
}));

vi.mock("../threads/threadMessageJump", () => ({
  requestThreadMessageJump: vi.fn(),
}));

vi.mock("../threads/useThreadWorkspace", () => ({
  useCanMoveThreadWorkspace: () => false,
}));

vi.mock("../../state/new-thread-project", () => ({
  readNewThreadProject: <T,>(project: T) => project,
}));

vi.mock("../../lib/uuid", () => ({
  uuidv4: () => "test-uuid",
}));

vi.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, top: 0, left: 0, right: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => mocks.navigation,
  useNavigationState: () => null,
}));

vi.mock("@clerk/expo", () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: false }),
  useUser: () => ({ user: null }),
}));

vi.mock("@legendapp/list/react-native", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data: ReadonlyArray<{ readonly key: string; readonly title: string; readonly run: () => void }>;
    renderItem: (info: {
      item: { readonly key: string; readonly title: string; readonly run: () => void };
      index: number;
    }) => ReactNode;
  }) => {
    mocks.paletteItems = [...data];
    return (
      <div>
        {data.map((item, index) => (
          <div key={item.key}>{renderItem({ item, index })}</div>
        ))}
      </div>
    );
  },
}));

vi.mock("../../state/presentation", () => ({
  environmentPresentations: { serverConfigsAtom: "configs" },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "configs" ? new Map() : false),
}));

vi.mock("../cloud/publicConfig", () => ({
  hasCloudPublicConfig: () => false,
}));

vi.mock("../layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));

vi.mock("../layout/workspace/navigation-tab-order", () => ({
  overflowNavigationTabs: () => [],
}));

vi.mock("../layout/workspace/navigation-tabs", () => ({
  NAVIGATION_TAB_ICONS: {},
  WORKSPACE_TAB_LABELS: {},
  useNavigationTabOrder: () => [],
  useHiddenNavigationTabs: () => [],
}));

vi.mock("../layout/workspace/useSelectWorkspaceTab", () => ({
  useSelectWorkspaceTab: () => vi.fn(),
}));

vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));

vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => null,
  useWorkspaceTabsSelector: () => "",
}));

vi.mock("../layout/account-presentation", () => ({
  openAccount: vi.fn(),
}));

vi.mock("../../components/ui/Pane", () => ({
  usePaneRole: () => "content",
}));

vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
}));

vi.mock("../../components/ui/GlassSurface", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));

vi.mock("../../components/ProjectFavicon", () => ({
  ProjectFavicon: () => null,
}));

vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () => null,
  useNativeLayoutMetrics: () => null,
}));

vi.mock("../../native/T3KeyboardCommands", () => ({
  T3KeyboardCommands: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
}));

vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map(),
  useThreadShell: () => null,
  useQuietThreadShell: () => null,
  useVisibleThreadShells: () => [],
  usePaletteThreadShells: () => [],
}));

vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));

vi.mock("../../state/queries", () => ({
  useThreadSearch: () => ({ matches: [], query: "", isSettled: true }),
}));

vi.mock("../../state/threadHandoff", () => ({
  useCanMoveThreads: () => false,
}));

vi.mock("../../state/threads", () => ({
  threadEnvironment: { visit: {} },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    prepareTriage: { permissionAtom: () => ({}) },
  },
}));

vi.mock("../../state/workspace", () => ({
  useWorkspaceEnvironments: () => [],
}));

vi.mock("../../state/active-new-task", () => ({
  useActiveNewTask: () => null,
  useActiveNewTaskEnvironmentId: () => null,
}));

vi.mock("../threads/useCanShareWithGuest", () => ({
  useCanShareWithGuest: () => false,
}));

vi.mock("../threads/useThreadWorkspace", () => ({
  useCanMoveThreadWorkspace: () => false,
}));

vi.mock("../threads/new-task-flow-provider", () => ({
  useNewTaskFlow: () => ({ selectedProject: null }),
}));

vi.mock("../threads/thread-search-match", () => ({
  ThreadSearchMatchExcerpt: () => null,
}));

vi.mock("../triage/useStartTriage", () => ({
  useStartTriage: () => vi.fn(),
}));

vi.mock("../home/projects-in-sidebar-order", () => ({
  useProjectsInSidebarOrder: () => [],
}));

vi.mock("./appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease",
    items: [],
  }),
}));

vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("./components/SettingsSection", async () => {
  const React = await import("react");
  return {
    SettingsSidebarContext: React.createContext(null),
    SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) => (
      <section data-section={title ?? ""}>
        {title ? <h2>{title}</h2> : null}
        {children}
      </section>
    ),
  };
});

vi.mock("./components/SettingsRow", () => ({
  SettingsRow: ({
    label,
    target,
    disabled,
  }: {
    label: string;
    target?: string;
    disabled?: boolean;
  }) => {
    mocks.renderedRows.push({ label, target, disabled });
    return (
      <div data-row-target={target} data-disabled={String(Boolean(disabled))}>
        {label}
      </div>
    );
  },
}));

vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: mocks.selectedTargets.map((target) => ({
      ...target,
      serverConfig: {
        environment: { capabilities: {} },
        settings: { mcpServers: {}, disabledAgentMcpServers: [], mcpGatewayEnabled: false },
      },
    })),
    projectGroups: [],
    selectedProjectKey: null,
  }),
}));

vi.mock("./settings-navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./settings-navigation")>();
  return {
    ...actual,
    openSettings: (...args: unknown[]) => mocks.openSettings(...args),
  };
});
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { CommandPalette } from "../keyboard/CommandPalette";
import { SettingsRouteScreen } from "./SettingsRouteScreen";

describe("SettingsProjectHub registration", () => {
  it("registers SettingsProjectHub in SETTINGS_PAGE_TARGETS and split-pane Settings navigation", () => {
    expect(SETTINGS_PAGE_TARGETS).toContain("SettingsProjectHub");
    expect(rememberedSettingsPage({ settings: "SettingsProjectHub" })).toBe("SettingsProjectHub");

    const home = { key: "home", name: "Home" };
    const settings = { key: "settings", name: "Settings" };
    const selected = workspaceSelectionsIn(
      [home, settings, { key: "project-hub", name: "SettingsProjectHub" }],
      {},
    );
    expect(selected.settings).toBe("SettingsProjectHub");

    const splitState = workspaceTabNavigationState({ routes: [home] }, "settings", selected, {
      columns: true,
      check: { thread: () => true, pullRequest: () => true, issue: () => true },
    });
    expect(splitState.routes.map((route) => route.name)).toEqual([
      "Home",
      "Settings",
      "SettingsProjectHub",
    ]);
  });

  it("matches Project Hub, PR Stacks, and Slack Bridge queries in settings search", () => {
    const sections = [
      {
        title: "Agents",
        rows: [
          { id: "SettingsScheduledTasks", label: "Scheduled tasks" },
          { id: "SettingsProjectHub", label: "Project Hub" },
        ],
      },
    ];
    for (const query of [
      "project hub",
      "pr stacks",
      "categorizer model",
      "grouping instructions",
      "stale prs",
      "slack",
      "socket mode",
      "oauth",
      "operators",
      "link code",
      "handles",
      "home channel",
      "collaborators",
    ]) {
      const matched = filterSettingsSections(sections, query);
      expect(
        matched.flatMap((section) => section.rows.map((row) => row.id)),
        query,
      ).toContain("SettingsProjectHub");
    }
  });

  it("renders Project Hub in SettingsRouteScreen under Agents and respects server target availability", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);

    // No connected environments -> disabled serverPage row.
    mocks.selectedTargets = [];
    mocks.renderedRows = [];
    act(() => root.render(<SettingsRouteScreen key="disconnected" />));
    const agentsSection = container.querySelector('section[data-section="Agents"]');
    expect(agentsSection?.textContent).toContain("Project Hub");
    expect(mocks.renderedRows.find((row) => row.target === "SettingsProjectHub")).toEqual({
      label: "Project Hub",
      target: "SettingsProjectHub",
      disabled: true,
    });

    // Connected environment -> enabled row.
    mocks.selectedTargets = [{ environmentId: EnvironmentId.make("env-1") }];
    mocks.renderedRows = [];
    act(() => root.render(<SettingsRouteScreen key="connected" />));
    expect(mocks.renderedRows.find((row) => row.target === "SettingsProjectHub")).toEqual({
      label: "Project Hub",
      target: "SettingsProjectHub",
      disabled: false,
    });

    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("exposes Project Hub in CommandPalette and opens SettingsProjectHub", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.openSettings.mockReset();
    mocks.paletteItems = [];
    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => root.render(<CommandPalette pathname="/" onClose={vi.fn()} onCommand={vi.fn()} />));

    const projectHubAction = mocks.paletteItems.find((item) => item.key === "projectHub");
    expect(projectHubAction).toBeDefined();
    expect(projectHubAction?.title).toBe("Project Hub");
    projectHubAction!.run();
    expect(mocks.openSettings).toHaveBeenCalledWith(mocks.navigation, "SettingsProjectHub");

    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
});
