import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectHubThreadEntry } from "@t3tools/client-runtime/project-hub-threads";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectHubRemoteThread,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";

const HUB_ENV = EnvironmentId.make("env-devbox");
const MAC_ENV = EnvironmentId.make("env-macbook");
const LINK_ENV = EnvironmentId.make("env-mac-mini");
const OFFLINE_ENV = EnvironmentId.make("env-laptop-asleep");
const PROJECT_ID = ProjectId.make("proj-hub");
const MAC_PROJECT_ID = ProjectId.make("proj-mac");

const mockState = vi.hoisted(() => ({
  localThreads: [] as EnvironmentThreadShell[],
  allThreads: [] as EnvironmentThreadShell[],
  settleThread: vi.fn(),
  unsettleThread: vi.fn(),
  settleRemoteThread: vi.fn(),
  registerRemoteThread: vi.fn(),
  handleNewThread: vi.fn(),
  navigate: vi.fn(),
  linkedThreadPaneProps: [] as Array<Record<string, unknown>>,
  chatViewProps: [] as Array<Record<string, unknown>>,
  quietShellByKey: new Map<string, EnvironmentThreadShell | null>(),
}));

/* oxlint-disable t3code/no-mock-soup-in-tests -- Isolates cross-machine Hub UI components from live WebSocket/router/ChatView backends in browser component tests. */
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  Link: (({
    children,
    params,
    to,
    ...rest
  }: {
    children?: React.ReactNode;
    params?: { environmentId?: string; threadId?: string };
    to?: string;
  }) => (
    <a
      href={
        params?.environmentId && params?.threadId
          ? `/${params.environmentId}/${params.threadId}`
          : (to ?? "#")
      }
      data-link-env={params?.environmentId}
      data-link-thread={params?.threadId}
      {...rest}
    >
      {children}
    </a>
  )) as never,
  useNavigate: () => mockState.navigate,
}));

vi.mock(import("../../hooks/useThreadActions"), async (original) => ({
  ...(await original()),
  useThreadActions: (() => ({
    settleThread: mockState.settleThread,
    unsettleThread: mockState.unsettleThread,
  })) as never,
}));

vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => mockState.handleNewThread,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [HUB_ENV, { environment: { capabilities: { projectHub: true } } }],
      [MAC_ENV, { environment: { capabilities: { projectHub: true } } }],
    ])) as never,
  useThreadShellsForProjectRefs: () => mockState.localThreads,
  useThreadShells: () => mockState.allThreads,
  useThreadTitlesForProjectRefs: () => new Map(),
  useProjects: () => [
    {
      id: PROJECT_ID,
      environmentId: HUB_ENV,
      title: "t3code",
      workspaceRoot: "/home/ben/t3code",
      scripts: [],
      defaultModelSelection: null,
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:00:00.000Z",
      archivedAt: null,
    },
    {
      id: MAC_PROJECT_ID,
      environmentId: MAC_ENV,
      title: "t3code",
      workspaceRoot: "/Users/ben/t3code",
      scripts: [],
      defaultModelSelection: null,
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:00:00.000Z",
      archivedAt: null,
    },
  ],
  useQuietThreadShell: (ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref ? (mockState.quietShellByKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null) : null,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => [HUB_ENV, MAC_ENV],
  useEnvironmentIdentities: () => [
    { environmentId: HUB_ENV, label: "Devbox" },
    { environmentId: MAC_ENV, label: "MacBook Pro" },
  ],
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScopeDenied: () => false,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([HUB_ENV, MAC_ENV]),
}));

vi.mock(import("../../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellHasSnapshot: () => true,
  liveShellEnvironmentIdsAtom: Atom.make(
    new Set([EnvironmentId.make("env-devbox"), EnvironmentId.make("env-macbook")]),
  ),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const allow = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSettleRemoteThread: {
        ...actual.serverEnvironment.projectHubSettleRemoteThread,
        __mockKind: "settleRemote",
        permissionAtom: () => allow,
      } as never,
      projectHubRegisterRemoteThread: {
        ...actual.serverEnvironment.projectHubRegisterRemoteThread,
        __mockKind: "registerRemote",
        permissionAtom: () => allow,
      } as never,
      projectHubWake: {
        ...actual.serverEnvironment.projectHubWake,
        permissionAtom: () => allow,
      } as never,
      projectHubEnable: {
        ...actual.serverEnvironment.projectHubEnable,
        permissionAtom: () => allow,
      } as never,
      projectHubAcknowledgeVisit: {
        ...actual.serverEnvironment.projectHubAcknowledgeVisit,
        permissionAtom: () => allow,
      } as never,
      projectHubBoardCompleteTask: {
        ...actual.serverEnvironment.projectHubBoardCompleteTask,
        permissionAtom: () => allow,
      } as never,
      projectHubBoardUpdateTask: {
        ...actual.serverEnvironment.projectHubBoardUpdateTask,
        permissionAtom: () => allow,
      } as never,
      projectHubBoardPost: {
        ...actual.serverEnvironment.projectHubBoardPost,
        permissionAtom: () => allow,
      } as never,
      projectHubBoardGroomApply: {
        ...actual.serverEnvironment.projectHubBoardGroomApply,
        permissionAtom: () => allow,
      } as never,
      projectHubGrantReviewRound: {
        ...actual.serverEnvironment.projectHubGrantReviewRound,
        permissionAtom: () => allow,
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => {
    if (cmd?.__mockKind === "settleRemote") return mockState.settleRemoteThread;
    if (cmd?.__mockKind === "registerRemote") return mockState.registerRemoteThread;
    return vi.fn().mockResolvedValue(AsyncResult.success({ brief: null }));
  }) as never,
}));

vi.mock(import("../ChatView"), () => ({
  default: (props: Record<string, unknown>) => {
    mockState.chatViewProps.push(props);
    return (
      <div
        data-testid="mock-chat-view"
        data-env={String(props.environmentId)}
        data-thread={String(props.threadId)}
      />
    );
  },
}));

vi.mock(import("../chat/LinkedThreadPane"), () => ({
  LinkedThreadPane: (props: Record<string, unknown>) => {
    mockState.linkedThreadPaneProps.push(props);
    const surface = props.surface as {
      viaEnvironmentId: string;
      environmentId: string;
      threadId: string;
      label: string;
    };
    return (
      <div
        data-testid="mock-linked-thread-pane"
        data-via={surface.viaEnvironmentId}
        data-env={surface.environmentId}
        data-thread={surface.threadId}
        data-label={surface.label}
      />
    );
  },
}));

vi.mock(import("./HubBrowser"), () => ({
  HubBrowserButton: () => null,
  HubBrowserLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock(import("./ProjectHubSettingsSheet"), () => ({
  ProjectHubSettingsSheet: (() => null) as never,
}));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { ProjectHubEmbeddedThread } from "./ProjectHubEmbeddedThread";
import { ProjectHubSplitWorkspace } from "./ProjectHubPage";
import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";

function makeShell(
  overrides: Partial<EnvironmentThreadShell> & {
    readonly id: ThreadId;
    readonly title: string;
    readonly environmentId?: EnvironmentId;
    readonly projectId?: ProjectId;
  },
): EnvironmentThreadShell {
  return {
    environmentId: overrides.environmentId ?? HUB_ENV,
    projectId: overrides.projectId ?? PROJECT_ID,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
      options: [],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      rootThreadId: overrides.id,
      relationshipToParent: null,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    pullRequests: [],
    ...overrides,
  } as EnvironmentThreadShell;
}

function makeSnapshot(overrides: Partial<ProjectHubSnapshot> = {}): ProjectHubSnapshot {
  const now = "2026-12-30T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Cross-machine test",
      coordinatorThreadId: ThreadId.make("t-coord"),
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 60 },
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
      createdAt: now,
      updatedAt: now,
    },
    channels: [
      {
        id: "chan-general",
        projectId: PROJECT_ID,
        name: "general",
        description: "",
        createdAt: now,
      },
    ],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
    supportsRemoteThreads: true,
    remoteThreads: [],
    ...overrides,
  };
}

function makeRemoteRecord(
  overrides: Partial<ProjectHubRemoteThread> & {
    readonly remoteEnvironmentId: EnvironmentId;
    readonly remoteThreadId: ThreadId;
  },
): ProjectHubRemoteThread {
  const now = "2026-12-30T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    remoteProjectId: MAC_PROJECT_ID,
    remoteEnvironmentLabel: "MacBook Air",
    title: "Remote Worker",
    sourceKind: "delegate_task",
    sourceThreadId: null,
    delegatedTaskId: null,
    boardTaskId: null,
    lastStatus: "idle",
    lastError: null,
    createdAt: now,
    updatedAt: now,
    settledAt: null,
    ...overrides,
  };
}

describe("Web Cross-Machine Hub Thread UI", () => {
  it("renders machine pills only on remote rows and settles offline remote threads via projectHubSettleRemoteThread", async () => {
    await page.viewport(1280, 800);
    const localShell = makeShell({ id: ThreadId.make("t-local"), title: "Local worker" });
    const offlineRecord = makeRemoteRecord({
      remoteEnvironmentId: OFFLINE_ENV,
      remoteThreadId: ThreadId.make("t-offline"),
      remoteEnvironmentLabel: "MacBook Air",
      title: "Xcode build check",
      lastStatus: "completed",
    });
    const entries: ProjectHubThreadEntry[] = [
      { kind: "local", shell: localShell },
      {
        kind: "remote",
        record: offlineRecord,
        liveShell: null,
        environmentLabel: "MacBook Air",
        reachability: "offline",
      },
    ];
    mockState.settleRemoteThread.mockReset();
    mockState.settleRemoteThread.mockResolvedValue(AsyncResult.success(offlineRecord));
    const onSelectThread = vi.fn();

    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubThreadsTab
          environmentId={HUB_ENV}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ remoteThreads: [offlineRecord] })}
          threadEntries={entries}
          onSelectThread={onSelectThread}
          onOpenArtifact={vi.fn()}
          onSwitchToAutomation={vi.fn()}
        />
      </div>,
    );

    const localRow = screen.container.querySelector('[data-hub-thread-row="t-local"]')!;
    expect(localRow.textContent).not.toContain("Devbox");
    expect(localRow.textContent).not.toContain("Offline");

    const remoteRow = screen.container.querySelector('[data-hub-thread-row="t-offline"]')!;
    expect(remoteRow.textContent).toContain("MacBook Air · Offline");

    await userEvent.click(screen.getByRole("button", { name: "Settle Xcode build check" }));
    expect(mockState.settleRemoteThread).toHaveBeenCalledWith({
      environmentId: HUB_ENV,
      input: {
        projectId: PROJECT_ID,
        remoteEnvironmentId: OFFLINE_ENV,
        remoteThreadId: offlineRecord.remoteThreadId,
        settled: true,
      },
    });
  });

  it("allows settling an offline remote row last seen as working and renders unavailable rows in settled without Offline pill", async () => {
    await page.viewport(1280, 800);
    const offlineWorkingRecord = makeRemoteRecord({
      remoteEnvironmentId: OFFLINE_ENV,
      remoteThreadId: ThreadId.make("t-offline-working"),
      remoteEnvironmentLabel: "MacBook Air",
      title: "Stuck offline build",
      lastStatus: "working",
    });
    const unavailableRecord = makeRemoteRecord({
      remoteEnvironmentId: MAC_ENV,
      remoteThreadId: ThreadId.make("t-mac-unavailable"),
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Archived Mac worker",
      lastStatus: "working",
    });
    const entries: ProjectHubThreadEntry[] = [
      {
        kind: "remote",
        record: offlineWorkingRecord,
        liveShell: null,
        environmentLabel: "MacBook Air",
        reachability: "offline",
      },
      {
        kind: "remote",
        record: unavailableRecord,
        liveShell: null,
        environmentLabel: "MacBook Pro",
        reachability: "unavailable",
      },
    ];
    mockState.settleRemoteThread.mockReset();
    mockState.settleRemoteThread.mockResolvedValue(AsyncResult.success(offlineWorkingRecord));

    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubThreadsTab
          environmentId={HUB_ENV}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ remoteThreads: [offlineWorkingRecord, unavailableRecord] })}
          threadEntries={entries}
          onSelectThread={vi.fn()}
          onOpenArtifact={vi.fn()}
          onSwitchToAutomation={vi.fn()}
        />
      </div>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Settle Stuck offline build" }));
    expect(mockState.settleRemoteThread).toHaveBeenCalledWith({
      environmentId: HUB_ENV,
      input: {
        projectId: PROJECT_ID,
        remoteEnvironmentId: OFFLINE_ENV,
        remoteThreadId: offlineWorkingRecord.remoteThreadId,
        settled: true,
      },
    });

    // Expand Settled section and verify unavailable row appears there without an Offline pill.
    await userEvent.click(screen.getByRole("button", { name: /Settled/ }));
    const unavailableRow = screen.container.querySelector(
      '[data-hub-thread-row="t-mac-unavailable"]',
    )!;
    expect(unavailableRow.textContent).toContain("MacBook Pro");
    expect(unavailableRow.textContent).not.toContain("Offline");
    // Unavailable row with settledAt === null offers Settle (never dead Un-settle).
    expect(
      unavailableRow.querySelector('button[aria-label="Un-settle Archived Mac worker"]'),
    ).toBeNull();
    expect(
      unavailableRow.querySelector('button[aria-label="Settle Archived Mac worker"]'),
    ).not.toBeNull();
  });

  it("renders unavailable state and prefers remote reachability over stale cached shells in ProjectHubEmbeddedThread", async () => {
    await page.viewport(1280, 800);
    mockState.chatViewProps = [];
    const staleThreadId = ThreadId.make("t-stale-offline");
    mockState.quietShellByKey.set(
      `${OFFLINE_ENV}:${staleThreadId}`,
      makeShell({
        environmentId: OFFLINE_ENV,
        projectId: MAC_PROJECT_ID,
        id: staleThreadId,
        title: "Stale cached",
      }),
    );
    const offlineRecord = makeRemoteRecord({
      remoteEnvironmentId: OFFLINE_ENV,
      remoteThreadId: staleThreadId,
      remoteEnvironmentLabel: "MacBook Air",
      title: "Stale cached",
    });

    await using offlineScreen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubEmbeddedThread
          environmentId={OFFLINE_ENV}
          threadId={staleThreadId}
          hubEnvironmentId={HUB_ENV}
          remoteEntry={{
            kind: "remote",
            record: offlineRecord,
            liveShell: null,
            environmentLabel: "MacBook Air",
            reachability: "offline",
          }}
        />
      </div>,
    );
    expect(offlineScreen.container.querySelector("[data-hub-offline-thread-card]")).not.toBeNull();
    expect(mockState.chatViewProps).toHaveLength(0);

    const unavailableId = ThreadId.make("t-mac-gone");
    await using unavailableScreen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubEmbeddedThread
          environmentId={MAC_ENV}
          threadId={unavailableId}
          hubEnvironmentId={HUB_ENV}
          remoteEntry={{
            kind: "remote",
            record: makeRemoteRecord({
              remoteEnvironmentId: MAC_ENV,
              remoteThreadId: unavailableId,
              remoteEnvironmentLabel: "MacBook Pro",
              title: "Gone thread",
            }),
            liveShell: null,
            environmentLabel: "MacBook Pro",
            reachability: "unavailable",
          }}
        />
      </div>,
    );
    expect(
      unavailableScreen.container.querySelector("[data-hub-unavailable-thread-card]"),
    ).not.toBeNull();
    expect(unavailableScreen.container.textContent).toContain(
      "This thread is no longer available.",
    );
  });

  it("dispatches ProjectHubEmbeddedThread across connected, via-link, and offline states", async () => {
    await page.viewport(1280, 800);
    mockState.chatViewProps = [];
    mockState.linkedThreadPaneProps = [];
    mockState.navigate.mockReset();
    const retrySpy = vi.fn();

    const macThreadId = ThreadId.make("t-mac-connected");
    const macShell = makeShell({
      environmentId: MAC_ENV,
      projectId: MAC_PROJECT_ID,
      id: macThreadId,
      title: "Interactive Mac thread",
    });
    mockState.quietShellByKey.set(`${MAC_ENV}:${macThreadId}`, macShell);

    await using connectedScreen = await render(
      <ProjectHubEmbeddedThread
        environmentId={MAC_ENV}
        threadId={macThreadId}
        hubEnvironmentId={HUB_ENV}
      />,
    );
    expect(
      connectedScreen.container
        .querySelector('[data-testid="mock-chat-view"]')
        ?.getAttribute("data-env"),
    ).toBe(MAC_ENV);

    const viaRecord = makeRemoteRecord({
      remoteEnvironmentId: LINK_ENV,
      remoteThreadId: ThreadId.make("t-via-link"),
      remoteEnvironmentLabel: "Mac Mini",
      title: "Linked read-only thread",
    });
    await using viaScreen = await render(
      <ProjectHubEmbeddedThread
        environmentId={LINK_ENV}
        threadId={viaRecord.remoteThreadId}
        hubEnvironmentId={HUB_ENV}
        remoteEntry={{
          kind: "remote",
          record: viaRecord,
          liveShell: null,
          environmentLabel: "Mac Mini",
          reachability: "via-link",
        }}
      />,
    );
    const linkedPane = viaScreen.container.querySelector('[data-testid="mock-linked-thread-pane"]');
    expect(linkedPane?.getAttribute("data-via")).toBe(HUB_ENV);
    expect(linkedPane?.getAttribute("data-env")).toBe(LINK_ENV);

    const offlineRecord = makeRemoteRecord({
      remoteEnvironmentId: OFFLINE_ENV,
      remoteThreadId: ThreadId.make("t-asleep"),
      remoteEnvironmentLabel: "MacBook Air",
      title: "Asleep laptop thread",
      lastStatus: "waiting",
    });
    await using offlineScreen = await render(
      <ProjectHubEmbeddedThread
        environmentId={OFFLINE_ENV}
        threadId={offlineRecord.remoteThreadId}
        hubEnvironmentId={HUB_ENV}
        remoteEntry={{
          kind: "remote",
          record: offlineRecord,
          liveShell: null,
          environmentLabel: "MacBook Air",
          reachability: "offline",
        }}
        onRetryReachability={retrySpy}
      />,
    );
    expect(offlineScreen.container.textContent).toContain("MacBook Air is offline");
    expect(offlineScreen.container.textContent).toContain("Waiting on you");

    await userEvent.click(offlineScreen.getByRole("button", { name: "Retry" }));
    expect(retrySpy).toHaveBeenCalledTimes(1);

    await userEvent.click(offlineScreen.getByRole("button", { name: "Open Environments" }));
    expect(mockState.navigate).toHaveBeenCalledWith({ to: "/settings/connections" });
  });

  it("links Board remote workers with targetEnvironmentId and shows machine badge only on remote tasks", async () => {
    await page.viewport(1280, 800);
    const remoteThreadId = ThreadId.make("t-remote-board");
    const remoteRecord = makeRemoteRecord({
      remoteEnvironmentId: MAC_ENV,
      remoteThreadId,
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Simulator OLED verification",
    });
    const liveMacShell = makeShell({
      environmentId: MAC_ENV,
      projectId: MAC_PROJECT_ID,
      id: remoteThreadId,
      title: "Simulator OLED verification",
    });
    mockState.allThreads = [liveMacShell];

    const now = "2026-12-30T10:00:00.000Z";
    const snapshot = makeSnapshot({
      remoteThreads: [remoteRecord],
      tasks: [
        {
          id: "task-remote",
          projectId: PROJECT_ID,
          channelId: "chan-general",
          seq: 82,
          title: "Run iOS Simulator pass",
          description: "",
          status: "claimed",
          priority: 1,
          labels: [],
          dependsOn: [],
          claimedByThreadId: remoteThreadId,
          leaseExpiresAt: null,
          resultSummary: null,
          resultArtifactIds: [],
          linkedPrUrl: null,
          linkedBranch: null,
          targetEnvironmentId: MAC_ENV,
          reviewRound: 0,
          reviewBonusRounds: 0,
          createdByThreadId: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
      ],
    });

    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubBoardTab environmentId={HUB_ENV} projectId={PROJECT_ID} snapshot={snapshot} />
      </div>,
    );

    const taskRow = screen.container.querySelector('[data-board-task-id="task-remote"]')!;
    expect(taskRow.textContent).toContain("Simulator OLED verification");
    expect(taskRow.textContent).toContain("MacBook Pro");

    await userEvent.click(screen.getByRole("button", { name: /Run iOS Simulator pass/ }));
    const workerLink = screen.container.querySelector(
      `a[data-link-env="${MAC_ENV}"][data-link-thread="${remoteThreadId}"]`,
    );
    expect(workerLink).not.toBeNull();
    expect(workerLink?.textContent).toContain("Simulator OLED verification");
  });

  it("opens '+' machine picker when matching remote machines exist and attaches originHub without registering unsent draft", async () => {
    await page.viewport(1280, 800);
    const createdThreadId = ThreadId.make("t-new-remote-1");
    mockState.handleNewThread.mockReset();
    mockState.handleNewThread.mockResolvedValue({ draftId: "draft-1", threadId: createdThreadId });
    mockState.registerRemoteThread.mockReset();
    mockState.registerRemoteThread.mockResolvedValue(AsyncResult.success({}));

    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubSplitWorkspace
          environmentId={HUB_ENV}
          projectId={PROJECT_ID}
          project={{
            id: PROJECT_ID,
            environmentId: HUB_ENV,
            title: "t3code",
            workspaceRoot: "/home/ben/t3code",
            scripts: [],
            defaultModelSelection: null,
            createdAt: "2026-12-30T10:00:00.000Z",
            updatedAt: "2026-12-30T10:00:00.000Z",
            archivedAt: null,
          }}
          projectName="t3code"
          workspaceRoot="/home/ben/t3code"
          snapshot={makeSnapshot()}
          requestedTab="threads"
          navigationKey="nav-1"
          focusRequest={null}
          environmentOptions={[]}
          onSelectEnvironment={vi.fn()}
        />
      </div>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread in t3code" }));
    await expect.element(screen.getByText("New thread on…")).toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "MacBook Pro" }));

    expect(mockState.handleNewThread).toHaveBeenCalledWith(
      { environmentId: MAC_ENV, projectId: MAC_PROJECT_ID },
      {
        environmentSelection: "manual",
        originHub: { environmentId: HUB_ENV, projectId: PROJECT_ID },
      },
    );
    expect(mockState.registerRemoteThread).not.toHaveBeenCalled();
  });
});
