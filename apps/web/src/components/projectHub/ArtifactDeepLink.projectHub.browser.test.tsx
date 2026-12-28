import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { formatArtifactLink } from "@t3tools/shared/artifactLinks";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import ChatMarkdown from "../ChatMarkdown";

it("navigates a t3-artifact deep link in-app to the Project Hub Artifacts tab focused on that artifact", async () => {
  const ref = {
    environmentId: EnvironmentId.make("env-web-1"),
    projectId: ProjectId.make("mcp:proj-web-1"),
    artifactId: "art-report-42",
  };
  await using screen = await render(
    <ChatMarkdown
      cwd={undefined}
      text={`Published ${formatArtifactLink(ref, "Q4 Launch Report")}`}
    />,
  );

  const link = screen.getByRole("link", { name: "Q4 Launch Report" });
  await expect.element(link).toBeVisible();
  expect(screen.container.querySelectorAll("a[target=_blank]")).toHaveLength(0);

  await userEvent.click(link);
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(
      `/project-hub/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.projectId)}`,
    );
    expect(screen.router?.state.location.search).toMatchObject({
      tab: "artifacts",
      artifact: ref.artifactId,
    });
  });
});

it("drops malformed t3-artifact links so they cannot trigger unsafe navigation", async () => {
  await using screen = await render(
    <ChatMarkdown
      cwd={undefined}
      text="[Bad v2](t3-artifact://v2/env/proj/art) and [Bad proto](t3-artifact:javascript:alert(1))"
    />,
  );

  await expect.element(screen.getByText("Bad v2")).toBeVisible();
  await expect.element(screen.getByText("Bad proto")).toBeVisible();
  const anchors = [...screen.container.querySelectorAll("a")];
  for (const anchor of anchors) {
    expect(anchor.getAttribute("href") ?? "").toBe("");
  }
});
