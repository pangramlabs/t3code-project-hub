import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX } from "@t3tools/contracts/project";
import { expect, it } from "vite-plus/test";

import { boardTaskLinks } from "./projectHubBoardSearch.ts";
import {
  resolveNewHubSelection,
  newHubFolderAdditions,
  editNewHubFolder,
  newHubFolderSummary,
  newHubTrackedFolders,
} from "./projectHubNewHub.ts";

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

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

function candidate(key: string, environmentId = local) {
  return {
    key,
    environmentId,
    environmentLabel: null,
    project: {
      id: ProjectId.make(key),
      environmentId,
      title: key,
      workspaceRoot: "/work/" + key,
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

it("keeps selection order, promotes the next project, and starts over on another host", () => {
  const api = candidate("api");
  const web = candidate("web");
  const mac = candidate("mac", remote);
  const selection = (keys: readonly string[] | null) =>
    resolveNewHubSelection([api, web, mac], keys, new Set([local, remote]));
  const first = selection(null).toggle(web);
  const both = selection(selection(first).toggle(api));
  expect(both.primary).toBe(web);
  expect(both.selectedKeys).toEqual(["web", "api"]);
  expect(selection(both.toggle(web)).primary).toBe(api);
  expect(resolveNewHubSelection([api], both.selectedKeys, new Set([local])).primary).toBeNull();
  expect(resolveNewHubSelection([web, api], both.selectedKeys, new Set()).canSubmit).toBe(false);
  expect(both.toggle(mac)).toEqual(["mac"]);
  expect(selection(first).toggle(web)).toEqual([]);
  expect(resolveNewHubSelection([api, web], first, new Set()).toggle(api)).toEqual(["api"]);
});

it("deduplicates all roots and tracked paths before counting the remaining folder slots", () => {
  const primary = candidate("main");
  const secondary = candidate("api");
  const trackedFolders = Array.from({ length: PROJECT_TRACKED_FOLDERS_MAX - 2 }, (_, index) => ({
    path: "/work/" + index,
    name: "Existing " + index,
  }));
  const main = { ...primary, project: { ...primary.project, trackedFolders } };
  const api = {
    ...secondary,
    project: {
      ...secondary.project,
      trackedFolders: [
        { path: "/work/main/", name: "primary" },
        { path: "/work/0/", name: "duplicate" },
        { path: "/work/api", name: "duplicate root" },
        { path: "/work/data", name: "Custom name", discovered: true },
      ],
    },
  };
  const selection = resolveNewHubSelection([main, api], ["main", "api"], new Set([local]));
  expect(selection.additions).toEqual([
    { path: "/work/api", name: "api" },
    { path: "/work/data", name: "Custom name" },
  ]);
  expect(selection.toggle(candidate("extra"))).toBeNull();
  expect(selection.toggle(candidate("other", remote))).toEqual(["other"]);
  expect(selection.toggle(api)).toEqual(["main"]);
  expect(
    newHubFolderAdditions(main.project, [
      ...selection.additions!,
      { path: "/extra", name: "extra" },
    ]),
  ).toBeNull();
});
