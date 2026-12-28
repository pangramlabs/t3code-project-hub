import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { standupChoicesAtom } from "./projectHub/voice/standupChoices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { resolveHubDiscovery, useHubDiscovery } from "./projectHub/hubDiscovery";
import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
  handleNewThread: vi.fn(async () => undefined),
  projectHubCapability: false,
  projectHubEnvironmentIds: null as ReadonlyArray<EnvironmentId> | null,
  connectedEnvironmentIds: null as ReadonlyArray<EnvironmentId> | null,
  enabledHubKeys: new Set<string>(),
  canListShares: true,
  canReadShare: true,
  canManageShare: true,
}));
vi.mock("./projectHub/hubDiscovery", { spy: true });
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts/keybindings");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(jumpBindings),
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubFeedback: {
        ...actual.serverEnvironment.projectHubFeedback,
        permissionAtom: (() => Atom.make(true)) as never,
      },
      projectHubArtifactShareList: {
        ...actual.serverEnvironment.projectHubArtifactShareList,
        permissionAtom: (() => Atom.make(entities.canListShares)) as never,
      },
      projectHubArtifactShareGet: {
        ...actual.serverEnvironment.projectHubArtifactShareGet,
        permissionAtom: (() => Atom.make(entities.canReadShare)) as never,
      },
      projectHubArtifactSharePublish: {
        ...actual.serverEnvironment.projectHubArtifactSharePublish,
        permissionAtom: (() => Atom.make(entities.canManageShare)) as never,
      },
    },
  };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/environments", async (original) => {
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    useConnectedEnvironmentIds: (() =>
      entities.connectedEnvironmentIds ??
      (entities.projectHubCapability
        ? (entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")])
        : actual.useConnectedEnvironmentIds())) as never,
    useEnvironments: (() => {
      if (!entities.projectHubCapability) return actual.useEnvironments();
      const envIds = entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")];
      const connected = new Set(entities.connectedEnvironmentIds ?? envIds);
      return {
        environments: envIds.map((environmentId, index) => ({
          environmentId,
          label: index === 0 ? "Local" : String(environmentId),
          entry: {
            target: {
              _tag: index === 0 ? "PrimaryConnectionTarget" : "RemoteConnectionTarget",
            },
          },
          connection: { phase: connected.has(environmentId) ? "connected" : "disconnected" },
          serverConfig: {
            environment: {
              platform: { machine: "server" },
              capabilities: { projectHub: true },
            },
            settings: { disabledAgentMcpServers: [], mcpServers: {} },
          },
        })),
      };
    }) as never,
  };
});
vi.mock("../state/entities", async (original) => {
  const actual = await original<typeof import("../state/entities")>();
  return {
    ...actual,
    useProjects: () => entities.projects,
    useVisibleThreadShells: () => entities.threads,
    useDelegatedUnderParent: () => entities.delegatedUnderParent,
    useServerConfigs: (() => {
      if (!entities.projectHubCapability) return actual.useServerConfigs();
      const envIds = entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")];
      return new Map(
        envIds.map((environmentId) => [
          environmentId,
          { environment: { capabilities: { projectHub: true } } },
        ]),
      );
    }) as never,
  };
});

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
  entities.projectHubCapability = state.projectHubCapability ?? false;
  entities.projectHubEnvironmentIds = state.projectHubEnvironmentIds ?? null;
  entities.connectedEnvironmentIds = state.connectedEnvironmentIds ?? null;
  entities.enabledHubKeys = state.enabledHubKeys ?? new Set();
  entities.canListShares = state.canListShares ?? true;
  entities.canReadShare = state.canReadShare ?? true;
  entities.canManageShare = state.canManageShare ?? true;
  const connected = entities.connectedEnvironmentIds ??
    entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")];
  vi.mocked(useHubDiscovery).mockReturnValue(
    resolveHubDiscovery(
      entities.projects.filter((project) => connected.includes(project.environmentId)),
      new Map(
        [...entities.enabledHubKeys].map((key) => [key, { enabled: true } as ProjectHubSummary]),
      ),
      new Map(connected.map((id) => [id, "ready"])),
    ),
  );
  entities.handleNewThread.mockClear();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
  it("offers Enable Project Hub / Open Project Hub for the active project and Switch Project Hub for other enabled Hubs", async () => {
    const alpha = makeProject("Alpha");
    const beta = makeProject("Beta");

    // Not offered when capabilities.projectHub is false.
    {
      setup({ projects: [alpha], projectHubCapability: false });
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Project Hub" });
      await expect
        .element(page.getByRole("option", { name: /(Open|Enable|Switch) Project Hub/ }))
        .not.toBeInTheDocument();
    }

    // Active project without Hub shows "Enable Project Hub", and another enabled Hub is reachable via "Switch Project Hub".
    {
      setup({
        projects: [alpha, beta],
        activeThread: makeThreadFixture({
          environmentId: alpha.environmentId,
          projectId: alpha.id,
          id: ThreadId.make("t-alpha"),
          title: "Alpha thread",
        }),
        projectHubCapability: true,
        enabledHubKeys: new Set(["local:Beta"]),
      });
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Enable Project Hub" });
      const enableRow = page.getByRole("option", { name: /Enable Project Hub/ });
      await expect.element(enableRow).toBeVisible();
      await enableRow.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Alpha");
      });

      // Searching for the other enabled Hub jumps straight to it via Switch Project Hub.
      openCommandPalette({ query: "Switch Project Hub Beta" });
      const switchBeta = page.getByRole("option", { name: /Switch Project Hub: Beta/ });
      await expect.element(switchBeta).toBeVisible();
      await switchBeta.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
      });
    }

    // Active project with Hub enabled shows "Open Project Hub".
    {
      setup({
        projects: [alpha],
        activeThread: makeThreadFixture({
          environmentId: alpha.environmentId,
          projectId: alpha.id,
          id: ThreadId.make("t-alpha-enabled"),
          title: "Alpha thread",
        }),
        projectHubCapability: true,
        enabledHubKeys: new Set(["local:Alpha"]),
      });
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Open Project Hub" });
      const openRow = page.getByRole("option", { name: /Open Project Hub/ });
      await expect.element(openRow).toBeVisible();
      await openRow.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Alpha");
      });
    }
  });

  it("excludes disconnected Hub checkouts and prefers connected checkouts in Cmd+K", async () => {
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("remote");
    const sharedRepo = {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    };
    const disconnectedLocal: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-local"),
      environmentId: localEnv,
      repositoryIdentity: sharedRepo,
    };
    const connectedRemote: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-remote"),
      environmentId: remoteEnv,
      repositoryIdentity: sharedRepo,
    };

    // Single disconnected checkout with cached capabilities.projectHub shows no Hub action.
    {
      setup({
        projects: [disconnectedLocal],
        activeThread: makeThreadFixture({
          environmentId: localEnv,
          projectId: disconnectedLocal.id,
          id: ThreadId.make("t-disconnected-only"),
          title: "Disconnected thread",
        }),
        projectHubCapability: true,
        projectHubEnvironmentIds: [localEnv],
        connectedEnvironmentIds: [],
        enabledHubKeys: new Set([`${localEnv}:${disconnectedLocal.id}`]),
      });
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Project Hub" });
      await expect
        .element(page.getByRole("option", { name: /(Open|Enable|Switch) Project Hub/ }))
        .not.toBeInTheDocument();
    }

    // Disconnected primary checkout alongside a connected remote checkout targets the connected checkout.
    {
      setup({
        projects: [disconnectedLocal, connectedRemote],
        activeThread: makeThreadFixture({
          environmentId: localEnv,
          projectId: disconnectedLocal.id,
          id: ThreadId.make("t-disconnected-primary"),
          title: "Primary disconnected thread",
        }),
        projectHubCapability: true,
        projectHubEnvironmentIds: [localEnv, remoteEnv],
        connectedEnvironmentIds: [remoteEnv],
        enabledHubKeys: new Set([`${localEnv}:${disconnectedLocal.id}`]),
      });
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Enable Project Hub" });
      const enableRow = page.getByRole("option", { name: /Enable Project Hub/ });
      await expect.element(enableRow).toBeVisible();
      await enableRow.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/remote/shared-remote");
      });
    }
  });

  it("opens a single feedback review from a Hub without a composer", async () => {
    setup({
      projects: [makeProject("Beta")],
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });
    openCommandPalette({ query: "Record for agent" });
    await page.getByRole("option", { name: "Record for agent", exact: true }).click();
    await expect.element(page.getByRole("dialog", { name: "Record for agent" })).toBeVisible();
  });

  it("targets the current /project-hub/$environmentId/$projectId route project first in Cmd+K", async () => {
    const alpha = makeProject("Alpha");
    const beta = makeProject("Beta");

    setup({
      projects: [alpha, beta],
      activeThread: makeThreadFixture({
        environmentId: alpha.environmentId,
        projectId: alpha.id,
        id: ThreadId.make("t-unrelated-alpha"),
        title: "Unrelated Alpha thread",
      }),
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });

    openCommandPalette({ query: "Open Project Hub" });
    const openRow = page.getByRole("option", { name: /Open Project Hub/ });
    await expect.element(openRow).toBeVisible();
    expect(openRow.element().textContent).toContain("Beta");
    expect(openRow.element().textContent).not.toContain("Alpha");
    await openRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
    });
  });

  it("targets the explicit unconfigured sibling checkout on its /project-hub route instead of an enabled sibling", async () => {
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("remote");
    const sharedRepo = {
      canonicalKey: "github.com/acme/shared",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/shared.git",
      },
    };
    const enabledSibling: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-local"),
      environmentId: localEnv,
      repositoryIdentity: sharedRepo,
    };
    const unconfiguredSibling: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-remote"),
      environmentId: remoteEnv,
      repositoryIdentity: sharedRepo,
    };

    setup({
      projects: [enabledSibling, unconfiguredSibling],
      projectHubCapability: true,
      projectHubEnvironmentIds: [localEnv, remoteEnv],
      connectedEnvironmentIds: [localEnv, remoteEnv],
      enabledHubKeys: new Set([`${localEnv}:${enabledSibling.id}`]),
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/remote/shared-remote",
    });

    openCommandPalette({ query: "Enable Project Hub" });
    const enableRow = page.getByRole("option", { name: /Enable Project Hub/ });
    await expect.element(enableRow).toBeVisible();
    await enableRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/remote/shared-remote");
    });
  });

  it("offers View shared artifacts and Share current artifact commands when Project Hub is enabled", async () => {
    const beta = makeProject("Beta");

    setup({
      projects: [beta],
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });

    openCommandPalette({ query: "View shared artifacts" });
    const viewSharedRow = page.getByRole("option", { name: /View shared artifacts/ });
    await expect.element(viewSharedRow).toBeVisible();
    await viewSharedRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
      expect(screen.router?.state.location.searchStr).toContain("tab=artifacts");
    });

    openCommandPalette({ query: "Share current artifact" });
    const shareCurrentRow = page.getByRole("option", { name: /Share current artifact/ });
    await expect.element(shareCurrentRow).toBeVisible();
    await shareCurrentRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
      expect(screen.router?.state.location.searchStr).toContain("tab=artifacts");
    });
  });

  it("hides share palette commands when share permissions are denied", async () => {
    const beta = makeProject("Beta");

    setup({
      projects: [beta],
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
      canListShares: false,
      canReadShare: false,
      canManageShare: false,
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });

    openCommandPalette({ query: "View shared artifacts" });
    await expect
      .element(page.getByRole("option", { name: /View shared artifacts/ }))
      .not.toBeInTheDocument();

    openCommandPalette({ query: "Share current artifact" });
    await expect
      .element(page.getByRole("option", { name: /Share current artifact/ }))
      .not.toBeInTheDocument();
    expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
  });
});

it("opens the All Hubs directory from a palette search even with only one Hub", async () => {
  setup({
    projects: [makeProject("Alpha")],
    projectHubCapability: true,
    enabledHubKeys: new Set(["local:Alpha"]),
  });
  await using screen = await render(<CommandPalette>{null}</CommandPalette>);
  openCommandPalette({ query: "All Hubs" });
  const row = page.getByRole("option", { name: /Switch Project Hub: All Hubs/ });
  await expect.element(row).toBeVisible();
  expect(row.element().querySelector("kbd")?.textContent).toMatch(/(?:Ctrl\+?|⌘)1$/);
  await row.click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/all-hubs"));
});

it("opens the Standup route from the palette when a roster is available", async () => {
  setup({
    projects: [makeProject("Alpha"), makeProject("Beta")],
    projectHubCapability: true,
    enabledHubKeys: new Set(["local:Alpha", "local:Beta"]),
  });
  using _choices = vi.spyOn(standupChoicesAtom, "read").mockReturnValue(
    ["Alpha", "Beta"].map((hubName) => ({
      hubName,
      goal: "",
      environmentLabel: "Local",
      hubRef: {
        projectId: ProjectId.make(hubName),
        environmentId: EnvironmentId.make("local"),
        coordinatorThreadId: ThreadId.make(hubName),
      },
    })),
  );
  const registry = AtomRegistry.make();
  using _cleanup = {
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <CommandPalette>{null}</CommandPalette>
    </RegistryContext.Provider>,
  );
  openCommandPalette({ query: "Standup" });
  await page.getByRole("option", { name: /Standup/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/standup"));
});
