import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-route");
const PROJECT_ID = ProjectId.make("proj-hub-route");
const dispatchSpy = vi.fn();
const navigateSpy = vi.fn();
const threadRouteSpy = vi.fn();
let mockLiveQueryData: unknown = undefined;
let mockCapabilities: Record<string, boolean> = { projectHub: true };
let mockCanOpenVoice = true;
let mockScopes: Record<string, boolean> = {
  "orchestration:operate": true,
  "orchestration:read": true,
};
let capturedRenderThreadPane: ((ref: ScopedThreadRef, isVisible: boolean) => ReactNode) | null =
  null;
let capturedWorkspaceProps: {
  readonly hubSettingsOpen?: boolean;
  readonly onOpenProjectSettings?: () => void;
  readonly onOpenCall?: () => void;
} | null = null;

const mockProject: EnvironmentProject = {
  id: PROJECT_ID,
  environmentId: ENV_ID,
  title: "Pangram Verify",
  workspaceRoot: "/home/ben/pangram",
  repositoryIdentity: null,
  defaultModelSelection: null,
  faviconPath: null,
  projectIcon: { kind: "emoji", emoji: "🚀" },
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Pressable = ({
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
  );
  return { Platform: { OS: "ios" }, Pressable, View };
});

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaInsetsContext: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@react-navigation/elements", () => ({
  HeaderHeightContext: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params?: object) => ({ type: "PUSH", payload: { name, params } }),
  },
  useNavigation: () => ({
    dispatch: dispatchSpy,
    navigate: navigateSpy,
  }),
}));

vi.mock("../../components/LoadingScreen", () => ({
  LoadingScreen: () => <div data-testid="loading" />,
}));

vi.mock("../../components/ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string } | null;
  }) => (
    <span data-testid="hub-header-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji" ? projectIcon.emoji : projectTitle.slice(0, 2)}
    </span>
  ),
}));

vi.mock("../../components/projectHub/ProjectHubOnboarding", () => ({
  ProjectHubOnboarding: () => <div data-testid="onboarding" />,
}));

vi.mock("../../components/projectHub/ProjectHubWorkspace", () => ({
  ProjectHubUnsupportedState: () => <div data-testid="unsupported" />,
  ProjectHubWorkspace: (props: {
    renderThreadPane: (ref: ScopedThreadRef, isVisible: boolean) => ReactNode;
    hubSettingsOpen?: boolean;
    onOpenProjectSettings?: () => void;
    onOpenCall?: () => void;
  }) => {
    capturedRenderThreadPane = props.renderThreadPane;
    capturedWorkspaceProps = props;
    return (
      <div
        data-testid="workspace"
        data-hub-settings-open={String(props.hubSettingsOpen ?? false)}
      />
    );
  },
}));

vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({
    title,
    titleContent,
    actions,
  }: {
    title: string;
    titleContent?: ReactNode;
    actions?: ReadonlyArray<{ accessibilityLabel: string; onPress: () => void }>;
  }) => (
    <header data-testid="app-bar" data-has-title-content={titleContent ? "true" : "false"}>
      <span>{title}</span>
      {actions?.map((action) => (
        <button
          key={action.accessibilityLabel}
          type="button"
          data-testid="appbar-action"
          aria-label={action.accessibilityLabel}
          onClick={action.onPress}
        />
      ))}
    </header>
  ),
}));

vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "mock-uuid" }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({ environment: { capabilities: mockCapabilities } }),
  useProject: () => mockProject,
  useProjects: () => (mockProject ? [mockProject] : []),
  useThreadShells: () => [],
}));
vi.mock("../../state/peerLinks", () => ({
  peerLinkEnvironment: { list: () => null },
  useLinkedEnvironments: () => new Map(),
}));
vi.mock("../../state/presentation", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  return {
    connectedEnvironmentIdsAtom: EffectAtom.make([]),
    environmentIdentitiesAtom: EffectAtom.make([]),
  };
});
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
  useEnvironmentQuery: () => ({ data: mockLiveQueryData, error: null, refresh: vi.fn() }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubLive: () => null,
    projectHubWake: { permissionAtom: () => Atom.make(true) },
    projectHubVoiceOpen: { permissionAtom: () => Atom.make(mockCanOpenVoice) },
    projectHubRegisterRemoteThread: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_envId: unknown, scope: string) => mockScopes[scope] === true,
  useEnvironmentsWithScope: (
    environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
    scope: string,
  ) =>
    mockScopes[scope] === true
      ? new Set(environments.map((env) => env.environmentId))
      : new Set<EnvironmentId>(),
}));
vi.mock("../../state/shell", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  return {
    liveShellEnvironmentIdsAtom: EffectAtom.make(new Set()),
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../settings/settings-navigation", () => ({
  openSettings: vi.fn(),
}));
vi.mock("../settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    projectGroups: [
      {
        key: "repo:github.com/t3/pangram",
        members: [{ physicalProjectKey: "env:pangram", project: mockProject }],
      },
    ],
  }),
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => {},
  useWorkspaceBackNavigation: () => vi.fn(),
}));
vi.mock("../threads/LinkedThreadSheet", () => ({
  LinkedThreadView: () => <div data-testid="linked-thread-view" />,
}));
vi.mock("../threads/linkedThreadRoute", () => ({
  linkedThreadRouteParams: () => ({}),
}));
vi.mock("../threads/ThreadRouteScreen", () => ({
  ThreadRouteScreen: (props: Record<string, unknown>) => {
    threadRouteSpy(props);
    return <div data-testid="embedded-thread-route" />;
  },
}));
vi.mock("../threads/thread-inspector-preview", () => ({
  InspectorContentScope: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../threads/thread-preview-route", () => ({
  ThreadPreviewRoute: ({
    environmentId,
    threadId,
    children,
  }: {
    environmentId: string;
    threadId: string;
    children: (route: { params: { environmentId: string; threadId: string } }) => ReactNode;
  }) => <>{children({ params: { environmentId, threadId } })}</>,
}));

import { ProjectHubRouteScreen } from "./ProjectHubRouteScreen";

it("owns project identity, Wake Coordinator, and Hub settings in the AppBar without burying Board search/filter actions there", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatchSpy.mockClear();
  capturedWorkspaceProps = null;
  mockLiveQueryData = {
    status: "supported",
    snapshot: {
      config: { enabled: true, coordinatorThreadId: "thread-coord" },
      tasks: [],
      outbox: [],
      provisionalHabits: [],
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubRouteScreen
          route={{
            params: {
              environmentId: String(ENV_ID),
              projectId: String(PROJECT_ID),
            },
          }}
        />,
      );
    });

    // AppBar uses plain title on both platforms and does not leak raw workspaceRoot below it.
    const appBar = container.querySelector('[data-testid="app-bar"]');
    expect(appBar?.getAttribute("data-has-title-content")).toBe("false");
    expect(appBar?.textContent).toContain("Pangram Verify");
    expect(container.textContent).not.toContain("/home/ben/pangram");

    // Wake and Hub settings actions live in the AppBar (Project settings is linked inside Hub settings).
    expect(container.querySelector('button[aria-label="Wake Coordinator"]')).not.toBeNull();
    const gearButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hub settings"]',
    );
    expect(gearButton).not.toBeNull();
    act(() => {
      gearButton!.click();
    });

    expect(
      container.querySelector('[data-testid="workspace"]')?.getAttribute("data-hub-settings-open"),
    ).toBe("true");
    act(() => {
      capturedWorkspaceProps?.onOpenProjectSettings?.();
    });

    expect(dispatchSpy).toHaveBeenCalledExactlyOnceWith({
      type: "PUSH",
      payload: {
        name: "SettingsProjectOverview",
        params: {
          projectKey: "repo:github.com/t3/pangram",
          environmentId: String(ENV_ID),
          projectId: String(PROJECT_ID),
        },
      },
    });

    // AppBar stays uncluttered with Wake Coordinator + Hub settings only; Board search & filter
    // live directly inside ProjectHubBoardTab's toolbar so they never collapse into overflow menus.
    const appBarActionLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="appbar-action"]'),
    ).map((btn) => btn.getAttribute("aria-label"));
    expect(appBarActionLabels).toEqual(["Wake Coordinator", "Hub settings"]);
    expect(container.querySelector('button[aria-label="Search board tasks and posts"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Filter and sort tasks"]')).toBeNull();
  } finally {
    mockLiveQueryData = undefined;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("passes embeddedInSplitPane and suspended state to the embedded Coordinator ThreadRouteScreen", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  threadRouteSpy.mockClear();
  capturedRenderThreadPane = null;
  mockLiveQueryData = {
    status: "supported",
    snapshot: {
      config: { enabled: true, coordinatorThreadId: "thread-coord" },
      tasks: [],
      outbox: [],
      provisionalHabits: [],
    },
  };

  const container = document.createElement("div");
  const root = createRoot(container);
  const embeddedContainer = document.createElement("div");
  const embeddedRoot = createRoot(embeddedContainer);

  try {
    await act(async () => {
      root.render(
        <ProjectHubRouteScreen
          route={{
            params: {
              environmentId: String(ENV_ID),
              projectId: String(PROJECT_ID),
            },
          }}
        />,
      );
    });

    expect(capturedRenderThreadPane).not.toBeNull();

    await act(async () => {
      embeddedRoot.render(
        <>
          {capturedRenderThreadPane!(
            { environmentId: ENV_ID, threadId: ThreadId.make("thread-coord") },
            true,
          )}
        </>,
      );
    });
    expect(threadRouteSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        embeddedInSplitPane: true,
        suspended: false,
        disableAndroidBackHandler: true,
      }),
    );

    await act(async () => {
      embeddedRoot.render(
        <>
          {capturedRenderThreadPane!(
            { environmentId: ENV_ID, threadId: ThreadId.make("thread-coord") },
            false,
          )}
        </>,
      );
    });
    expect(threadRouteSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        embeddedInSplitPane: true,
        suspended: true,
        disableAndroidBackHandler: true,
      }),
    );
  } finally {
    mockLiveQueryData = undefined;
    act(() => {
      embeddedRoot.unmount();
      root.unmount();
    });
    vi.unstubAllGlobals();
  }
});

it("gates onOpenCall strictly on projectHubVoiceV1, voiceOpen permission, operate/read scopes, and Coordinator thread", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatchSpy.mockClear();
  mockLiveQueryData = {
    status: "supported",
    snapshot: {
      config: { enabled: true, coordinatorThreadId: "thread-coord" },
      tasks: [],
      outbox: [],
      provisionalHabits: [],
    },
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  const renderRoute = async () => {
    await act(async () => {
      root.render(
        <ProjectHubRouteScreen
          route={{
            params: {
              environmentId: String(ENV_ID),
              projectId: String(PROJECT_ID),
            },
          }}
        />,
      );
    });
  };

  try {
    // Missing projectHubVoiceV1 capability -> no onOpenCall.
    mockCapabilities = { projectHub: true, projectHubVoiceV1: false };
    mockCanOpenVoice = true;
    mockScopes = { "orchestration:operate": true, "orchestration:read": true };
    await renderRoute();
    expect(capturedWorkspaceProps?.onOpenCall).toBeUndefined();

    // Missing operate scope -> no onOpenCall.
    mockCapabilities = { projectHub: true, projectHubVoiceV1: true };
    mockScopes = { "orchestration:operate": false, "orchestration:read": true };
    await renderRoute();
    expect(capturedWorkspaceProps?.onOpenCall).toBeUndefined();

    // All gates satisfied -> pushes ProjectHubVoiceCall with Hub context.
    mockScopes = { "orchestration:operate": true, "orchestration:read": true };
    await renderRoute();
    expect(capturedWorkspaceProps?.onOpenCall).toBeTypeOf("function");

    act(() => {
      capturedWorkspaceProps?.onOpenCall?.();
    });
    expect(dispatchSpy).toHaveBeenCalledWith({
      type: "PUSH",
      payload: {
        name: "ProjectHubVoiceCall",
        params: {
          environmentId: String(ENV_ID),
          projectId: String(PROJECT_ID),
          coordinatorThreadId: "thread-coord",
        },
      },
    });
  } finally {
    mockCapabilities = { projectHub: true };
    mockCanOpenVoice = true;
    mockScopes = { "orchestration:operate": true, "orchestration:read": true };
    mockLiveQueryData = undefined;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
