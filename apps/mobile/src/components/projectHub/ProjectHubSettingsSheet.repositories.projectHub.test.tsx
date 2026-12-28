import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE } from "@t3tools/contracts/projectHub";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";

const environmentId = EnvironmentId.make("remote");
const projectId = ProjectId.make("hub");
const tracked = { path: "/work/api", name: "api" };
const update = vi.fn();
const operate = vi.fn();
const readFiles = vi.fn();
const confirm = vi.fn();
const prompt = vi.fn();

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    accessibilityLabel,
    disabled,
    onPress,
    children,
  }: {
    accessibilityLabel: string;
    disabled?: boolean;
    onPress: () => void;
    children: ReactNode;
  }) => (
    <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../ui/Sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/Button", () => ({ Button: () => null }));
vi.mock("../ui/Chip", () => ({ Chip: () => null }));
vi.mock("../ui/SelectionRow", () => ({ SelectionRow: () => null }));
vi.mock("../ui/ThemedSwitch", () => ({ ThemedSwitch: () => null }));
vi.mock("../ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button type="button" aria-label={label} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({
  confirm: (options: unknown) => confirm(options),
  prompt: (options: unknown) => prompt(options),
}));
vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../StatusPill", () => ({ StatusPill: () => null }));
vi.mock("./ProjectHubAutomationsSection", () => ({ ProjectHubAutomationsSection: () => null }));
vi.mock("./ProjectHubMarkdown", () => ({ ProjectHubMarkdown: () => null }));
vi.mock("../../state/entities", () => ({ useEnvironmentServerConfig: () => null }));
vi.mock("../../state/server", () => {
  const denied = Atom.make(false);
  const command = { permissionAtom: () => denied };
  return { serverEnvironment: { projectHubUpdateConfig: command, projectHubDisable: command } };
});
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (id: EnvironmentId, scope: string) =>
    id === environmentId &&
    ((scope === AuthFilesystemReadScope && readFiles()) ||
      (scope === AuthOrchestrationOperateScope && operate())),
}));
vi.mock("../../state/filesystem", () => ({
  filesystemEnvironment: { listFolders: () => "list", scanFolders: () => "scan" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: string | null) => ({
    data:
      query === null
        ? null
        : {
            folders:
              query === "list"
                ? [{ ...tracked, state: "git" }]
                : [{ path: "/work/lib", name: "lib", source: "code-workspace" }],
          },
    refresh: vi.fn(),
  }),
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { update: "project.update" } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "project.update" ? update : vi.fn()),
}));

async function withSheet(
  mode: "empty" | "editable" | "read-only",
  test: (sheet: HTMLElement) => Promise<void>,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  operate.mockReturnValue(mode !== "read-only");
  readFiles.mockReturnValue(mode !== "empty");
  update.mockReset().mockResolvedValue({ _tag: "Success" });
  prompt.mockReset();
  confirm.mockReset();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={vi.fn()}
          environmentId={environmentId}
          projectId={projectId}
          project={{
            id: projectId,
            environmentId,
            title: "app",
            workspaceRoot: "/work/app",
            trackedFolders: mode === "empty" ? [] : [tracked],
            defaultModelSelection: null,
            repositoryIdentity: null,
            scripts: [],
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
          }}
          snapshot={{
            projectId,
            config: null,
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
        />,
      ),
    );
    await test(container.querySelector<HTMLElement>('[role="dialog"]')!);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
}

function button(sheet: HTMLElement, label: string) {
  return sheet.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}

it("adds the first folder by absolute path without filesystem read access", async () => {
  await withSheet("empty", async (sheet) => {
    expect(sheet.textContent).toContain("/work/app");
    await act(async () => button(sheet, "Add another folder").click());
    await act(async () => prompt.mock.calls[0]![0].onConfirm("/work/tools"));
    expect(update).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, trackFolders: [{ name: "tools", path: "/work/tools" }] },
    });
  });
});

it("adds a workspace suggestion using the same project update", async () => {
  await withSheet("editable", async (sheet) => {
    await act(async () => button(sheet, "Add lib").click());
    expect(update).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, trackFolders: [{ name: "lib", path: "/work/lib" }] },
    });
  });
});

it("only untracks the selected folder after confirmation", async () => {
  await withSheet("editable", async (sheet) => {
    await act(async () => button(sheet, "Remove api from the project").click());
    expect(update).not.toHaveBeenCalled();
    await act(async () => confirm.mock.calls[0]![0].onConfirm());
    expect(update).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, untrackFolders: [tracked.path] },
    });
  });
});

it("disables suggested, manual and removal actions for a read-only session", async () => {
  await withSheet("read-only", async (sheet) => {
    for (const text of ["Repositories", "/work/app", tracked.path, "Git repository"]) {
      expect(sheet.textContent).toContain(text);
    }
    for (const label of ["Add lib", "Add another folder", "Remove api from the project"]) {
      expect(button(sheet, label).disabled).toBe(true);
    }
  });
});
