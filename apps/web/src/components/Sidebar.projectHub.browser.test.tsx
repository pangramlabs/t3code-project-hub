import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
const configs = vi.hoisted(() => new Map<EnvironmentId, EnvironmentServerConfig>());
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      serverConfigsAtom: Atom.make(configs),
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("opens Project Hub on the canonical deduplicated hub-capable member in a mixed-version group", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = {
      ...project("demo-primary"),
      workspaceRoot: "/local/demo-repo",
      repositoryIdentity,
    };
    const staleDev1Duplicate = {
      ...project("demo-dev1-stale"),
      environmentId: dev1,
      workspaceRoot: "/remote/demo-repo",
      repositoryIdentity: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const canonicalDev1Copy = {
      ...project("demo-dev1-canonical"),
      environmentId: dev1,
      workspaceRoot: "/remote/demo-repo",
      repositoryIdentity: {
        ...repositoryIdentity,
        rootPath: "/remote/demo-repo",
      },
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, staleDev1Duplicate, canonicalDev1Copy]);
    configs.set(primary, {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig);
    configs.set(dev1, {
      environment: { capabilities: { projectHub: true } },
    } as unknown as EnvironmentServerConfig);
    const primaryThread = makeThreadFixture({
      environmentId: primary,
      id: ThreadId.make("primary-thread"),
      projectId: primaryCopy.id,
      title: "primary work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([primaryThread]);
    const threadRef = scopeThreadRef(primary, primaryThread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: primaryThread,
      defaultProjectRef: scopeProjectRef(primary, primaryCopy.id),
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const navigateSpy = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(
      screen.getByRole("button", { name: "Open Project Hub for acme/demo-repo" }).first(),
    );

    expect(navigateSpy).toHaveBeenCalledExactlyOnceWith({
      to: "/project-hub/$environmentId/$projectId",
      params: {
        environmentId: dev1,
        projectId: canonicalDev1Copy.id,
      },
    });
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them

/** Elements that poke out of the card, which would paint over the card next to it. */
