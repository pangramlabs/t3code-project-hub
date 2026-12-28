import { resetProjectHubCatchUpStoreForTests } from "@t3tools/client-runtime/project-hub-catch-up";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-batch2");
const PROJECT_ID = ProjectId.make("proj-batch2");
const COORD_THREAD_ID = ThreadId.make("thread-coord-batch2");
const WORKER_THREAD_ID = ThreadId.make("thread-worker-batch2");

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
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

vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => vi.fn(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_SERVER_SETTINGS) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: () => null,
  useServerConfigs: (() =>
    new Map([
      [ENV_ID, { environment: { capabilities: { projectHubFederation: true } } }],
    ])) as never,
  useThreadShellsForProjectRefs: (() => [
    {
      id: WORKER_THREAD_ID,
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      title: "Worker Alpha",
      session: { status: "running" },
      latestTurn: null,
      pendingBackgroundTasks: [],
      deletedAt: null,
      archivedAt: null,
      settledAt: null,
      settledOverride: null,
    },
  ]) as never,
  useThreadTitlesForProjectRefs: () => new Map([[WORKER_THREAD_ID, "Worker Alpha"]]),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => new Map(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const proxy = new Proxy(actual.serverEnvironment, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (value && typeof value === "object" && "permissionAtom" in value) {
        return { ...value, permissionAtom: () => allow };
      }
      return value;
    },
  });
  return {
    ...actual,
    serverEnvironment: proxy,
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({
    _tag: "Success" as const,
    value: { brief: null },
  })) as never,
}));

vi.mock(import("./ProjectHubEmbeddedThread"), () => ({
  ProjectHubEmbeddedThread: () => <div data-testid="embedded-thread">Embedded Thread</div>,
}));

import { ProjectHubAutomationTab } from "./ProjectHubAutomationTab";
import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";
import { ProjectHubSplitWorkspace } from "./ProjectHubPage";

function makeBatch2Snapshot(): ProjectHubSnapshot {
  const now = "2026-12-09T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Maintain clean hierarchy across desktop surfaces",
      coordinatorThreadId: COORD_THREAD_ID,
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
    },
    channels: [
      {
        id: "chan-general",
        projectId: PROJECT_ID,
        name: "general",
        description: "Main channel",
        createdAt: now,
      },
    ],
    tasks: [
      {
        id: "task-p1",
        projectId: PROJECT_ID,
        channelId: "chan-general",
        seq: 101,
        title: "High priority blocked task",
        description: "Needs decision on API shape.",
        status: "blocked",
        priority: 1,
        labels: ["web", "api", "urgent-fix"],
        dependsOn: ["task-p50"],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: "task-p50",
        projectId: PROJECT_ID,
        channelId: "chan-general",
        seq: 102,
        title: "Normal priority ready task",
        description: "Standard maintenance work.",
        status: "ready",
        priority: 50,
        labels: ["cleanup"],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
    recentPosts: [],
    memoryFiles: [
      {
        projectId: PROJECT_ID,
        relPath: "MEMORY.md",
        revision: 1,
        sha256: "abc123",
        byteSize: 120,
        summary: "Index",
        pinned: true,
        updatedByThreadId: null,
        updatedByActor: "coordinator",
        updatedAt: now,
      },
    ],
    artifacts: [
      {
        id: "art-1",
        projectId: PROJECT_ID,
        slug: "spec",
        title: "Spec",
        kind: "markdown",
        mimeType: "text/markdown",
        summary: "Design spec",
        tags: [],
        pinned: false,
        currentVersion: 1,
        sourceThreadId: null,
        sourceRunId: null,
        sourcePath: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      },
    ],
    timers: [],
    outbox: [
      {
        id: "outbox-urgent-1",
        projectId: PROJECT_ID,
        level: "urgent",
        title: "Approve release policy?",
        body: "Choose default cadence.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        options: [
          { id: "weekly", label: "Weekly batch", recommended: true },
          { id: "nightly", label: "Nightly" },
        ],
        answer: null,
        createdAt: now,
        deliveredAt: now,
        readAt: null,
      },
    ],
    recentInbox: [
      {
        id: "inbox-cross-1",
        projectId: PROJECT_ID,
        kind: "cross_project_message",
        sourceType: "system",
        sourceId: "proj-alpha",
        dedupeKey: "cross:1",
        priority: 20,
        payload: {
          sourceProjectId: "proj-alpha",
          sourceProjectTitle: "Alpha Platform",
          body: "Cross-project ping",
        },
        status: "pending",
        coalescedIntoBatchId: null,
        coordinatorRunId: null,
        createdAt: now,
        processedAt: null,
      },
    ],
    recentDreamRuns: [],
    provisionalHabits: [
      {
        id: "habit-stale-1",
        projectId: PROJECT_ID,
        title: "Prefer hairline lists",
        ruleText: "Use hairline dividers instead of nested cards.",
        rationale: "Reduces chrome noise.",
        source: "dream",
        sourceModelKey: "claudeAgent/claude-opus-5-5",
        status: "stale",
        staleReason: "model_changed",
        createdAt: now,
        updatedAt: now,
        lastConfirmedAt: now,
      },
    ],
    inboxCounts: { ...DEFAULT_PROJECT_INBOX_STATUS_COUNTS, pending: 2 },
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("focuses Inbox on Outbox alerts, omits duplicate Coordinator buttons, and edits Project Goal at the top of Hub Settings", async () => {
  const onNavigateTab = vi.fn();
  const snapshot = makeBatch2Snapshot();

  await using screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      catchUpBrief={null}
      onNavigateTab={onNavigateTab}
    />,
  );

  // Inbox shows Outbox directly without inline Project Goal clutter or duplicate Coordinator actions.
  expect(screen.container.querySelector('[data-overview-section="outbox"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-overview-section="project-goal"]')).toBeNull();
  expect(screen.getByRole("button", { name: /Wake Coordinator/i }).elements()).toHaveLength(0);
  expect(screen.container.textContent).not.toContain("Open Coordinator Thread");

  // Project Goal sits cleanly at the top of Hub Settings Sheet; Save Goal stays hidden while clean.
  await using _sheetScreen = await render(
    <ProjectHubSettingsSheet
      open
      onOpenChange={() => {}}
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      onNavigateTab={onNavigateTab}
    />,
  );
  expect(page.getByRole("button", { name: "Save Goal" }).elements()).toHaveLength(0);
  const goalInput = page.getByLabelText("Project goal");
  await userEvent.type(goalInput, " updated");
  await expect.element(page.getByRole("button", { name: "Save Goal" })).toBeVisible();
});

it("keeps Board task rows calm (P0/P1 only, dependencies in Detail) and applies requestedStatusFilter", async () => {
  const snapshot = makeBatch2Snapshot();
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";

  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
      requestedStatusFilter={{ status: "all", nonce: 1 }}
    />,
    { container },
  );

  const p1Row = screen.container.querySelector('[data-board-task-id="task-p1"]');
  const p50Row = screen.container.querySelector('[data-board-task-id="task-p50"]');
  expect(p1Row).not.toBeNull();
  expect(p50Row).not.toBeNull();

  // P1 shows a badge on the row; P50 does not. Dependencies stay in Task Detail.
  expect(p1Row!.textContent).toContain("P1");
  expect(p1Row!.textContent).not.toContain("depends:");
  expect(p50Row!.textContent).not.toContain("P50");

  // Opening Task Detail reveals full dependencies and priority.
  await userEvent.click(screen.getByRole("button", { name: /High priority blocked task/ }));
  const detail = screen.container.querySelector('[data-board-task-detail="task-p1"]');
  expect(detail?.textContent).toContain("depends: #102");

  // Requested status filter narrows the list directly to blocked tasks.
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
      requestedStatusFilter={{ status: "blocked", nonce: 2 }}
    />,
  );
  expect(screen.container.querySelector('[data-board-task-id="task-p1"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-p50"]')).toBeNull();
});

it("renders neutral Hub tab counts as muted numerals and keeps Coordinator buttons accessible on narrow viewports", async () => {
  resetProjectHubCatchUpStoreForTests();
  const snapshot = makeBatch2Snapshot();
  await page.viewport(1280, 800);

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubSplitWorkspace
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="T3 Code"
        workspaceRoot="/tmp/t3code"
        snapshot={snapshot}
        requestedTab="inbox"
        navigationKey="batch2-tabs"
        focusRequest={null}
        environmentOptions={[]}
        onSelectEnvironment={() => {}}
      />
    </div>,
  );

  const tabGroup = screen.getByRole("group", { name: "Project Hub sections" });
  const inboxTab = tabGroup.getByRole("button", { name: /Inbox/ }).element();
  const threadsTab = tabGroup.getByRole("button", { name: /Threads/ }).element();
  const boardTab = tabGroup.getByRole("button", { name: /Board/ }).element();
  const memoryTab = tabGroup.getByRole("button", { name: /Memory/ }).element();
  const automationTab = tabGroup.getByRole("button", { name: /Automation/ }).element();

  const tabs = tabGroup.element().querySelectorAll("button");
  expect(tabs).toHaveLength(6);
  expect(tabs[0]).toBe(inboxTab);
  expect(tabs[1]).toBe(threadsTab);

  // Neutral counts (active workers, ready tasks, pending inbox) use muted text, not Badge pills.
  expect(threadsTab.querySelector('[data-slot="badge"]')).toBeNull();
  expect(threadsTab.textContent).toContain("1");
  expect(boardTab.querySelector('[data-slot="badge"]')).toBeNull();
  expect(boardTab.textContent).toContain("1");
  expect(automationTab.querySelector('[data-slot="badge"]')).toBeNull();
  expect(automationTab.textContent).toContain("2");

  // Attention states (stale rules on Memory, unread Outbox on Inbox) keep colored Badge pills.
  expect(memoryTab.querySelector('[data-slot="badge"]')).not.toBeNull();
  expect(inboxTab.querySelector('[data-slot="badge"]')).not.toBeNull();

  // Narrow viewport keeps Wake Coordinator & Open Coordinator Thread reachable in Coordinator pane.
  await page.viewport(390, 844);
  await userEvent.click(
    screen.getByRole("group", { name: "Project Hub pane" }).getByRole("button", {
      name: "Coordinator",
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Wake Coordinator" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open Coordinator Thread" })).toBeVisible();
});

it("preserves cross-project inbox event metadata inside Automation's Event Inbox Inspector", async () => {
  await page.viewport(1280, 800);
  const snapshot = makeBatch2Snapshot();

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/t3code"
      snapshot={snapshot}
    />,
  );

  await userEvent.click(
    screen.container.querySelector('[data-automation-advanced-toggle="true"]')!,
  );
  await expect.element(screen.getByText("Cross-project", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("from Alpha Platform", { exact: true })).toBeVisible();
});

it("opens pinned Hub Settings sheet from any tab and switches tabs cleanly via command palette focusRequest", async () => {
  resetProjectHubCatchUpStoreForTests();
  const snapshot = makeBatch2Snapshot();
  await page.viewport(1280, 800);

  const renderWorkspace = (
    focusRequest: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly tab: "inbox" | "board" | "memory";
      readonly seq: number;
    } | null,
  ) => (
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubSplitWorkspace
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="T3 Code"
        workspaceRoot="/tmp/t3code"
        snapshot={snapshot}
        requestedTab="board"
        navigationKey="batch2-settings-gear"
        focusRequest={focusRequest}
        environmentOptions={[]}
        onSelectEnvironment={() => {}}
      />
    </div>
  );

  await using screen = await render(renderWorkspace(null));

  // On Board tab, pinned Hub settings gear opens Hub Settings sheet with Project Goal at the top.
  await userEvent.click(screen.getByRole("button", { name: "Hub settings" }));
  await expect.element(page.getByText("Hub Settings")).toBeVisible();
  await expect.element(page.getByLabelText("Project goal")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Hub Settings")).not.toBeInTheDocument();

  await screen.rerender(
    renderWorkspace({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      tab: "memory",
      seq: 1,
    }),
  );
  expect(screen.container.querySelector('[data-board-task-id="task-p1"]')).toBeNull();

  await screen.rerender(
    renderWorkspace({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      tab: "board",
      seq: 2,
    }),
  );
  await expect
    .element(screen.getByRole("button", { name: /Normal priority ready task/ }))
    .toBeVisible();
  expect(screen.container.querySelector('[data-board-task-id="task-p1"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-p50"]')).not.toBeNull();
});
