import { RegistryContext } from "@effect/atom-react";
import { createProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectHubRequestError,
  type ProjectHubHomePage,
  type ProjectHubHomeQuestion,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { act, render } from "../../../test/render";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { AllHubsPage } from "./AllHubsPage";
import { hubDiscoveryAtom } from "./hubDiscovery";

type Bindings = Parameters<typeof createProjectHubHome>[0];
const asOf = "2026-12-12T10:00:00.000Z";
const laptop = EnvironmentId.make("laptop");
const lab = EnvironmentId.make("lab");
const projectId = ProjectId.make("atlas");
const hub = { projectId, needs: [], motion: [], nextQ: null, nextT: null };
const question: ProjectHubHomeQuestion = {
  id: "plan",
  title: "Ship the new search?",
  bodyPreview: "All checks passed",
  createdAt: asOf,
  answerRevision: 4,
  level: "attention",
  truncated: false,
  action: {
    kind: "inline",
    options: [
      { id: "yes", label: "Ship", recommended: true },
      { id: "no", label: "Hold" },
    ],
  },
};
const motion = [
  {
    id: "task",
    seq: 2,
    title: "Index documents",
    truncated: false,
    updatedAt: asOf,
    leaseExpiresAt: asOf,
  },
];
function success(...hubs: ProjectHubHomePage["hubs"]) {
  return AsyncResult.success({ asOf, hubs });
}

function setup(ids = [lab], legacy: EnvironmentId[] = [], legacyHubCount = 1) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  function seed<A>(atom: Atom.Atom<A>, value: unknown) {
    stack.use(vi.spyOn(atom, "read").mockReturnValue(value as A));
  }
  const refs = ids.flatMap((environmentId) =>
    Array.from({ length: legacy.includes(environmentId) ? legacyHubCount : 1 }, (_, i) => ({
      environmentId,
      projectId: i ? ProjectId.make("atlas-" + i) : projectId,
    })),
  );
  seed(hubDiscoveryAtom, {
    shell: { kind: "many", refs },
    failed: [],
    hubFirst: true,
    hubs: refs.map(({ environmentId, projectId }) => ({
      project: {
        environmentId,
        id: projectId,
        title: projectId === "atlas" ? "Atlas" : projectId,
        workspaceRoot: "/" + projectId,
        scripts: [],
      },
      summary: { enabled: true, projectId },
    })),
  });
  seed(
    environmentSummaries.identitiesAtom,
    ids.map((environmentId) => ({ environmentId, label: environmentId })),
  );
  seed(
    environmentPresentations.serverConfigsAtom,
    new Map(
      ids.map((id) => [
        id,
        {
          environment: {
            capabilities: { projectHub: true, projectHubHomeV1: !legacy.includes(id) },
          },
        },
      ]),
    ),
  );
  const read = vi.fn<Bindings["read"]>().mockResolvedValue(success(hub));
  const answer = vi.fn<Bindings["answer"]>();
  const subscriptions = new Map<EnvironmentId, () => void>();
  const home = createProjectHubHome({
    read,
    answer,
    watchAccess(id, update) {
      update(
        legacy.includes(id)
          ? { kind: "revoked" }
          : { kind: "granted", epoch: id, online: true, operate: true },
      );
      return () => {};
    },
    watchSummaries(id, invalidate) {
      subscriptions.set(id, invalidate);
      return () => subscriptions.delete(id);
    },
  });
  seed(serverEnvironment.projectHubHome, home);
  const ui = (
    <RegistryContext.Provider value={registry}>
      <AllHubsPage />
    </RegistryContext.Provider>
  );
  return { ui, home, read, answer, subscriptions, [Symbol.dispose]: () => stack.dispose() };
}

it("lays out the same named Hubs across widths and routes each row to its own Inbox or Board", async () => {
  await page.viewport(1140, 740);
  using app = setup([lab, laptop]);
  app.read.mockImplementation(async (id) =>
    success(id === lab ? { ...hub, needs: [question] } : { ...hub, motion }),
  );
  await using screen = await render(app.ui, { router: "/all-hubs" });
  await expect.element(screen.getByText("Atlas · lab")).toBeVisible();
  const inbox = screen.getByRole("link", { name: "Open in Hub" });
  await expect.element(inbox).toHaveAttribute("href", "/project-hub/lab/atlas?tab=inbox");
  const board = screen.getByRole("link", { name: /Atlas · laptop.*Index documents/ });
  const top = (name: string) =>
    screen.getByRole("heading", { name }).element().getBoundingClientRect().top;
  expect(top("Needs you")).toBe(top("In motion"));
  await page.viewport(390, 760);
  await vi.waitFor(() => expect(top("In motion")).toBeGreaterThan(top("Needs you")));
  await userEvent.click(board);
  expect(screen.router!.state.location.href).toBe("/project-hub/laptop/atlas?tab=board");
  await act(() => screen.router!.history.back());
  await vi.waitFor(() => expect(screen.router!.state.location.href).toBe("/all-hubs"));
  await userEvent.click(inbox);
  expect(screen.router!.state.location.href).toBe("/project-hub/lab/atlas?tab=inbox");
});

it("withholds the empty state until every host resolves, retries failed reads and releases the page on exit", async () => {
  using app = setup([lab, laptop]);
  const pending = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  app.read.mockReturnValueOnce(pending.promise);
  await using screen = await render(app.ui);
  await expect.element(screen.getByTestId("needs-you-cold-placeholder")).toBeVisible();
  expect(screen.getByText(/Checking for updates…/).element().className).toContain("sr-only");
  expect(screen.getByText("No open questions").query()).toBeNull();
  await act(() => pending.resolve(AsyncResult.failure(Cause.fail(new Error("offline")))));
  await expect.element(screen.getByText(/Could not load updates./)).toBeVisible();
  expect(screen.getByText("No active tasks").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("No open questions")).toBeVisible();
  await expect.element(screen.getByText("No active tasks")).toBeVisible();
  expect(app.read).toHaveBeenCalledTimes(3);
  await screen.unmount();
  expect(app.subscriptions.size).toBe(0);
  window.dispatchEvent(new Event("focus"));
  expect(app.home.page(lab).kind).toBe("idle");
});

it("shows one notice and only the directory for six Hubs on an older server", async () => {
  using app = setup([laptop], [laptop], 6);
  await using screen = await render(app.ui);
  await expect.element(screen.getByText(/Update the server/)).toBeVisible();
  expect(screen.getByText(/Update the server/).all()).toHaveLength(1);
  expect(screen.getByRole("heading", { name: /Needs you|In motion/ }).query()).toBeNull();
  expect(screen.getByRole("link", { name: "Open in Hub" }).query()).toBeNull();
  expect(screen.getByRole("listitem").all()).toHaveLength(6);
  expect(app.read).not.toHaveBeenCalled();
});

it("keeps lanes and directory links without claiming a mixed window is clear", async () => {
  const office = EnvironmentId.make("office");
  using app = setup([lab, laptop, office], [laptop, office], 2);
  await using screen = await render(app.ui);
  await expect.element(screen.getByText(/laptop.*Update the server/)).toBeVisible();
  await expect.element(screen.getByText(/office.*Update the server/)).toBeVisible();
  expect(screen.getByText(/Update the server/).all()).toHaveLength(2);
  await expect.element(screen.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "In motion" })).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: /Atlas.*laptop/ }))
    .toHaveAttribute("href", "/project-hub/laptop/atlas?tab=inbox");
  expect(app.read).toHaveBeenCalledExactlyOnceWith(lab, {
    hubs: [{ projectId }],
    inlineTruncated: true,
  });
  expect(screen.getByText("No open questions").query()).toBeNull();
  expect(screen.getByText("No active tasks").query()).toBeNull();
});

it("pages sparse windows only on demand, preserves the other lane and requires refresh after invalidation", async () => {
  using app = setup();
  const nextQ = { createdAt: asOf, id: "older" };
  app.read
    .mockResolvedValueOnce(success({ ...hub, nextQ, motion }))
    .mockResolvedValueOnce(success({ ...hub, needs: [question] }));
  await using screen = await render(app.ui);
  expect(screen.getByText("No open questions").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Older questions" }));
  expect(app.read).toHaveBeenLastCalledWith(lab, {
    hubs: [{ projectId, afterQ: nextQ }],
    inlineTruncated: true,
  });
  await expect.element(screen.getByText("Ship the new search?")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Index documents/ })).toBeVisible();
  await act(() => app.subscriptions.get(lab)!());
  await expect.element(screen.getByText(/Updates may be out of date./)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Ship Recommended" })).toBeDisabled();
  expect(app.read).toHaveBeenCalledTimes(2);
  await userEvent.click(screen.getByRole("button", { name: "Back to first page" }));
  await expect.element(screen.getByText("No open questions")).toBeVisible();
});

it("retains the focused draft when a competing mobile answer removes the preview", async () => {
  using app = setup();
  app.read.mockResolvedValueOnce(success({ ...hub, needs: [question] }));
  app.answer.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(new ProjectHubRequestError({ code: "conflict", message: "answered" })),
    ),
  );
  await using screen = await render(app.ui);
  await userEvent.click(screen.getByRole("button", { name: "Other…" }));
  const editor = screen.getByRole("textbox");
  await userEvent.fill(editor, "Wait until Monday");
  await userEvent.click(screen.getByRole("button", { name: "Send reply" }));
  await expect.element(screen.getByText(/This question changed/)).toBeVisible();
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveValue("Wait until Monday");
  expect(screen.getByText("No open questions").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Discard draft" }));
  await expect.element(screen.getByText("No open questions")).toBeVisible();
});

it("offers a recommended answer and the full Inbox link on a truncated inline question", async () => {
  using app = setup([lab, laptop], [laptop], 5);
  app.read.mockResolvedValueOnce(
    success({
      ...hub,
      needs: [
        {
          ...question,
          bodyPreview: "### Ready\n- **All checks** passed for `runbook`",
          truncated: true,
        },
      ],
    }),
  );
  app.answer.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("offline"))));
  await using screen = await render(app.ui);
  const preview = screen.getByText("Ready\nAll checks passed for runbook…");
  await expect.element(preview).toBeVisible();
  await expect.element(preview).toHaveClass("line-clamp-3");
  await expect
    .element(screen.getByRole("link", { name: "Open in Hub" }))
    .toHaveAttribute("href", "/project-hub/lab/atlas?tab=inbox");
  const ship = screen.getByRole("button", { name: "Ship Recommended" });
  await expect.element(ship.getByText("Recommended")).toBeVisible();
  await userEvent.click(ship);
  expect(app.answer).toHaveBeenCalledExactlyOnceWith(lab, {
    projectId,
    messageId: question.id,
    optionId: "yes",
    expectedRevision: 4,
    answerChannel: "in_app",
  });
});

it("bounds the visible window and respects the server's openHub fallback", async () => {
  const ids = Array.from({ length: 9 }, (_, i) => EnvironmentId.make("host-" + i));
  using app = setup(ids);
  app.read.mockImplementation(async (id) =>
    success(
      id === ids[8]
        ? { ...hub, needs: [{ ...question, truncated: true, action: { kind: "openHub" } }] }
        : hub,
    ),
  );
  await using screen = await render(app.ui);
  expect(app.read).toHaveBeenCalledTimes(8);
  expect(screen.getByText("No open questions").query()).toBeNull();
  await expect.element(screen.getByText("No open questions in these Hubs")).toBeVisible();
  await expect.element(screen.getByText("No active tasks in these Hubs")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Next Hubs" }));
  await expect.element(screen.getByText("Ship the new search?")).toBeVisible();
  expect(screen.getByRole("group", { name: "Answer options" }).query()).toBeNull();
  expect(app.read).toHaveBeenCalledTimes(9);
  expect([...app.subscriptions.keys()]).toEqual([ids[8]]);
  await userEvent.click(screen.getByRole("button", { name: "Previous Hubs" }));
  expect(app.subscriptions.has(ids[8]!)).toBe(false);
});

it("keeps loaded lanes quiet during background refresh", async () => {
  using app = setup([lab]);
  const refresh = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  app.read.mockResolvedValueOnce(success(hub)).mockReturnValueOnce(refresh.promise);
  await using screen = await render(app.ui);
  await expect.element(screen.getByText("No open questions")).toBeVisible();
  await act(() => app.home.refresh(lab));
  expect(app.home.page(lab).kind).toBe("loading");
  expect(screen.getByText(/Checking for updates…/).query()).toBeNull();
  await expect.element(screen.getByText("No open questions")).toBeVisible();
  await expect.element(screen.getByText("No active tasks")).toBeVisible();
  await act(() => refresh.resolve(success(hub)));
});

it("renders static cold-start placeholder rows without pulse animation and keeps cached questions visible during warm reloads", async () => {
  using app = setup([lab]);
  const cold = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  const warm = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  const remount = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  app.read
    .mockReturnValueOnce(cold.promise)
    .mockReturnValueOnce(warm.promise)
    .mockReturnValueOnce(remount.promise);
  {
    await using screen = await render(app.ui);

    const placeholder = screen.getByTestId("needs-you-cold-placeholder");
    await expect.element(placeholder).toBeVisible();
    expect(placeholder.element().getAttribute("aria-hidden")).toBe("true");
    expect(placeholder.element().children).toHaveLength(2);
    expect(placeholder.element().outerHTML).not.toMatch(
      /animate-pulse|animate-skeleton|animate-spin/,
    );

    await act(() => cold.resolve(success({ ...hub, needs: [question] })));
    await expect.element(screen.getByText("Ship the new search?")).toBeVisible();
    expect(screen.getByTestId("needs-you-cold-placeholder").query()).toBeNull();

    await act(() => app.home.refresh(lab));
    expect(app.home.page(lab).kind).toBe("loading");
    await expect.element(screen.getByText("Ship the new search?")).toBeVisible();
    expect(screen.getByTestId("needs-you-cold-placeholder").query()).toBeNull();

    await act(() => warm.resolve(success({ ...hub, needs: [question] })));
  }

  // Navigating away and returning hydrates the cached question immediately while reloading.
  expect(app.home.page(lab).kind).toBe("idle");
  await using returned = await render(app.ui);
  expect(app.home.page(lab).kind).toBe("loading");
  await expect.element(returned.getByText("Ship the new search?")).toBeVisible();
  expect(returned.getByTestId("needs-you-cold-placeholder").query()).toBeNull();
  await act(() => remount.resolve(success({ ...hub, needs: [question] })));
});
