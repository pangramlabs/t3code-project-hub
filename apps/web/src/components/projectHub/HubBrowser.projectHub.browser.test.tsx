import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import "../../index.css";
import { HubBrowserButton, HubBrowserLayout } from "./HubBrowser";

const worker = {
  id: ThreadId.make("worker"),
  environmentId: EnvironmentId.make("dev"),
  title: "Website",
  archivedAt: null,
  deletedAt: null,
};
const coordinator = { ...worker, id: ThreadId.make("coordinator"), title: "Coordinator" };
function Layout({ archived = false, deleted = false, onOpen = vi.fn() } = {}) {
  return (
    <div className="flex h-96 w-[1200px]">
      <HubBrowserLayout
        threads={
          deleted
            ? [coordinator]
            : [coordinator, { ...worker, archivedAt: archived ? "2026-12-01T00:00:00Z" : null }]
        }
        currentThreadId={worker.id}
      >
        <HubBrowserButton threadId={coordinator.id} onOpen={onOpen} />
        <HubBrowserButton threadId={worker.id} threadTitle={worker.title} />
      </HubBrowserLayout>
    </div>
  );
}

it("swaps one pane between threads and restores its resized width after close", async () => {
  const key = "t3code.projectHub.browserWidth";
  localStorage.removeItem(key);
  try {
    const showCoordinator = vi.fn();
    await using screen = await render(<Layout onOpen={showCoordinator} />);
    const workerButton = screen.getByRole("button", { name: "Open browser for Website" });
    const pane = screen.getByRole("complementary", { name: "Browser" });
    await screen.getByRole("button", { name: "Open browser", exact: true }).click();
    expect(showCoordinator).toHaveBeenCalledOnce();
    await expect.element(pane.getByText("Coordinator")).toBeVisible();
    await workerButton.click();
    await expect.element(pane.getByText("Website")).toBeVisible();
    const divider = screen.getByRole("separator", { name: "Resize browser" });
    await act(() => (divider.element() as HTMLElement).focus());
    await userEvent.keyboard("{Home}");
    await expect.element(divider).toHaveAttribute("aria-valuenow", "360");
    await screen.getByRole("button", { name: "Close browser pane" }).click();
    await expect.element(pane).not.toBeInTheDocument();
    await workerButton.click();
    await expect.element(divider).toHaveAttribute("aria-valuenow", "360");
  } finally {
    localStorage.removeItem(key);
  }
});

it.each(["archived", "deleted"])("clears the selection when the thread is %s", async (state) => {
  await using screen = await render(<Layout />);
  await screen.getByRole("button", { name: "Open browser for Website" }).click();
  await expect.element(screen.getByText("Website")).toBeVisible();
  await screen.rerender(<Layout archived={state === "archived"} deleted={state === "deleted"} />);
  await screen.rerender(<Layout />);
  await expect.element(screen.getByText("Website")).not.toBeInTheDocument();
});
