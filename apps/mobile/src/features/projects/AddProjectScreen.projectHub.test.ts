import * as NodeFS from "node:fs";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { NavigationState } from "@react-navigation/native";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, createElement, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  baseDirectory: "",
  projects: [] as string[],
  createdProjects: [] as { workspaceRoot: string; title: string }[],
  existingProjects: [] as {
    environmentId: string;
    id: string;
    title: string;
    workspaceRoot: string;
    repositoryIdentity?: { canonicalKey: string };
  }[],
  cloneDestinations: [] as string[],
  createResult: null as Promise<unknown> | null,
  createNewResult: null as Promise<unknown> | null,
  startCloneResult: null as Promise<unknown> | null,
  lookupRepository: vi.fn(),
  connectionStates: {} as Record<string, EnvironmentConnectionPhase>,
  newProjectsRoot: null as string | null,
  waitForProject: vi.fn(),
  dispatch: vi.fn(),
  alert: vi.fn(),
  prompt: vi.fn(),
  navigationState: undefined as NavigationState | undefined,
  environments: [{ environmentId: "environment", environmentLabel: "Environment" }],
}));

vi.mock("../layout/workspace/useSelectWorkspaceDetail", async () => {
  const { selectWorkspaceDetail } = await import("../layout/workspace/workspace-detail-selection");
  return {
    useSelectWorkspaceDetail: () => (detail: Parameters<typeof selectWorkspaceDetail>[0]) =>
      state.dispatch(selectWorkspaceDetail(detail)),
  };
});
vi.mock("../../native/StackHeader", () => ({
  nativeHeaderScrollEdgeEffects: () => undefined,
}));
vi.mock("../../components/ui/NavigationRow", () => ({ NavigationRow: "NavigationRow" }));
vi.mock("../../components/ui/Button", () => ({ Button: "Button" }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: "ScrollView" }));
vi.mock("../settings/components/SettingsScreen", () => ({ SettingsScreen: "SettingsScreen" }));
vi.mock("../../components/ui/ThemedSwitch", () => ({ ThemedSwitch: "Switch" }));
vi.mock("../../components/ui/Dialog", () => ({ alert: state.alert, prompt: state.prompt }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: state.alert, prompt: state.prompt },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  View: "View",
}));
vi.mock("@react-navigation/native", () => ({
  useRoute: () => state.navigationState?.routes[state.navigationState.index],
  useNavigation: () => ({
    dispatch: state.dispatch,
    getState: () =>
      state.navigationState ?? {
        index: 4,
        routes: [
          { key: "home", name: "Home" },
          { key: "draft", name: "Thread", params: { draft: {} } },
          { key: "picker", name: "NewTaskProject" },
          { key: "add", name: "AddProject" },
          { key: "local", name: "AddProjectLocal" },
        ],
      },
  }),
  CommonActions: { reset: (input: unknown) => input },
  StackActions: {
    push: (name: string, params: unknown) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: "SymbolView" }));
vi.mock("../../components/ui/AppText", () => ({ AppText: "Text", AppTextInput: "TextInput" }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: "EnvironmentMachineSymbol",
}));
vi.mock("../../components/ui/ErrorBanner", () => ({ ErrorBanner: "ErrorBanner" }));
vi.mock("./SourceControlIcon", () => ({ SourceControlIcon: "SourceControlIcon" }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "project" }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.has(scope),
  readEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.has(scope),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => state.existingProjects,
  waitForProject: state.waitForProject,
  useServerConfigs: () =>
    new Map([
      [
        "environment",
        {
          environment: { platform: { os: "linux" }, capabilities: {} },
          newProjectsRoot: state.newProjectsRoot,
          settings: { addProjectBaseDirectory: state.baseDirectory },
        },
      ],
    ]),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => ({ connectionState: "connected" }),
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: state.environments.map((environment) => ({
      environmentId: environment.environmentId,
      connectionState: state.connectionStates[environment.environmentId] ?? "connected",
    })),
  }),
  useSavedRemoteConnections: () => ({
    savedConnectionsById: Object.fromEntries(
      state.environments.map((environment) => [environment.environmentId, environment]),
    ),
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/projectClones", () => ({ waitForHandoffClone: vi.fn() }));
vi.mock("../../state/threadHandoff", () => ({ threadHandoffEnvironment: { start: vi.fn() } }));
vi.mock("../../state/use-thread-outbox", () => ({ threadHasQueuedMessages: () => false }));
// Only filesystem.browse of `~` answers, with the host's home as its parentPath.
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner:
    () =>
    ({ input }: { input?: { partialPath?: string; repository?: string } }) =>
      input?.repository
        ? state.lookupRepository(input.repository)
        : Promise.resolve(
            input?.partialPath === "~"
              ? AsyncResult.success({ parentPath: "/home/tester", entries: [] })
              : undefined,
          ),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: {
    discovery: (input: unknown) => input,
    startProjectClone: async ({ input }: { input: { destinationPath: string } }) => {
      state.cloneDestinations.push(input.destinationPath);
      if (state.startCloneResult) return state.startCloneResult;
      NodeFS.mkdirSync(input.destinationPath);
      return AsyncResult.success(undefined);
    },
  },
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    createNew: () => state.createNewResult,
    create: ({ input }: { input: { workspaceRoot: string; title: string } }) => {
      if (!state.scopes.has(AuthOrchestrationOperateScope)) {
        return Promise.resolve(
          AsyncResult.failure(Cause.fail(new Error("Project creation denied"))),
        );
      }
      state.projects.push(input.workspaceRoot);
      state.createdProjects.push({ workspaceRoot: input.workspaceRoot, title: input.title });
      return state.createResult ?? Promise.resolve(AsyncResult.success(undefined));
    },
  },
}));

vi.mock("../../state/use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  createNewTaskDraft: () => "prompt-draft",
  setComposerDraftText: () => {},
}));

import { AddProjectLocalFolderScreen } from "./AddProjectScreen";

function findErrorBannerMessage(node: ReactNode): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const message = findErrorBannerMessage(child);
      if (message !== null) return message;
    }
    return null;
  }
  if (!isValidElement<{ message?: string; children?: ReactNode }>(node)) {
    return null;
  }
  if (node.type === "ErrorBanner" && typeof node.props.message === "string") {
    return node.props.message;
  }
  return findErrorBannerMessage(node.props.children);
}

function findAction(
  node: ReactNode,
  label: string,
  includeDisabled = false,
): (() => unknown) | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const action = findAction(child, label, includeDisabled);
      if (action) return action;
    }
    return null;
  }
  if (
    !isValidElement<{
      label?: string;
      title?: string;
      onPress?: () => unknown;
      disabled?: boolean;
      children?: ReactNode;
    }>(node)
  ) {
    return null;
  }
  if ((node.props.label ?? node.props.title) === label) {
    return node.props.disabled && !includeDisabled ? null : (node.props.onPress ?? null);
  }
  return findAction(node.props.children, label, includeDisabled);
}

const mountedRoots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
});
function renderScreen(render: () => ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  mountedRoots.push(root);
  let screen: ReactNode;
  function Observer() {
    screen = render();
    return null;
  }
  act(() => root.render(createElement(Observer)));
  return screen;
}

describe("local project navigation", () => {
  function setup(baseDirectory = "/tmp/t3-mobile-audit-fixture") {
    state.navigationState = undefined;
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    state.baseDirectory = baseDirectory;
    state.projects = [];
    state.createdProjects = [];
    state.dispatch.mockReset();
    state.alert.mockReset();
    state.prompt.mockReset();
    state.waitForProject.mockReset();
    const created = Promise.withResolvers<ReturnType<typeof AsyncResult.success<void>>>();
    const projected = Promise.withResolvers<unknown>();
    state.createResult = created.promise;
    state.waitForProject.mockReturnValue(projected.promise);
    const submit = findAction(
      renderScreen(() => AddProjectLocalFolderScreen({ environmentId: "environment" })),
      "Add project",
    );
    if (!submit) throw new Error("Add project action missing");
    return { created, projected, submit };
  }

  it("opens an existing project typed as a home-relative path instead of creating it", async () => {
    state.existingProjects = [
      {
        environmentId: "environment",
        id: "existing",
        title: "bike-documents",
        workspaceRoot: "/home/tester/projects/bike-documents",
      },
    ];
    try {
      const { created, projected, submit } = setup("~/projects/bike-documents/");
      state.scopes.add(AuthFilesystemReadScope);
      created.resolve(AsyncResult.success(undefined));
      projected.resolve(null);
      await submit();

      expect(state.projects).toEqual([]);
      const buttons = state.alert.mock.calls[0]?.[2] as
        | Array<{ text: string; onPress?: () => void }>
        | undefined;
      expect(buttons?.map((button) => button.text)).toEqual([
        "Cancel",
        "Open existing",
        "Add another",
      ]);

      // Choosing "Add another" prompts for a title and creates a second project for the same folder.
      buttons?.find((button) => button.text === "Add another")?.onPress?.();
      expect(state.prompt).toHaveBeenCalledTimes(1);
      const prompt = state.prompt.mock.calls[0]?.[0] as { onConfirm: (value: string) => void };
      await act(async () => {
        prompt.onConfirm("Bike Verify");
        await Promise.resolve();
      });
      expect(state.createdProjects).toEqual([
        { workspaceRoot: "~/projects/bike-documents", title: "Bike Verify" },
      ]);
    } finally {
      state.existingProjects = [];
    }
  });

  it("rejects blank titles and surfaces creation failures in Add another project", async () => {
    state.existingProjects = [
      {
        environmentId: "environment",
        id: "existing",
        title: "bike-documents",
        workspaceRoot: "/home/tester/projects/bike-documents",
      },
    ];
    state.navigationState = undefined;
    state.scopes = new Set([AuthOrchestrationOperateScope, AuthFilesystemReadScope]);
    state.baseDirectory = "~/projects/bike-documents/";
    state.projects = [];
    state.createdProjects = [];
    state.dispatch.mockReset();
    state.alert.mockReset();
    state.prompt.mockReset();
    state.waitForProject.mockReset();
    state.createResult = Promise.resolve(
      AsyncResult.failure(Cause.fail(new Error("Folder is reserved"))),
    );

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    mountedRoots.push(root);
    let screen: ReactNode;
    function LocalObserver() {
      screen = AddProjectLocalFolderScreen({ environmentId: "environment" });
      return null;
    }

    try {
      await act(() => root.render(createElement(LocalObserver)));
      const submit = findAction(screen, "Add project");
      if (!submit) throw new Error("Add project action missing");
      await act(async () => {
        await submit();
      });

      const alertButtons = state.alert.mock.calls[0]?.[2] as
        | Array<{ text: string; onPress?: () => void }>
        | undefined;
      alertButtons?.find((button) => button.text === "Add another")?.onPress?.();
      const prompt = state.prompt.mock.calls[0]?.[0] as { onConfirm: (value: string) => void };

      // Blank/whitespace title is refused without creating a project.
      await act(async () => {
        prompt.onConfirm("   ");
        await Promise.resolve();
      });
      expect(state.createdProjects).toEqual([]);
      expect(findErrorBannerMessage(screen)).toBe("Enter a project name.");

      // A valid title that fails on the server surfaces the error banner and clears pending state.
      await act(async () => {
        prompt.onConfirm("Bike QA");
        await Promise.resolve();
      });
      expect(state.createdProjects).toEqual([
        { workspaceRoot: "~/projects/bike-documents", title: "Bike QA" },
      ]);
      expect(findErrorBannerMessage(screen)).toBe("Folder is reserved");
      expect(findAction(screen, "Add project")).not.toBeNull();
    } finally {
      state.existingProjects = [];
      state.createResult = null;
    }
  });
});
