import type { ProjectHubShell } from "@t3tools/client-runtime/project-hub-shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Option from "effect/Option";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { HubFirstSidebar } from "../sidebar/HubFirstSidebar";
import { SidebarProvider } from "../ui/sidebar";
import { AllHubsPage } from "./AllHubsPage";
import { hubDiscoveryAtom } from "./hubDiscovery";
import { HubLanding, HubLandingGate, HubLandingSession } from "./HubLanding";

vi.mock("../sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const ref = { environmentId: EnvironmentId.make("host"), projectId: ProjectId.make("repo") };
const one = { kind: "one", ref } as const;
const many = { kind: "many", refs: [ref, { ...ref, projectId: ProjectId.make("other") }] } as const;

function landing(shell: ProjectHubShell, onRetry = () => {}) {
  return (
    <StrictMode>
      <HubLandingSession>
        <HubLandingGate shell={shell} onRetry={onRetry}>
          <div data-testid="new-draft" />
        </HubLandingGate>
      </HubLandingSession>
    </StrictMode>
  );
}

it.each([one, many])(
  "waits without creating a draft and replaces the initial index once for $kind",
  async (shell) => {
    await using screen = await render(landing({ kind: "resolving" }));
    expect(screen.getByTestId("new-draft").query()).toBeNull();
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await screen.rerender(landing(shell));
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      shell.kind === "one"
        ? {
            to: "/project-hub/$environmentId/$projectId",
            params: ref,
            search: { tab: "inbox" },
            replace: true,
          }
        : { to: "/all-hubs", replace: true },
    );
    await screen.rerender(landing(many));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("new-draft").query()).toBeNull();
  },
);

it("commits to the classic draft after a known empty result even if a Hub appears", async () => {
  await using screen = await render(landing({ kind: "none" }));
  const draft = screen.getByTestId("new-draft").element();
  await screen.rerender(landing(one));
  expect(screen.getByTestId("new-draft").element()).toBe(draft);
  expect(screen.router!.state.location.pathname).toBe("/");
});

it("offers retry and only starts a draft on explicit Threads after discovery fails", async () => {
  const retry = vi.fn();
  await using screen = await render(landing({ kind: "unavailable" }, retry));
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.getByTestId("new-draft").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Threads" }));
  await expect.element(screen.getByTestId("new-draft")).toBeInTheDocument();
});

it("does not replace a pending navigation while the committed route is still the index", async () => {
  await using screen = await render(landing({ kind: "resolving" }));
  const router = screen.router!;
  const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
  router.latestLocation = router.buildLocation({ to: "/all-hubs" });
  expect(router.state.location.pathname).toBe("/");
  await screen.rerender(landing(one));
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.getByTestId("new-draft").query()).toBeNull();
});

it("leaves a deep link and subsequent Back to the index alone when discovery finishes late", async () => {
  using _discovery = seed(hubDiscoveryAtom, { shell: one, hubs: [], hubFirst: true, failed: [] });
  await using screen = await render(landing({ kind: "resolving" }));
  const router = screen.router!;
  await act(() =>
    router.navigate({
      to: "/project-hub/$environmentId/$projectId",
      params: { environmentId: "host", projectId: "other" },
    }),
  );
  await screen.rerender(landing(one));
  expect(router.state.location.pathname).toBe("/project-hub/host/other");
  await act(() => router.history.back());
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
  await expect.element(screen.getByRole("heading", { name: "All Hubs" })).toBeInTheDocument();
});

function seed<A>(atom: Atom.Atom<A>, value: unknown) {
  return vi.spyOn(atom, "read").mockReturnValue(value as A);
}

function setupDiscovery({ capable = true, offline = false } = {}) {
  const stack = new DisposableStack();
  const { environmentId, projectId } = ref;
  const summaries = Atom.make<
    Atom.Type<ReturnType<typeof serverEnvironment.projectHubSummariesLive>>
  >(AsyncResult.initial());
  stack.use(vi.spyOn(serverEnvironment, "projectHubSummariesLive").mockReturnValue(summaries));
  const registry = AtomRegistry.make();
  stack.use(
    seed(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [environmentId, { enabled: true, target: { _tag: "PrimaryConnectionTarget" } }],
      ]),
    }),
  );
  stack.use(
    seed(
      environmentCatalog.stateAtom(environmentId),
      AsyncResult.success({ phase: offline ? "offline" : "connected" }),
    ),
  );
  const presentation = stack.use(
    seed(environmentPresentations.presentationAtom(environmentId), {
      connection: { phase: offline ? "disconnected" : "connected" },
      serverConfig: { environment: { capabilities: { projectHub: capable } } },
    }),
  );
  stack.use(
    seed(environmentShell.stateValueAtom(environmentId), {
      status: "live",
      snapshot: Option.some({}),
    }),
  );
  stack.use(
    seed(environmentProjects.projectsAtom, [
      { environmentId, id: projectId, title: "Repo", workspaceRoot: "/repo", scripts: [] },
      { environmentId, id: "old", archivedAt: "2026-11-01" },
    ]),
  );
  return { registry, summaries, presentation, [Symbol.dispose]: () => stack.dispose() };
}

it.each([
  { capable: false, expected: "none" },
  { capable: true, expected: "unavailable" },
])("honors cached Hub capability $capable while offline", ({ capable, expected }) => {
  using setup = setupDiscovery({ capable, offline: true });
  expect(setup.registry.get(hubDiscoveryAtom).shell.kind).toBe(expected);
});

it("keeps the Hub drawer, All Hubs list and jump rows mounted from discovery through reconnect", async () => {
  window.localStorage.setItem("t3code:project-hub:hub-first:v1", "1");
  try {
    using setup = setupDiscovery();
    const { registry, summaries, presentation } = setup;
    const ids = environmentSummaries.connectedEnvironmentIdsAtom;
    using connectedIds = seed(ids, [ref.environmentId]);
    const classic = vi.fn(() => null);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <HubFirstSidebar>{(direct) => (direct ? null : classic())}</HubFirstSidebar>
          <AllHubsPage />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );
    const drawer = screen.getByRole("button", { name: "Direct threads" }).element();
    const live = AsyncResult.success({
      summaries: [{ projectId: ref.projectId, enabled: true } as ProjectHubSummary],
    });
    await act(() => registry.set(summaries, live));
    const row = screen.getByTestId("sidebar-hub-row").element();
    await expect.element(screen.getByRole("heading", { name: "All Hubs" })).toBeInTheDocument();
    const host = environmentPresentations.presentationAtom(ref.environmentId);
    const connected = registry.get(host)!;
    presentation.mockReturnValue({
      ...connected,
      connection: { ...connected.connection, phase: "reconnecting" },
    });
    connectedIds.mockReturnValue([]);
    await act(() => {
      registry.refresh(ids);
      registry.refresh(host);
    });
    expect(registry.get(hubDiscoveryAtom).shell.kind).toBe("resolving");
    expect(screen.getByTestId("sidebar-hub-row").element()).toBe(row);
    await expect.element(screen.getByRole("heading", { name: "All Hubs" })).toBeInTheDocument();
    expect(screen.getByText("Loading…").query()).toBeNull();
    presentation.mockReturnValue(connected);
    connectedIds.mockReturnValue([ref.environmentId]);
    await act(() => {
      registry.refresh(host);
      registry.refresh(ids);
    });
    expect(screen.getByRole("button", { name: "Direct threads" }).element()).toBe(drawer);
    expect(classic).not.toHaveBeenCalled();
    await act(() => registry.set(summaries, AsyncResult.success({ summaries: [] })));
    expect(classic).toHaveBeenCalled();
    expect(window.localStorage.getItem("t3code:project-hub:hub-first:v1")).toBe("0");
  } finally {
    window.localStorage.removeItem("t3code:project-hub:hub-first:v1");
  }
});

it("starts classic on cold start when no Hub has been saved yet", async () => {
  window.localStorage.removeItem("t3code:project-hub:hub-first:v1");
  using setup = setupDiscovery();
  const { registry } = setup;
  using _connectedIds = seed(environmentSummaries.connectedEnvironmentIdsAtom, []);
  const classic = vi.fn(() => <div data-testid="classic-sidebar" />);
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <HubFirstSidebar>{(direct) => (direct ? null : classic())}</HubFirstSidebar>
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByTestId("classic-sidebar")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Direct threads" }).query()).toBeNull();
});

it("stays in classic mode when a ready 0-Hub host has an offline second fork host with no known Hubs", () => {
  const stack = new DisposableStack();
  const localId = EnvironmentId.make("local");
  const remoteId = EnvironmentId.make("remote");
  const localSummaries = Atom.make<
    Atom.Type<ReturnType<typeof serverEnvironment.projectHubSummariesLive>>
  >(AsyncResult.success({ summaries: [] }));
  stack.use(vi.spyOn(serverEnvironment, "projectHubSummariesLive").mockReturnValue(localSummaries));
  const registry = AtomRegistry.make();
  stack.use(
    seed(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [localId, { enabled: true, target: { _tag: "PrimaryConnectionTarget" } }],
        [remoteId, { enabled: true, target: { _tag: "SavedConnectionTarget" } }],
      ]),
    }),
  );
  stack.use(
    seed(environmentCatalog.stateAtom(localId), AsyncResult.success({ phase: "connected" })),
  );
  stack.use(
    seed(environmentCatalog.stateAtom(remoteId), AsyncResult.success({ phase: "offline" })),
  );
  stack.use(
    seed(environmentPresentations.presentationAtom(localId), {
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { projectHub: true } } },
    }),
  );
  stack.use(
    seed(environmentPresentations.presentationAtom(remoteId), {
      connection: { phase: "disconnected" },
      serverConfig: { environment: { capabilities: { projectHub: true } } },
    }),
  );
  stack.use(
    seed(environmentShell.stateValueAtom(localId), {
      status: "live",
      snapshot: Option.some({}),
    }),
  );
  stack.use(seed(environmentProjects.projectsAtom, []));
  try {
    expect(registry.get(hubDiscoveryAtom).shell.kind).toBe("none");
  } finally {
    stack.dispose();
  }
});

it("waits for the first live summaries before choosing a project, even with a ready local catalog", async () => {
  using setup = setupDiscovery();
  const { registry, summaries } = setup;
  const { projectId } = ref;
  const Draft = vi.fn(() => null);
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <HubLanding>
        <Draft />
      </HubLanding>
    </RegistryContext.Provider>,
  );
  const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  expect(Draft).not.toHaveBeenCalled();
  await act(() =>
    registry.set(
      summaries,
      AsyncResult.success({
        summaries: [
          { projectId, enabled: true } as ProjectHubSummary,
          { projectId: ProjectId.make("old"), enabled: true } as ProjectHubSummary,
        ],
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ params: ref, replace: true })),
  );
  expect(Draft).not.toHaveBeenCalled();
});
