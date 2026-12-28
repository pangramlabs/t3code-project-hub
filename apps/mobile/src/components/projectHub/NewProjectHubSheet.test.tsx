import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const envPrimary = EnvironmentId.make("env-primary");
const envSecondary = EnvironmentId.make("env-secondary");

const mocks = vi.hoisted(() => ({
  environments: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly connection: { readonly phase: "connected" | "disconnected" };
    readonly serverConfig: EnvironmentServerConfig;
  }>,
  enablePermitted: new Set<EnvironmentId>(),
  operatePermitted: new Set<EnvironmentId>(),
  enableHub: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-class={className}>{children}</div>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    className?: string;
  }) => (
    <button
      type="button"
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-checked={accessibilityState?.checked}
      disabled={disabled}
      data-class={className}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

vi.mock("../ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div data-testid="new-hub-sheet" data-title={title}>
      {children}
    </div>
  ),
}));

vi.mock("../ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    selected,
    onSelect,
  }: {
    options: readonly { value: string; label: string }[];
    selected: string;
    onSelect: (value: string) => void;
  }) => (
    <div data-testid="mode-switch">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={selected === opt.value}
          onClick={() => onSelect(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("../ui/AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span data-class={className}>{children}</span>
  ),
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    editable = true,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (v: string) => void;
    editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={!editable}
      onChange={(e) => onChangeText?.(e.target.value)}
    />
  ),
}));

vi.mock("../ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("../ui/ErrorBanner", () => ({
  ErrorBanner: ({ message }: { message: string }) => <div role="alert">{message}</div>,
}));

vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../lib/uuid", () => {
  let seq = 0;
  return {
    uuidv4: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
  };
});

vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map(mocks.environments.map((env) => [env.environmentId, env.serverConfig])),
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));

vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (
    envs: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
    scope: string,
  ) =>
    new Set(
      envs
        .filter(
          (env) =>
            scope === AuthOrchestrationOperateScope &&
            mocks.operatePermitted.has(env.environmentId),
        )
        .map((env) => env.environmentId),
    ),
  useEnvironmentScope: (environmentId: EnvironmentId | null, scope: string) =>
    environmentId !== null &&
    scope === AuthOrchestrationOperateScope &&
    mocks.operatePermitted.has(environmentId),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubEnable: {
      label: "environment-data:server:project-hub:enable",
      permissionAtom: (environmentId: EnvironmentId | null) =>
        Atom.make(environmentId !== null && mocks.enablePermitted.has(environmentId)),
    },
  },
}));

vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    update: { label: "environment-data:commands:project:update" },
    create: {
      label: "environment-data:commands:project:create",
    },
  },
}));

vi.mock("./projectHubAtoms", () => ({
  projectHubEnablePermittedEnvironmentsAtom: (key: string) => {
    const ids = JSON.parse(key) as EnvironmentId[];
    return Atom.make(new Set(ids.filter((id) => mocks.enablePermitted.has(id))));
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label?: string }) =>
    command?.label?.includes("project-hub:enable")
      ? mocks.enableHub
      : command?.label?.includes("project:update")
        ? mocks.updateProject
        : mocks.createProject,
}));

import { NewProjectHubSheet } from "./NewProjectHubSheet";

function makeServerConfig(baseDir = "/home/ben"): EnvironmentServerConfig {
  return {
    scratchWorkspaceRoot: "/home/ben/__scratch",
    environment: {
      platform: { os: "linux" },
      capabilities: { projectHub: true },
    },
    settings: { addProjectBaseDirectory: baseDir },
  } as unknown as EnvironmentServerConfig;
}

function makeProject(
  id: string,
  title: string,
  environmentId: EnvironmentId = envPrimary,
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    title,
    workspaceRoot: `/home/ben/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function resetMocks() {
  mocks.environments = [
    {
      environmentId: envPrimary,
      label: "Devbox",
      connection: { phase: "connected" },
      serverConfig: makeServerConfig("/home/ben"),
    },
  ];
  mocks.enablePermitted = new Set([envPrimary]);
  mocks.operatePermitted = new Set([envPrimary]);
  mocks.enableHub.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.updateProject.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.createProject.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
}

describe("NewProjectHubSheet", () => {
  it("enables a Hub on an existing unconfigured project and opens it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetMocks();
    const registry = AtomRegistry.make();
    const onOpenProjectHub = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    const summaries = new Map<string, ProjectHubSummary>([
      [
        `${envPrimary}:already`,
        {
          projectId: ProjectId.make("already"),
          enabled: true,
          goal: "",
          coordinatorThreadId: null,
          unreadOutboxCount: 0,
          urgentUnreadCount: 0,
          unreadUrgentOutbox: [],
          readyTaskCount: 0,
          claimedTaskCount: 0,
          blockedTaskCount: 0,
          pendingInboxCount: 0,
        },
      ],
    ]);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewProjectHubSheet
              projects={[
                makeProject("alpha", "Alpha"),
                makeProject("beta", "Beta"),
                makeProject("already", "Already Hub"),
              ]}
              summaries={summaries}
              onClose={vi.fn()}
              onOpenProjectHub={onOpenProjectHub}
            />
          </RegistryContext.Provider>,
        );
      });

      expect(container.textContent).not.toContain("Already Hub");
      const betaRow = container.querySelector<HTMLButtonElement>('[aria-label="Beta"]')!;
      await act(async () => {
        betaRow.click();
      });

      const goalInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Goal (optional)"]',
      )!;
      await act(async () => {
        setInputValue(goalInput, "Coordinate mobile releases");
      });

      const submitBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Create Hub",
      )!;
      await act(async () => {
        submitBtn.click();
      });

      expect(mocks.enableHub).toHaveBeenCalledExactlyOnceWith({
        environmentId: envPrimary,
        input: {
          projectId: ProjectId.make("beta"),
          goal: "Coordinate mobile releases",
          createCoordinatorThread: true,
        },
      });
      expect(mocks.createProject).not.toHaveBeenCalled();
      expect(onOpenProjectHub).toHaveBeenCalledWith(envPrimary, ProjectId.make("beta"));
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("updates the first selected repo with the second repo before enabling its Hub", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetMocks();
    const container = document.createElement("div");
    const root = createRoot(container);
    const onOpenProjectHub = vi.fn();
    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={AtomRegistry.make()}>
            <NewProjectHubSheet
              projects={[makeProject("alpha", "Alpha"), makeProject("beta", "Beta")]}
              summaries={new Map()}
              onClose={vi.fn()}
              onOpenProjectHub={onOpenProjectHub}
            />
          </RegistryContext.Provider>,
        );
      });
      for (const name of ["Beta", "Alpha"]) {
        const row = container.querySelector<HTMLButtonElement>(
          `[role="checkbox"][aria-label="${name}"]`,
        )!;
        await act(async () => row.click());
      }
      expect(container.querySelectorAll('[aria-checked="true"]')).toHaveLength(2);
      expect(container.textContent).toContain("Primary project · Beta (+1)");
      const submit = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Create Hub",
      )!;
      await act(async () => submit.click());
      expect(mocks.updateProject).toHaveBeenCalledExactlyOnceWith({
        environmentId: envPrimary,
        input: { projectId: "beta", trackFolders: [{ name: "Alpha", path: "/home/ben/alpha" }] },
      });
      expect(mocks.updateProject).toHaveBeenCalledBefore(mocks.enableHub);
      expect(mocks.enableHub).toHaveBeenCalledExactlyOnceWith({
        environmentId: envPrimary,
        input: { projectId: "beta", createCoordinatorThread: true },
      });
      expect(onOpenProjectHub).toHaveBeenCalledWith(envPrimary, "beta");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("creates a new project and enables its Hub, and retries enable without duplicating projectCreate on partial failure", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetMocks();
    mocks.environments.push({
      environmentId: envSecondary,
      label: "MacBook",
      connection: { phase: "connected" },
      serverConfig: makeServerConfig("/Users/ben"),
    });
    mocks.enablePermitted = new Set([envPrimary, envSecondary]);
    mocks.operatePermitted = new Set([envPrimary, envSecondary]);
    mocks.enableHub
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("Hub enable failed")),
      })
      .mockResolvedValueOnce({ _tag: "Success", value: {} });

    const registry = AtomRegistry.make();
    const onOpenProjectHub = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewProjectHubSheet
              projects={[]}
              summaries={new Map()}
              preferredEnvironmentId={envSecondary}
              onClose={vi.fn()}
              onOpenProjectHub={onOpenProjectHub}
            />
          </RegistryContext.Provider>,
        );
      });

      const pathInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Project folder"]',
      )!;
      await act(async () => {
        setInputValue(pathInput, "/Users/ben/mobile-hub");
      });

      const add = container.querySelector<HTMLButtonElement>('[aria-label="Add another folder"]')!;
      await act(async () => add.click());
      const extra = container.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!;
      await act(async () => setInputValue(extra, "/Users/ben/shared"));

      const submitBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Create Hub",
      )!;
      await act(async () => {
        submitBtn.click();
      });

      expect(mocks.createProject.mock.calls[0]?.[0].input.trackedFolders).toEqual([
        { name: "shared", path: "/Users/ben/shared" },
      ]);
      expect(mocks.createProject).toHaveBeenCalledTimes(1);
      expect(mocks.enableHub).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Retry enabling Hub");
      expect(onOpenProjectHub).not.toHaveBeenCalled();

      const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Retry enabling Hub",
      )!;
      await act(async () => {
        retryBtn.click();
      });

      expect(mocks.createProject).toHaveBeenCalledTimes(1);
      expect(mocks.enableHub).toHaveBeenCalledTimes(2);
      const createCall = mocks.createProject.mock.calls[0]?.[0] as
        | { readonly input: { readonly projectId: ProjectId } }
        | undefined;
      expect(createCall).toBeDefined();
      const createdId = createCall!.input.projectId;
      expect(onOpenProjectHub).toHaveBeenCalledWith(envSecondary, createdId);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("omits goal when blank so re-enabling a disabled Hub preserves its saved goal", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetMocks();
    const onOpenProjectHub = vi.fn();
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewProjectHubSheet
              projects={[makeProject("alpha", "Alpha")]}
              summaries={new Map()}
              onClose={vi.fn()}
              onOpenProjectHub={onOpenProjectHub}
            />
          </RegistryContext.Provider>,
        );
      });

      const submitBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Create Hub",
      )!;
      await act(async () => {
        submitBtn.click();
      });

      expect(mocks.enableHub).toHaveBeenCalledTimes(1);
      expect(mocks.enableHub).toHaveBeenCalledWith({
        environmentId: envPrimary,
        input: {
          projectId: ProjectId.make("alpha"),
          createCoordinatorThread: true,
        },
      });
      expect(
        "goal" in (mocks.enableHub.mock.calls[0]![0] as { input: Record<string, unknown> }).input,
      ).toBe(false);
      expect(onOpenProjectHub).toHaveBeenCalledWith(envPrimary, ProjectId.make("alpha"));
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("respects permission gating for create and enable", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetMocks();
    mocks.operatePermitted = new Set();
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewProjectHubSheet
              projects={[makeProject("alpha", "Alpha")]}
              summaries={new Map()}
              onClose={vi.fn()}
              onOpenProjectHub={vi.fn()}
            />
          </RegistryContext.Provider>,
        );
      });

      expect(container.querySelector('[data-testid="mode-switch"]')).toBeNull();

      mocks.enablePermitted = new Set();
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewProjectHubSheet
              projects={[makeProject("alpha", "Alpha")]}
              summaries={new Map()}
              onClose={vi.fn()}
              onOpenProjectHub={vi.fn()}
            />
          </RegistryContext.Provider>,
        );
      });
      const submitBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Create Hub",
      )!;
      expect(submitBtn.disabled).toBe(true);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
