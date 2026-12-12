import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { boardTaskLinks } from "./projectHubBoardSearch.ts";
import { editNewHubFolder, newHubFolderSummary, newHubTrackedFolders } from "./projectHubNewHub.ts";

it("summarizes only projects with extra folders and bounds the row", () => {
  const project = { workspaceRoot: "/work/main" };
  expect(newHubFolderSummary(project)).toBe(project.workspaceRoot);
  const trackedFolders = ["api", "web", "db", "mobile"].map((name) => ({
    name,
    path: "/work/" + name,
  }));
  expect(newHubFolderSummary({ ...project, trackedFolders })).toBe(
    "/work/main · api · web · db · +1",
  );
});

it("normalizes additional folders and omits duplicates, the project itself and empty rows", () => {
  expect(
    newHubTrackedFolders(
      "/work/main",
      ["/work/main/", " /work/api ", "/work/web/../api", ""],
      "linux",
    ),
  ).toEqual([{ name: "api", path: "/work/api" }]);
});

it("requires paths on the selected environment", () => {
  expect(newHubTrackedFolders("/main", ["../web"], "linux")).toBeNull();
  expect(newHubTrackedFolders("/main", ["C:\\web"], "linux")).toBeNull();
  expect(newHubTrackedFolders("C:\\main", ["C:\\web"], "win32")).toEqual([
    { name: "web", path: "C:\\web" },
  ]);
});

it("shows repository and PR identity in Board details without linking unsafe URLs", () => {
  const linkedPrUrl = "https://github.com/acme/web/pull/34";
  expect(boardTaskLinks({ linkedBranch: "web:fix/ui", linkedPrUrl })).toEqual({
    branch: "web · fix/ui",
    pr: { href: linkedPrUrl, label: "web#34" },
  });
  expect(boardTaskLinks({ linkedBranch: "fix/ui", linkedPrUrl: "javascript:alert(1)" })).toEqual({
    branch: "fix/ui",
    pr: null,
  });
});

it("removing an earlier folder preserves the next input and its path", () => {
  const draft = { environmentId: EnvironmentId.make("local"), workspacePath: "/main", paths: [] };
  const first = editNewHubFolder(draft, 0, "/api");
  const second = editNewHubFolder(first, 1, "/web");
  const removed = editNewHubFolder(second, 0, null);
  expect(removed.paths).toEqual([second.paths[1]]);
  expect(removed.paths[0]?.id).not.toBe(first.paths[0]?.id);
});
