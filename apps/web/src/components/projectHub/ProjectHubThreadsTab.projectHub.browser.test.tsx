import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-hub-threads");
const PROJECT_ID = ProjectId.make("proj-hub-threads");
const COORD_THREAD_ID = ThreadId.make("thread-hub-coord");
const NOW = "2026-12-09T12:00:00.000Z";

const mockState = vi.hoisted(() => ({
  threads: [] as Array<EnvironmentThreadShell>,
  settlementSupported: true,
  operateScopeDenied: false,
  settleThread: vi.fn(async () => AsyncResult.success(undefined)),
  unsettleThread: vi.fn(async () => AsyncResult.success(undefined)),
  toastAdd: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  Link: (({
    children,
    to,
    params,
    ...rest
  }: {
    readonly children?: ReactNode;
    readonly to?: string;
    readonly params?: Record<string, string>;
    readonly [key: string]: unknown;
  }) => (
    <a {...rest} href={to && params ? `${to}:${JSON.stringify(params)}` : "#"} data-to={to}>
      {children}
    </a>
  )) as never,
}));

vi.mock(import("../../hooks/useThreadActions"), async (original) => ({
  ...(await original()),
  useThreadActions: (() => ({
    settleThread: mockState.settleThread,
    unsettleThread: mockState.unsettleThread,
  })) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShellsForProjectRefs: () => mockState.threads,
  useServerConfigs: (() =>
    mockState.settlementSupported ? new Map([[ENV_ID, {}]]) : new Map()) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScopeDenied: ((environmentId: EnvironmentId | null, scope: string) =>
    environmentId === ENV_ID &&
    scope === AuthOrchestrationOperateScope &&
    mockState.operateScopeDenied) as never,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: (...args: unknown[]) => mockState.toastAdd(...args),
    },
  };
});

import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";

function makeSnapshot(): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Threads tab manual settlement",
      coordinatorThreadId: COORD_THREAD_ID,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: true,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: NOW,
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
      createdAt: NOW,
      updatedAt: NOW,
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
  };
}

function makeWorker(
  overrides: Partial<EnvironmentThreadShell> & { readonly id: ThreadId; readonly title: string },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null,
    remoteWorking: false,
    pendingSubagentRequest: null,
    error: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T11:30:00.000Z",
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

function makeBucketFixtures() {
  const coordinator = makeWorker({
    id: COORD_THREAD_ID,
    title: "Project Coordinator",
  });
  const waiting = makeWorker({
    id: ThreadId.make("thread-waiting"),
    title: "Approve migration PR",
    hasPendingApprovals: true,
    updatedAt: "2026-12-09T11:55:00.000Z",
  });
  const working = makeWorker({
    id: ThreadId.make("thread-working"),
    title: "Run CI suite",
    remoteWorking: true,
    updatedAt: "2026-12-09T11:54:00.000Z",
  });
  const idle = makeWorker({
    id: ThreadId.make("thread-idle"),
    title: "Audit sidebar copy",
    updatedAt: "2026-12-09T11:50:00.000Z",
  });
  const reminder = makeWorker({
    id: ThreadId.make("thread-reminder"),
    title: "Re-check release notes",
    snoozedUntil: "2099-01-01T09:00:00.000Z",
    updatedAt: "2026-12-09T11:45:00.000Z",
  });
  const settled = makeWorker({
    id: ThreadId.make("thread-settled"),
    title: "Ship telemetry cleanup",
    settledAt: "2026-12-09T11:00:00.000Z",
    settledOverride: "settled",
    updatedAt: "2026-12-09T11:00:00.000Z",
  });
  return { coordinator, waiting, working, idle, reminder, settled };
}

it("lets users manually settle idle, waiting, and reminder threads and un-settle settled threads without selecting the row", async () => {
  await page.viewport(1280, 800);
  const { coordinator, waiting, working, idle, reminder, settled } = makeBucketFixtures();
  mockState.threads = [coordinator, waiting, working, idle, reminder, settled];
  mockState.settlementSupported = true;
  mockState.operateScopeDenied = false;
  mockState.settleThread.mockReset();
  mockState.settleThread.mockResolvedValue(AsyncResult.success(undefined));
  mockState.unsettleThread.mockReset();
  mockState.unsettleThread.mockResolvedValue(AsyncResult.success(undefined));
  mockState.toastAdd.mockReset();
  const onSelectThread = vi.fn();

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubThreadsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot()}
        onSelectThread={onSelectThread}
        onOpenArtifact={vi.fn()}
        onSwitchToAutomation={vi.fn()}
      />
    </div>,
  );

  // Coordinator thread is excluded; working threads do not expose a manual Settle button.
  expect(screen.getByText("Project Coordinator").query()).toBeNull();
  expect(screen.getByRole("button", { name: "Settle Run CI suite" }).query()).toBeNull();

  // Idle row exposes a visible labeled Settle button.
  const idleSettleButton = screen.getByRole("button", { name: "Settle Audit sidebar copy" });
  await expect.element(idleSettleButton).toBeVisible();
  expect(idleSettleButton.element().textContent).toContain("Settle");

  await userEvent.click(idleSettleButton);
  expect(mockState.settleThread).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    threadId: idle.id,
  });

  // Waiting and reminder rows also allow manual settlement.
  await userEvent.click(screen.getByRole("button", { name: "Settle Approve migration PR" }));
  expect(mockState.settleThread).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    threadId: waiting.id,
  });

  await userEvent.click(screen.getByRole("button", { name: "Settle Re-check release notes" }));
  expect(mockState.settleThread).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    threadId: reminder.id,
  });

  // Settled section starts collapsed; expanding it reveals Un-settle so settlement is reversible.
  expect(screen.getByText("Ship telemetry cleanup").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Settled/ }));
  const unsettleButton = screen.getByRole("button", { name: "Un-settle Ship telemetry cleanup" });
  await expect.element(unsettleButton).toBeVisible();
  expect(unsettleButton.element().textContent).toContain("Un-settle");

  await userEvent.click(unsettleButton);
  expect(mockState.unsettleThread).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    threadId: settled.id,
  });

  // Settling or un-settling never navigates into the thread row.
  expect(onSelectThread).not.toHaveBeenCalled();
  expect(mockState.toastAdd).not.toHaveBeenCalled();
});

it("gates Settle and Un-settle on triage permission and environment settlement support", async () => {
  await page.viewport(1280, 800);
  const { waiting, idle, reminder, settled } = makeBucketFixtures();
  mockState.threads = [waiting, idle, reminder, settled];
  mockState.settlementSupported = true;
  mockState.operateScopeDenied = true;
  mockState.settleThread.mockReset();
  mockState.unsettleThread.mockReset();

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubThreadsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot()}
        onSelectThread={vi.fn()}
        onOpenArtifact={vi.fn()}
        onSwitchToAutomation={vi.fn()}
      />
    </div>,
  );

  // Denied operate scope hides Settle on unsettled rows and Un-settle on settled rows.
  expect(screen.getByRole("button", { name: "Settle Audit sidebar copy" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Settle Approve migration PR" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Settle Re-check release notes" }).query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Settled/ }));
  await expect.element(screen.getByText("Ship telemetry cleanup")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Un-settle Ship telemetry cleanup" }).query(),
  ).toBeNull();

  // Even when triage is permitted, unsupported environments hide Settle and Un-settle.
  mockState.operateScopeDenied = false;
  mockState.settlementSupported = false;
  await screen.rerender(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubThreadsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot()}
        onSelectThread={vi.fn()}
        onOpenArtifact={vi.fn()}
        onSwitchToAutomation={vi.fn()}
      />
    </div>,
  );

  expect(screen.getByRole("button", { name: "Settle Audit sidebar copy" }).query()).toBeNull();
  expect(
    screen.getByRole("button", { name: "Un-settle Ship telemetry cleanup" }).query(),
  ).toBeNull();
});

it("disables in-flight row actions and surfaces error toasts when settle or un-settle fails", async () => {
  await page.viewport(1280, 800);
  const { idle, settled } = makeBucketFixtures();
  mockState.threads = [idle, settled];
  mockState.settlementSupported = true;
  mockState.operateScopeDenied = false;
  mockState.toastAdd.mockReset();

  let resolveSettle!: (value: AsyncResult.AsyncResult<undefined, Error>) => void;
  mockState.settleThread.mockReset();
  mockState.settleThread.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveSettle = resolve;
      }) as never,
  );
  mockState.unsettleThread.mockReset();
  mockState.unsettleThread.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Unsettle rejected"))) as never,
  );

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubThreadsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot()}
        onSelectThread={vi.fn()}
        onOpenArtifact={vi.fn()}
        onSwitchToAutomation={vi.fn()}
      />
    </div>,
  );

  const idleSettleButton = screen.getByRole("button", { name: "Settle Audit sidebar copy" });
  await userEvent.click(idleSettleButton);
  await expect.element(idleSettleButton).toBeDisabled();
  expect(mockState.settleThread).toHaveBeenCalledTimes(1);

  resolveSettle(AsyncResult.failure(Cause.fail(new Error("Settle rejected"))));
  await expect.element(idleSettleButton).toBeEnabled();
  await vi.waitFor(() => {
    expect(mockState.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Failed to settle thread",
        description: "Settle rejected",
      }),
    );
  });

  await userEvent.click(screen.getByRole("button", { name: /Settled/ }));
  await userEvent.click(screen.getByRole("button", { name: "Un-settle Ship telemetry cleanup" }));
  await vi.waitFor(() => {
    expect(mockState.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Failed to un-settle thread",
        description: "Unsettle rejected",
      }),
    );
  });
});
