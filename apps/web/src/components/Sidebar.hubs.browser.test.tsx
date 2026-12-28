import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { resolveHubDiscovery, useHubDiscovery } from "./projectHub/hubDiscovery";
import { act, render } from "../../test/render";
import { useProjectHubRouteKey } from "../hooks/useProjectHubRouteKey";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { makeThreadFixture } from "../test-fixtures";
import {
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import type { Project } from "../types";
import { useUiStateStore } from "../uiStateStore";
import {
  projectHubSummariesAcrossAtom,
  projectHubTabFocusRequestAtom,
} from "./projectHub/projectHubUtils";
import Sidebar from "./Sidebar";
import { HubFirstSidebar } from "./sidebar/HubFirstSidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("./projectHub/hubDiscovery", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useProjectHubRouteKey", { spy: true });
vi.mock(import("./projectHub/projectHubUtils"), async (original) => ({
  ...(await original()),
  projectHubSummariesAcrossAtom: vi.fn(),
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const local = EnvironmentId.make("local");

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: local,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function summary(
  projectId: string,
  overrides: Partial<ProjectHubSummary> = {},
): readonly [string, ProjectHubSummary] {
  return [
    `${local}:${projectId}`,
    {
      projectId: ProjectId.make(projectId),
      enabled: true,
      goal: "",
      coordinatorThreadId: null,
      unreadOutboxCount: 0,
      urgentUnreadCount: 0,
      unreadUrgentOutbox: [],
      readyTaskCount: 0,
      claimedTaskCount: 0,
      blockedTaskCount: 0,
      ...overrides,
    } as ProjectHubSummary,
  ];
}

function setup(input: {
  projects: readonly Project[];
  summaries: ReadonlyArray<readonly [string, ProjectHubSummary]>;
  activeKey?: string | null;
  coordinators?: readonly EnvironmentThreadShell[];
  hubOrder?: readonly string[];
}): Disposable {
  const stack = new DisposableStack();
  stack.defer(() => useUiStateStore.setState({ hubOrder: [] }));
  useUiStateStore.setState({ hubOrder: [...(input.hubOrder ?? [])] });
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([local]);
  vi.mocked(useProjects).mockReturnValue([...input.projects]);
  vi.mocked(useHubDiscovery).mockReturnValue(
    resolveHubDiscovery(input.projects, new Map(input.summaries), new Map([[local, "ready"]])),
  );
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useQuietThreadShell).mockImplementation(
    (ref) => input.coordinators?.find((thread) => thread.id === ref?.threadId) ?? null,
  );
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        local,
        {
          scratchWorkspaceRoot: null,
          shellThreadFamilies: false,
          environment: { capabilities: { projectHub: true } },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  vi.mocked(projectHubSummariesAcrossAtom).mockReturnValue(Atom.make(new Map(input.summaries)));
  vi.mocked(useProjectHubRouteKey).mockReturnValue(input.activeKey ?? null);
  return stack;
}

const renderSidebar = (registry?: AtomRegistry.AtomRegistry) => {
  const sidebar = (
    <SidebarProvider>
      <HubFirstSidebar>
        {(direct) => (
          <Sidebar direct={direct} routeReveal={{ observedKey: null, pendingKey: null }} />
        )}
      </HubFirstSidebar>
    </SidebarProvider>
  );
  return render(
    registry ? (
      <RegistryContext.Provider value={registry}>{sidebar}</RegistryContext.Provider>
    ) : (
      sidebar
    ),
  );
};

const hubNames = (rows: { elements: () => Element[] }) =>
  rows.elements().map((row) => row.querySelector("span.truncate")?.textContent);

async function dragRow(from: Element, to: Element) {
  const start = from.getBoundingClientRect();
  const end = to.getBoundingClientRect();
  const pointer = (type: string, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: start.x + 10,
      clientY: y,
    });
  await act(() => from.dispatchEvent(pointer("pointerdown", start.y + 4)));
  await act(() =>
    document.dispatchEvent(pointer("pointermove", start.y + 4 + Math.sign(end.y - start.y) * 10)),
  );
  await act(() => document.dispatchEvent(pointer("pointermove", end.y + 4)));
  await act(() => document.dispatchEvent(pointer("pointerup", end.y + 4)));
}

describe("sidebar Hubs section", () => {
  it("lists every enabled Hub by name, whatever is unread, and opens the clicked one", async () => {
    const coordinatorId = ThreadId.make("infra-coordinator");
    const coordinator = {
      ...makeThreadFixture({
        environmentId: local,
        id: coordinatorId,
        projectId: ProjectId.make("infra"),
      }),
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    } as EnvironmentThreadShell;
    using _setup = setup({
      projects: [project("t3code"), project("marketing"), project("infra"), project("no-hub")],
      summaries: [
        summary("t3code"),
        summary("marketing", { unreadOutboxCount: 2, urgentUnreadCount: 1 }),
        summary("infra", { coordinatorThreadId: coordinatorId }),
        summary("no-hub", { enabled: false }),
      ],
      activeKey: `${local}:t3code`,
      coordinators: [coordinator],
    });
    const registry = AtomRegistry.make();
    await using screen = await renderSidebar(registry);

    const rows = screen.getByTestId("sidebar-hub-row");
    expect(rows.elements().map((row) => row.textContent)).toEqual([
      "IAinfra",
      "MGmarketing1",
      "T3t3code",
    ]);
    await expect.element(rows.nth(2)).toHaveAttribute("aria-current", "page");
    await expect.element(rows.nth(1)).not.toHaveAttribute("aria-current");
    expect(screen.container.querySelector('[aria-label^="Open Project Hub for"]')).toBeNull();

    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(rows.nth(1));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/project-hub/$environmentId/$projectId",
      params: { environmentId: local, projectId: "marketing" },
      search: { tab: "inbox" },
    });
    expect(registry.get(projectHubTabFocusRequestAtom)).toBeNull();

    navigate.mockClear();
    await userEvent.click(rows.nth(0));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/project-hub/$environmentId/$projectId",
      params: { environmentId: local, projectId: "infra" },
      search: { tab: "inbox" },
    });
  });

  it("keeps a dragged order across renders and appends new Hubs by name", async () => {
    using _setup = setup({
      projects: [project("alpha"), project("beta"), project("gamma")],
      summaries: [summary("alpha"), summary("beta"), summary("gamma", { unreadOutboxCount: 4 })],
    });
    await using screen = await renderSidebar();
    const rows = screen.getByTestId("sidebar-hub-row");
    expect(hubNames(rows)).toEqual(["alpha", "beta", "gamma"]);

    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await dragRow(rows.nth(2).element(), rows.nth(0).element());
    await vi.waitFor(() => expect(hubNames(rows)).toEqual(["gamma", "alpha", "beta"]));
    expect(navigate).not.toHaveBeenCalled();
    expect(useUiStateStore.getState().hubOrder).toEqual([
      `${local}:gamma`,
      `${local}:alpha`,
      `${local}:beta`,
    ]);

    // Reading a Hub and a new Hub appearing leave the saved rows where the user put them.
    const projects = ["alpha", "beta", "gamma", "aardvark"].map(project);
    const summaries = new Map(projects.map(({ id }) => summary(id)));
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(projectHubSummariesAcrossAtom).mockReturnValue(Atom.make(summaries));
    vi.mocked(useHubDiscovery).mockReturnValue(
      resolveHubDiscovery(projects, summaries, new Map([[local, "ready"]])),
    );
    await screen.rerender(
      <SidebarProvider>
        <HubFirstSidebar>
          {(direct) => (
            <Sidebar direct={direct} routeReveal={{ observedKey: null, pendingKey: null }} />
          )}
        </HubFirstSidebar>
      </SidebarProvider>,
    );
    await vi.waitFor(() => expect(hubNames(rows)).toEqual(["gamma", "alpha", "beta", "aardvark"]));
  });

  it("keeps the classic thread sidebar without a setup block or drawer at zero Hubs", async () => {
    using _setup = setup({ projects: [project("t3code")], summaries: [] });
    await using screen = await renderSidebar();
    await expect.element(screen.getByRole("button", { name: "New thread" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Direct threads" }).query()).toBeNull();
    expect(screen.container.querySelector('[data-testid="sidebar-hub-setup"]')).toBeNull();
  });

  it("renders each sibling Hub's custom project icon in the Hubs section", async () => {
    const repoIdentity = {
      canonicalKey: "github.com/org/pangram",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/org/pangram.git",
      },
      rootPath: "/projects/pangram",
      displayName: "org/pangram",
      name: "pangram",
      owner: "org",
    };
    const nextProject: Project = {
      ...project("pangram-next"),
      title: "Pangram Next",
      workspaceRoot: "/projects/pangram",
      repositoryIdentity: repoIdentity,
      projectIcon: { kind: "emoji", emoji: "🚀" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const verifyProject: Project = {
      ...project("pangram-verify"),
      title: "Pangram Verify",
      workspaceRoot: "/projects/pangram",
      repositoryIdentity: repoIdentity,
      projectIcon: { kind: "monogram", text: "PV", color: "emerald" },
      createdAt: "2026-01-02T00:00:00.000Z",
    };
    using _setup = setup({
      projects: [nextProject, verifyProject],
      summaries: [summary("pangram-next"), summary("pangram-verify")],
    });
    await using screen = await renderSidebar();

    const rows = screen.getByTestId("sidebar-hub-row");
    expect(rows.elements().map((row) => row.textContent)).toEqual([
      "🚀Pangram Next",
      "PVPangram Verify",
    ]);
  });
});
