import { RegistryContext } from "@effect/atom-react";
import { createProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import {
  createProjectHubPrStacks,
  type ProjectHubPrStacksBindings,
} from "@t3tools/client-runtime/project-hub-pr-stacks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubPrStack, ProjectHubPrStacksResponse } from "@t3tools/contracts/projectHub";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { serverEnvironment } from "../../state/server";
import { AllHubsPage } from "./AllHubsPage";
import { hubDiscoveryAtom } from "./hubDiscovery";

const lab = EnvironmentId.make("lab");
const projectId = ProjectId.make("atlas");
const asOf = "2026-12-13T12:00:00.000Z";

function makeStack(
  rootNumber: number,
  size: number,
  overrides: Partial<ProjectHubPrStack> = {},
): ProjectHubPrStack {
  const prs = Array.from({ length: size }, (_, idx) => {
    const offset = size - 1 - idx;
    const number = rootNumber + offset;
    return {
      provider: SourceControlProviderKind.make("github"),
      host: "github.com",
      repository: "pangramlabs/t3code-project-hub",
      number,
      title:
        offset === size - 1 ? `feat(voice): tip PR #${number}` : `chore(voice): layer #${number}`,
      url: `https://github.com/pangramlabs/t3code-project-hub/pull/${number}`,
      graphiteUrl: `https://app.graphite.dev/github/pr/pangramlabs/t3code-project-hub/${number}`,
      authorLogin: "bglick13",
      headBranch: `feat/voice-${number}`,
      baseBranch: offset === 0 ? "main" : `feat/voice-${number - 1}`,
      isDraft: false,
      mergeability: "mergeable" as const,
      rebaseRequired: false,
      reviewDecision: (offset === size - 1 ? "review-required" : "approved") as
        | "review-required"
        | "approved",
      checksState: "passing" as const,
      viewerReviewRequested: false,
      labels: [],
      updatedAt: asOf,
      depth: offset,
      parentNumber: offset === 0 ? null : number - 1,
      isForkBranch: false,
      primaryProjectId: projectId,
      hubProjectIds: [projectId],
    };
  });
  return {
    stackKey: `github.com/pangramlabs/t3code-project-hub#root:${rootNumber}`,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "pangramlabs/t3code-project-hub",
    repoShort: "t3code-project-hub",
    trunkBranch: "main",
    primaryProjectId: projectId,
    primaryProjectTitle: "Atlas",
    hubProjectIds: [projectId],
    size,
    isBranching: false,
    containsMine: true,
    ciStatus: "passing",
    ciFailingCount: 0,
    ciPassingCount: size,
    reviewState: "review_required",
    needsRestack: false,
    updatedAt: asOf,
    prs,
    ...overrides,
  };
}

const fivePrStack = makeStack(410, 5);
const standalonePr = makeStack(500, 1, {
  prs: [
    {
      ...makeStack(500, 1).prs[0]!,
      title: "fix(ci): standalone release fix",
      reviewDecision: "approved",
    },
  ],
  reviewState: "approved",
});

const mineResponse: ProjectHubPrStacksResponse = {
  scope: "mine",
  asOf,
  classificationState: "ready",
  classifierKind: "model",
  classifierModel: "claude-haiku-4-5",
  canRecategorize: true,
  stacks: [fivePrStack, standalonePr],
  groups: [
    {
      id: "voice",
      label: "Voice Mode",
      summary: "Duplex audio engine",
      stackKeys: [fivePrStack.stackKey],
    },
    {
      id: "infra",
      label: "Infra & CI",
      summary: null,
      stackKeys: [standalonePr.stackKey],
    },
  ],
  errors: [],
};

function setup(options: {
  readonly supportsPrStacks: boolean;
  readonly supportsPrStacksConfig?: boolean;
}) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  function seed<A>(atom: Atom.Atom<A>, value: unknown) {
    stack.use(vi.spyOn(atom, "read").mockReturnValue(value as A));
  }

  seed(hubDiscoveryAtom, {
    shell: { kind: "one", refs: [{ environmentId: lab, projectId }] },
    failed: [],
    hubFirst: true,
    hubs: [
      {
        project: {
          environmentId: lab,
          id: projectId,
          title: "Atlas",
          workspaceRoot: "/atlas",
          scripts: [],
        },
        summary: { enabled: true, projectId },
      },
    ],
  });
  seed(environmentSummaries.identitiesAtom, [{ environmentId: lab, label: "lab" }]);
  seed(
    environmentPresentations.serverConfigsAtom,
    new Map([
      [
        lab,
        {
          environment: {
            capabilities: {
              projectHub: true,
              projectHubHomeV1: true,
              ...(options.supportsPrStacks ? { projectHubPrStacksV1: true } : {}),
              ...(options.supportsPrStacksConfig ? { projectHubPrStacksConfigV1: true } : {}),
            },
          },
        },
      ],
    ]),
  );

  const home = createProjectHubHome({
    read: vi.fn().mockResolvedValue(
      AsyncResult.success({
        asOf,
        hubs: [{ projectId, needs: [], motion: [], nextQ: null, nextT: null }],
      }),
    ),
    answer: vi.fn(),
    watchAccess(_id, update) {
      update({ kind: "granted", epoch: "lab", online: true, operate: true });
      return () => {};
    },
    watchSummaries: () => () => {},
  });
  seed(serverEnvironment.projectHubHome, home);

  const readPrStacks = vi
    .fn<ProjectHubPrStacksBindings["read"]>()
    .mockResolvedValue(AsyncResult.success(mineResponse));
  const recategorizePrStacks = vi
    .fn<ProjectHubPrStacksBindings["recategorize"]>()
    .mockResolvedValue(
      AsyncResult.success({
        ...mineResponse,
        groups: [
          {
            id: "refreshed",
            label: "Refreshed Workstreams",
            summary: null,
            stackKeys: [fivePrStack.stackKey, standalonePr.stackKey],
          },
        ],
      }),
    );

  const prStacks = createProjectHubPrStacks({
    watchAccess(_id, update) {
      update(
        options.supportsPrStacks
          ? { kind: "granted", epoch: "lab", online: true, operate: true }
          : { kind: "revoked" },
      );
      return () => {};
    },
    read: readPrStacks,
    recategorize: recategorizePrStacks,
  });
  seed(serverEnvironment.projectHubPrStacks, prStacks);

  const linkedThreadsAtom = Atom.make(
    AsyncResult.success({
      threads: [
        {
          id: ThreadId.make("thread-voice-1"),
          projectId,
          title: "Voice duplex thread",
          archivedAt: null,
        },
      ],
    }),
  );
  const linkedThreadsSpy = stack.use(
    vi.spyOn(pullRequestEnvironment, "linkedThreads").mockReturnValue(linkedThreadsAtom as never),
  );

  const ui = (
    <RegistryContext.Provider value={registry}>
      <AllHubsPage />
    </RegistryContext.Provider>
  );
  return {
    ui,
    prStacks,
    readPrStacks,
    recategorizePrStacks,
    linkedThreadsSpy,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it("omits the PR Stacks section cleanly when no connected host supports projectHubPrStacksV1", async () => {
  using app = setup({ supportsPrStacks: false });
  await using screen = await render(app.ui, { router: "/all-hubs" });
  await expect.element(screen.getByRole("heading", { name: "Needs you" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "PR Stacks" }).query()).toBeNull();
  expect(app.readPrStacks).not.toHaveBeenCalled();
});

it("renders capped stacked-card decks, filters Stacks only, recategorizes, and opens/closes the inspector sheet", async () => {
  using app = setup({ supportsPrStacks: true });
  await using screen = await render(app.ui, { router: "/all-hubs" });

  await expect.element(screen.getByRole("heading", { name: "PR Stacks" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Voice Mode" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Infra & CI" })).toBeVisible();

  // 5-PR stack caps peeking layers at 3; standalone PR has 0 peeking layers.
  const fiveCard = screen.getByTestId(`pr-stack-card-${fivePrStack.stackKey}`);
  const standaloneCard = screen.getByTestId(`pr-stack-card-${standalonePr.stackKey}`);
  await expect.element(fiveCard).toHaveAttribute("data-layers", "3");
  await expect.element(standaloneCard).toHaveAttribute("data-layers", "0");

  // Healthy front deck cards omit normal-state CI/review telemetry pills ("Passing", "5/5", "Approved").
  expect(screen.getByText("Passing", { exact: true }).query()).toBeNull();
  expect(screen.getByText("5/5", { exact: true }).query()).toBeNull();
  expect(screen.getByText("Approved", { exact: true }).query()).toBeNull();

  // Tab hide -> return preserves loaded stacks with zero skeleton flash and no redundant refetch.
  const readsBeforeHide = app.readPrStacks.mock.calls.length;
  const hiddenSpy = vi.spyOn(document, "hidden", "get");
  try {
    hiddenSpy.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(screen.getByTestId("pr-stacks-cold-placeholder").query()).toBeNull();
    await expect.element(fiveCard).toBeVisible();

    hiddenSpy.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(screen.getByTestId("pr-stacks-cold-placeholder").query()).toBeNull();
    await expect.element(fiveCard).toBeVisible();
    expect(app.readPrStacks).toHaveBeenCalledTimes(readsBeforeHide);
  } finally {
    hiddenSpy.mockRestore();
  }

  // Lazy linkedThreads is NOT queried until the inspector opens.
  expect(app.linkedThreadsSpy).not.toHaveBeenCalled();

  // Stacks only hides standalone 1-PR decks.
  await userEvent.click(screen.getByRole("button", { name: "Stacks only" }));
  expect(standaloneCard.query()).toBeNull();
  await expect.element(fiveCard).toBeVisible();

  // Clicking the stack deck opens the top-to-bottom inspector with Graphite/GitHub/Hub/Thread links.
  await userEvent.click(fiveCard);
  await expect.element(screen.getByText("5-PR Stack · #410 → #414")).toBeVisible();
  await expect.element(screen.getByText("Tip", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Base · merges first")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open tip in Graphite" }))
    .toHaveAttribute(
      "href",
      "https://app.graphite.dev/github/pr/pangramlabs/t3code-project-hub/414",
    );
  await expect.element(screen.getByRole("link", { name: "Open Hub" })).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Voice duplex thread" }).first())
    .toBeVisible();
  expect(app.linkedThreadsSpy).toHaveBeenCalled();

  // Esc closes the inspector cleanly.
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.getByText("5-PR Stack · #410 → #414").query()).toBeNull());

  // Recategorize triggers RPC and updates groups.
  await userEvent.click(screen.getByRole("button", { name: "Recategorize" }));
  await expect
    .element(screen.getByRole("heading", { name: "Refreshed Workstreams" }))
    .toBeVisible();
  expect(app.recategorizePrStacks).toHaveBeenCalledTimes(1);
});

it("hydrates cached stacks without skeleton flash on remount and shows a quiet Updating caption during background refresh", async () => {
  using app = setup({ supportsPrStacks: true });

  // Initial load populates the keep-alive client cache.
  await using firstScreen = await render(app.ui, { router: "/all-hubs" });
  await expect.element(firstScreen.getByRole("heading", { name: "Voice Mode" })).toBeVisible();
  const readsAfterInitial = app.readPrStacks.mock.calls.length;

  // Navigate away from All Hubs (unmount triggers prStacks.show([])).
  await firstScreen.unmount();

  // Navigate back while fresh: renders cached cards immediately with zero skeleton flash while
  // revalidating in the background so PR changes during unmount are not hidden.
  await using secondScreen = await render(app.ui, { router: "/all-hubs" });
  expect(secondScreen.getByTestId("pr-stacks-cold-placeholder").query()).toBeNull();
  await expect.element(secondScreen.getByRole("heading", { name: "Voice Mode" })).toBeVisible();
  await vi.waitFor(() => expect(app.readPrStacks).toHaveBeenCalledTimes(readsAfterInitial + 1));

  // Trigger a manual refresh that stays pending: cards remain visible & interactive while "Updating…" shows.
  let resolveRefresh:
    | ((value: ReturnType<typeof AsyncResult.success<ProjectHubPrStacksResponse>>) => void)
    | undefined;
  app.readPrStacks.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
  );

  app.prStacks.refresh(lab);
  await expect.element(secondScreen.getByText("Updating…")).toBeVisible();
  expect(secondScreen.getByTestId("pr-stacks-cold-placeholder").query()).toBeNull();
  await expect.element(secondScreen.getByRole("heading", { name: "Voice Mode" })).toBeVisible();

  resolveRefresh?.(AsyncResult.success({ ...mineResponse, topologyState: "ready" }));
  await vi.waitFor(() => expect(secondScreen.getByText("Updating…").query()).toBeNull());
  await expect.element(secondScreen.getByRole("heading", { name: "Voice Mode" })).toBeVisible();
});

it("shows the PR Stacks settings gear button only when a host supports projectHubPrStacksConfigV1", async () => {
  using olderHost = setup({ supportsPrStacks: true, supportsPrStacksConfig: false });
  await using olderScreen = await render(olderHost.ui, { router: "/all-hubs" });
  await expect.element(olderScreen.getByRole("heading", { name: "Voice Mode" })).toBeVisible();
  expect(olderScreen.getByRole("button", { name: "PR Stacks settings" }).query()).toBeNull();
  await olderScreen.unmount();

  using capableHost = setup({ supportsPrStacks: true, supportsPrStacksConfig: true });
  await using capableScreen = await render(capableHost.ui, { router: "/all-hubs" });
  await expect
    .element(capableScreen.getByRole("button", { name: "PR Stacks settings" }))
    .toBeVisible();
});
