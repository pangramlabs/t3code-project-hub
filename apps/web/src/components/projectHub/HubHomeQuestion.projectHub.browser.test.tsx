import { createProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectHubRequestError,
  type ProjectHubHomeQuestion,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { HubHomeQuestion } from "./HubHomeQuestion";

const environmentId = EnvironmentId.make("lab");
const projectId = ProjectId.make("atlas");
const ref = { environmentId, projectId };
const asOf = "2026-12-12T10:00:00.000Z";
const question: ProjectHubHomeQuestion = {
  id: "launch",
  title: "Release today?",
  bodyPreview: "The build passed.",
  createdAt: asOf,
  action: {
    kind: "inline",
    options: [
      { id: "go", label: "Yes" },
      { id: "stop", label: "Wait" },
    ],
  },
  level: "attention",
  truncated: false,
  answerRevision: 7,
};
type Bindings = Parameters<typeof createProjectHubHome>[0];
function setup(operate = true) {
  const answer = vi.fn<Bindings["answer"]>();
  const home = createProjectHubHome({
    watchAccess(id, update) {
      update({ kind: "granted", epoch: id, online: true, operate });
      return () => {};
    },
    watchSummaries: () => () => {},
    read: async () =>
      AsyncResult.success({
        asOf,
        hubs: [{ projectId, needs: [question], motion: [], nextQ: null, nextT: null }],
      }),
    answer,
  });
  const ui = (projectRef = ref) => (
    <HubHomeQuestion
      key={projectRef.environmentId}
      home={home}
      projectRef={projectRef}
      name={projectRef.environmentId}
      question={question}
      retain={() => {}}
      missing={false}
    />
  );
  home.show([ref]);
  return { home, answer, ui, [Symbol.dispose]: () => home.show([]) };
}

it("freezes the displayed revision once, even across a host switch with identical IDs", async () => {
  using app = setup();
  const receipt = Promise.withResolvers<Awaited<ReturnType<Bindings["answer"]>>>();
  app.answer.mockReturnValueOnce(receipt.promise);
  await using screen = await render(app.ui());
  const yes = screen.getByRole("button", { name: "Yes" });
  await userEvent.click(yes);
  await expect.element(yes).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Wait" })).toBeDisabled();
  const other = { ...ref, environmentId: EnvironmentId.make("laptop") };
  await act(() => app.home.show([other]));
  await screen.rerender(app.ui(other));
  await expect.element(yes).toBeEnabled();
  await act(() => app.home.show([ref]));
  await screen.rerender(app.ui());
  await expect.element(yes).toBeDisabled();
  await act(() =>
    receipt.resolve(AsyncResult.success({ id: question.id } as ProjectOutboxMessage)),
  );
  expect(app.answer).toHaveBeenCalledExactlyOnceWith(environmentId, {
    projectId,
    messageId: "launch",
    expectedRevision: 7,
    optionId: "go",
    answerChannel: "in_app",
  });
});

it("keeps a rejected draft focused and sends trimmed text only after a deliberate retry", async () => {
  using app = setup();
  app.answer
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new ProjectHubRequestError({ code: "invalid_request", message: "rejected" })),
      ),
    )
    .mockResolvedValueOnce(AsyncResult.success({ id: question.id } as ProjectOutboxMessage));
  await using screen = await render(app.ui());
  await userEvent.click(screen.getByRole("button", { name: "Other…" }));
  const editor = screen.getByRole("textbox");
  await expect.element(editor).toHaveFocus();
  await userEvent.fill(editor, "  Wait until Friday  ");
  await userEvent.click(screen.getByRole("button", { name: "Send reply" }));
  await expect.element(screen.getByText("Could not send your answer")).toBeVisible();
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveValue("  Wait until Friday  ");
  expect(app.answer).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{Enter}");
  expect(app.answer).toHaveBeenCalledTimes(2);
  expect(app.answer).toHaveBeenLastCalledWith(environmentId, {
    projectId,
    messageId: "launch",
    optionId: "__other__",
    customText: "Wait until Friday",
    expectedRevision: 7,
    answerChannel: "in_app",
  });
  await expect.element(editor).not.toBeInTheDocument();
});

it("blocks both options and Other for a read-only session", async () => {
  using app = setup(false);
  await using screen = await render(app.ui());
  await expect.element(screen.getByRole("button", { name: "Yes" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Other…" })).toBeDisabled();
});
