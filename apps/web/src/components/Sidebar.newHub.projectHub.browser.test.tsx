import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { resolveHubDiscovery, useHubDiscovery } from "./projectHub/hubDiscovery";
import { act, render } from "../../test/render";
import "../index.css";
import { planAdvanceToNextThread } from "../advanceToNextThread";
import { settleAndAdvance } from "../settleAndAdvance";
import { useThreadActions } from "../hooks/useThreadActions";
import { makeThreadFixture } from "../test-fixtures";
import { AppSidebarLayout } from "./AppSidebarLayout";
import { AllHubsPage } from "./projectHub/AllHubsPage";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjectHubRouteKey } from "../hooks/useProjectHubRouteKey";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import {
  readThreadShell,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import type { Project } from "../types";
import { useUiStateStore } from "../uiStateStore";
import {
  closeNewProjectHubDialog,
  NewProjectHubDialogHost,
} from "./projectHub/NewProjectHubDialog";
import {
  projectHubEnablePermittedEnvironmentsAtom,
  projectHubSummariesAcrossAtom,
} from "./projectHub/projectHubUtils";
import Sidebar from "./Sidebar";
import { HubFirstSidebar } from "./sidebar/HubFirstSidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("./projectHub/hubDiscovery", { spy: true });
vi.mock("../hooks/useThreadActions", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useProjectHubRouteKey", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock(import("./projectHub/projectHubUtils"), async (original) => ({
  ...(await original()),
  projectHubSummariesAcrossAtom: vi.fn(),
  projectHubEnablePermittedEnvironmentsAtom: vi.fn(),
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

function setup(input: {
  projects?: readonly Project[];
  summaries?: ReadonlyArray<readonly [string, ProjectHubSummary]>;
  canEnableHub?: boolean;
}): Disposable {
  const stack = new DisposableStack();
  localStorage.removeItem(directKey);
  stack.defer(() => localStorage.removeItem(directKey));
  stack.defer(() => {
    closeNewProjectHubDialog();
    useUiStateStore.setState({ hubOrder: [] });
  });
  closeNewProjectHubDialog();
  useUiStateStore.setState({ hubOrder: [] });
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

  const config = {
    scratchWorkspaceRoot: null,
    shellThreadFamilies: false,
    environment: { platform: { os: "linux" }, capabilities: { projectHub: true } },
    settings: {},
  } as unknown as EnvironmentServerConfig;

  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([local]);
  vi.mocked(useEnvironments).mockReturnValue({
    environments: [
      {
        environmentId: local,
        label: "Local",
        displayUrl: null,
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: config,
      },
    ],
  } as unknown as ReturnType<typeof useEnvironments>);
  vi.mocked(useProjects).mockReturnValue([...(input.projects ?? [])]);
  vi.mocked(useHubDiscovery).mockReturnValue(
    resolveHubDiscovery(
      input.projects ?? [],
      new Map(input.summaries),
      new Map([[local, "ready"]]),
    ),
  );
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useQuietThreadShell).mockReturnValue(null);
  vi.mocked(useServerConfigs).mockReturnValue(new Map([[local, config]]));
  vi.mocked(projectHubSummariesAcrossAtom).mockReturnValue(
    Atom.make(new Map(input.summaries ?? [])),
  );
  vi.mocked(projectHubEnablePermittedEnvironmentsAtom).mockReturnValue(
    Atom.make<ReadonlySet<EnvironmentId>>(
      input.canEnableHub === false ? new Set<EnvironmentId>() : new Set<EnvironmentId>([local]),
    ),
  );
  vi.mocked(useProjectHubRouteKey).mockReturnValue(null);
  return stack;
}

describe("Sidebar inline New Project Hub trigger", () => {
  it("opens NewProjectHubDialog from the Hub-first sidebar", async () => {
    using _setup = setup({
      projects: [project("alpha")],
      summaries: [[`${local}:alpha`, { enabled: true } as ProjectHubSummary]],
      canEnableHub: true,
    });
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <HubFirstSidebar>
            {(direct) => (
              <Sidebar direct={direct} routeReveal={{ observedKey: null, pendingKey: null }} />
            )}
          </HubFirstSidebar>
          <NewProjectHubDialogHost />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    const plusButton = screen.getByTestId("sidebar-new-hub-button");
    await expect.element(plusButton).toBeVisible();
    await expect.element(plusButton).toHaveAttribute("aria-label", "New Project Hub");

    await userEvent.click(plusButton);
    await expect.element(page.getByTestId("new-project-hub-dialog")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "New Project Hub" })).toBeVisible();
  });

  it("hides the + button and empty Hubs section when Hub enable permission is denied", async () => {
    using _setup = setup({ projects: [project("alpha")], summaries: [], canEnableHub: false });
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <HubFirstSidebar>
            {(direct) => (
              <Sidebar direct={direct} routeReveal={{ observedKey: null, pendingKey: null }} />
            )}
          </HubFirstSidebar>
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector('[data-testid="sidebar-new-hub-button"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="sidebar-hubs-toggle"]')).toBeNull();
  });
});

const directKey = "t3code:project-hub:direct-open:v1";

function renderShell() {
  return render(
    <SidebarProvider>
      <HubFirstSidebar>
        {(direct) => (
          <Sidebar direct={direct} routeReveal={{ observedKey: null, pendingKey: null }} />
        )}
      </HubFirstSidebar>
    </SidebarProvider>,
  );
}

it("shows total unread counts for both ordinary and urgent Hub messages", async () => {
  await page.viewport(1140, 740);
  using _setup = setup({
    projects: [project("alpha"), project("beta")],
    summaries: [
      [
        "local:alpha",
        { enabled: true, unreadOutboxCount: 3, urgentUnreadCount: 0 } as ProjectHubSummary,
      ],
      [
        "local:beta",
        { enabled: true, unreadOutboxCount: 5, urgentUnreadCount: 1 } as ProjectHubSummary,
      ],
    ],
  });
  await using screen = await renderShell();
  const unread = screen.getByTestId("sidebar-hub-row").getByText("3");
  await expect.element(unread).toBeVisible();
  await expect.element(unread).toHaveClass("text-warning-foreground");
  expect(unread.element().parentElement?.getAttribute("aria-label")).toBe("Unread");
  const urgent = screen.getByTestId("sidebar-hub-row").getByText("5");
  await expect.element(urgent).toHaveClass("bg-destructive");
  expect(urgent.element().parentElement?.getAttribute("aria-label")).toBe("Urgent unread");
});

it("recovers a corrupt drawer preference, persists toggles and restores focus on Escape", async () => {
  using _setup = setup({
    projects: [project("alpha")],
    summaries: [["local:alpha", { enabled: true } as ProjectHubSummary]],
  });
  localStorage.setItem(directKey, JSON.stringify("bogus"));
  {
    await using screen = await renderShell();
    const toggle = screen.getByRole("button", { name: "Direct threads" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("combobox", { name: "Search threads" }).query()).toBeNull();
    await userEvent.click(toggle);
    await expect.element(screen.getByRole("button", { name: "All threads" })).toBeVisible();
  }
  await using screen = await renderShell();
  const toggle = screen.getByRole("button", { name: "Direct threads" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(screen.getByRole("combobox", { name: "Search threads" }));
  await userEvent.keyboard("{Escape}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(toggle).toHaveFocus();
  expect(localStorage.getItem(directKey)).toBe(JSON.stringify("closed"));
});

it("jumps by saved Hub order with the drawer open, ignoring stale, archived and duplicate rows", async () => {
  using _setup = setup({
    projects: [
      project("alpha"),
      { ...project("beta"), title: "alpha" },
      project("beta"),
      { ...project("archived"), archivedAt: "2026-01-01T00:00:00.000Z" },
    ],
    summaries: ["alpha", "beta", "archived"].map(
      (id) => [`local:${id}`, { enabled: true } as ProjectHubSummary] as const,
    ),
  });
  const matchMedia = window.matchMedia.bind(window);
  using _standalone = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) =>
      matchMedia(query === "(display-mode: standalone)" ? "all" : query),
    );
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  localStorage.setItem(directKey, JSON.stringify("open"));
  useUiStateStore.setState({ hubOrder: ["local:missing", "local:archived", "local:beta"] });
  await using screen = await renderShell();
  expect(screen.getByTestId("sidebar-hub-row").elements()).toHaveLength(2);
  const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  await userEvent.keyboard("{Control>}2{/Control}");
  expect(navigate).toHaveBeenCalledExactlyOnceWith({
    to: "/project-hub/$environmentId/$projectId",
    params: { environmentId: local, projectId: "beta" },
    search: { tab: "inbox" },
  });
  await userEvent.keyboard("{Control>}1{/Control}");
  expect(navigate).toHaveBeenLastCalledWith({ to: "/all-hubs" });
  await userEvent.keyboard("{Control>}9{/Control}");
  expect(navigate).toHaveBeenCalledTimes(2);
});

it("keeps the directory and loose project threads independently reachable in the app shell", async () => {
  await page.viewport(1140, 740);
  const projects = ["Atlas", "Studio", "Workspace"].map(project);
  using _setup = setup({
    projects,
    summaries: ["Atlas", "Studio"].map(
      (name) =>
        [
          `local:${name}`,
          { enabled: true, urgentUnreadCount: name === "Studio" ? 2 : 0 } as ProjectHubSummary,
        ] as const,
    ),
  });
  vi.mocked(useQuietThreadShells).mockReturnValue(
    projects.map(({ id }) =>
      makeThreadFixture({
        environmentId: local,
        projectId: id,
        id: ThreadId.make("thread-" + id),
        title: `Work in ${id}`,
      }),
    ),
  );
  await using screen = await render(
    <AppSidebarLayout>
      <AllHubsPage />
    </AppSidebarLayout>,
    { router: "/all-hubs" },
  );
  await expect
    .element(screen.getByRole("link", { name: /Atlas/ }))
    .toHaveAttribute("href", "/project-hub/local/Atlas?tab=inbox");
  await userEvent.click(screen.getByRole("button", { name: "Direct threads" }));
  await expect.element(screen.getByText("Work in Workspace")).toBeVisible();
  expect(screen.getByText("Work in Atlas").query()).toBeNull();
  expect(screen.getByText("Work in Studio").query()).toBeNull();
});

it("reveals a direct deep link without changing the saved drawer choice", async () => {
  const thread = makeThreadFixture({ environmentId: local, projectId: ProjectId.make("loose") });
  using _setup = setup({
    projects: [project("alpha"), project("loose")],
    summaries: [["local:alpha", { enabled: true } as ProjectHubSummary]],
  });
  vi.mocked(useQuietThreadShell).mockReturnValue(thread);
  vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: { environmentId: local, threadId: thread.id },
  });
  await using screen = await renderShell();
  const toggle = screen.getByRole("button", { name: "Direct threads" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  expect(localStorage.getItem(directKey)).toBeNull();
  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
});

it("keeps a filtered Hub worker in place on settle and yields send-and-next to the composer", async () => {
  const thread = makeThreadFixture({ environmentId: local, projectId: ProjectId.make("alpha") });
  const ref = { environmentId: local, threadId: thread.id };
  using _setup = setup({
    projects: [project("alpha")],
    summaries: [["local:alpha", { enabled: true } as ProjectHubSummary]],
  });
  localStorage.setItem(directKey, JSON.stringify("open"));
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: ref });
  vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
  vi.mocked(readThreadShell).mockReturnValue({ ...thread, settledOverride: "settled" });
  const settleThread = vi.fn(async () => AsyncResult.success(undefined));
  vi.mocked(useThreadActions).mockReturnValue({ settleThread } as unknown as ReturnType<
    typeof useThreadActions
  >);
  await using screen = await renderShell();
  const router = screen.router!;
  Object.assign(router.state.matches.at(-1)!.params, ref);
  const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
  expect(planAdvanceToNextThread(ref)).toBeNull();
  await act(() => settleAndAdvance(ref));
  expect(settleThread).toHaveBeenCalledWith(ref);
  expect(navigate).not.toHaveBeenCalled();
});

it.each(["resolving", "unavailable"] as const)(
  "keeps setup hidden on /all-hubs while %s",
  async (kind) => {
    using _setup = setup({ canEnableHub: true });
    vi.mocked(useHubDiscovery).mockReturnValue({
      shell: { kind },
      hubs: [],
      hubFirst: true,
      failed: [],
    });
    await using screen = await render(<AllHubsPage />, { router: "/all-hubs" });
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(kind === "resolving" ? "Loading…" : "Could not load Hubs");
    expect(screen.getByText("Set up a Hub").query()).toBeNull();
    if (kind === "unavailable")
      await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Threads" }));
    expect(screen.router!.state.location).toMatchObject({
      pathname: "/",
      state: { showThreads: true },
    });
  },
);

it("shows only attention and failure dots on Coordinator rows without urgent messages", async () => {
  const id = ThreadId.make("coordinator");
  using _setup = setup({
    projects: [project("alpha")],
    summaries: [
      [
        "local:alpha",
        { enabled: true, coordinatorThreadId: id, urgentUnreadCount: 0 } as ProjectHubSummary,
      ],
    ],
  });
  const base = makeThreadFixture({ id, projectId: ProjectId.make("alpha"), environmentId: local });
  const runtime = {
    activeRunId: null,
    providerInstanceId: base.providerInstanceId,
    providerName: "codex",
    lastError: null,
    updatedAt: base.updatedAt,
  };
  const unread = {
    ...base,
    runtime: null,
    lastVisitedAt: "2026-01-01T00:00:00Z",
    latestRun: {
      runId: RunId.make("run"),
      status: "completed" as const,
      requestedAt: base.createdAt,
      startedAt: base.createdAt,
      completedAt: "2026-02-01T00:00:00Z",
      assistantMessageId: null,
    },
  };
  for (const [thread, label] of [
    [{ ...base, hasPendingApprovals: true }, ", needs you"],
    [{ ...base, runtime: { ...runtime, status: "failed" } }, ", failed"],
    [{ ...base, runtime: { ...runtime, status: "running" } }, null],
    [unread, null],
  ] as const) {
    vi.mocked(useQuietThreadShell).mockImplementation((ref) =>
      ref?.threadId === id ? thread : null,
    );
    await using screen = await renderShell();
    const dot = screen.getByTestId("sidebar-hub-row").element().querySelector(".sr-only");
    expect(dot?.textContent ?? null).toBe(label);
  }
});
