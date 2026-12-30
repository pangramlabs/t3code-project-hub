import type { ProjectHubThreadEntry } from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectBoardTask,
  type ProjectHubRemoteThread,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const HUB_ENV = EnvironmentId.make("env-devbox");
const MAC_ENV = EnvironmentId.make("env-macbook");
const OFFLINE_ENV = EnvironmentId.make("env-laptop-asleep");
const PROJECT_ID = ProjectId.make("proj-hub");
const MAC_PROJECT_ID = ProjectId.make("proj-mac");

const spies = vi.hoisted(() => ({
  settleThread: vi.fn(),
  unsettleThread: vi.fn(),
  unsnoozeThread: vi.fn(),
  settleRemoteThread: vi.fn().mockResolvedValue({ _tag: "Success", value: {} }),
}));

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    disabled?: boolean;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-class={className}>{children}</div>
  ),
}));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@legendapp/list/react-native", () => ({
  LegendList: <T,>({
    data,
    renderItem,
    keyExtractor,
    ListHeaderComponent,
  }: {
    data: ReadonlyArray<T>;
    renderItem: (info: { item: T; index: number }) => ReactNode;
    keyExtractor: (item: T, index: number) => string;
    ListHeaderComponent?: ReactNode;
  }) => (
    <div>
      {ListHeaderComponent}
      {data.map((item, index) => (
        <div key={keyExtractor(item, index)}>{renderItem({ item, index })}</div>
      ))}
    </div>
  ),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: vi.fn().mockResolvedValue({
    _tag: "Success",
    value: { posts: [], totalCount: 0, nextCursor: null },
  }),
}));

vi.mock("../../features/home/useThreadListActions", () => ({
  useThreadListActions: () => ({
    archiveThread: vi.fn(),
    confirmDeleteThread: vi.fn(),
    renameThread: vi.fn(),
    settleThread: spies.settleThread,
    unsettleThread: spies.unsettleThread,
    unsnoozeThread: spies.unsnoozeThread,
  }),
}));

vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenWebLink: vi.fn() }));

vi.mock("../../state/entities", () => ({
  useThreadShells: () => [],
  useThreadTitlesForProjectRefs: () => new Map(),
}));

vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts/baseSchemas");
  const hubEnv = EnvId.make("env-devbox");
  const macEnv = EnvId.make("env-macbook");
  return {
    environmentIdentitiesAtom: Atom.make([
      { environmentId: hubEnv, label: "Devbox" },
      { environmentId: macEnv, label: "MacBook Pro" },
    ]),
    threadListEnvironmentsAtom: Atom.make({
      providersByEnvironmentId: new Map(),
      settlementEnvironmentIds: new Set([hubEnv, macEnv]),
      snoozeEnvironmentIds: new Set([hubEnv]),
    }),
  };
});

vi.mock("../../state/thread-row-permissions-atom", async () => {
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts/baseSchemas");
  const hubEnv = EnvId.make("env-devbox");
  return {
    threadRowPermissionsAtom: Atom.make(
      new Map([
        [
          hubEnv,
          {
            canOperateThread: true,
            triageOnly: false,
            canShareWithGuest: false,
            canMoveThreads: false,
          },
        ],
      ]),
    ),
  };
});

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  return {
    serverEnvironment: {
      projectHubSettleRemoteThread: { __mockKind: "settleRemote", permissionAtom: () => allow },
      projectHubBoardCompleteTask: { permissionAtom: () => allow },
      projectHubBoardFailTask: { permissionAtom: () => allow },
      projectHubBoardReleaseLease: { permissionAtom: () => allow },
      projectHubBoardUpdateTask: { permissionAtom: () => allow },
      projectHubGrantReviewRound: { permissionAtom: () => allow },
      projectHubBoardPost: { permissionAtom: () => allow },
      projectHubBoardGroomApply: { permissionAtom: () => allow },
      projectHubBoardGroomPreview: { permissionAtom: () => allow },
      projectHubBoardListPosts: { permissionAtom: () => allow },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly __mockKind?: string }) =>
    cmd?.__mockKind === "settleRemote"
      ? spies.settleRemoteThread
      : vi.fn().mockResolvedValue({ _tag: "Success", value: {} }),
}));

vi.mock("../../state/query", () => ({ formatEnvironmentQueryError: () => "Error" }));

vi.mock("../ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    accessibilityLabel?: string;
  }) => (
    <div data-testid="menu" data-label={accessibilityLabel}>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          data-testid={`menu-item:${action.id}`}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../StatusPill", () => ({
  StatusPill: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span data-class={className}>{children}</span>
  ),
  AppTextInput: ({
    value,
    onChangeText,
  }: {
    value?: string;
    onChangeText?: (v: string) => void;
  }) => <input value={value} onChange={(e) => onChangeText?.(e.target.value)} />,
}));
vi.mock("../ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Chip", () => ({
  Chip: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
}));
vi.mock("../ui/SearchField", () => ({ SearchField: () => null }));
vi.mock("../ui/Sheet", () => ({
  Sheet: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <div role="dialog" aria-label={title}>
      {children}
    </div>
  ),
}));
vi.mock("./ProjectHubBoardGroomingSheet", () => ({ ProjectHubBoardGroomingSheet: () => null }));
vi.mock("./ProjectHubMarkdown", () => ({ ProjectHubMarkdown: () => null }));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";
import { createInitialProjectHubBoardState } from "./projectHubLayout";

function makeSnapshot(overrides: Partial<ProjectHubSnapshot> = {}): ProjectHubSnapshot {
  const now = "2026-12-30T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Mobile cross-machine test",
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
    revision: 1,
    supportsRemoteThreads: true,
    remoteThreads: [],
    ...overrides,
  };
}

describe("Mobile Cross-Machine Hub Thread UI", () => {
  it("renders remote threads with themed machine pills, settles offline rows via RPC, and launches remote picker targets", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    spies.settleRemoteThread.mockClear();

    const localShell = {
      environmentId: HUB_ENV,
      projectId: PROJECT_ID,
      id: ThreadId.make("t-local"),
      title: "Local worker",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
        options: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId: null,
        rootThreadId: ThreadId.make("t-local"),
        relationshipToParent: null,
      },
      forkedFrom: null,
      linkOrigin: null,
      delegatedFrom: null,
      handoff: null,
      workflowRun: null,
      activeProviderThreadId: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      pendingGuestMessageCount: 0,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:05:00.000Z",
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
      snoozedUntil: null,
      pullRequests: [],
    } as unknown as EnvironmentThreadShell;

    const offlineRecord: ProjectHubRemoteThread = {
      projectId: PROJECT_ID,
      remoteEnvironmentId: OFFLINE_ENV,
      remoteThreadId: ThreadId.make("t-offline"),
      remoteProjectId: MAC_PROJECT_ID,
      remoteEnvironmentLabel: "MacBook Air",
      title: "Xcode build check",
      sourceKind: "delegate_task",
      sourceThreadId: null,
      delegatedTaskId: null,
      boardTaskId: null,
      lastStatus: "completed",
      lastError: null,
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:10:00.000Z",
      settledAt: null,
    };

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

    const onSelectThread = vi.fn();
    const onStartLocalThread = vi.fn();
    const onStartRemoteThread = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <ProjectHubThreadsTab
            environmentId={HUB_ENV}
            projectId={PROJECT_ID}
            snapshot={makeSnapshot({ remoteThreads: [offlineRecord] })}
            workerThreads={[localShell]}
            threadEntries={entries}
            selectedThread={null}
            localEnvironmentLabel="Devbox"
            remoteLaunchTargets={[
              {
                environmentId: MAC_ENV,
                projectId: MAC_PROJECT_ID,
                environmentLabel: "MacBook Pro",
                projectTitle: "t3code",
                isLocal: false,
              },
            ]}
            onStartLocalThread={onStartLocalThread}
            onStartRemoteThread={onStartRemoteThread}
            onSelectThread={onSelectThread}
            onSwitchToOverview={vi.fn()}
          />,
        );
      });

      expect(container.textContent).toContain("MacBook Air · Offline");
      // Uses themed OLED contrast token (never bare text-warning).
      const offlineBadge = Array.from(container.querySelectorAll("span")).find((el) =>
        el.textContent?.includes("MacBook Air · Offline"),
      );
      expect(offlineBadge?.getAttribute("data-class")).toContain("text-warning-foreground");

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Xcode build check"]')!
          .click();
      });
      expect(onSelectThread).toHaveBeenCalledWith({
        environmentId: OFFLINE_ENV,
        threadId: offlineRecord.remoteThreadId,
      });

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Settle Xcode build check"]')!
          .click();
      });
      expect(spies.settleRemoteThread).toHaveBeenCalledWith({
        environmentId: HUB_ENV,
        input: {
          projectId: PROJECT_ID,
          remoteEnvironmentId: OFFLINE_ENV,
          remoteThreadId: offlineRecord.remoteThreadId,
          settled: true,
        },
      });

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="menu-item:remote:${MAC_ENV}:${MAC_PROJECT_ID}"]`,
          )!
          .click();
      });
      expect(onStartRemoteThread).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: MAC_ENV,
          projectId: MAC_PROJECT_ID,
        }),
      );
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("passes scopeThreadRef(targetEnvironmentId, claimedByThreadId) for Mobile Board remote workers", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const remoteThreadId = ThreadId.make("t-mac-board");
    const now = "2026-12-30T10:00:00.000Z";
    const remoteRecord: ProjectHubRemoteThread = {
      projectId: PROJECT_ID,
      remoteEnvironmentId: MAC_ENV,
      remoteThreadId,
      remoteProjectId: MAC_PROJECT_ID,
      remoteEnvironmentLabel: "MacBook Pro",
      title: "iOS OLED Audit",
      sourceKind: "board_claim",
      sourceThreadId: null,
      delegatedTaskId: null,
      boardTaskId: "task-remote",
      lastStatus: "working",
      lastError: null,
      createdAt: now,
      updatedAt: now,
      settledAt: null,
    };
    const task: ProjectBoardTask = {
      id: "task-remote",
      projectId: PROJECT_ID,
      channelId: "chan-1",
      seq: 383,
      title: "Verify remote Board link",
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
    };

    const onSelectThread = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <ProjectHubBoardTab
            environmentId={HUB_ENV}
            projectId={PROJECT_ID}
            snapshot={makeSnapshot({ tasks: [task], remoteThreads: [remoteRecord] })}
            boardState={{
              ...createInitialProjectHubBoardState(),
              focusedTaskId: task.id,
            }}
            onBoardStateChange={vi.fn()}
            onSelectThread={onSelectThread}
            onOpenArtifact={vi.fn()}
          />,
        );
      });

      expect(container.textContent).toContain("MacBook Pro");
      const workerBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent === "iOS OLED Audit",
      )!;
      expect(workerBtn).not.toBeNull();
      await act(async () => {
        workerBtn.click();
      });
      expect(onSelectThread).toHaveBeenCalledWith({
        environmentId: MAC_ENV,
        threadId: remoteThreadId,
      });
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("allows settling an offline remote row last seen as working and renders unavailable rows in settled without Offline pill", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    spies.settleRemoteThread.mockClear();

    const offlineWorkingRecord: ProjectHubRemoteThread = {
      projectId: PROJECT_ID,
      remoteEnvironmentId: OFFLINE_ENV,
      remoteThreadId: ThreadId.make("t-offline-working"),
      remoteProjectId: MAC_PROJECT_ID,
      remoteEnvironmentLabel: "MacBook Air",
      title: "Stuck offline build",
      sourceKind: "delegate_task",
      sourceThreadId: null,
      delegatedTaskId: null,
      boardTaskId: null,
      lastStatus: "working",
      lastError: null,
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:15:00.000Z",
      settledAt: null,
    };
    const unavailableRecord: ProjectHubRemoteThread = {
      projectId: PROJECT_ID,
      remoteEnvironmentId: MAC_ENV,
      remoteThreadId: ThreadId.make("t-mac-unavailable"),
      remoteProjectId: MAC_PROJECT_ID,
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Deleted Mac worker",
      sourceKind: "delegate_task",
      sourceThreadId: null,
      delegatedTaskId: null,
      boardTaskId: null,
      lastStatus: "working",
      lastError: null,
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:10:00.000Z",
      settledAt: null,
    };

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

    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <ProjectHubThreadsTab
            environmentId={HUB_ENV}
            projectId={PROJECT_ID}
            snapshot={makeSnapshot({ remoteThreads: [offlineWorkingRecord, unavailableRecord] })}
            workerThreads={[]}
            threadEntries={entries}
            selectedThread={null}
            onSelectThread={vi.fn()}
            onSwitchToOverview={vi.fn()}
          />,
        );
      });

      const settleBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Settle Stuck offline build"]',
      );
      expect(settleBtn).not.toBeNull();
      await act(async () => {
        settleBtn!.click();
      });
      expect(spies.settleRemoteThread).toHaveBeenCalledWith({
        environmentId: HUB_ENV,
        input: {
          projectId: PROJECT_ID,
          remoteEnvironmentId: OFFLINE_ENV,
          remoteThreadId: offlineWorkingRecord.remoteThreadId,
          settled: true,
        },
      });

      // Open Settled section and verify unavailable row has machine pill without Offline.
      const settledHeader = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.getAttribute("aria-label") === "Settled",
      );
      expect(settledHeader).not.toBeNull();
      await act(async () => {
        settledHeader!.click();
      });
      expect(container.textContent).toContain("Deleted Mac worker");
      expect(container.textContent).toContain("MacBook Pro");
      expect(container.textContent).not.toContain("MacBook Pro · Offline");
      // Unavailable row with settledAt === null offers Settle (never dead Un-settle).
      expect(
        container.querySelector('button[aria-label="Un-settle Deleted Mac worker"]'),
      ).toBeNull();
      expect(
        container.querySelector('button[aria-label="Settle Deleted Mac worker"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
