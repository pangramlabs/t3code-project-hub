import type { ProjectGroup } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJ_LOCAL = ProjectId.make("proj-local");
const PROJ_REMOTE = ProjectId.make("proj-remote");

const goBackSpy = vi.fn();
const dispatchSpy = vi.fn();
let mockNavRoutes: ReadonlyArray<{ readonly name: string; readonly params?: unknown }> = [
  { name: "Home" },
  {
    name: "ProjectHub",
    params: { environmentId: String(ENV_REMOTE), projectId: String(PROJ_REMOTE) },
  },
  {
    name: "SettingsProjectOverview",
    params: {
      projectKey: "repo:github.com/t3/pangram",
      environmentId: String(ENV_REMOTE),
      projectId: String(PROJ_REMOTE),
    },
  },
];
const confirmSpy = vi.fn((options?: { readonly onConfirm?: () => void }) => {
  options?.onConfirm?.();
});
const updateProjectSpy = vi.fn();
const deleteProjectSpy = vi.fn();
const selectProjectSpy = vi.fn();
let mockCanOperate = true;
let mockRemoteProjectIcon: EnvironmentProject["projectIcon"] = { kind: "emoji", emoji: "🧪" };

const localProject: EnvironmentProject = {
  id: PROJ_LOCAL,
  environmentId: ENV_LOCAL,
  title: "Pangram Local",
  workspaceRoot: "/Users/dev/pangram",
  repositoryIdentity: null,
  defaultModelSelection: null,
  faviconPath: null,
  projectIcon: { kind: "emoji", emoji: "🚀" },
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const remoteProject: EnvironmentProject = {
  id: PROJ_REMOTE,
  environmentId: ENV_REMOTE,
  title: "Pangram Remote",
  workspaceRoot: "/srv/pangram",
  repositoryIdentity: null,
  defaultModelSelection: null,
  faviconPath: null,
  projectIcon: { kind: "emoji", emoji: "🧪" },
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const mockGroup: ProjectGroup = {
  key: "repo:github.com/t3/pangram",
  label: "Pangram",
  representative: localProject,
  members: [
    { physicalProjectKey: "env-local:/Users/dev/pangram", project: localProject },
    { physicalProjectKey: "env-remote:/srv/pangram", project: remoteProject },
  ],
  memberProjectRefs: [
    { environmentId: ENV_LOCAL, projectId: PROJ_LOCAL },
    { environmentId: ENV_REMOTE, projectId: PROJ_REMOTE },
  ],
  pinned: false,
  archived: false,
};

const getRemoteProject = (): EnvironmentProject => ({
  ...remoteProject,
  projectIcon: mockRemoteProjectIcon,
});

const getMockGroup = (): ProjectGroup => ({
  ...mockGroup,
  members: [
    { physicalProjectKey: "env-local:/Users/dev/pangram", project: localProject },
    { physicalProjectKey: "env-remote:/srv/pangram", project: getRemoteProject() },
  ],
});

const mockTargets = [
  {
    environmentId: ENV_LOCAL,
    label: "MacBook",
    displayUrl: null,
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { projectHub: true, projectOrganization: true } },
    },
  },
  {
    environmentId: ENV_REMOTE,
    label: "Devbox",
    displayUrl: null,
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { projectHub: true, projectOrganization: true } },
    },
  },
];

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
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
  return { Platform: { OS: "ios" }, Pressable, ScrollView, View };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: {
    pop: (count: number) => ({ type: "POP", payload: { count } }),
  },
  CommonActions: {
    reset: (state: unknown) => ({ type: "RESET", payload: state }),
  },
  useNavigation: () => ({
    goBack: goBackSpy,
    dispatch: dispatchSpy,
    getState: () => ({ routes: mockNavRoutes }),
    isFocused: () => true,
  }),
}));

vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
    editable = true,
  }: {
    value?: string;
    onChangeText?: (next: string) => void;
    accessibilityLabel?: string;
    editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={!editable}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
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
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    onSelect: (value: string) => void;
  }) => (
    <div role="tablist">
      {options.map((option) => (
        <button key={option.value} type="button" onClick={() => onSelect(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div role="dialog" aria-label={title}>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string; name?: string; text?: string } | null;
  }) => (
    <span data-testid="settings-project-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji"
        ? projectIcon.emoji
        : projectIcon?.kind === "monogram"
          ? projectIcon.text
          : projectIcon?.kind === "lucide"
            ? projectIcon.name
            : projectTitle.slice(0, 2)}
    </span>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: (options?: { readonly onConfirm?: () => void }) => confirmSpy(options),
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    menus,
  }: {
    children?: ReactNode;
    menus?: ReadonlyArray<unknown>;
  }) => (
    <div
      data-testid="settings-screen"
      data-has-menus={menus && menus.length > 0 ? "true" : "false"}
    >
      {children}
    </div>
  ),
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("./components/SettingsSwitchRow", () => ({ SettingsSwitchRow: () => null }));
vi.mock("./ProjectRepositoriesSection", () => ({ ProjectRepositoriesSection: () => null }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({ id: "env-menu" }),
}));
vi.mock("./settings-environment-filter", async (original) => {
  const actual = await original<typeof import("./settings-environment-filter")>();
  return {
    ...actual,
    useSettingsEnvironmentFilter: () => ({
      availableTargets: mockTargets,
      selectedTargets: mockTargets,
      projectGroups: [getMockGroup()],
      selectedProjectKey: null,
      selectProject: selectProjectSpy,
      getSelectedProjectKey: () => null,
    }),
  };
});
vi.mock("./settings-navigation", () => ({ leaveSettingsPage: vi.fn() }));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [localProject, getRemoteProject()],
  useThreadShells: () => [],
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mockTargets }),
}));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "repository" }),
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => mockCanOperate,
  useEnvironmentScope: () => mockCanOperate,
  useEnvironmentsWithScope: (members: ReadonlyArray<{ environmentId: EnvironmentId }>) =>
    mockCanOperate ? new Set(members.map((member) => member.environmentId)) : new Set(),
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    update: { __kind: "update" },
    delete: { __kind: "delete" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((command: { __kind?: string }) => async (payload: unknown) => {
    if (command.__kind === "update") updateProjectSpy(payload);
    if (command.__kind === "delete") deleteProjectSpy(payload);
    return { _tag: "Success" as const, value: undefined };
  }) as never,
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => ({}) } }));
vi.mock("../../state/use-composer-drafts", () => ({
  clearComposerDraft: vi.fn(),
  composerDraftsAtom: null,
  findNewTaskDraftKeys: () => [],
  waitForComposerDraftsLoaded: async () => {},
}));
vi.mock("../../state/olderSettledShelf", () => ({ readUnloadedThreadCount: () => 0 }));

import { SettingsProjectOverviewRouteScreen } from "./SettingsProjectOverviewRouteScreen";

it("scopes name and icon edits to the route checkout and supports Lucide, Monogram, Emoji, and Reset icon updates", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockCanOperate = true;
  updateProjectSpy.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsProjectOverviewRouteScreen
          route={{
            params: {
              projectKey: mockGroup.key,
              environmentId: String(ENV_REMOTE),
              projectId: String(PROJ_REMOTE),
            },
          }}
        />,
      );
    });

    // Checkout-scoped drill-in omits the Settings filter menu and renders only the remote checkout.
    const screenEl = container.querySelector('[data-testid="settings-screen"]');
    expect(screenEl?.getAttribute("data-has-menus")).toBe("false");
    expect(container.textContent).toContain("Pangram Remote");
    expect(container.textContent).not.toContain("Pangram Local");

    // Open the icon editor sheet and save a Lucide icon + color.
    const findButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent === label);

    act(() => {
      findButton("Choose icon")!.click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const findInDialog = (label: string) =>
      Array.from(dialog!.querySelectorAll("button")).find(
        (btn) => btn.textContent === label || btn.getAttribute("aria-label") === label,
      );

    act(() => {
      findInDialog("Icons")!.click();
    });
    act(() => {
      findInDialog("emerald")!.click();
      findInDialog("terminal")!.click();
    });
    await act(async () => {
      findInDialog("Save icon")!.click();
    });

    expect(updateProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        projectId: PROJ_REMOTE,
        faviconPath: null,
        projectIcon: { kind: "lucide", name: "terminal", color: "emerald" },
      },
    });

    // Save a Monogram icon with color -> scoped only to ENV_REMOTE / PROJ_REMOTE.
    updateProjectSpy.mockClear();
    act(() => {
      findButton("Choose icon")!.click();
    });
    const monogramDialog = container.querySelector('[role="dialog"]')!;
    const findInMonogramDialog = (label: string) =>
      Array.from(monogramDialog.querySelectorAll("button")).find(
        (btn) => btn.textContent === label || btn.getAttribute("aria-label") === label,
      );
    act(() => {
      findInMonogramDialog("Monogram")!.click();
    });
    act(() => {
      findInMonogramDialog("violet")!.click();
    });
    await act(async () => {
      findInMonogramDialog("Save icon")!.click();
    });
    expect(updateProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        projectId: PROJ_REMOTE,
        faviconPath: null,
        projectIcon: { kind: "monogram", text: "PR", color: "violet" },
      },
    });

    // Save an Emoji icon -> scoped only to ENV_REMOTE / PROJ_REMOTE.
    updateProjectSpy.mockClear();
    act(() => {
      findButton("Choose icon")!.click();
    });
    const emojiDialog = container.querySelector('[role="dialog"]')!;
    const findInEmojiDialog = (label: string) =>
      Array.from(emojiDialog.querySelectorAll("button")).find(
        (btn) => btn.textContent === label || btn.getAttribute("aria-label") === label,
      );
    act(() => {
      findInEmojiDialog("Emoji")!.click();
    });
    act(() => {
      findInEmojiDialog("🔥")!.click();
    });
    await act(async () => {
      findInEmojiDialog("Save icon")!.click();
    });
    expect(updateProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        projectId: PROJ_REMOTE,
        faviconPath: null,
        projectIcon: { kind: "emoji", emoji: "🔥" },
      },
    });

    // Reset to default -> scoped only to ENV_REMOTE / PROJ_REMOTE.
    updateProjectSpy.mockClear();
    await act(async () => {
      findButton("Reset to default")!.click();
    });
    expect(updateProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        projectId: PROJ_REMOTE,
        faviconPath: null,
        projectIcon: null,
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("disables name and icon editing when the connection lacks operate permission", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockCanOperate = false;
  updateProjectSpy.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsProjectOverviewRouteScreen
          route={{
            params: {
              projectKey: mockGroup.key,
              environmentId: String(ENV_LOCAL),
              projectId: String(PROJ_LOCAL),
            },
          }}
        />,
      );
    });

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent === label);

    expect(findButton("Choose icon")?.disabled).toBe(true);
    expect(findButton("Reset to default")?.disabled).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Project name"]')?.disabled,
    ).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("preserves unknown web-set Lucide icon names on color-only edits and extracts a single emoji", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockCanOperate = true;
  mockRemoteProjectIcon = { kind: "lucide", name: "rocket", color: "blue" };
  updateProjectSpy.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsProjectOverviewRouteScreen
          route={{
            params: {
              projectKey: mockGroup.key,
              environmentId: String(ENV_REMOTE),
              projectId: String(PROJ_REMOTE),
            },
          }}
        />,
      );
    });

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent === label);

    act(() => {
      findButton("Choose icon")!.click();
    });
    const dialog = container.querySelector('[role="dialog"]')!;
    const findInDialog = (label: string) =>
      Array.from(dialog.querySelectorAll("button")).find(
        (btn) => btn.textContent === label || btn.getAttribute("aria-label") === label,
      );

    // Change color only without picking a new icon -> preserves "rocket".
    act(() => {
      findInDialog("amber")!.click();
    });
    await act(async () => {
      findInDialog("Save icon")!.click();
    });
    expect(updateProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        projectId: PROJ_REMOTE,
        faviconPath: null,
        projectIcon: { kind: "lucide", name: "rocket", color: "amber" },
      },
    });

    // Emoji tab: plain text disables Save; multiple emoji saves only the first.
    updateProjectSpy.mockClear();
    act(() => {
      findButton("Choose icon")!.click();
    });
    const emojiDialog = container.querySelector('[role="dialog"]')!;
    const findInEmojiDialog = (label: string) =>
      Array.from(emojiDialog.querySelectorAll("button")).find(
        (btn) => btn.textContent === label || btn.getAttribute("aria-label") === label,
      );
    act(() => {
      findInEmojiDialog("Emoji")!.click();
    });
    const emojiInput = emojiDialog.querySelector<HTMLInputElement>(
      'input[aria-label="Custom emoji"]',
    )!;
    const setInputValue = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(emojiInput, value);
      emojiInput.dispatchEvent(new Event("input", { bubbles: true }));
      emojiInput.dispatchEvent(new Event("change", { bubbles: true }));
    };
    act(() => {
      setInputValue("not an emoji");
    });
    expect(findInEmojiDialog("Save icon")?.disabled).toBe(true);

    act(() => {
      setInputValue("🚀🔥");
    });
    expect(findInEmojiDialog("Save icon")?.disabled).toBe(false);
    await act(async () => {
      findInEmojiDialog("Save icon")!.click();
    });
    expect(updateProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        projectId: PROJ_REMOTE,
        faviconPath: null,
        projectIcon: { kind: "emoji", emoji: "🚀" },
      },
    });
  } finally {
    mockRemoteProjectIcon = { kind: "emoji", emoji: "🧪" };
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("pops both Settings and the originating deleted ProjectHub after checkout-scoped removal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockCanOperate = true;
  deleteProjectSpy.mockClear();
  dispatchSpy.mockClear();
  goBackSpy.mockClear();
  confirmSpy.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsProjectOverviewRouteScreen
          route={{
            params: {
              projectKey: mockGroup.key,
              environmentId: String(ENV_REMOTE),
              projectId: String(PROJ_REMOTE),
            },
          }}
        />,
      );
    });

    const removeButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("aria-label") === "Remove checkout /srv/pangram",
    );
    expect(removeButton).toBeDefined();

    await act(async () => {
      removeButton!.click();
    });

    expect(deleteProjectSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_REMOTE,
      input: {
        force: true,
        projectId: PROJ_REMOTE,
      },
    });
    expect(dispatchSpy).toHaveBeenCalledWith({ type: "POP", payload: { count: 2 } });
    expect(goBackSpy).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
