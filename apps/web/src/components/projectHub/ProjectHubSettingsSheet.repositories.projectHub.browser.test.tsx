import * as Exit from "effect/Exit";
import * as Atom from "effect/reactivity/Atom";
import { serverEnvironment } from "../../state/server";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
} from "@t3tools/contracts/projectHub";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";

const environmentId = EnvironmentId.make("remote");
const projectId = ProjectId.make("hub");
const tracked = { path: "/work/api", name: "api" };
const saveLimits = vi.fn();
const update = vi.fn();
const canOperate = vi.fn();

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (ref) =>
    ref?.environmentId === environmentId && ref.projectId === projectId
      ? {
          environmentId,
          id: projectId,
          title: "app",
          workspaceRoot: "/work/app",
          trackedFolders: [tracked],
          repositoryIdentity: null,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
        }
      : null,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_SERVER_SETTINGS) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId, connection: { phase: "connected" } }],
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (id, scope) =>
    id === environmentId && scope === AuthOrchestrationOperateScope && canOperate(),
  readEnvironmentScope: (id, scope) =>
    id === environmentId && scope === AuthOrchestrationOperateScope && canOperate(),
}));
vi.mock("../../state/filesystem", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const list = Atom.make(
    AsyncResult.success({
      folders: [
        { path: "/work/api", name: "api", state: "git" },
        { path: "/work/docs", name: "docs", state: "plain" },
        { path: "/work/old", name: "old", state: "missing" },
      ],
    }),
  );
  const scan = Atom.make(
    AsyncResult.success({
      folders: [{ path: "/work/lib", name: "lib", source: "code-workspace" }],
    }),
  );
  const browse = Atom.make(AsyncResult.success({ parentPath: "/work", entries: [] }));
  return {
    useFilesystemReadAccess: () => ({ canReadFiles: true }),
    filesystemEnvironment: {
      listFolders: () => list,
      scanFolders: () => scan,
      browse: () => browse,
    },
  };
});
vi.mock("../../state/use-atom-command", async () => {
  const { projectEnvironment } = await import("../../state/projects");
  return {
    useAtomCommand: (command: unknown) =>
      command === projectEnvironment.update
        ? update
        : command === serverEnvironment.projectHubUpdateConfig
          ? saveLimits
          : vi.fn(),
  };
});

function setup(operate: boolean, limits = false) {
  canOperate.mockReturnValue(operate);
  update.mockReset().mockResolvedValue({ _tag: "Success" });
  return (
    <ProjectHubSettingsSheet
      open
      onOpenChange={vi.fn()}
      environmentId={environmentId}
      projectId={projectId}
      snapshot={{
        projectId,
        config: limits
          ? {
              projectId,
              enabled: true,
              goal: "",
              coordinatorThreadId: null,
              coordinatorModelSelection: null,
              workerModelPreferences: { implementation: null, review: null },
              attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
              dreamConfig: {
                enabled: false,
                modelSelection: null,
                idleMinutes: 30,
                minEvents: 5,
                lastDreamAt: null,
              },
              rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
              reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
              allowCrossProjectMessages: true,
              maxWakesPerHour: 50,
              inboxCoalesceMs: 1000,
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
              voiceCallMinutes: 10,
              voiceCallUsd: 1,
            }
          : null,
        revision: 1,
        channels: [],
        tasks: [],
        recentPosts: [],
        memoryFiles: [],
        artifacts: [],
        timers: [],
        outbox: [],
        recentInbox: [],
        recentDreamRuns: [],
        circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
      }}
    />
  );
}

it("lists the Hub checkout and adds an absolute path through the nested folder dialog", async () => {
  await using _screen = await render(setup(true));
  const section = page.getByRole("region", { name: "Repositories" });
  for (const text of ["/work/app", "/work/api", "Git repository", "Folder", "Missing"]) {
    await expect.element(section.getByText(text, { exact: true })).toBeVisible();
  }
  await section.getByRole("button", { name: "Add folder" }).click();
  const dialog = page.getByRole("dialog", { name: "Add folder" });
  await dialog.getByRole("textbox", { name: "Folder path" }).fill("/work/tools");
  await dialog.getByRole("button", { name: "Add folder" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(update).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, trackFolders: [{ path: "/work/tools", name: "tools" }] },
  });
});

it("untracks just the selected folder on the Hub's environment", async () => {
  await using _screen = await render(setup(true));
  await page.getByRole("button", { name: "Remove api from the project" }).click();
  expect(update).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, untrackFolders: [tracked.path] },
  });
});

it("keeps the folder list visible and disables every edit without operate access", async () => {
  await using _screen = await render(setup(false));
  await expect.element(page.getByText(tracked.path)).toBeVisible();
  for (const name of ["Add folder", "Add lib to the project", "Remove api from the project"]) {
    await expect.element(page.getByRole("button", { name })).toBeDisabled();
  }
});

it("keeps the draft and explains when the server denies a paid call limit change", async () => {
  using _permission = vi
    .spyOn(serverEnvironment.projectHubUpdateConfig, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  saveLimits.mockResolvedValueOnce(
    Exit.fail({
      _tag: "ProjectHubRequestError",
      code: "invalid_request",
      field: "voiceCallMinutes",
    }),
  );
  await using _screen = await render(setup(true, true));
  const usd = page.getByRole("textbox", { name: "Realtime USD per call" });
  await usd.fill("0.5");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(saveLimits).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, voiceCallMinutes: 10, voiceCallUsd: 0.5 },
  });
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Could not save limits. Use a signed-in web, desktop or mobile app.");
  await expect.element(usd).toHaveValue("0.5");
});

it("switches PR stack CLI between default and Graphite (gt) and respects update permissions", async () => {
  using _permission = vi
    .spyOn(serverEnvironment.projectHubUpdateConfig, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  saveLimits.mockReset().mockResolvedValue({ _tag: "Success" });
  await using _screen = await render(setup(true, true));
  const section = page.getByRole("region", { name: "PR stack CLI" });
  await expect
    .element(section.getByRole("button", { name: "Default (GitHub / forge)" }))
    .toBeVisible();
  await section.getByRole("button", { name: "Graphite (gt)" }).click();
  expect(saveLimits).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, prStackCli: "graphite" },
  });
});
