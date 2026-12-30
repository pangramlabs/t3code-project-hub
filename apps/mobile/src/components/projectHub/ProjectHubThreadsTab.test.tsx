import { RegistryContext } from "@effect/atom-react";
import { expect, it } from "@effect/vitest";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-threads-tab");
const PROJECT_ID = ProjectId.make("proj-hub-threads-tab");
const spies = vi.hoisted(() => ({
  archiveThread: vi.fn(async () => true),
  confirmDeleteThread: vi.fn(),
  renameThread: vi.fn(),
  settleThread: vi.fn(async () => true),
  unsettleThread: vi.fn(async () => true),
  unsnoozeThread: vi.fn(async () => true),
  copyText: vi.fn(),
}));

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div data-rn="view">{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  const Pressable = ({
    children,
    onPress,
    onLongPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    onLongPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; selected?: boolean };
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
      data-has-long-press={String(onLongPress !== undefined)}
      onClick={onPress}
      onContextMenu={(event) => {
        event.preventDefault();
        onLongPress?.();
      }}
    >
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, View };
});

vi.mock("../../features/home/useThreadListActions", () => ({
  useThreadListActions: () => ({
    archiveThread: spies.archiveThread,
    confirmDeleteThread: spies.confirmDeleteThread,
    renameThread: spies.renameThread,
    settleThread: spies.settleThread,
    unsettleThread: spies.unsettleThread,
    unsnoozeThread: spies.unsnoozeThread,
  }),
}));

vi.mock("../../lib/copyTextWithHaptic", () => ({
  copyTextWithHaptic: (...args: unknown[]) => spies.copyText(...args),
}));

vi.mock("../../state/presentation", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts/baseSchemas");
  const envId = EnvId.make("env-hub-threads-tab");
  return {
    threadListEnvironmentsAtom: EffectAtom.make({
      providersByEnvironmentId: new Map<
        EnvironmentId,
        ReadonlyArray<{
          readonly instanceId: string;
          readonly driver: string;
          readonly enabled: boolean;
          readonly iconUrl?: string | null;
        }>
      >([
        [
          envId,
          [
            { instanceId: "codex", driver: "codex", enabled: true },
            {
              instanceId: "acp-custom-1",
              driver: "acpRegistry",
              enabled: true,
              iconUrl: "https://cdn.example.com/custom-agent.svg",
            },
          ],
        ],
      ]),
      settlementEnvironmentIds: new Set<EnvironmentId>([envId]),
      snoozeEnvironmentIds: new Set<EnvironmentId>([envId]),
    }),
  };
});

vi.mock("../../state/server", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const allow = EffectAtom.make(true);
  return {
    serverEnvironment: {
      projectHubSettleRemoteThread: { permissionAtom: () => allow },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn().mockResolvedValue({ _tag: "Success", value: {} }),
}));

vi.mock("../../state/thread-row-permissions-atom", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts/baseSchemas");
  const envId = EnvId.make("env-hub-threads-tab");
  return {
    threadRowPermissionsAtom: EffectAtom.make(
      new Map<
        EnvironmentId,
        {
          readonly canOperateThread: boolean;
          readonly triageOnly: boolean;
          readonly canShareWithGuest: boolean;
          readonly canMoveThreads: boolean;
        }
      >([
        [
          envId,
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

vi.mock("../ui/Menu", () => ({
  Menu: ({
    accessibilityLabel,
    actions,
    onPressAction,
    shouldOpenOnLongPress,
    children,
  }: {
    accessibilityLabel?: string;
    actions: ReadonlyArray<{ readonly id?: string; readonly title: string }>;
    onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
    shouldOpenOnLongPress?: boolean;
    children?: ReactNode;
  }) => (
    <div
      data-testid="thread-menu"
      data-menu-label={accessibilityLabel}
      data-long-press-menu={String(shouldOpenOnLongPress === true)}
      data-menu-actions={actions.map((action) => action.id).join(",")}
    >
      {children}
      {actions.map((action) => (
        <button
          key={action.id ?? action.title}
          type="button"
          data-testid={`menu-action:${accessibilityLabel}:${action.id}`}
          onClick={() => onPressAction?.({ nativeEvent: { event: action.id ?? "" } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("../ProviderIcon", () => ({
  ProviderIcon: ({
    provider,
    iconUrl,
  }: {
    provider: string;
    iconUrl?: string | null | undefined;
  }) => (
    <span data-testid="provider-icon" data-provider={provider} data-icon-url={iconUrl ?? ""}>
      {provider}
    </span>
  ),
}));
vi.mock("../ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span data-testid="working-spinner" />,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    placeholder,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
    placeholder?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../ui/EmptyState", () => ({
  EmptyState: ({ title, detail }: { title: string; detail?: ReactNode }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      <span>{detail}</span>
    </div>
  ),
}));

import { threadListEnvironmentsAtom } from "../../state/presentation";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-12-01T03:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "",
      coordinatorThreadId: ThreadId.make("t-coord"),
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 60 },
      dreamConfig: {
        enabled: true,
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
    tasks: [
      {
        id: "task-145",
        projectId: PROJECT_ID,
        channelId: "chan-1",
        seq: 145,
        title: "Fix Duo layout",
        description: "",
        status: "claimed",
        priority: 1,
        labels: [],
        dependsOn: [],
        claimedByThreadId: ThreadId.make("t-work"),
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        targetEnvironmentId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

function makeWorker(
  overrides: Partial<EnvironmentThreadShell> & { readonly id: ThreadId; readonly title: string },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null,
    remoteWorking: false,
    pendingSubagentRequest: null,
    error: null,
    createdAt: "2026-12-01T02:00:00.000Z",
    updatedAt: "2026-12-01T03:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    pendingToolCallCount: 0,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

it("renders desktop buckets with Settled collapsed by default, opens workers in place, and wires Settle and Un-settle", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  spies.settleThread.mockClear();
  spies.unsettleThread.mockClear();
  spies.unsnoozeThread.mockClear();
  const onSelectThread = vi.fn();

  const waiting = makeWorker({
    id: ThreadId.make("t-wait"),
    title: "Approve migration PR",
    hasPendingApprovals: true,
    updatedAt: "2026-12-01T03:09:00.000Z",
  });
  const working = makeWorker({
    id: ThreadId.make("t-work"),
    title: "Implement Duo split",
    remoteWorking: true,
    branch: "t3/t145-duo",
    pullRequests: [
      {
        repository: "t3/code",
        number: 412,
        url: "https://github.com/t3/code/pull/412",
        snapshot: { state: "open", isDraft: false, checksState: "passing" },
      } as never,
    ],
    updatedAt: "2026-12-01T03:10:00.000Z",
  });
  const idle = makeWorker({
    id: ThreadId.make("t-idle"),
    title: "Check typography tokens",
    updatedAt: "2026-12-01T03:05:00.000Z",
  });
  const reminder = makeWorker({
    id: ThreadId.make("t-reminder"),
    title: "Follow up on release build",
    snoozedUntil: "2099-01-01T09:00:00.000Z",
    updatedAt: "2026-12-01T03:04:00.000Z",
  });
  const settled = makeWorker({
    id: ThreadId.make("t-settled"),
    title: "Completed Xcode spike",
    settledAt: "2026-12-01T02:30:00.000Z",
    updatedAt: "2026-12-01T02:30:00.000Z",
  });

  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <ProjectHubThreadsTab
            snapshot={makeSnapshot()}
            workerThreads={[waiting, working, idle, reminder, settled]}
            selectedThreadId={working.id}
            onSelectThread={onSelectThread}
            onSwitchToOverview={() => {}}
          />
        </RegistryContext.Provider>,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Waiting on you");
    expect(text).toContain("Working");
    expect(text).toContain("Idle");
    expect(text).toContain("Reminder set");
    expect(text).toContain("Settled");
    expect(text).toContain("Approve migration PR");
    expect(text).toContain("Implement Duo split");
    expect(text).toContain("#145 Fix Duo layout");
    expect(text).toContain("#412");
    expect(text).toContain("Check typography tokens");
    expect(text).toContain("Follow up on release build");
    // Settled bucket starts collapsed.
    expect(text).not.toContain("Completed Xcode spike");
    expect(container.querySelector('[data-testid="working-spinner"]')).not.toBeNull();

    // Tapping a worker opens it in place.
    const workingButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Implement Duo split"]',
    );
    expect(workingButton?.getAttribute("aria-selected")).toBe("true");
    await act(async () => {
      workingButton!.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: working.id,
    });

    // Trailing Settle button is restricted strictly to Idle rows (not Waiting, Working, or Reminder).
    const settleIdleButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Settle Check typography tokens"]',
    );
    expect(settleIdleButton).not.toBeNull();
    expect(container.querySelector('[aria-label="Settle Approve migration PR"]')).toBeNull();
    expect(container.querySelector('[aria-label="Settle Implement Duo split"]')).toBeNull();
    expect(container.querySelector('[aria-label="Settle Follow up on release build"]')).toBeNull();

    // Row pressables do not settle directly on long-press; they open the thread action menu instead.
    const waitingRowButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Approve migration PR"]',
    );
    expect(waitingRowButton?.getAttribute("data-has-long-press")).toBe("false");
    const waitingMenu = container.querySelector<HTMLElement>(
      '[data-testid="thread-menu"][data-menu-label="Approve migration PR"]',
    );
    expect(waitingMenu?.getAttribute("data-long-press-menu")).toBe("true");
    expect(waitingMenu?.getAttribute("data-menu-actions")).toContain("settle");
    expect(waitingMenu?.getAttribute("data-menu-actions")).toContain("rename");
    expect(waitingMenu?.getAttribute("data-menu-actions")).toContain("delete");

    // Reminder menu offers Wake thread (unsnooze) without immediately settling on long-press.
    const reminderMenu = container.querySelector<HTMLElement>(
      '[data-testid="thread-menu"][data-menu-label="Follow up on release build"]',
    );
    expect(reminderMenu?.getAttribute("data-menu-actions")).toContain("unsnooze");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="menu-action:Follow up on release build:unsnooze"]',
        )!
        .click();
    });
    expect(spies.unsnoozeThread).toHaveBeenCalledWith(reminder);

    // Tapping Settle on an Idle worker calls settleThread.
    await act(async () => {
      settleIdleButton!.click();
    });
    expect(spies.settleThread).toHaveBeenCalledWith(idle);

    // Expanding Settled reveals the settled worker and Un-settle button.
    const settledHeader = container.querySelector<HTMLButtonElement>('[aria-label="Settled"]');
    await act(async () => {
      settledHeader!.click();
    });
    expect(container.textContent).toContain("Completed Xcode spike");
    const unsettleButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Un-settle Completed Xcode spike"]',
    );
    expect(unsettleButton).not.toBeNull();
    await act(async () => {
      unsettleButton!.click();
    });
    expect(spies.unsettleThread).toHaveBeenCalledWith(settled);
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

it("gates Settle/Un-settle on environment settlement support and triage permissions and resolves custom provider icons", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  spies.settleThread.mockClear();
  spies.unsettleThread.mockClear();

  const customProviderWorker = makeWorker({
    id: ThreadId.make("t-custom-provider"),
    title: "Custom ACP agent worker",
    modelSelection: {
      instanceId: ProviderInstanceId.make("acp-custom-1"),
      model: "custom-model",
    },
  });
  const settledWorker = makeWorker({
    id: ThreadId.make("t-settled-ro"),
    title: "Read-only settled worker",
    settledAt: "2026-12-01T02:30:00.000Z",
  });

  const registry = AtomRegistry.make();
  // Read-only connection: both canOperateThread and triageOnly are false.
  registry.set(
    threadRowPermissionsAtom as never,
    new Map([
      [
        ENV_ID,
        {
          canOperateThread: false,
          triageOnly: false,
          canShareWithGuest: false,
          canMoveThreads: false,
        },
      ],
    ]) as never,
  );

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <ProjectHubThreadsTab
            snapshot={makeSnapshot()}
            workerThreads={[customProviderWorker, settledWorker]}
            selectedThreadId={null}
            onSelectThread={() => {}}
            onSwitchToOverview={() => {}}
          />
        </RegistryContext.Provider>,
      );
    });

    // Custom provider instance resolves driver + iconUrl for ProviderIcon.
    const icon = container.querySelector('[data-testid="provider-icon"]');
    expect(icon?.getAttribute("data-provider")).toBe("acpRegistry");
    expect(icon?.getAttribute("data-icon-url")).toBe("https://cdn.example.com/custom-agent.svg");

    // Read-only connection hides trailing Settle/Un-settle buttons and menu mutations.
    expect(container.querySelector('[aria-label="Settle Custom ACP agent worker"]')).toBeNull();
    const idleMenu = container.querySelector<HTMLElement>(
      '[data-testid="thread-menu"][data-menu-label="Custom ACP agent worker"]',
    );
    expect(idleMenu?.getAttribute("data-menu-actions")).toBe("copy-thread-id");

    // Expanding Settled under read-only connection also hides Un-settle.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Settled"]')!.click();
    });
    expect(container.querySelector('[aria-label="Un-settle Read-only settled worker"]')).toBeNull();

    // Even with operate permission, an environment without settlement support hides Settle/Un-settle.
    await act(async () => {
      registry.set(
        threadRowPermissionsAtom as never,
        new Map([
          [
            ENV_ID,
            {
              canOperateThread: true,
              triageOnly: false,
              canShareWithGuest: false,
              canMoveThreads: false,
            },
          ],
        ]) as never,
      );
      registry.set(
        threadListEnvironmentsAtom as never,
        {
          providersByEnvironmentId: new Map(),
          settlementEnvironmentIds: new Set(),
          snoozeEnvironmentIds: new Set(),
        } as never,
      );
    });
    expect(container.querySelector('[aria-label="Settle Custom ACP agent worker"]')).toBeNull();
    expect(container.querySelector('[aria-label="Un-settle Read-only settled worker"]')).toBeNull();
    expect(idleMenu?.getAttribute("data-menu-actions")).not.toContain("settle");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
