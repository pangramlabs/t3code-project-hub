import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useSyncExternalStore } from "react";
import "~/index.css";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render } from "../../test/render";
import { CommandPalette } from "./CommandPaletteHost";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId } from "../composerDraftStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  scopeListeners: new Set<() => void>(),
  setDenied(next: string | undefined) {
    this.denied = next;
    for (const listener of this.scopeListeners) listener();
  },
  sourceControl: undefined as unknown,
  isBrowsePending: false,
  projects: [] as EnvironmentProject[],
  lookupRepository: vi.fn(),
  createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
  openDraft: vi.fn<() => Promise<void>>(),
  addProject:
    vi.fn<(args?: unknown) => Promise<{ _tag: "Success"; value: { projectId: string } }>>(),
  updateProject: vi.fn<(args?: unknown) => Promise<{ _tag: "Success"; value: undefined }>>(),
  waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.projects = [];
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { projectId: "project-cloned" },
  });
  scopes.updateProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: undefined,
  });
  scopes.isBrowsePending = isBrowsePending;
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
};

const FAVICON_ATOM_SENTINEL = vi.hoisted(() => Symbol("favicon-atom"));

vi.mock("../state/assets", async (original) => ({
  ...(await original<typeof import("../state/assets")>()),
  projectFaviconUrlAtom: () => FAVICON_ATOM_SENTINEL,
}));
vi.mock("./projectHub/hubDiscovery", () => ({
  useHubDiscovery: () => ({ hubs: [], hubFirst: false }),
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom
      ? DEFAULT_RESOLVED_KEYBINDINGS
      : atom === FAVICON_ATOM_SENTINEL
        ? null
        : [],
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === projectEnvironment.update
          ? scopes.updateProject
          : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository
      ? scopes.lookupRepository
      : async () => ({ _tag: "Success", value: { folders: [] } }),
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjectOrganizationEnvironmentIds: () => new Set(),
  useProjects: () => scopes.projects,
  useThreadShells: () => [],
  useVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) =>
    useSyncExternalStore(
      (listener) => {
        scopes.scopeListeners.add(listener);
        return () => {
          scopes.scopeListeners.delete(listener);
        };
      },
      () => scope !== scopes.denied,
    ),
  readEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: () => ({
    data: scopes.sourceControl,
    isLoading: false,
    isPending: scopes.isBrowsePending,
  }),
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

// The real palette and Base UI input must agree that confirming composition is typing.

async function submitProjectAdd(source: string, input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

const environmentId = EnvironmentId.make("local");
const project = (name: string): EnvironmentProject => ({
  id: ProjectId.make(name),
  environmentId,
  title: name,
  workspaceRoot: `/workspace/${name}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  scripts: [],
});

it("offers opening an existing project or adding another project when picking an already-added folder", async () => {
  setup();
  scopes.projects = [
    {
      ...project("pangram"),
      id: ProjectId.make("pangram-internal"),
      title: "Pangram Internal",
    },
  ];
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await submitProjectAdd("Local folder", "/workspace/pangram");

  const nameInput = page.getByRole("combobox");
  await expect.element(nameInput).toHaveAttribute("placeholder", "New project name");
  await expect.element(page.getByText("Pangram Internal", { exact: true })).toBeVisible();
  expect(scopes.addProject).not.toHaveBeenCalled();

  await nameInput.fill("Pangram Verify");
  await userEvent.keyboard("{Enter}");

  expect(scopes.addProject).toHaveBeenCalledOnce();
  expect(scopes.addProject).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId,
      input: expect.objectContaining({
        title: "Pangram Verify",
        workspaceRoot: "/workspace/pangram",
      }),
    }),
  );
});

it("applies an optional chosen icon when adding another project from an existing folder", async () => {
  setup();
  scopes.projects = [
    {
      ...project("pangram"),
      id: ProjectId.make("pangram-internal"),
      title: "Pangram Internal",
      projectIcon: { kind: "emoji", emoji: "🧪" },
    },
  ];
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await submitProjectAdd("Local folder", "/workspace/pangram");

  const nameInput = page.getByRole("combobox");
  await expect.element(nameInput).toHaveAttribute("placeholder", "New project name");
  await nameInput.fill("Pangram Verify");

  await userEvent.click(page.getByRole("button", { name: "Choose icon" }));
  await expect.element(page.getByText("Choose project icon")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Emoji" }));
  await userEvent.click(page.getByRole("button", { name: "Save icon" }));
  await expect.element(page.getByRole("button", { name: "Change icon" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: /^Add \(/ }));

  expect(scopes.addProject).toHaveBeenCalledOnce();
  const createdProjectId = (
    scopes.addProject.mock.calls[0]?.[0] as
      | { readonly input?: { readonly projectId?: ProjectId } }
      | undefined
  )?.input?.projectId;
  expect(createdProjectId).toBeTruthy();
  expect(createdProjectId).not.toBe(ProjectId.make("pangram-internal"));
  expect(scopes.updateProject).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId,
      input: expect.objectContaining({
        projectId: createdProjectId,
        faviconPath: null,
        projectIcon: { kind: "emoji", emoji: "💻" },
      }),
    }),
  );
});

it("disables duplicate-project icon and submit controls live when operate permission is lost", async () => {
  setup();
  scopes.projects = [
    {
      ...project("pangram"),
      id: ProjectId.make("pangram-internal"),
      title: "Pangram Internal",
    },
  ];
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await submitProjectAdd("Local folder", "/workspace/pangram");

  const nameInput = page.getByRole("combobox");
  await nameInput.fill("Pangram Verify");

  const chooseIconButton = page.getByRole("button", { name: "Choose icon" });
  const addButton = page.getByRole("button", { name: /^Add \(/ });
  await expect.element(chooseIconButton).toBeEnabled();
  await expect.element(addButton).toBeEnabled();

  await act(() => {
    scopes.setDenied(AuthOrchestrationOperateScope);
  });

  await expect.element(chooseIconButton).toBeDisabled();
  await expect.element(addButton).toBeDisabled();
});
