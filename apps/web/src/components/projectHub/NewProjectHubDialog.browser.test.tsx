import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { Project } from "../../types";
import { NewProjectHubDialog } from "./NewProjectHubDialog";

const envLocal = EnvironmentId.make("env-local");
const envRemote = EnvironmentId.make("env-remote");

const mocks = vi.hoisted(() => ({
  projects: [] as Project[],
  environments: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
    readonly connection: { readonly phase: "connected" | "disconnected" };
    readonly entry: { readonly target: { readonly _tag: string } };
    readonly serverConfig: {
      readonly scratchWorkspaceRoot: string | null;
      readonly environment: {
        readonly platform: { readonly os: string };
        readonly capabilities: { readonly projectHub: boolean };
      };
      readonly settings: { readonly addProjectBaseDirectory?: string };
    };
  }>,
  summaries: new Map<string, ProjectHubSummary>(),
  enablePermitted: new Set<EnvironmentId>(),
  operatePermitted: new Set<EnvironmentId>(),
  enableHub: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  pickFolder: vi.fn(),
}));

vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useProjects: () => mocks.projects,
  useServerConfigs: () =>
    new Map(mocks.environments.map((env) => [env.environmentId, env.serverConfig])),
}));

vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: mocks.environments }),
  usePrimaryEnvironmentId: () => envLocal,
}));

vi.mock("../../connection/useDesktopLocalBootstraps", () => ({
  useDesktopLocalBootstraps: () => [],
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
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

vi.mock("../../state/server", async (original) => {
  const actual = await original<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubEnable: {
        ...actual.serverEnvironment.projectHubEnable,
        permissionAtom: ((environmentId: EnvironmentId | null) =>
          Atom.make(environmentId !== null && mocks.enablePermitted.has(environmentId))) as never,
      },
    },
  };
});

vi.mock("./projectHubUtils", async (original) => {
  const actual = await original<typeof import("./projectHubUtils")>();
  return {
    ...actual,
    projectHubSummariesAcrossAtom: (() => Atom.make(mocks.summaries)) as never,
    projectHubEnablePermittedEnvironmentsAtom: ((key: string) => {
      const ids = JSON.parse(key) as EnvironmentId[];
      return Atom.make(new Set(ids.filter((id) => mocks.enablePermitted.has(id))));
    }) as never,
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label?: string }) =>
    command?.label?.includes("project-hub:enable")
      ? mocks.enableHub
      : command?.label?.includes("project:update")
        ? mocks.updateProject
        : mocks.createProject,
}));

vi.mock("../../localApi", () => ({
  readLocalApi: () => ({
    dialogs: {
      pickFolder: mocks.pickFolder,
    },
  }),
}));

function makeProject(
  id: string,
  title: string,
  environmentId: EnvironmentId = envLocal,
  overrides: Partial<Project> = {},
): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title,
    workspaceRoot: `/workspace/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

function makeEnv(environmentId: EnvironmentId, label: string, baseDir = "/workspace") {
  return {
    environmentId,
    label,
    displayUrl: null,
    connection: { phase: "connected" as const },
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    serverConfig: {
      scratchWorkspaceRoot: "/workspace/__scratch",
      environment: {
        platform: { os: "linux" },
        capabilities: { projectHub: true },
      },
      settings: { addProjectBaseDirectory: baseDir },
    },
  };
}

function resetMocks() {
  mocks.projects = [];
  mocks.environments = [makeEnv(envLocal, "Local")];
  mocks.summaries = new Map();
  mocks.enablePermitted = new Set([envLocal]);
  mocks.operatePermitted = new Set([envLocal]);
  mocks.enableHub.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.updateProject.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.createProject.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.pickFolder.mockReset().mockResolvedValue(null);
}

describe("NewProjectHubDialog", () => {
  it("enables a Hub on an existing unconfigured project with optional Goal and navigates into it", async () => {
    resetMocks();
    mocks.projects = [
      makeProject("alpha", "Alpha"),
      makeProject("beta", "Beta"),
      makeProject("enabled-hub", "Already Hub"),
    ];
    mocks.summaries = new Map([
      [
        `${envLocal}:enabled-hub`,
        {
          projectId: ProjectId.make("enabled-hub"),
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

    const onClose = vi.fn();
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open onClose={onClose} />
      </RegistryContext.Provider>,
    );

    // Already-enabled Hub is excluded; Alpha & Beta are listed.
    await expect.element(page.getByRole("checkbox", { name: /Alpha/ })).toBeVisible();
    await expect.element(page.getByRole("checkbox", { name: /Beta/ })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Already Hub");

    await userEvent.click(page.getByRole("checkbox", { name: /Beta/ }));
    await page.getByLabelText("Goal (optional)").fill("Ship inline Hub creation");
    await userEvent.click(page.getByRole("button", { name: "Create Hub" }));

    expect(mocks.enableHub).toHaveBeenCalledExactlyOnceWith({
      environmentId: envLocal,
      input: {
        projectId: ProjectId.make("beta"),
        goal: "Ship inline Hub creation",
        createCoordinatorThread: true,
      },
    });
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(`/project-hub/${envLocal}/beta`);
    });
  });

  it("attaches filtered projects in selection order and retries only Hub enable", async () => {
    resetMocks();
    mocks.projects = ["Alpha", "Beta", "Gamma", "Delta", "Echo", "Foxtrot"].map((name) =>
      makeProject(name.toLowerCase(), name),
    );
    mocks.enableHub.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Enable failed")),
    });
    const onOpenedHub = vi.fn();
    await using _screen = await render(
      <NewProjectHubDialog open onClose={vi.fn()} onOpenedHub={onOpenedHub} />,
    );
    const filter = page.getByLabelText("Filter projects");
    await userEvent.click(page.getByRole("checkbox", { name: /Beta/ }));
    await filter.fill("alpha");
    await userEvent.click(page.getByRole("checkbox", { name: /Alpha/ }));
    await filter.fill("");
    await expect.element(page.getByRole("checkbox", { name: /Beta/ })).toBeChecked();
    await expect.element(page.getByRole("checkbox", { name: /Alpha/ })).toBeChecked();
    await expect.element(page.getByText("Primary project · Beta (+1)")).toBeVisible();
    await page.getByLabelText("Goal (optional)").fill("Ship both");
    await userEvent.click(page.getByRole("button", { name: "Create Hub" }));
    await userEvent.click(page.getByRole("button", { name: "Retry enabling Hub" }));
    expect(mocks.updateProject).toHaveBeenCalledExactlyOnceWith({
      environmentId: envLocal,
      input: { projectId: "beta", trackFolders: [{ name: "Alpha", path: "/workspace/alpha" }] },
    });
    expect(mocks.updateProject).toHaveBeenCalledBefore(mocks.enableHub);
    expect(mocks.enableHub).toHaveBeenNthCalledWith(2, {
      environmentId: envLocal,
      input: { projectId: "beta", goal: "Ship both", createCoordinatorThread: true },
    });
    expect(onOpenedHub).toHaveBeenCalledExactlyOnceWith({
      environmentId: envLocal,
      projectId: "beta",
    });
  });

  it("adds folders to a matching existing project before enabling its Hub on the New project tab", async () => {
    resetMocks();
    mocks.projects = [makeProject("alpha", "Alpha")];
    mocks.updateProject.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Folder missing")),
    });
    await using _screen = await render(
      <NewProjectHubDialog open onClose={vi.fn()} onOpenedHub={vi.fn()} />,
    );
    await userEvent.click(page.getByText("New project", { exact: true }));
    await page.getByLabelText("Project folder").fill("/workspace/alpha");
    const add = page.getByRole("button", { name: "Add another folder" });
    await expect.element(add).toBeVisible();
    await userEvent.click(add);
    await page.getByLabelText("Folder path").fill("/workspace/beta");
    const submit = page.getByRole("button", { name: "Create Hub" });
    await userEvent.click(submit);
    expect(mocks.enableHub).not.toHaveBeenCalled();
    await userEvent.click(submit);
    expect(mocks.updateProject).toHaveBeenNthCalledWith(2, {
      environmentId: envLocal,
      input: { projectId: "alpha", trackFolders: [{ name: "beta", path: "/workspace/beta" }] },
    });
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(mocks.enableHub).toHaveBeenCalledExactlyOnceWith({
      environmentId: envLocal,
      input: { projectId: "alpha", createCoordinatorThread: true },
    });
  });

  it("shows quick filter when more than 5 unconfigured projects exist", async () => {
    resetMocks();
    mocks.projects = ["One", "Two", "Three", "Four", "Five", "Six"].map((name) =>
      makeProject(name.toLowerCase(), name),
    );

    const registry = AtomRegistry.make();
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open onClose={vi.fn()} />
      </RegistryContext.Provider>,
    );

    const filterInput = page.getByLabelText("Filter projects");
    await expect.element(filterInput).toBeVisible();
    await filterInput.fill("Six");

    await expect.element(page.getByRole("checkbox", { name: /Six/ })).toBeVisible();
    await expect.element(page.getByRole("checkbox", { name: /One/ })).not.toBeInTheDocument();
  });

  it("creates a new project and enables its Hub in one submit", async () => {
    resetMocks();
    mocks.environments = [makeEnv(envLocal, "Local"), makeEnv(envRemote, "Devbox", "/home/ben")];
    mocks.enablePermitted = new Set([envLocal, envRemote]);
    mocks.operatePermitted = new Set([envLocal, envRemote]);

    const onClose = vi.fn();
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open preferredEnvironmentId={envRemote} onClose={onClose} />
      </RegistryContext.Provider>,
    );

    // 0 unconfigured projects -> defaults directly to New project mode.
    const folderInput = page.getByLabelText("Project folder");
    await expect.element(folderInput).toBeVisible();
    await folderInput.fill("/home/ben/orbit-app");
    await page.getByLabelText("Goal (optional)").fill("Automate nightly releases");
    await userEvent.click(page.getByRole("button", { name: "Create Hub" }));

    expect(mocks.createProject).toHaveBeenCalledOnce();
    const createArg = mocks.createProject.mock.calls[0]?.[0] as {
      readonly environmentId: EnvironmentId;
      readonly input: {
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
      };
    };
    expect(createArg.environmentId).toBe(envRemote);
    expect(createArg.input.title).toBe("orbit-app");
    expect(createArg.input.workspaceRoot).toBe("/home/ben/orbit-app");

    expect(mocks.enableHub).toHaveBeenCalledExactlyOnceWith({
      environmentId: envRemote,
      input: {
        projectId: createArg.input.projectId,
        goal: "Automate nightly releases",
        createCoordinatorThread: true,
      },
    });
    expect(onClose).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(
        `/project-hub/${envRemote}/${createArg.input.projectId}`,
      );
    });
  });

  it("retries only projectHubEnable without creating a duplicate project after partial failure", async () => {
    resetMocks();
    mocks.enableHub
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("Coordinator boot timed out")),
      })
      .mockResolvedValueOnce({ _tag: "Success", value: {} });

    const onClose = vi.fn();
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open onClose={onClose} />
      </RegistryContext.Provider>,
    );

    await page.getByLabelText("Project folder").fill("/workspace/partial-retry");
    await userEvent.click(page.getByRole("button", { name: "Create Hub" }));

    await expect
      .element(page.getByText(/Project partial-retry was created, but enabling its Hub failed/))
      .toBeVisible();
    const retryButton = page.getByRole("button", { name: "Retry enabling Hub" });
    await expect.element(retryButton).toBeVisible();
    expect(mocks.createProject).toHaveBeenCalledTimes(1);
    expect(mocks.enableHub).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const createCall = mocks.createProject.mock.calls[0]?.[0] as
      | { readonly input: { readonly projectId: ProjectId } }
      | undefined;
    expect(createCall).toBeDefined();
    const createdProjectId = createCall!.input.projectId;

    await userEvent.click(retryButton);

    expect(mocks.createProject).toHaveBeenCalledTimes(1);
    expect(mocks.enableHub).toHaveBeenCalledTimes(2);
    expect(mocks.enableHub).toHaveBeenNthCalledWith(2, {
      environmentId: envLocal,
      input: {
        projectId: createdProjectId,
        createCoordinatorThread: true,
      },
    });
    expect(onClose).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(
        `/project-hub/${envLocal}/${createdProjectId}`,
      );
    });
  });

  it("omits goal when blank so re-enabling a disabled Hub preserves its saved goal", async () => {
    resetMocks();
    mocks.projects = [makeProject("alpha", "Alpha")];
    const onClose = vi.fn();

    const registry = AtomRegistry.make();
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open onClose={onClose} />
      </RegistryContext.Provider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Create Hub" }));

    expect(mocks.enableHub).toHaveBeenCalledExactlyOnceWith({
      environmentId: envLocal,
      input: {
        projectId: ProjectId.make("alpha"),
        createCoordinatorThread: true,
      },
    });
    expect("goal" in mocks.enableHub.mock.calls[0]![0]!.input).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("hides New project mode when project creation permission is denied and disables submit when Hub enable is denied", async () => {
    resetMocks();
    mocks.projects = [makeProject("alpha", "Alpha")];
    mocks.operatePermitted = new Set();

    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open onClose={vi.fn()} />
      </RegistryContext.Provider>,
    );

    await expect.element(page.getByRole("button", { name: "New project" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Create Hub" })).toBeEnabled();

    // Now deny projectHubEnable permission as well.
    await act(() => {
      mocks.enablePermitted = new Set();
    });
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <NewProjectHubDialog open onClose={vi.fn()} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("button", { name: "Create Hub" })).toBeDisabled();
  });
});
