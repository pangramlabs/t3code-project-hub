import type { ProjectHubShell } from "@t3tools/client-runtime/project-hub-shell";
import { EnvironmentId, ProjectId, type ProjectHubSummary } from "@t3tools/contracts";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { Option } from "effect";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { HubLanding, HubLandingGate, HubLandingSession } from "./HubLanding";

vi.mock("./AllHubsPage", () => ({ AllHubsPage: () => <div data-testid="directory" /> }));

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
  await expect.element(screen.getByTestId("directory")).toBeInTheDocument();
});

it("waits for the first live summaries before choosing a project, even with a ready local catalog", async () => {
  const { environmentId, projectId } = ref;
  const summaries = Atom.make<
    Atom.Type<ReturnType<typeof serverEnvironment.projectHubSummariesLive>>
  >(AsyncResult.initial());
  using _live = vi.spyOn(serverEnvironment, "projectHubSummariesLive").mockReturnValue(summaries);
  const registry = AtomRegistry.make();
  function seed<A>(atom: Atom.Atom<A>, value: unknown) {
    return vi.spyOn(atom, "read").mockReturnValue(value as A);
  }
  using _catalog = seed(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map([
      [environmentId, { enabled: true, target: { _tag: "PrimaryConnectionTarget" } }],
    ]),
  });
  using _connection = seed(
    environmentCatalog.stateAtom(environmentId),
    AsyncResult.success({ phase: "connected" }),
  );
  using _config = seed(environmentPresentations.presentationAtom(environmentId), {
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { projectHub: true } } },
  });
  using _shell = seed(environmentShell.stateValueAtom(environmentId), {
    status: "live",
    snapshot: Option.some({}),
  });
  using _projects = seed(environmentProjects.projectsAtom, [
    { environmentId, id: projectId },
    { environmentId, id: "old", archivedAt: "2026-11-01" },
  ]);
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
