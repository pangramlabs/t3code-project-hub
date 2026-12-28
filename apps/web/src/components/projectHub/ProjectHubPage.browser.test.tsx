import { RegistryContext } from "@effect/atom-react";
import { resetProjectHubCatchUpStoreForTests } from "@t3tools/client-runtime/project-hub-catch-up";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  type ProjectHubCatchUpBrief,
  type ProjectHubSnapshot,
  type ProjectHubSummary,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { StrictMode, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { Project } from "../../types";

const LOCAL_ENV_ID = EnvironmentId.make("env-local-mac");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote-devbox");
const LOCAL_PROJECT_ID = ProjectId.make("proj-local-repo");
const REMOTE_PROJECT_ID = ProjectId.make("proj-remote-repo");
const ENV_ID = EnvironmentId.make("env-hub-page");
const PROJECT_ID = ProjectId.make("proj-hub-page");

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const navigateSpy = vi.fn();
const acknowledgeVisitSpy = vi.fn();
const enableHubSpy = vi.fn();
const disableHubSpy = vi.fn();
const updateProjectSpy = vi.fn();
let pendingAcknowledge: Deferred<{ readonly _tag: "Success"; readonly value: unknown }> | null =
  null;

let mockRouteParams = {
  environmentId: LOCAL_ENV_ID as string,
  projectId: LOCAL_PROJECT_ID as string,
};
let mockRouteSearch: {
  readonly tab?: "inbox" | "threads" | "board" | "memory" | "artifacts" | "automation";
} = {};
let mockNavigationKey = "";
let mockSnapshot: ProjectHubSnapshot | null = null;
let mockProjectOverride: Project | null | undefined = undefined;
let mockCanEditProject = true;
let mockProjectGroups: SidebarProjectSnapshot[] = [];
let mockServerConfigs = new Map<EnvironmentId, unknown>();
let mockSummariesByEnv = new Map<EnvironmentId, ReadonlyArray<ProjectHubSummary>>();

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useParams: (() => mockRouteParams) as never,
  useSearch: (() => mockRouteSearch) as never,
  useLocation: (() => mockNavigationKey) as never,
  useNavigate: (() => navigateSpy) as never,
  Link: (({
    children,
    to,
    params,
    search,
  }: {
    readonly children?: ReactNode;
    readonly to?: string;
    readonly params?: Record<string, string>;
    readonly search?: Record<string, unknown>;
  }) => (
    <a
      data-to={to}
      data-params={params ? JSON.stringify(params) : undefined}
      data-search={search ? JSON.stringify(search) : undefined}
    >
      {children}
    </a>
  )) as never,
}));

vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => vi.fn(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({})) as never,
}));

vi.mock(import("../../hooks/useSidebarProjectGroups"), () => ({
  useSidebarProjectGroups: () => mockProjectGroups,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (({
    environmentId,
    projectId,
  }: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
  }) => {
    if (mockProjectOverride !== undefined) return mockProjectOverride;
    return {
      id: projectId,
      environmentId,
      title: "t3code",
      workspaceRoot: "/workspace/t3code",
    };
  }) as never,
  useProjects: () => (mockProjectOverride ? [mockProjectOverride] : []),
  useQuietThreadShell: () => null,
  useServerConfigs: (() => mockServerConfigs) as never,
  useThreadShellsForProjectRefs: () => [],
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => mockCanEditProject,
  readEnvironmentScope: () => mockCanEditProject,
}));

vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => async (payload: unknown) => {
    updateProjectSpy(payload);
    return { _tag: "Success" as const, value: undefined };
  }) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => [LOCAL_ENV_ID, REMOTE_ENV_ID],
  useEnvironmentIdentities: () => [
    { environmentId: LOCAL_ENV_ID, label: "MacBook" },
    { environmentId: REMOTE_ENV_ID, label: "Devbox" },
  ],
  useEnvironmentProviders: () => new Map(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data:
      mockSnapshot === null ? undefined : { status: "supported" as const, snapshot: mockSnapshot },
    error: null,
  })) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const allowPermission = ReactivityAtom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSummariesLive: (({ environmentId }: { environmentId: EnvironmentId }) =>
        Atom.make(
          AsyncResult.success({
            summaries: mockSummariesByEnv.get(environmentId) ?? [],
          }),
        )) as never,
      projectHubAcknowledgeVisit: {
        ...actual.serverEnvironment.projectHubAcknowledgeVisit,
        __mockKind: "acknowledgeVisit",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubEnable: {
        ...actual.serverEnvironment.projectHubEnable,
        __mockKind: "enableHub",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubDisable: {
        ...actual.serverEnvironment.projectHubDisable,
        __mockKind: "disableHub",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubUpdateConfig: {
        ...actual.serverEnvironment.projectHubUpdateConfig,
        __mockKind: "updateConfig",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubArtifactShareList: {
        ...actual.serverEnvironment.projectHubArtifactShareList,
        __mockKind: "artifactShareList",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubArtifactShareGet: {
        ...actual.serverEnvironment.projectHubArtifactShareGet,
        __mockKind: "artifactShareGet",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubArtifactSharePublish: {
        ...actual.serverEnvironment.projectHubArtifactSharePublish,
        __mockKind: "artifactSharePublish",
        permissionAtom: () => allowPermission,
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "acknowledgeVisit") {
      acknowledgeVisitSpy(payload);
      if (pendingAcknowledge !== null) {
        return await pendingAcknowledge.promise;
      }
      return {
        _tag: "Success" as const,
        value: {
          wasSuppressed: false,
          dndPaused: false,
          pausedUntil: null,
          lastUserVisitAt: "2026-11-28T15:00:00.000Z",
          previousVisitAt: null,
          brief: null,
          config: null,
        },
      };
    }
    if (cmd?.__mockKind === "enableHub") {
      enableHubSpy(payload);
      return { _tag: "Success" as const, value: {} };
    }
    if (cmd?.__mockKind === "disableHub") {
      disableHubSpy(payload);
      return { _tag: "Success" as const, value: {} };
    }
    if (cmd?.__mockKind === "artifactShareGet") {
      return { _tag: "Success" as const, value: { share: null, relayConnected: true } };
    }
    if (cmd?.__mockKind === "artifactShareList") {
      return { _tag: "Success" as const, value: { shares: [], relayConnected: true } };
    }
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

vi.mock(import("../ui/sidebar"), () => ({
  SidebarInset: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock(import("./ProjectHubThreadsTab"), () => ({
  ProjectHubThreadsTab: () => <div data-testid="threads-tab">Threads Tab Stub</div>,
}));

vi.mock(import("./ProjectHubBoardTab"), () => ({
  ProjectHubBoardTab: () => <div data-testid="board-tab">Board Tab</div>,
}));

vi.mock(import("./ProjectHubEmbeddedThread"), () => ({
  ProjectHubEmbeddedThread: () => <div data-testid="embedded-thread">Embedded Thread Stub</div>,
}));

import { ProjectHubPage, ProjectHubSplitWorkspace } from "./ProjectHubPage";
import { projectHubTabFocusRequestAtom, requestProjectHubTabFocus } from "./projectHubUtils";

function makeProject(overrides: Partial<Project>): Project {
  return {
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    title: "t3code",
    workspaceRoot: "/workspace/t3code",
    repositoryIdentity: {
      canonicalKey: "github.com/t3/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/t3/t3code.git",
      },
    },
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

function makeSnapshot(projectId: ProjectId, enabled: boolean): ProjectHubSnapshot {
  const now = "2026-11-28T15:00:00.000Z";
  return {
    projectId,
    config: enabled
      ? {
          projectId,
          enabled: true,
          goal: "Coordinate multi-env repo",
          coordinatorThreadId: null,
          coordinatorModelSelection: null,
          workerModelPreferences: { implementation: null, review: null },
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: null,
          },
          dreamConfig: {
            enabled: false,
            modelSelection: null,
            idleMinutes: 30,
            minEvents: 5,
            lastDreamAt: null,
          },
          rotationConfig: {
            enabled: true,
            maxTurnsBeforeRotate: 40,
            maxHoursBeforeRotate: 24,
            lastRotatedAt: null,
            rotationCount: 0,
          },
          reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
          allowCrossProjectMessages: true,
          maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
          inboxCoalesceMs: 1000,
          createdAt: now,
          updatedAt: now,
        }
      : null,
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    inboxCounts: { ...DEFAULT_PROJECT_INBOX_STATUS_COUNTS },
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

function makeBrief(): ProjectHubCatchUpBrief {
  return {
    since: "2026-11-28T02:00:00.000Z",
    generatedAt: "2026-11-28T14:00:00.000Z",
    triggeredBy: "quiet_hours",
    pausedUntil: "2099-11-28T18:00:00.000Z",
    completedTasks: [
      {
        id: "task-1",
        seq: 7,
        title: "Preserve catch-up brief across StrictMode",
        status: "completed",
        resultSummary: "Verified on narrow viewport",
        linkedPrUrl: null,
        updatedAt: "2026-11-28T13:00:00.000Z",
      },
    ],
    completedTasksTotal: 1,
    blockedOrFailedTasks: [],
    blockedOrFailedTasksTotal: 0,
    unreadOutbox: [],
    unreadOutboxTotal: 0,
    recentDecisionsAndReviews: [],
    recentDecisionsAndReviewsTotal: 0,
    mergedPullRequests: [],
    mergedPullRequestsTotal: 0,
  };
}

function makeCatchUpSnapshot(): ProjectHubSnapshot {
  const now = "2026-11-28T14:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship reliable catch-up brief",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
        dndPausedUntil: "2099-11-28T18:00:00.000Z",
      },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 40,
        maxHoursBeforeRotate: 24,
        lastRotatedAt: null,
        rotationCount: 0,
      },
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      inboxCoalesceMs: 5_000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    inboxCounts: DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    serverTimeZone: "UTC",
    revision: 1,
  };
}

function makeSummary(projectId: ProjectId, enabled: boolean): ProjectHubSummary {
  return {
    projectId,
    enabled,
    goal: "",
    coordinatorThreadId: null,
    unreadOutboxCount: 0,
    urgentUnreadCount: 0,
    unreadUrgentOutbox: [],
    readyTaskCount: 0,
    claimedTaskCount: 0,
    blockedTaskCount: 0,
    pendingInboxCount: 0,
  };
}

function resetCatchUpTestState() {
  resetProjectHubCatchUpStoreForTests();
  acknowledgeVisitSpy.mockClear();
  updateProjectSpy.mockClear();
  pendingAcknowledge = null;
  mockProjectOverride = undefined;
  mockCanEditProject = true;
  mockServerConfigs = new Map([
    [ENV_ID, { environment: { capabilities: { projectHubFederation: true } } }],
  ]);
}

function setupMultiEnvFixtures() {
  resetProjectHubCatchUpStoreForTests();
  acknowledgeVisitSpy.mockClear();
  pendingAcknowledge = null;
  const localProject = makeProject({
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    workspaceRoot: "/Users/dev/t3code",
  });
  const remoteProject = makeProject({
    id: REMOTE_PROJECT_ID,
    environmentId: REMOTE_ENV_ID,
    workspaceRoot: "/srv/t3code",
  });
  mockProjectGroups = buildSidebarProjectSnapshots({
    projects: [localProject, remoteProject],
    settings: {
      sidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingOverrides: {},
    },
    primaryEnvironmentId: LOCAL_ENV_ID,
    resolveEnvironmentLabel: (envId) => (envId === REMOTE_ENV_ID ? "Devbox" : "MacBook"),
  });
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
    [REMOTE_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockSummariesByEnv = new Map([
    [LOCAL_ENV_ID, [makeSummary(LOCAL_PROJECT_ID, false)]],
    [REMOTE_ENV_ID, [makeSummary(REMOTE_PROJECT_ID, true)]],
  ]);
}

it("renders the breadcrumb environment switcher on multi-env Project Hub onboarding and switches environments in one click", async () => {
  navigateSpy.mockClear();
  setupMultiEnvFixtures();
  mockRouteParams = { environmentId: LOCAL_ENV_ID, projectId: LOCAL_PROJECT_ID };
  mockRouteSearch = { tab: "board" };
  mockSnapshot = makeSnapshot(LOCAL_PROJECT_ID, false);

  await using _screen = await render(<ProjectHubPage />);

  const switcher = page.getByRole("button", {
    name: "Switch Project Hub environment (MacBook)",
  });
  await expect.element(switcher).toBeVisible();
  await userEvent.click(switcher);

  await expect.element(page.getByRole("menuitem", { name: /MacBook/ })).toBeVisible();
  const devboxItem = page.getByRole("menuitem", { name: /Devbox/ });
  await expect.element(devboxItem).toBeVisible();
  await expect.element(page.getByText("Enabled", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Not enabled", { exact: true })).toBeVisible();

  await userEvent.click(devboxItem);
  expect(navigateSpy).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: {
      environmentId: REMOTE_ENV_ID,
      projectId: REMOTE_PROJECT_ID,
    },
    search: { tab: "board" },
  });
});

it("renders the breadcrumb environment switcher in enabled split-workspace view and hides it when only one environment supports Project Hub", async () => {
  navigateSpy.mockClear();
  setupMultiEnvFixtures();
  mockRouteParams = { environmentId: REMOTE_ENV_ID, projectId: REMOTE_PROJECT_ID };
  mockRouteSearch = {};
  mockSnapshot = makeSnapshot(REMOTE_PROJECT_ID, true);

  {
    await using _screen = await render(<ProjectHubPage />);
    const switcher = page.getByRole("button", {
      name: "Switch Project Hub environment (Devbox)",
    });
    await expect.element(switcher).toBeVisible();
  }

  // Disable Project Hub capability on local -> only one hub-capable environment remains -> switcher hidden.
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: false } } }],
    [REMOTE_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);

  {
    await using _screen = await render(<ProjectHubPage />);
    await expect
      .element(page.getByRole("button", { name: /Switch Project Hub environment/ }))
      .not.toBeInTheDocument();
  }
});

it("keeps the environment switcher visible on narrow screens when starting on the Workspace pane", async () => {
  await page.viewport(640, 800);
  navigateSpy.mockClear();
  setupMultiEnvFixtures();
  mockRouteParams = { environmentId: REMOTE_ENV_ID, projectId: REMOTE_PROJECT_ID };
  mockRouteSearch = { tab: "board" };
  mockSnapshot = makeSnapshot(REMOTE_PROJECT_ID, true);

  await using _screen = await render(<ProjectHubPage />);

  const switcher = page.getByRole("button", {
    name: "Switch Project Hub environment (Devbox)",
  });
  await expect.element(switcher).toBeVisible();
  await userEvent.click(switcher);

  const macbookItem = page.getByRole("menuitem", { name: /MacBook/ });
  await expect.element(macbookItem).toBeVisible();
  await userEvent.click(macbookItem);
  expect(navigateSpy).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: {
      environmentId: LOCAL_ENV_ID,
      projectId: LOCAL_PROJECT_ID,
    },
    search: { tab: "board" },
  });
});

it("preserves in-flight Catch-Up Brief under StrictMode double-mount and switches narrow layout to Workspace Overview", async () => {
  resetCatchUpTestState();
  await page.viewport(390, 844);
  pendingAcknowledge = createDeferred();
  const brief = makeBrief();

  await using _screen = await render(
    <StrictMode>
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubSplitWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          projectName="T3 Code"
          workspaceRoot="/tmp/t3code"
          snapshot={makeCatchUpSnapshot()}
          navigationKey="nav-1"
          focusRequest={null}
          environmentOptions={[]}
          onSelectEnvironment={() => {}}
        />
      </div>
    </StrictMode>,
  );

  // StrictMode double-mount must fire only one visit acknowledgement RPC.
  expect(acknowledgeVisitSpy).toHaveBeenCalledTimes(1);

  // Resolve the in-flight RPC AFTER StrictMode cleanup + remount.
  pendingAcknowledge.resolve({
    _tag: "Success",
    value: {
      wasSuppressed: true,
      dndPaused: true,
      pausedUntil: brief.pausedUntil,
      lastUserVisitAt: brief.generatedAt,
      previousVisitAt: brief.since,
      brief,
      config: null,
    },
  });

  // Narrow viewport switches from Coordinator pane to Workspace/Overview pane so brief is visible.
  await expect.element(page.getByText("Catch-Up Brief")).toBeVisible();
  await expect
    .element(page.getByText("#7 Preserve catch-up brief across StrictMode"))
    .toBeVisible();
});

it("preserves Catch-Up Brief when requestedTab changes while acknowledgeVisit is still pending", async () => {
  resetCatchUpTestState();
  await page.viewport(1280, 900);
  pendingAcknowledge = createDeferred();
  const brief = makeBrief();
  const snapshot = makeCatchUpSnapshot();

  await using screen = await render(
    <StrictMode>
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubSplitWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          projectName="T3 Code"
          workspaceRoot="/tmp/t3code"
          snapshot={snapshot}
          requestedTab={undefined}
          navigationKey="nav-1"
          focusRequest={null}
          environmentOptions={[]}
          onSelectEnvironment={() => {}}
        />
      </div>
    </StrictMode>,
  );

  expect(acknowledgeVisitSpy).toHaveBeenCalledTimes(1);

  // Change requestedTab while RPC is still pending.
  await screen.rerender(
    <StrictMode>
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubSplitWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          projectName="T3 Code"
          workspaceRoot="/tmp/t3code"
          snapshot={snapshot}
          requestedTab="board"
          navigationKey="nav-2"
          focusRequest={null}
          environmentOptions={[]}
          onSelectEnvironment={() => {}}
        />
      </div>
    </StrictMode>,
  );

  // Resolve the original in-flight RPC after the tab change.
  pendingAcknowledge.resolve({
    _tag: "Success",
    value: {
      wasSuppressed: true,
      dndPaused: true,
      pausedUntil: brief.pausedUntil,
      lastUserVisitAt: brief.generatedAt,
      previousVisitAt: brief.since,
      brief,
      config: null,
    },
  });

  // Stays on Board tab (does not yank away), shows Brief badge on Inbox, and preserves brief!
  await expect.element(page.getByTestId("board-tab")).toBeVisible();
  await expect.element(page.getByText("Brief")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: /Inbox/i }));
  await expect.element(page.getByText("Catch-Up Brief")).toBeVisible();
  await expect
    .element(page.getByText("#7 Preserve catch-up brief across StrictMode"))
    .toBeVisible();
});

const HUB_LAYOUT_STORAGE_KEYS = [
  "t3code.projectHub.workspaceWidth",
  "t3code.projectHub.artifactListWidth",
  "t3code.projectHub.memoryListWidth",
];
// Every Hub split keeps 360px for the pane beside the resizable one.
const HUB_CONTENT_MIN_WIDTH = 360;

it.each([
  { viewport: 768, sidebar: false, splitsPage: false, splitsList: true },
  { viewport: 1024, sidebar: true, splitsPage: false, splitsList: true },
  // A 780px Hub row fits both page minimums exactly, leaving the divider nowhere to go.
  { viewport: 1036, sidebar: true, splitsPage: false, splitsList: true },
  { viewport: 1280, sidebar: true, splitsPage: true, splitsList: false },
  // A half-width Workspace (591px) fits both list minimums but not room for the divider to move.
  { viewport: 1440, sidebar: true, splitsPage: true, splitsList: false },
  { viewport: 1440, sidebar: false, splitsPage: true, splitsList: true },
])(
  "splits Hub panes at $viewport px (sidebar: $sidebar) only where both minimums fit",
  async ({ viewport, sidebar, splitsPage, splitsList }) => {
    resetCatchUpTestState();
    for (const key of HUB_LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
    await page.viewport(viewport, 900);
    try {
      for (const [tab, listLabel] of [
        ["artifacts", "Resize artifact list"],
        ["memory", "Resize memory file list"],
      ] as const) {
        await using screen = await render(
          <div className="flex h-screen w-screen">
            {sidebar ? <div style={{ width: 256, flexShrink: 0 }} /> : null}
            <div className="flex min-w-0 flex-1 flex-col">
              <ProjectHubSplitWorkspace
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectName="T3 Code"
                workspaceRoot="/tmp/t3code"
                snapshot={makeCatchUpSnapshot()}
                requestedTab={tab}
                navigationKey={`layout-${tab}`}
                focusRequest={null}
                environmentOptions={[]}
                onSelectEnvironment={() => {}}
              />
            </div>
          </div>,
        );
        const workspaceHandle = screen.getByRole("separator", { name: "Resize Project Workspace" });
        const listHandle = screen.getByRole("separator", { name: listLabel });
        const paneToggle = screen.getByRole("group", { name: "Project Hub pane" });
        if (splitsPage) {
          await expect.element(workspaceHandle).toBeInTheDocument();
          await expect.element(paneToggle).not.toBeInTheDocument();
        } else {
          await expect.element(workspaceHandle).not.toBeInTheDocument();
          await expect.element(paneToggle).toBeVisible();
        }
        if (splitsList) await expect.element(listHandle).toBeInTheDocument();
        else await expect.element(listHandle).not.toBeInTheDocument();

        for (const handle of screen.container.querySelectorAll<HTMLElement>('[role="separator"]')) {
          const pane = handle.parentElement!;
          const row = pane.parentElement!;
          const paneWidth = pane.getBoundingClientRect().width;
          const min = Number(handle.getAttribute("aria-valuemin"));
          const max = Number(handle.getAttribute("aria-valuemax"));
          expect(max - min).toBeGreaterThanOrEqual(48);
          expect(paneWidth).toBeGreaterThanOrEqual(min);
          expect(row.clientWidth - paneWidth).toBeGreaterThanOrEqual(HUB_CONTENT_MIN_WIDTH);
        }
      }
    } finally {
      for (const key of HUB_LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
      await page.viewport(1280, 900);
    }
  },
);

it("shows disabled state with preserved goal and Enable Project Hub action after turning off a Hub", async () => {
  resetCatchUpTestState();
  enableHubSpy.mockClear();
  disableHubSpy.mockClear();

  mockRouteParams = {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
  };
  mockRouteSearch = {};
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockProjectGroups = [];
  mockSummariesByEnv = new Map([[LOCAL_ENV_ID, []]]);
  mockSnapshot = {
    ...makeCatchUpSnapshot(),
    projectId: LOCAL_PROJECT_ID,
    config: {
      ...makeCatchUpSnapshot().config!,
      projectId: LOCAL_PROJECT_ID,
      enabled: false,
      handoffTombstone: null,
      goal: "Ship clean Hub disable",
    },
  };

  await using screen = await render(<ProjectHubPage />);

  await expect.element(screen.getByText("Project Hub is turned off")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Coordinator wakes and scheduled timers are paused. Your Memory, Board, Artifacts, and settings are preserved and will be restored when you enable the Hub again.",
      ),
    )
    .toBeVisible();
  await expect
    .element(screen.getByLabelText("Project Goal (optional)"))
    .toHaveValue("Ship clean Hub disable");

  const enableButton = screen.getByRole("button", { name: "Enable Project Hub" });
  await expect.element(enableButton).toBeVisible();
  await userEvent.click(enableButton);

  expect(enableHubSpy).toHaveBeenCalledTimes(1);
  expect(enableHubSpy).toHaveBeenLastCalledWith({
    environmentId: LOCAL_ENV_ID,
    input: {
      projectId: LOCAL_PROJECT_ID,
      goal: "Ship clean Hub disable",
      createCoordinatorThread: true,
    },
  });
});

it("shows custom project icon in the Hub header and supports quick rename and icon editing", async () => {
  resetCatchUpTestState();
  const customProject = makeProject({
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    title: "Pangram Verify",
    hasCustomTitle: true,
    workspaceRoot: "/workspace/pangram",
    projectIcon: { kind: "emoji", emoji: "🚀" },
  });
  mockProjectOverride = customProject;
  mockRouteParams = {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
  };
  mockRouteSearch = {};
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockProjectGroups = buildSidebarProjectSnapshots({
    projects: [customProject],
    settings: {
      sidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingOverrides: {},
    },
    primaryEnvironmentId: LOCAL_ENV_ID,
    resolveEnvironmentLabel: () => "MacBook",
  });
  mockSummariesByEnv = new Map([[LOCAL_ENV_ID, [makeSummary(LOCAL_PROJECT_ID, true)]]]);
  mockSnapshot = makeSnapshot(LOCAL_PROJECT_ID, true);

  await using screen = await render(<ProjectHubPage />);

  const customizeButton = screen.getByRole("button", { name: "Customize Pangram Verify" });
  await expect.element(customizeButton).toBeVisible();
  await expect.element(customizeButton).toHaveTextContent("🚀Pangram Verify");

  await userEvent.click(customizeButton);

  const nameInput = page.getByLabelText("Project name");
  await expect.element(nameInput).toHaveValue("Pangram Verify");
  await userEvent.clear(nameInput);
  await userEvent.type(nameInput, "Pangram QA");
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));

  expect(updateProjectSpy).toHaveBeenCalledWith({
    environmentId: LOCAL_ENV_ID,
    input: {
      projectId: LOCAL_PROJECT_ID,
      title: "Pangram QA",
    },
  });

  // Reopen and pick a new icon via the existing ProjectIconPickerDialog.
  await userEvent.click(customizeButton);
  await userEvent.click(page.getByRole("button", { name: "Choose icon" }));
  await expect.element(page.getByText("Choose project icon")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Save icon" }));

  expect(updateProjectSpy).toHaveBeenLastCalledWith({
    environmentId: LOCAL_ENV_ID,
    input: {
      projectId: LOCAL_PROJECT_ID,
      faviconPath: null,
      projectIcon: { kind: "emoji", emoji: "🚀" },
    },
  });

  // Reopen and reset the icon back to automatic.
  await userEvent.click(customizeButton);
  await userEvent.click(page.getByRole("button", { name: "Reset project icon to default" }));
  expect(updateProjectSpy).toHaveBeenLastCalledWith({
    environmentId: LOCAL_ENV_ID,
    input: {
      projectId: LOCAL_PROJECT_ID,
      faviconPath: null,
      projectIcon: null,
    },
  });
});

it("falls back cleanly in the Hub header when project metadata has not loaded yet", async () => {
  resetCatchUpTestState();
  mockProjectOverride = null;
  mockRouteParams = {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
  };
  mockRouteSearch = {};
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockProjectGroups = [];
  mockSummariesByEnv = new Map([[LOCAL_ENV_ID, [makeSummary(LOCAL_PROJECT_ID, true)]]]);
  mockSnapshot = makeSnapshot(LOCAL_PROJECT_ID, true);

  await using screen = await render(<ProjectHubPage />);

  await expect
    .element(
      screen
        .getByRole("navigation", { name: "Project Hub breadcrumb" })
        .getByText(LOCAL_PROJECT_ID),
    )
    .toBeVisible();
  expect(screen.container.querySelector(`[aria-label="Customize ${LOCAL_PROJECT_ID}"]`)).toBeNull();
});

it("unmounts any open non-enabled Hub header popover draft when navigating to another project", async () => {
  resetCatchUpTestState();
  const projectA = makeProject({
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    title: "Project Alpha",
    hasCustomTitle: true,
    workspaceRoot: "/workspace/alpha",
  });
  const projectB = makeProject({
    id: REMOTE_PROJECT_ID,
    environmentId: REMOTE_ENV_ID,
    title: "Project Beta",
    hasCustomTitle: true,
    workspaceRoot: "/workspace/beta",
  });
  mockProjectOverride = projectA;
  mockRouteParams = {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
  };
  mockRouteSearch = {};
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
    [REMOTE_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockProjectGroups = buildSidebarProjectSnapshots({
    projects: [projectA, projectB],
    settings: {
      sidebarProjectGroupingMode: "separate",
      sidebarProjectGroupingOverrides: {},
    },
    primaryEnvironmentId: LOCAL_ENV_ID,
    resolveEnvironmentLabel: (envId) => (envId === REMOTE_ENV_ID ? "Devbox" : "MacBook"),
  });
  mockSummariesByEnv = new Map([
    [LOCAL_ENV_ID, [makeSummary(LOCAL_PROJECT_ID, false)]],
    [REMOTE_ENV_ID, [makeSummary(REMOTE_PROJECT_ID, false)]],
  ]);
  mockSnapshot = makeSnapshot(LOCAL_PROJECT_ID, false);

  await using screen = await render(<ProjectHubPage />);

  await userEvent.click(screen.getByRole("button", { name: "Customize Project Alpha" }));
  const draftInput = page.getByLabelText("Project name");
  await expect.element(draftInput).toHaveValue("Project Alpha");
  await userEvent.clear(draftInput);
  await userEvent.type(draftInput, "Stale Alpha Draft");

  // Navigate to Project Beta while the onboarding header popover is still open.
  mockProjectOverride = projectB;
  mockRouteParams = {
    environmentId: REMOTE_ENV_ID,
    projectId: REMOTE_PROJECT_ID,
  };
  mockSnapshot = makeSnapshot(REMOTE_PROJECT_ID, false);
  await screen.rerender(<ProjectHubPage />);

  await expect.element(page.getByLabelText("Project name")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Customize Project Beta" }));
  await expect.element(page.getByLabelText("Project name")).toHaveValue("Project Beta");
  expect(updateProjectSpy).not.toHaveBeenCalled();
});

it("scopes the Hub Project settings link to the active environment and checkout", async () => {
  resetCatchUpTestState();
  const localMain = makeProject({
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    title: "t3code main",
    workspaceRoot: "/workspace/t3code-main",
  });
  const localAlt = makeProject({
    id: ProjectId.make("proj-local-alt"),
    environmentId: LOCAL_ENV_ID,
    title: "t3code alt",
    workspaceRoot: "/workspace/t3code-alt",
  });
  const remoteMain = makeProject({
    id: REMOTE_PROJECT_ID,
    environmentId: REMOTE_ENV_ID,
    title: "t3code remote",
    workspaceRoot: "/srv/t3code",
  });
  mockProjectGroups = buildSidebarProjectSnapshots({
    projects: [localMain, localAlt, remoteMain],
    settings: {
      sidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingOverrides: {},
    },
    primaryEnvironmentId: LOCAL_ENV_ID,
    resolveEnvironmentLabel: (envId) => (envId === REMOTE_ENV_ID ? "Devbox" : "MacBook"),
  });
  const group = mockProjectGroups[0]!;
  const localAltMember = group.memberProjects.find((member) => member.id === localAlt.id)!;

  // Same-machine multi-checkout: passes project, machine, and checkout.
  mockProjectOverride = localAlt;
  mockRouteParams = { environmentId: LOCAL_ENV_ID, projectId: localAlt.id };
  mockRouteSearch = {};
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
    [REMOTE_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockSummariesByEnv = new Map([
    [LOCAL_ENV_ID, [makeSummary(localAlt.id, true)]],
    [REMOTE_ENV_ID, [makeSummary(REMOTE_PROJECT_ID, true)]],
  ]);
  mockSnapshot = makeSnapshot(localAlt.id, true);

  {
    await using screen = await render(<ProjectHubPage />);
    await userEvent.click(screen.getByRole("button", { name: "Customize t3code alt" }));
    const settingsLink = page.getByText("Project settings").element().closest("a");
    expect(settingsLink?.getAttribute("data-to")).toBe("/settings/projects");
    expect(JSON.parse(settingsLink?.getAttribute("data-search") ?? "{}")).toEqual({
      project: group.projectKey,
      machine: LOCAL_ENV_ID,
      checkout: localAltMember.physicalProjectKey,
    });
  }

  // Single checkout on remote machine: still passes checkout so later same-machine checkouts can't widen edits.
  const remoteMainMember = group.memberProjects.find((member) => member.id === remoteMain.id)!;
  mockProjectOverride = remoteMain;
  mockRouteParams = { environmentId: REMOTE_ENV_ID, projectId: REMOTE_PROJECT_ID };
  mockSnapshot = makeSnapshot(REMOTE_PROJECT_ID, true);

  {
    await using screen = await render(<ProjectHubPage />);
    await userEvent.click(screen.getByRole("button", { name: "Customize t3code remote" }));
    const settingsLink = page.getByText("Project settings").element().closest("a");
    expect(settingsLink?.getAttribute("data-to")).toBe("/settings/projects");
    expect(JSON.parse(settingsLink?.getAttribute("data-search") ?? "{}")).toEqual({
      project: group.projectKey,
      machine: REMOTE_ENV_ID,
      checkout: remoteMainMember.physicalProjectKey,
    });
  }
});

it("lifts expanded artifacts into the clean stage in ProjectHubSplitWorkspace and toggles the right-docked Coordinator", async () => {
  await page.viewport(1440, 900);
  resetCatchUpTestState();
  const baseSnapshot = makeSnapshot(LOCAL_PROJECT_ID, true);
  const htmlArtifact = {
    id: "art-stage-html",
    projectId: LOCAL_PROJECT_ID,
    slug: "stage-chart",
    title: "Stage Chart",
    kind: "html" as const,
    mimeType: "text/html",
    summary: "Expanded stage test",
    tags: [],
    pinned: false,
    currentVersion: 1,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: "2026-11-28T15:00:00.000Z",
    updatedAt: "2026-11-28T15:00:00.000Z",
    archivedAt: null,
  };
  const snapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    artifacts: [htmlArtifact],
  };

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubSplitWorkspace
        environmentId={LOCAL_ENV_ID}
        projectId={LOCAL_PROJECT_ID}
        projectName="t3code"
        workspaceRoot="/workspace/t3code"
        snapshot={snapshot}
        requestedTab="artifacts"
        navigationKey="expanded-stage-test"
        focusRequest={null}
        environmentOptions={[]}
        onSelectEnvironment={vi.fn()}
      />
    </div>,
  );

  // Normal split view shows the Hub section tab strip and Coordinator on the left.
  await expect.element(screen.getByRole("group", { name: "Project Hub sections" })).toBeVisible();
  const coordinatorPane = screen.container.querySelector(
    'section[aria-label="Project Coordinator"]',
  );
  expect(coordinatorPane?.className).toContain("order-1");

  // Click Expand -> enters Expanded Artifact Stage, hides Hub tab strip, docks Coordinator on the right.
  await userEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
  await expect.element(screen.getByRole("button", { name: "Exit expanded view" })).toBeVisible();
  expect(screen.container.querySelector('[data-expanded-artifact-stage="true"]')).not.toBeNull();
  expect(screen.container.querySelector('[aria-label="Project Hub sections"]')).toBeNull();
  expect(coordinatorPane?.className).toContain("order-2");
  expect(coordinatorPane?.className).not.toContain("hidden");

  // Toggle Coordinator off -> full-width 100% artifact canvas.
  await userEvent.click(screen.getByRole("button", { name: "Hide Coordinator" }));
  await expect.element(screen.getByRole("button", { name: "Show Coordinator" })).toBeVisible();
  expect(coordinatorPane?.className).toContain("hidden");

  // Toggle Coordinator back on -> docked on the right again.
  await userEvent.click(screen.getByRole("button", { name: "Show Coordinator" }));
  await expect.element(screen.getByRole("button", { name: "Hide Coordinator" })).toBeVisible();
  expect(coordinatorPane?.className).not.toContain("hidden");

  // Escape exits expanded stage and restores the normal Hub split view.
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("group", { name: "Project Hub sections" })).toBeVisible();
  expect(screen.container.querySelector('[data-expanded-artifact-stage="false"]')).not.toBeNull();
  expect(coordinatorPane?.className).toContain("order-1");
});

it("preserves Command Palette focus requests across the initial Hub loading state until workspace mounts", async () => {
  await page.viewport(1440, 900);
  resetCatchUpTestState();
  mockProjectOverride = undefined;
  mockRouteParams = {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
  };
  mockRouteSearch = { tab: "artifacts" };
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockProjectGroups = [];
  mockSummariesByEnv = new Map();

  const artifact = {
    id: "art-palette-1",
    projectId: LOCAL_PROJECT_ID,
    slug: "palette-spec",
    title: "Palette Spec",
    kind: "markdown" as const,
    mimeType: "text/markdown",
    summary: "Focus request test",
    tags: [],
    pinned: false,
    currentVersion: 1,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: "2026-11-28T15:00:00.000Z",
    updatedAt: "2026-11-28T15:00:00.000Z",
    archivedAt: null,
  };
  const loadedSnapshot: ProjectHubSnapshot = {
    ...makeSnapshot(LOCAL_PROJECT_ID, true),
    artifacts: [artifact],
  };

  // 1. "View shared artifacts" survives initial loading state and activates the Shared collection once loaded.
  {
    const registry = AtomRegistry.make();
    requestProjectHubTabFocus(registry, {
      environmentId: LOCAL_ENV_ID,
      projectId: LOCAL_PROJECT_ID,
      tab: "artifacts",
      artifactCollection: "shared",
    });
    mockSnapshot = null;

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Loading Project Hub...")).toBeVisible();
    // Focus request MUST remain pending while Hub snapshot is still loading.
    expect(registry.get(projectHubTabFocusRequestAtom)).toMatchObject({
      environmentId: LOCAL_ENV_ID,
      projectId: LOCAL_PROJECT_ID,
      tab: "artifacts",
      artifactCollection: "shared",
    });

    mockSnapshot = loadedSnapshot;
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );

    const sharedChip = screen
      .getByRole("group", { name: "Artifact collection" })
      .getByRole("button", { name: /Shared/ });
    await expect.element(sharedChip).toBeVisible();
    await expect.element(sharedChip).toHaveAttribute("aria-pressed", "true");
    await vi.waitFor(() => {
      expect(registry.get(projectHubTabFocusRequestAtom)).toBeNull();
    });
  }

  // 2. "Share current artifact" survives initial loading state and opens the Share popover once loaded.
  {
    const registry = AtomRegistry.make();
    requestProjectHubTabFocus(registry, {
      environmentId: LOCAL_ENV_ID,
      projectId: LOCAL_PROJECT_ID,
      tab: "artifacts",
      openSharePopover: true,
    });
    mockSnapshot = null;

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Loading Project Hub...")).toBeVisible();
    expect(registry.get(projectHubTabFocusRequestAtom)).toMatchObject({
      environmentId: LOCAL_ENV_ID,
      projectId: LOCAL_PROJECT_ID,
      tab: "artifacts",
      openSharePopover: true,
    });

    mockSnapshot = loadedSnapshot;
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );

    await expect.element(page.getByRole("button", { name: "Create share link" })).toBeVisible();
    await vi.waitFor(() => {
      expect(registry.get(projectHubTabFocusRequestAtom)).toBeNull();
    });
  }
});

it("opens Hub directly onto Inbox when unread alerts exist, suppresses duplicate Coordinator questions in split view, and opens Hub Settings from any tab via the pinned gear", async () => {
  await page.viewport(1280, 800);
  const now = "2026-12-10T10:00:00.000Z";
  const baseSnapshot = makeSnapshot(LOCAL_PROJECT_ID, true);
  const snapshotWithUnread: ProjectHubSnapshot = {
    ...baseSnapshot,
    config:
      baseSnapshot.config === null
        ? null
        : {
            ...baseSnapshot.config,
            coordinatorThreadId: ThreadId.make("thread-coord-option-c"),
          },
    outbox: [
      {
        id: "outbox-q-1",
        projectId: LOCAL_PROJECT_ID,
        level: "urgent",
        title: "Approve Option C rollout",
        body: "Confirm shipping Inbox tab #1.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        options: [
          { id: "ship", label: "Ship it", recommended: true },
          { id: "hold", label: "Hold" },
        ],
        answer: null,
        deliverAfter: null,
        deliveredAt: now,
        readAt: null,
        createdAt: now,
      },
    ],
    timers: [
      {
        id: "timer-daily",
        projectId: LOCAL_PROJECT_ID,
        kind: "fixed_time",
        title: "Daily Release Watch",
        promptHint: "Check release health",
        schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "UTC" },
        cancelOnEventKey: null,
        enabled: true,
        nextFireAt: "2099-01-01T09:00:00.000Z",
        lastFiredAt: null,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubSplitWorkspace
        environmentId={LOCAL_ENV_ID}
        projectId={LOCAL_PROJECT_ID}
        projectName="T3 Code"
        workspaceRoot="/tmp/t3code"
        snapshot={snapshotWithUnread}
        navigationKey="option-c-unread-default"
        focusRequest={null}
        environmentOptions={[]}
        onSelectEnvironment={() => {}}
      />
    </div>,
  );

  // Without requestedTab, unread Outbox opens straight onto Inbox (tab #1) and hides duplicate Coordinator question banner in split view.
  await expect.element(screen.getByText("Approve Option C rollout")).toBeVisible();
  expect(screen.getByRole("region", { name: "Coordinator questions" }).query()).toBeNull();

  // Switching to Threads reveals Coordinator questions in the Coordinator pane.
  const tabGroup = screen.getByRole("group", { name: "Project Hub sections" });
  const threadsTab = tabGroup.getByRole("button", { name: /Threads/ });
  await userEvent.click(threadsTab);
  await expect.element(screen.getByRole("region", { name: "Coordinator questions" })).toBeVisible();

  // Pinned Hub settings gear opens Hub Settings sheet (with Project Goal) from Threads without switching tabs.
  await userEvent.click(screen.getByRole("button", { name: "Hub settings" }));
  await expect.element(page.getByText("Hub Settings")).toBeVisible();
  await expect.element(page.getByLabelText("Project goal")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Hub Settings")).not.toBeInTheDocument();
  await expect.element(threadsTab).toHaveAttribute("aria-pressed", "true");
  await userEvent.click(tabGroup.getByRole("button", { name: /Inbox/ }));
  await expect.element(screen.getByText("Approve Option C rollout")).toBeVisible();
});

it("defaults to Inbox after clearing unread, ignores stale focus requests and honors Threads links", async () => {
  await page.viewport(1280, 800);
  resetCatchUpTestState();
  mockProjectOverride = undefined;
  mockRouteParams = {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
  };
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockProjectGroups = [];
  mockSummariesByEnv = new Map();

  const now = "2026-12-10T10:00:00.000Z";
  const baseSnapshot = makeSnapshot(LOCAL_PROJECT_ID, true);
  const snapshotWithUnread: ProjectHubSnapshot = {
    ...baseSnapshot,
    outbox: [
      {
        id: "outbox-p2-2-1",
        projectId: LOCAL_PROJECT_ID,
        level: "attention",
        title: "Fresh unread alert",
        body: "Needs a quick look.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        deliverAfter: null,
        deliveredAt: now,
        readAt: null,
        createdAt: now,
      },
    ],
  };
  const snapshotNoUnread: ProjectHubSnapshot = {
    ...baseSnapshot,
    outbox: [],
  };

  const registry = AtomRegistry.make();

  // 1. Open Hub with unread via ?tab=inbox (as Sidebar does when unread > 0) -> opens Inbox.
  mockRouteSearch = { tab: "inbox" };
  mockNavigationKey = "nav-open-unread";
  mockSnapshot = snapshotWithUnread;
  {
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );
    const tabGroup = screen.getByRole("group", { name: "Project Hub sections" });
    await expect
      .element(tabGroup.getByRole("button", { name: /Inbox/ }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Fresh unread alert")).toBeVisible();
  }

  // 2. Unread drops to 0 and user navigates away, then opens Hub again without ?tab
  //    even if a stale Threads focus request remained in the atom.
  requestProjectHubTabFocus(registry, {
    environmentId: LOCAL_ENV_ID,
    projectId: LOCAL_PROJECT_ID,
    tab: "threads",
  });
  mockRouteSearch = {};
  mockNavigationKey = "nav-reopen-zero-unread";
  mockSnapshot = snapshotNoUnread;
  {
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );
    const tabGroup = screen.getByRole("group", { name: "Project Hub sections" });
    await expect
      .element(tabGroup.getByRole("button", { name: /Inbox/ }))
      .toHaveAttribute("aria-pressed", "true");
    mockRouteSearch = { tab: "threads" };
    mockNavigationKey = "nav-old-threads-link";
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByTestId("threads-tab")).toBeVisible();
    await expect
      .element(tabGroup.getByRole("button", { name: /Threads/ }))
      .toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Back to Inbox" }).query()).toBeNull();

    // 3. While already on Threads, a new unread alert arrives and clicking the Hub / unread badge
    //    navigates to ?tab=inbox -> switches directly to Inbox.
    mockSnapshot = snapshotWithUnread;
    mockRouteSearch = { tab: "inbox" };
    mockNavigationKey = "nav-click-unread-badge";
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectHubPage />
      </RegistryContext.Provider>,
    );
    await expect
      .element(tabGroup.getByRole("button", { name: /Inbox/ }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Fresh unread alert")).toBeVisible();
  }
  mockNavigationKey = "";
  mockRouteSearch = {};
});
