import { AuthSourceControlWriteScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsRef } from "@t3tools/contracts/git";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  environmentConnected: true,
  projectHubCapability: false,
  projectHubEnabled: false,
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/components/projectHub/projectHubUtils"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    projectHubSummariesAcrossAtom: ((key: string) => {
      const envIds = JSON.parse(key) as string[];
      const map = new Map<string, { readonly enabled: boolean }>();
      if (state.projectHubEnabled && envIds.includes("environment")) {
        map.set("environment:project", { enabled: true });
      }
      return Atom.make(map);
    }) as never,
  };
});

vi.mock(import("~/state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: () =>
    state.environmentConnected ? [EnvironmentId.make("environment")] : [],
}));

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
  };
});

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
  environmentConnected?: boolean;
  projectHubCapability?: boolean;
  projectHubEnabled?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.environmentConnected = input.environmentConnected ?? true;
  state.projectHubCapability = input.projectHubCapability ?? false;
  state.configAtom = Atom.make(
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: {
            capabilities: { pullRequests: true, projectHub: state.projectHubCapability },
          },
        }
      : undefined,
  );
  state.projectHubEnabled = input.projectHubEnabled ?? false;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: false,
          workingTree: { rootPath: input.workspaceRoot, files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: placement,
        detailsCardPlacement: placement,
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        {...(draftId ? { draftId } : {})}
        composerDraftTarget={draftId ?? threadRef}
        worktreePath={
          worktreePath !== undefined
            ? worktreePath
            : draftEnvMode === undefined
              ? state.folder
              : null
        }
        isServerThread={draftEnvMode === undefined}
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={withScripts ? [] : undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={isGitRepo}
        offersWorkspaceModes={offersWorkspaceModes}
        forceNewWorktree={forceNewWorktree}
        envLocked={draftEnvMode === undefined}
        availableEnvironments={onMachines ? machines : []}
        {...(onMachines ? { onEnvironmentChange: noop } : {})}
        onEnvModeChange={noop}
        envMode={draftEnvMode ?? "local"}
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
        taskList={null}
      />
    </ChatCanvasContext>
  );
}

it("shows Enable Project Hub / Open Project Hub in the workspace section when capabilities.projectHub is true and hides it otherwise or on No project", async () => {
  // Hidden when capability is absent.
  {
    using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
    await using _screen = await render(<Panel fixture={fixture} />);
    await expect.element(page.getByRole("button", { name: /Project Hub/ })).not.toBeInTheDocument();
  }

  // Hidden on scratch ("No project") threads even when capability is present.
  {
    using fixture = setup({
      workspaceRoot: SCRATCH_ROOT,
      folder: `${SCRATCH_ROOT}/thread`,
      projectHubCapability: true,
    });
    await using _screen = await render(<Panel fixture={fixture} />);
    await expect.element(page.getByRole("button", { name: /Project Hub/ })).not.toBeInTheDocument();
  }

  // Shows "Enable Project Hub" when not yet enabled and navigates to the Project Hub route.
  {
    using fixture = setup({
      workspaceRoot: "/work/plain",
      folder: "/work/plain",
      projectHubCapability: true,
      projectHubEnabled: false,
    });
    await using screen = await render(<Panel fixture={fixture} />);
    const enableButton = page.getByRole("button", { name: "Enable Project Hub" });
    await expect.element(enableButton).toBeVisible();
    await enableButton.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/environment/project");
    });
  }

  // Hidden when the environment is disconnected even if cached capabilities.projectHub is true.
  {
    using fixture = setup({
      workspaceRoot: "/work/plain",
      folder: "/work/plain",
      environmentConnected: false,
      projectHubCapability: true,
      projectHubEnabled: true,
    });
    await using _screen = await render(<Panel fixture={fixture} />);
    await expect.element(page.getByRole("button", { name: /Project Hub/ })).not.toBeInTheDocument();
  }

  // Shows "Open Project Hub" when Hub is already enabled.
  {
    using fixture = setup({
      workspaceRoot: "/work/plain",
      folder: "/work/plain",
      projectHubCapability: true,
      projectHubEnabled: true,
    });
    await using _screen = await render(<Panel fixture={fixture} />);
    await expect.element(page.getByRole("button", { name: "Open Project Hub" })).toBeVisible();
  }
});
