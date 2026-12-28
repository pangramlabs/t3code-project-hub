import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import type { Project } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import {
  closeNewProjectHubDialog,
  NewProjectHubDialogHost,
} from "./projectHub/NewProjectHubDialog";

const local = EnvironmentId.make("local");

const state = vi.hoisted(() => ({
  projects: [] as Project[],
  projectHubCapability: true,
  canEnableHub: true,
}));

vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubEnable: {
        ...actual.serverEnvironment.projectHubEnable,
        permissionAtom: (() => Atom.make(state.canEnableHub)) as never,
      },
    },
  };
});

vi.mock("./projectHub/projectHubUtils", async (original) => {
  const actual = await original<typeof import("./projectHub/projectHubUtils")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    projectHubSummariesAcrossAtom: (() => Atom.make(new Map())) as never,
    projectHubEnablePermittedEnvironmentsAtom: ((key: string) => {
      const ids = JSON.parse(key) as EnvironmentId[];
      return Atom.make(state.canEnableHub ? new Set(ids) : new Set());
    }) as never,
  };
});

vi.mock("../state/environments", async (original) => {
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => local,
    useConnectedEnvironmentIds: () => [local],
    useEnvironments: () =>
      ({
        environments: [
          {
            environmentId: local,
            label: "Local",
            displayUrl: null,
            entry: { target: { _tag: "PrimaryConnectionTarget" } },
            connection: { phase: "connected" },
            serverConfig: {
              scratchWorkspaceRoot: null,
              environment: {
                platform: { os: "linux", machine: "server" },
                capabilities: { projectHub: state.projectHubCapability },
              },
              settings: { disabledAgentMcpServers: [], mcpServers: {} },
            },
          },
        ],
      }) as never,
  };
});

vi.mock("../state/entities", async (original) => {
  const actual = await original<typeof import("../state/entities")>();
  return {
    ...actual,
    useProjects: () => state.projects,
    useVisibleThreadShells: () => [],
    useDelegatedUnderParent: () => new Set(),
    useServerConfigs: () =>
      new Map([
        [
          local,
          {
            scratchWorkspaceRoot: null,
            environment: {
              platform: { os: "linux" },
              capabilities: { projectHub: state.projectHubCapability },
            },
            settings: { disabledAgentMcpServers: [], mcpServers: {} },
          },
        ],
      ]) as never,
  };
});

function setup(overrides: Partial<typeof state> = {}) {
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  closeNewProjectHubDialog();
  state.projects = overrides.projects ?? [
    {
      id: ProjectId.make("alpha"),
      environmentId: local,
      title: "Alpha",
      workspaceRoot: "/work/alpha",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    },
  ];
  state.projectHubCapability = overrides.projectHubCapability ?? true;
  state.canEnableHub = overrides.canEnableHub ?? true;
}

describe("CommandPalette New Project Hub action", () => {
  it("opens NewProjectHubDialog when selecting New Project Hub in CommandPalette", async () => {
    setup({ projectHubCapability: true, canEnableHub: true });
    await using _screen = await render(
      <>
        <CommandPalette>{null}</CommandPalette>
        <NewProjectHubDialogHost />
      </>,
    );

    openCommandPalette({ query: "New Project Hub" });
    const row = page.getByRole("option", { name: /New Project Hub/ });
    await expect.element(row).toBeVisible();
    await row.click();

    await expect.element(page.getByTestId("new-project-hub-dialog")).toBeVisible();
    closeNewProjectHubDialog();
  });

  it("hides New Project Hub when permission is denied or capability is absent", async () => {
    setup({ projectHubCapability: true, canEnableHub: false });
    {
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "New Project Hub" });
      await expect
        .element(page.getByRole("option", { name: /New Project Hub/ }))
        .not.toBeInTheDocument();
    }

    setup({ projectHubCapability: false, canEnableHub: true });
    {
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "New Project Hub" });
      await expect
        .element(page.getByRole("option", { name: /New Project Hub/ }))
        .not.toBeInTheDocument();
    }
  });
});
