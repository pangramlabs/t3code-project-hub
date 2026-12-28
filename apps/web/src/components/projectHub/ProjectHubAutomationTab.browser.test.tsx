import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSnapshot, ProjectMemoryRevision } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env-auto");
const PROJECT_ID = ProjectId.make("proj-auto");

const mockState = vi.hoisted(() => ({
  allowed: true,
  updateConfig: vi.fn(),
  resetCircuitBreaker: vi.fn(),
  createTimer: vi.fn(),
  updateTimer: vi.fn(),
  cancelTimer: vi.fn(),
  resumeTimer: vi.fn(),
  triggerDream: vi.fn(),
  revertDreamRun: vi.fn(),
  loadMemoryHistory: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => mockState.allowed) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentProviders: () => new Map(),
}));

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentSettings: () => ({}) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) => {
      if (command === serverEnvironment.projectHubUpdateConfig) return mockState.updateConfig;
      if (command === serverEnvironment.projectHubResetCircuitBreaker) {
        return mockState.resetCircuitBreaker;
      }
      if (command === serverEnvironment.projectHubTimerCreate) return mockState.createTimer;
      if (command === serverEnvironment.projectHubTimerUpdate) return mockState.updateTimer;
      if (command === serverEnvironment.projectHubTimerCancel) return mockState.cancelTimer;
      if (command === serverEnvironment.projectHubTimerResume) return mockState.resumeTimer;
      if (command === serverEnvironment.projectHubDreamTrigger) return mockState.triggerDream;
      if (command === serverEnvironment.projectHubDreamRevert) return mockState.revertDreamRun;
      if (command === serverEnvironment.projectHubMemoryHistory) return mockState.loadMemoryHistory;
      return vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
    }) as never,
  };
});

import { fakeTimers, render } from "../../../test/render";
import "../../index.css";
import { ProjectHubAutomationTab } from "./ProjectHubAutomationTab";
import { parseProjectHubTab } from "./projectHubUtils";

function resetMocks() {
  mockState.allowed = true;
  mockState.updateConfig.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.resetCircuitBreaker.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      circuitBreaker: {
        wakesInWindow: 0,
        maxWakesPerHour: 20,
        tripped: false,
        cooldownUntil: null,
      },
      resumedDrain: true,
    },
  });
  mockState.createTimer.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.updateTimer.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.cancelTimer.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  mockState.resumeTimer.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.triggerDream.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      id: "dream-manual-new",
      summary: "Consolidated 2 completed tasks into MEMORY.md",
    },
  });
  mockState.revertDreamRun.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.loadMemoryHistory.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      revisions: [
        {
          id: "rev-after-2",
          projectId: PROJECT_ID,
          relPath: "MEMORY.md",
          revision: 2,
          content: "# Project Memory Index\n- Updated architecture notes\n- New automation tab",
          reason: "Dream consolidation (manual)",
          actorThreadId: null,
          actorKind: "dream",
          createdAt: "2026-11-28T14:00:00.000Z",
        },
        {
          id: "rev-before-1",
          projectId: PROJECT_ID,
          relPath: "MEMORY.md",
          revision: 1,
          content: "# Project Memory Index\n- Old draft notes",
          reason: "Seeded default",
          actorThreadId: null,
          actorKind: "system",
          createdAt: "2026-11-28T12:00:00.000Z",
        },
      ] satisfies ReadonlyArray<ProjectMemoryRevision>,
    },
  });
}

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-11-28T15:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship Automation Inspector tab",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        dedupeWindowMinutes: 45,
        quietHours: {
          enabled: false,
          startHour: 22,
          endHour: 7,
        },
      },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: "2026-11-28T14:00:00.000Z",
      },
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 40,
        maxHoursBeforeRotate: 24,
        lastRotatedAt: null,
        rotationCount: 0,
      },
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 5000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [
      {
        id: "timer-active-1",
        projectId: PROJECT_ID,
        kind: "interval",
        title: "CI Watchdog",
        promptHint: "Inspect failing checks on main",
        schedule: { type: "interval", everyMs: 30 * 60_000 },
        cancelOnEventKey: "ci:green",
        enabled: true,
        nextFireAt: "2026-11-28T15:30:00.000Z",
        lastFiredAt: "2026-11-28T15:00:00.000Z",
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "timer-paused-2",
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Old Follow-Up",
        promptHint: "Check release tag",
        schedule: { type: "once", runAt: "2026-11-28T12:00:00.000Z" },
        cancelOnEventKey: null,
        enabled: false,
        nextFireAt: null,
        lastFiredAt: "2026-11-28T12:00:00.000Z",
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    outbox: [],
    recentInbox: [
      {
        id: "ev-pending-1",
        projectId: PROJECT_ID,
        kind: "task_completed",
        sourceType: "board",
        sourceId: "task-101",
        dedupeKey: "task:101:done",
        priority: 20,
        payload: { taskId: "task-101", summary: "Dreaming merged" },
        status: "pending",
        coalescedIntoBatchId: null,
        coordinatorRunId: null,
        createdAt: now,
        processedAt: null,
      },
      {
        id: "ev-completed-2",
        projectId: PROJECT_ID,
        kind: "timer_fired",
        sourceType: "timer",
        sourceId: "timer-active-1",
        dedupeKey: null,
        priority: 50,
        payload: { title: "CI Watchdog" },
        status: "completed",
        coalescedIntoBatchId: "batch-abcdef123456",
        coordinatorRunId: RunId.make("run-coord-7"),
        createdAt: now,
        processedAt: now,
      },
      {
        id: "ev-failed-3",
        projectId: PROJECT_ID,
        kind: "webhook_received",
        sourceType: "webhook",
        sourceId: "wh-9",
        dedupeKey: null,
        priority: 10,
        payload: { error: "timeout" },
        status: "failed",
        coalescedIntoBatchId: "batch-failed9999",
        coordinatorRunId: null,
        createdAt: now,
        processedAt: now,
      },
    ],
    recentDreamRuns: [
      {
        id: "dream-run-1",
        projectId: PROJECT_ID,
        trigger: "manual",
        status: "completed",
        modelSelection: null,
        summary: "Consolidated 2 tasks into MEMORY.md",
        changedPaths: ["MEMORY.md"],
        revisionIds: ["rev-after-2"],
        revisions: [
          {
            relPath: "MEMORY.md",
            revisionId: "rev-after-2",
            beforeRevision: 1,
            beforeRevisionId: "rev-before-1",
            afterRevision: 2,
          },
        ],
        errorMessage: null,
        startedAt: "2026-11-28T14:00:00.000Z",
        completedAt: "2026-11-28T14:00:05.000Z",
        revertedAt: null,
      },
    ],
    circuitBreaker: {
      wakesInWindow: 20,
      maxWakesPerHour: 20,
      tripped: true,
      cooldownUntil: "2099-01-01T00:00:00.000Z",
    },
    revision: 1,
  };
}

function renderTab(snapshot: ProjectHubSnapshot) {
  return render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
  );
}

async function openAdvancedSettings(screen: { readonly container: HTMLElement }) {
  await userEvent.click(
    screen.container.querySelector<HTMLElement>("[data-automation-advanced-toggle]")!,
  );
}

const section = (screen: { readonly container: HTMLElement }, name: string) =>
  screen.container.querySelector<HTMLElement>(`[data-automation-section="${name}"]`);

const banner = (screen: { readonly container: HTMLElement }, name: string) =>
  screen.container.querySelector<HTMLElement>(`[data-automation-banner="${name}"]`);

function makeTimer(
  overrides: Partial<ProjectHubSnapshot["timers"][number]>,
): ProjectHubSnapshot["timers"][number] {
  return { ...makeSnapshot().timers[0]!, cancelOnEventKey: null, ...overrides };
}

it("parses automation tab search param for deep linking", () => {
  expect(parseProjectHubTab("automation")).toBe("automation");
});

it("shows automations and Dreaming first, with advanced settings collapsed behind a summary", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    circuitBreaker: { wakesInWindow: 3, maxWakesPerHour: 50, tripped: false, cooldownUntil: null },
  });

  expect(section(screen, "timers")!.textContent).toContain("Scheduled Automations");
  expect(section(screen, "dreaming")).not.toBeNull();
  expect(banner(screen, "circuit-breaker")).toBeNull();
  expect(banner(screen, "attention-suppression")).toBeNull();

  const advanced = section(screen, "advanced-settings")!;
  expect(advanced.textContent).toContain("Balanced · 50 wakes/hr · Max 4 review rounds");
  for (const name of ["circuit-breaker", "attention-policy", "review-policy", "dreaming-tuning"]) {
    expect(section(screen, name)).toBeNull();
  }

  await openAdvancedSettings(screen);
  for (const name of [
    "circuit-breaker",
    "attention-policy",
    "review-policy",
    "dreaming-tuning",
    "inbox",
  ]) {
    expect(section(screen, name)).not.toBeNull();
  }

  await openAdvancedSettings(screen);
  expect(section(screen, "attention-policy")).toBeNull();
});

it("resets a tripped circuit breaker from the banner while advanced settings stay collapsed", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  await using screen = await renderTab(makeSnapshot());

  const breakerBanner = banner(screen, "circuit-breaker")!;
  expect(breakerBanner.textContent).toContain("Coordinator Loop Protection");
  expect(breakerBanner.textContent).toContain("Paused");
  expect(breakerBanner.textContent).toContain("prevent a runaway loop from burning usage");
  expect(breakerBanner.textContent).toContain("20 / 20");
  expect(section(screen, "circuit-breaker")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Reset & Resume Now" }));
  expect(mockState.resetCircuitBreaker).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID },
  });

  // Configure opens Advanced settings and lands keyboard focus on the breaker card.
  await userEvent.click(screen.getByRole("button", { name: "Configure" }));
  expect(section(screen, "circuit-breaker")!.textContent).toContain("Paused");
  expect(document.activeElement).toBe(section(screen, "circuit-breaker"));
});

it("saves attention policy, dreaming, dream diff and revert, and filters the inbox", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    circuitBreaker: { wakesInWindow: 3, maxWakesPerHour: 50, tripped: false, cooldownUntil: null },
  });

  // Dreaming applies its switch at once and saves the nightly time on its own.
  await expect
    .element(
      screen.getByText("Off. Turn on automatic dreaming to consolidate once a day at this time."),
    )
    .toBeVisible();
  await userEvent.click(screen.getByRole("switch", { name: "Enable automatic dreaming" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      dreamConfig: { enabled: true },
    },
  });

  expect(screen.getByRole("button", { name: "Save time" }).elements()).toHaveLength(0);
  await userEvent.fill(screen.getByLabelText("Nightly dream time of day"), "04:15");
  await userEvent.click(screen.getByRole("button", { name: "Save time" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, nightlyDreamTime: "04:15" },
  });

  await userEvent.click(screen.getByRole("button", { name: "Dream Now" }));
  expect(mockState.triggerDream).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      reason: "Manual Dream trigger from Automation tab",
    },
  });

  const dreamCard = screen.container.querySelector<HTMLElement>(
    '[data-dream-run-id="dream-run-1"]',
  )!;
  await userEvent.click(screen.getByRole("button", { name: "Inspect Diff" }));
  await vi.waitFor(() => {
    expect(mockState.loadMemoryHistory).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, relPath: "MEMORY.md", limit: 50 },
    });
    expect(dreamCard.textContent).toContain("- - Old draft notes");
    expect(dreamCard.textContent).toContain("+ - New automation tab");
  });

  await userEvent.click(screen.getByRole("button", { name: "Revert" }));
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Revert Dream Run?");
  });
  await userEvent.click(page.getByRole("button", { name: "Revert Dream Run" }));
  expect(mockState.revertDreamRun).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      dreamRunId: "dream-run-1",
      reason: "Reverted from Automation Inspector UI",
    },
  });

  await openAdvancedSettings(screen);

  // Attention policy editor updates digest interval, dedupe window, and quiet hours.
  const digestInput = screen.getByLabelText("Digest interval minutes");
  await userEvent.clear(digestInput);
  await userEvent.type(digestInput, "90");
  const dedupeInput = screen.getByLabelText("Dedupe window minutes");
  await userEvent.clear(dedupeInput);
  await userEvent.type(dedupeInput, "30");
  await userEvent.click(screen.getByRole("switch", { name: "Enable quiet hours" }));
  await userEvent.click(screen.getByRole("button", { name: "Save Attention Policy" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        digestIntervalMinutes: 90,
        dedupeWindowMinutes: 30,
        quietHours: { enabled: true },
      },
    },
  });

  // Dream tuning sends only the tuning fields, so it cannot undo a toggle made elsewhere.
  const idleInput = screen.getByLabelText("Dream idle minutes");
  await userEvent.clear(idleInput);
  await userEvent.type(idleInput, "45");
  await userEvent.click(screen.getByRole("button", { name: "Save Dream Tuning" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      dreamConfig: { modelSelection: null, idleMinutes: 45, minEvents: 5 },
    },
  });

  // Event Inbox Inspector: status filter pills, coalescing batch badge, and expandable payload details.
  const inboxSection = section(screen, "inbox")!;
  expect(inboxSection.textContent).toContain("batch:batch-ab");
  expect(inboxSection.querySelectorAll("[data-inbox-event-id]").length).toBe(3);

  await userEvent.click(screen.getByRole("button", { name: "Failed (1)" }));
  expect(inboxSection.querySelectorAll("[data-inbox-event-id]").length).toBe(1);
  expect(inboxSection.querySelector('[data-inbox-event-id="ev-failed-3"]')).not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(inboxSection.textContent).toContain("batch-failed9999");
  expect(inboxSection.textContent).toContain('"timeout"');
});

it("displays a human-readable Needs input badge for thread_awaiting_input inbox events", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    recentInbox: [
      {
        id: "ev-awaiting-1",
        projectId: PROJECT_ID,
        kind: "thread_awaiting_input",
        sourceType: "thread",
        sourceId: "thread-worker-4",
        dedupeKey: "thread-input:thread-worker-4:req-1",
        priority: 15,
        payload: {
          threadId: "thread-worker-4",
          requestId: "req-1",
          requestKind: "command",
          blocking: true,
          summary: "Command approval required",
        },
        status: "pending",
        coalescedIntoBatchId: null,
        coordinatorRunId: null,
        createdAt: "2026-11-28T15:00:00.000Z",
        processedAt: null,
      },
    ],
  });
  await openAdvancedSettings(screen);
  const inboxSection = section(screen, "inbox")!;
  expect(inboxSection.textContent).toContain("Needs input");
  expect(inboxSection.textContent).not.toContain("thread_awaiting_input");
});

it("creates automations with the schedule builder: weekdays at a time, an interval in hours, and once", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({ ...base, serverTimeZone: "America/New_York" });

  // Daily at a time, narrowed to weekdays, in the Hub's zone.
  await userEvent.click(screen.getByRole("button", { name: "New automation" }));
  const dialog = page.getByRole("dialog");
  const create = dialog.getByRole("button", { name: "Create automation" });
  await expect.element(create).toBeDisabled();
  await userEvent.type(dialog.getByLabelText("Automation title"), "Daily PR triage");
  await userEvent.type(dialog.getByLabelText("Automation instructions"), "Triage open PRs");
  await userEvent.fill(dialog.getByLabelText("Run time"), "08:30");
  await expect.element(dialog.getByText("Daily at 8:30 AM (America/New_York)")).toBeInTheDocument();
  await userEvent.click(dialog.getByRole("button", { name: "Weekdays", exact: true }));
  await expect
    .element(dialog.getByText("Weekdays at 8:30 AM (America/New_York)"))
    .toBeInTheDocument();
  // Friday off leaves a custom set of days.
  await userEvent.click(dialog.getByRole("button", { name: "Fri", exact: true }));
  await expect
    .element(dialog.getByText("Mon, Tue, Wed, Thu at 8:30 AM (America/New_York)"))
    .toBeInTheDocument();
  await userEvent.click(create);
  await vi.waitFor(() => {
    expect(mockState.createTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Daily PR triage",
        promptHint: "Triage open PRs",
        schedule: {
          type: "fixed_time",
          timeOfDay: "08:30",
          weekdays: [1, 2, 3, 4],
          timezone: "America/New_York",
        },
      },
    });
  });
  await expect.element(dialog).not.toBeInTheDocument();

  // An interval counts in minutes, hours or days, and rejects a count out of range.
  await userEvent.click(screen.getByRole("button", { name: "New automation" }));
  await userEvent.type(dialog.getByLabelText("Automation title"), "CI sweep");
  await userEvent.click(dialog.getByRole("button", { name: "Every interval" }));
  const count = dialog.getByLabelText("Interval count");
  await userEvent.clear(count);
  await expect.element(dialog.getByText("Enter a positive whole number.")).toBeInTheDocument();
  await expect.element(dialog.getByRole("button", { name: "Create automation" })).toBeDisabled();
  await userEvent.fill(count, "99999999999");
  await expect
    .element(dialog.getByText("Enter an interval between 1 minute and 365 days."))
    .toBeInTheDocument();
  await userEvent.fill(count, "2");
  await userEvent.click(dialog.getByRole("combobox", { name: "Interval unit" }));
  await userEvent.click(page.getByRole("option", { name: "Hours" }));
  await expect.element(dialog.getByText("Every 2 hours")).toBeInTheDocument();
  await userEvent.click(dialog.getByRole("button", { name: "Create automation" }));
  await vi.waitFor(() => {
    expect(mockState.createTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        kind: "interval",
        title: "CI sweep",
        promptHint: "",
        schedule: { type: "interval", everyMs: 7_200_000 },
      },
    });
  });

  // Once runs at a picked local date and time, as a follow-up.
  await userEvent.click(screen.getByRole("button", { name: "New automation" }));
  await userEvent.type(dialog.getByLabelText("Automation title"), "Release check");
  await userEvent.click(dialog.getByRole("button", { name: "Once", exact: true }));
  // A time that has already passed is refused when saving, and the form stays open.
  await userEvent.fill(dialog.getByLabelText("Run date and time"), "2020-03-04T10:15");
  await userEvent.click(dialog.getByRole("button", { name: "Create automation" }));
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("Pick a date and time in the future.");
  expect(mockState.createTimer).toHaveBeenCalledTimes(2);
  await userEvent.fill(dialog.getByLabelText("Run date and time"), "2031-03-04T10:15");
  await expect.element(dialog.getByText(/^Once · Mar 4 at /)).toBeInTheDocument();
  await userEvent.type(dialog.getByLabelText("Cancel on event key"), "release:done");
  await userEvent.click(dialog.getByRole("button", { name: "Create automation" }));
  await vi.waitFor(() => {
    expect(mockState.createTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Release check",
        promptHint: "",
        schedule: { type: "once", runAt: new Date(2031, 2, 4, 10, 15).toISOString() },
        cancelOnEventKey: "release:done",
      },
    });
  });
  expect(mockState.createTimer).toHaveBeenCalledTimes(3);
});

it("edits an automation in place, keeping an inherited zone, its weekdays and an interval the form cannot show", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    serverTimeZone: "America/New_York",
    timers: [
      makeTimer({
        id: "weekly",
        kind: "fixed_time",
        title: "Weekly digest",
        promptHint: "Summarize the week",
        schedule: { type: "fixed_time", timeOfDay: "03:00", weekdays: [1, 3] },
      }),
      makeTimer({
        id: "dream-interval",
        kind: "dream",
        title: "Agent dream",
        promptHint: "",
        schedule: { type: "interval", everyMs: 90_000 },
      }),
    ],
  });
  const dialog = page.getByRole("dialog");

  // Saving untouched sends nothing, so 90 seconds is not rounded to the 2 minutes the form shows.
  await userEvent.click(screen.getByRole("button", { name: "Edit automation Agent dream" }));
  await expect.element(dialog.getByLabelText("Interval count")).toHaveValue(2);
  await userEvent.click(dialog.getByRole("button", { name: "Save automation" }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(mockState.updateTimer).not.toHaveBeenCalled();

  // A rename sends the title alone, leaving the schedule, prompt and event key as the server has them.
  await userEvent.click(screen.getByRole("button", { name: "Edit automation Agent dream" }));
  await userEvent.fill(dialog.getByLabelText("Automation title"), "Agent dream v2");
  await userEvent.click(dialog.getByRole("button", { name: "Save automation" }));
  await vi.waitFor(() => {
    expect(mockState.updateTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, timerId: "dream-interval", title: "Agent dream v2" },
    });
  });
  await expect.element(dialog).not.toBeInTheDocument();

  // A timer that inherits the Hub's zone keeps inheriting it; only the edited fields change.
  await userEvent.click(screen.getByRole("button", { name: "Edit automation Weekly digest" }));
  await expect.element(dialog.getByLabelText("Timezone")).toHaveValue("");
  await expect.element(dialog.getByText("Mon, Wed at 3:00 AM")).toBeInTheDocument();
  await userEvent.fill(dialog.getByLabelText("Run time"), "04:30");
  await userEvent.click(dialog.getByRole("button", { name: "Fri", exact: true }));
  await userEvent.type(dialog.getByLabelText("Cancel on event key"), "digest:sent");
  await userEvent.click(dialog.getByRole("button", { name: "Save automation" }));
  await vi.waitFor(() => {
    expect(mockState.updateTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        timerId: "weekly",
        schedule: { type: "fixed_time", timeOfDay: "04:30", weekdays: [1, 3, 5] },
        cancelOnEventKey: "digest:sent",
      },
    });
  });
  expect(mockState.updateTimer).toHaveBeenCalledTimes(2);
  expect(mockState.createTimer).not.toHaveBeenCalled();
  expect(mockState.cancelTimer).not.toHaveBeenCalled();
});

it("pauses and resumes recurring automations with a switch and cancels a one-time automation with a button", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    timers: [
      base.timers[0]!,
      makeTimer({
        id: "timer-recurring-paused",
        kind: "fixed_time",
        title: "Daily Digest Check",
        schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "UTC" },
        enabled: false,
        nextFireAt: null,
      }),
      makeTimer({
        id: "timer-oneshot-active",
        kind: "followup",
        title: "Release Follow-Up",
        schedule: { type: "once", runAt: "2099-11-28T16:00:00.000Z" },
        nextFireAt: "2099-11-28T16:00:00.000Z",
        lastFiredAt: null,
      }),
      makeTimer({
        id: "timer-oneshot-fired",
        kind: "followup",
        title: "Fired Release Check",
        schedule: { type: "once", runAt: "2026-11-28T12:00:00.000Z" },
        enabled: false,
        nextFireAt: null,
        lastFiredAt: "2026-11-28T12:00:00.000Z",
      }),
      makeTimer({
        id: "timer-oneshot-canceled",
        kind: "followup",
        title: "Canceled Follow-Up",
        schedule: { type: "once", runAt: "2026-11-28T16:00:00.000Z" },
        enabled: false,
        nextFireAt: null,
        lastFiredAt: null,
      }),
    ],
  });

  const timersSection = section(screen, "timers")!;
  const row = (id: string) => timersSection.querySelector<HTMLElement>(`[data-timer-id="${id}"]`)!;

  expect(timersSection.textContent).toContain("2 active");
  expect(timersSection.textContent).toContain("1 paused");
  expect(row("timer-active-1").textContent).toContain("Every 30 minutes");
  expect(row("timer-active-1").textContent).toContain("cancel on: ci:green");
  expect(row("timer-recurring-paused").dataset.timerStatus).toBe("paused");
  expect(row("timer-recurring-paused").textContent).toContain("Daily at 9:00 AM (UTC) · Paused");
  expect(row("timer-oneshot-active").textContent).toContain("Next run in");
  expect(row("timer-oneshot-fired").dataset.timerStatus).toBe("fired");
  expect(row("timer-oneshot-fired").textContent).toContain("Fired");
  expect(row("timer-oneshot-canceled").dataset.timerStatus).toBe("canceled");
  expect(row("timer-oneshot-canceled").textContent).toContain("Canceled");

  // An ended one-time automation has nothing left to do.
  expect(row("timer-oneshot-fired").querySelector("button")).toBeNull();
  expect(row("timer-oneshot-canceled").querySelector("button")).toBeNull();
  // A paused automation resumes but is not editable until it runs again.
  expect(row("timer-recurring-paused").querySelector('[role="switch"]')).not.toBeNull();
  expect(
    screen.getByRole("button", { name: "Edit automation Daily Digest Check" }).elements(),
  ).toHaveLength(0);
  // A one-time automation cannot resume once canceled, so it has no switch to flip back.
  expect(row("timer-oneshot-active").querySelector('[role="switch"]')).toBeNull();

  await userEvent.click(screen.getByRole("switch", { name: "Enable CI Watchdog" }));
  expect(mockState.cancelTimer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, timerId: "timer-active-1" },
  });

  await userEvent.click(
    screen.getByRole("button", { name: "Cancel automation Release Follow-Up" }),
  );
  expect(mockState.cancelTimer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, timerId: "timer-oneshot-active" },
  });

  // Paused filter shows only the resumable recurring automation.
  await userEvent.click(screen.getByRole("button", { name: "Paused", exact: true }));
  expect(timersSection.querySelectorAll("[data-timer-id]").length).toBe(1);
  await userEvent.click(screen.getByRole("switch", { name: "Enable Daily Digest Check" }));
  expect(mockState.resumeTimer).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, timerId: "timer-recurring-paused" },
  });

  // Ended filter shows fired and canceled one-time automations.
  await userEvent.click(screen.getByRole("button", { name: "Ended", exact: true }));
  expect(timersSection.querySelectorAll("[data-timer-id]").length).toBe(2);
  expect(row("timer-oneshot-fired")).not.toBeNull();
  expect(row("timer-oneshot-canceled")).not.toBeNull();
});

it("shows an empty state and locks every automation control without permission", async () => {
  resetMocks();
  mockState.allowed = false;
  await page.viewport(1280, 900);
  const base = makeSnapshot();

  {
    await using screen = await renderTab({ ...base, timers: [] });
    expect(section(screen, "timers")!.textContent).toContain("No scheduled automations");
    await expect.element(screen.getByRole("button", { name: "New automation" })).toBeDisabled();
  }

  await using screen = await renderTab(base);
  await expect.element(screen.getByRole("button", { name: "New automation" })).toBeDisabled();
  await expect.element(screen.getByRole("switch", { name: "Enable CI Watchdog" })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Edit automation CI Watchdog" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("switch", { name: "Enable automatic dreaming" }))
    .toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Dream Now" })).toBeDisabled();
});

it("renders the automation list from the German catalog, including plural schedule summaries", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{
        ...base,
        timers: [
          base.timers[0]!,
          makeTimer({
            id: "hourly",
            title: "Hourly sweep",
            schedule: { type: "interval", everyMs: 3_600_000 },
            nextFireAt: "2099-01-01T00:00:00.000Z",
          }),
        ],
      }}
    />,
    { locale: "de" },
  );

  const timersSection = section(screen, "timers")!;
  expect(timersSection.textContent).toContain("Geplante Automatisierungen");
  expect(timersSection.textContent).toContain("Alle 30 Minuten");
  expect(timersSection.textContent).toContain("Jede Stunde · Nächste Ausführung in ");
  await expect
    .element(screen.getByRole("button", { name: "Automatisierung CI Watchdog bearbeiten" }))
    .toBeInTheDocument();
  expect(section(screen, "advanced-settings")!.textContent).toContain("Erweiterte Einstellungen");
});

it("shows a stored single-digit nightly dream hour in the time input and saves it padded", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    nightlyDreamTimerId: "nightly",
    timers: [
      makeTimer({
        id: "nightly",
        kind: "dream",
        title: "Nightly dream",
        schedule: { type: "fixed_time", timeOfDay: "3:00" },
      }),
    ],
  });

  const time = screen.getByLabelText("Nightly dream time of day");
  await expect.element(time).toHaveValue("03:00");
  // Padding the stored value is not an edit.
  expect(screen.getByRole("button", { name: "Save time" }).elements()).toHaveLength(0);

  await userEvent.fill(time, "04:05");
  await userEvent.click(screen.getByRole("button", { name: "Save time" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, nightlyDreamTime: "04:05" },
  });
});

it("toggles Dreaming and saves Dream Tuning as patches that share no field", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  await using screen = await renderTab(makeSnapshot());

  await userEvent.click(screen.getByRole("switch", { name: "Enable automatic dreaming" }));
  await openAdvancedSettings(screen);
  await userEvent.fill(screen.getByLabelText("Dream minimum events"), "9");
  await userEvent.click(screen.getByRole("button", { name: "Save Dream Tuning" }));

  const patches = mockState.updateConfig.mock.calls.map(
    ([call]) => (call as { input: { dreamConfig: Record<string, unknown> } }).input.dreamConfig,
  );
  expect(patches).toEqual([
    { enabled: true },
    { modelSelection: null, idleMinutes: 30, minEvents: 9 },
  ]);
  const [toggle, tuning] = patches.map((patch) => Object.keys(patch!));
  expect(toggle!.filter((field) => tuning!.includes(field))).toEqual([]);
});

it("handles inherited dream model labels, expired breaker cooldowns, missing beforeRevision diffs, equal quiet hours, and server inboxCounts", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  // History missing beforeRevision (r1) must render the unavailable state, not an all-green diff.
  mockState.loadMemoryHistory.mockResolvedValue({
    _tag: "Success",
    value: {
      revisions: [
        {
          id: "rev-after-2",
          projectId: PROJECT_ID,
          relPath: "MEMORY.md",
          revision: 2,
          content: "# Project Memory Index\n- Updated architecture notes",
          reason: "Dream consolidation (manual)",
          actorThreadId: null,
          actorKind: "dream",
          createdAt: "2026-11-28T14:00:00.000Z",
        },
      ] satisfies ReadonlyArray<ProjectMemoryRevision>,
    },
  });

  const base = makeSnapshot();
  await using screen = await renderTab({
    ...base,
    config: {
      ...base.config!,
      coordinatorModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      attentionPolicy: {
        ...base.config!.attentionPolicy,
        quietHours: { enabled: true, startHour: 22, endHour: 22 },
      },
    },
    circuitBreaker: {
      wakesInWindow: 20,
      maxWakesPerHour: 20,
      tripped: true,
      // Already in the past, so the UI must derive Healthy instead of staying Paused.
      cooldownUntil: "2020-01-01T00:00:00.000Z",
    },
    inboxCounts: { pending: 3, processing: 0, completed: 45, failed: 1, superseded: 0 },
  });

  expect(banner(screen, "circuit-breaker")).toBeNull();
  await openAdvancedSettings(screen);

  const breakerSection = section(screen, "circuit-breaker")!;
  expect(breakerSection.textContent).toContain("Healthy");
  expect(breakerSection.textContent).not.toContain("prevent a runaway loop from burning usage");

  const tuningSection = section(screen, "dreaming-tuning")!;
  expect(tuningSection.textContent).toContain("Inherit Coordinator model (codex/gpt-5.4)");
  expect(tuningSection.textContent).not.toContain("Deterministic (no LLM)");

  expect(section(screen, "attention-policy")!.textContent).toContain(
    "Start and end hours must be different when quiet hours are enabled.",
  );
  await expect
    .element(screen.getByRole("button", { name: "Save Attention Policy" }))
    .toBeDisabled();

  const dreamCard = screen.container.querySelector<HTMLElement>(
    '[data-dream-run-id="dream-run-1"]',
  )!;
  await userEvent.click(screen.getByRole("button", { name: "Inspect Diff" }));
  await vi.waitFor(() => {
    expect(dreamCard.textContent).toContain(
      "Diff unavailable (historical revision outside fetched window).",
    );
    expect(dreamCard.textContent).not.toContain("+ # Project Memory Index");
  });

  const inboxSection = section(screen, "inbox")!;
  expect(inboxSection.textContent).toContain("All (49)");
  expect(inboxSection.textContent).toContain("Pending (3)");
  expect(inboxSection.textContent).toContain("Completed (45)");
});

it("displays Deterministic (no LLM) when neither dream override nor coordinator model is configured", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  await using screen = await renderTab(makeSnapshot());
  await openAdvancedSettings(screen);

  const tuningSection = section(screen, "dreaming-tuning")!;
  expect(tuningSection.textContent).toContain("Deterministic (no LLM)");
  expect(tuningSection.textContent).not.toContain("Inherit Coordinator model");
});

it("edits maxWakesPerHour with validation and renders tight-loop/consecutive-failure trip reasons with auto-resume ETA", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  const base = makeSnapshot();
  const tightLoopSnapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      maxWakesPerHour: 50,
    },
    circuitBreaker: {
      wakesInWindow: 12,
      maxWakesPerHour: 50,
      tripped: true,
      cooldownUntil: "2099-01-01T00:05:00.000Z",
      tripReason: "tight_loop",
      consecutiveFailures: 0,
      rapidWakesInWindow: 5,
    },
  };

  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={tightLoopSnapshot}
    />,
    { container },
  );
  await openAdvancedSettings(screen);

  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Paused");
  expect(breakerSection.textContent).toContain("Rapid burst");
  expect(breakerSection.textContent).toContain("5 rapid repeated wakeups in 3m");
  expect(breakerSection.textContent).toContain("prevent a runaway loop from burning usage");
  expect(breakerSection.textContent).toContain("auto-resumes in");
  expect(breakerSection.textContent).toContain("12 / 50");

  // Out-of-range maxWakesPerHour disables save and displays inline bounds hint.
  const limitInput = screen.getByLabelText("Max wakes per hour");
  await userEvent.clear(limitInput);
  await userEvent.type(limitInput, "3");
  expect(breakerSection.textContent).toContain("Enter a whole number between 5 and 200.");
  expect(
    (screen.getByRole("button", { name: "Save Limit" }).element() as HTMLButtonElement).disabled,
  ).toBe(true);

  // Valid maxWakesPerHour submits updateConfig.
  await userEvent.clear(limitInput);
  await userEvent.type(limitInput, "80");
  await userEvent.click(screen.getByRole("button", { name: "Save Limit" }));
  expect(mockState.updateConfig).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      maxWakesPerHour: 80,
    },
  });
});

it("renders consecutive wake failure trip reason and exact auto-resume ETA", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  const base = makeSnapshot();
  const failuresSnapshot: ProjectHubSnapshot = {
    ...base,
    circuitBreaker: {
      wakesInWindow: 5,
      maxWakesPerHour: 50,
      tripped: true,
      cooldownUntil: "2099-01-01T00:05:00.000Z",
      tripReason: "consecutive_failures",
      consecutiveFailures: 5,
      rapidWakesInWindow: 0,
    },
  };

  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={failuresSnapshot}
    />,
    { container },
  );
  await openAdvancedSettings(screen);

  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Repeated failures");
  expect(breakerSection.textContent).toContain("5 consecutive wakeup failures");
  expect(breakerSection.textContent).toContain("burning usage");
  expect(breakerSection.textContent).toContain("auto-resumes in");
});

it("counts a tripped breaker's cooldown down live in the banner and never shows 0 rapid repeated wakes", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const startMs = Date.parse("2026-11-28T15:00:00.000Z");
  using _timers = fakeTimers({ now: startMs });

  const base = makeSnapshot();
  const tab = (circuitBreaker: ProjectHubSnapshot["circuitBreaker"]) => (
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{ ...base, circuitBreaker }}
    />
  );
  await using screen = await render(
    tab({
      wakesInWindow: 3,
      maxWakesPerHour: 50,
      tripped: false,
      cooldownUntil: null,
      tripReason: null,
      consecutiveFailures: 0,
      rapidWakesInWindow: 0,
    }),
  );
  expect(banner(screen, "circuit-breaker")).toBeNull();

  // Leave the Automation tab open for 1 full hour before a 5-minute tight-loop guard trips.
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  await screen.rerender(
    tab({
      wakesInWindow: 8,
      maxWakesPerHour: 50,
      tripped: true,
      cooldownUntil: new Date(startMs + 65 * 60_000).toISOString(),
      tripReason: "tight_loop",
      consecutiveFailures: 0,
      // A snapshot may report 0 rapid wakes while tripped; the UI must not print that.
      rapidWakesInWindow: 0,
    }),
  );

  const breakerBanner = banner(screen, "circuit-breaker")!;
  expect(breakerBanner.textContent).toContain("Paused");
  expect(breakerBanner.textContent).toContain("5 rapid repeated wakeups in 3m");
  expect(breakerBanner.textContent).not.toContain("0 rapid repeated wakeups");
  expect(breakerBanner.textContent).toContain("auto-resumes in 5m");
  expect(breakerBanner.textContent).not.toContain("1h 5m");

  await vi.advanceTimersByTimeAsync(60_000);
  expect(breakerBanner.textContent).toContain("auto-resumes in 4m");

  // Cooldown elapses and the banner goes away on its own.
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(banner(screen, "circuit-breaker")).toBeNull();
});

it("surfaces paused Do Not Disturb in a banner with one-click Re-enable DND, synced with the policy card", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  await using screen = await renderTab({
    ...baseSnapshot,
    circuitBreaker: { wakesInWindow: 0, maxWakesPerHour: 50, tripped: false, cooldownUntil: null },
    config: {
      ...baseSnapshot.config!,
      attentionPolicy: {
        ...baseSnapshot.config!.attentionPolicy,
        dndEnabled: true,
        dndPausedUntil: "2099-11-28T16:00:00.000Z",
      },
    },
  });

  expect(banner(screen, "attention-suppression")!.textContent).toContain("Paused for session");
  await userEvent.click(screen.getByRole("button", { name: "Re-enable DND" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: { dndPausedUntil: null },
    },
  });

  await userEvent.click(screen.getByRole("button", { name: "Configure" }));
  expect(document.activeElement).toBe(section(screen, "attention-policy"));
  await expect.element(screen.getByRole("switch", { name: "Do Not Disturb" })).toBeChecked();
});

it("turns active Do Not Disturb off from the banner", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  await using screen = await renderTab({
    ...baseSnapshot,
    config: {
      ...baseSnapshot.config!,
      attentionPolicy: { ...baseSnapshot.config!.attentionPolicy, dndEnabled: true },
    },
  });

  expect(banner(screen, "attention-suppression")!.textContent).toContain("DND active");
  await userEvent.click(screen.getByRole("button", { name: "Turn off DND" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, attentionPolicy: { dndEnabled: false } },
  });
});

it("emits minimal field-only quietHours patches from Automation when editing a single schedule field", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  const enabledQuietSnapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    config: {
      ...baseSnapshot.config!,
      attentionPolicy: {
        ...baseSnapshot.config!.attentionPolicy,
        quietHours: {
          enabled: true,
          startHour: 22,
          endHour: 7,
          timezone: "UTC",
        },
      },
    },
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={enabledQuietSnapshot}
    />,
  );
  await openAdvancedSettings(screen);

  // Edit only timezone -> patch contains ONLY quietHours.timezone.
  const tzInput = screen.getByLabelText("Quiet hours timezone");
  await userEvent.clear(tzInput);
  await userEvent.type(tzInput, "America/New_York");
  await userEvent.click(screen.getByRole("button", { name: "Save Attention Policy" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        quietHours: {
          timezone: "America/New_York",
        },
      },
    },
  });

  // Clearing timezone against a baseline with timezone set emits ONLY timezone: null.
  await userEvent.clear(tzInput);
  await userEvent.click(screen.getByRole("button", { name: "Save Attention Policy" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        quietHours: {
          timezone: null,
        },
      },
    },
  });
});

it("surfaces T-306 Dream code-drift counts, stale paths, rollups, proposals, and actionable error diagnostics", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  const snapshotWithDiagnostics: ProjectHubSnapshot = {
    ...baseSnapshot,
    recentDreamRuns: [
      {
        id: "dream-run-drift-1",
        projectId: PROJECT_ID,
        trigger: "scheduled",
        status: "completed",
        modelSelection: null,
        summary: "Consolidated memory and detected stale paths.",
        changedPaths: ["MEMORY.md", "episodic/weekly/2026-W46.md"],
        revisionIds: ["rev-after-2"],
        revisions: [],
        errorMessage: null,
        diagnostics: {
          codeDriftCount: 2,
          codeDriftPaths: ["apps/server/src/deleted.ts", "docs/stale.md"],
          weeklyRollupPaths: ["episodic/weekly/2026-W46.md"],
          proposedTaskCount: 1,
          preservedOpenUserRequests: true,
          briefOutboxMessageId: "outbox-brief-1",
          error: null,
        },
        startedAt: "2026-11-28T03:00:00.000Z",
        completedAt: "2026-11-28T03:00:05.000Z",
        revertedAt: null,
      },
      {
        id: "dream-run-fail-2",
        projectId: PROJECT_ID,
        trigger: "manual",
        status: "failed",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        },
        summary: "",
        changedPaths: [],
        revisionIds: [],
        revisions: [],
        errorMessage: "dream.executor.llm: 401 Unauthorized",
        diagnostics: {
          codeDriftCount: 0,
          codeDriftPaths: [],
          weeklyRollupPaths: [],
          proposedTaskCount: 0,
          preservedOpenUserRequests: false,
          briefOutboxMessageId: null,
          error: {
            provider: "codex",
            model: "gpt-5.3-codex",
            stage: "llm_generation",
            category: "auth",
            hint: "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
          },
        },
        startedAt: "2026-11-28T02:00:00.000Z",
        completedAt: "2026-11-28T02:00:02.000Z",
        revertedAt: null,
      },
    ],
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshotWithDiagnostics}
    />,
  );

  // Latest run summary badges + stale paths render cleanly.
  expect(screen.getByText("2 stale paths").elements().length).toBeGreaterThanOrEqual(2);
  await expect.element(screen.getByText("1 weekly rollup")).toBeVisible();
  await expect.element(screen.getByText("1 proposed task")).toBeVisible();
  await expect.element(screen.getByText("Stale paths:")).toBeVisible();
  await expect.element(screen.getByText("apps/server/src/deleted.ts")).toBeVisible();
  await expect.element(screen.getByText("docs/stale.md")).toBeVisible();

  // Failed run surfaces localized structured error diagnostics (category, stage, provider/model, hint).
  const failedCard = screen.container.querySelector('[data-dream-run-id="dream-run-fail-2"]');
  expect(failedCard).not.toBeNull();
  const errorBox = failedCard?.querySelector(
    '[data-dream-error-diagnostic="auth"][data-dream-error-stage="llm_generation"]',
  );
  expect(errorBox).not.toBeNull();
  expect(errorBox?.textContent).toContain("Authentication");
  expect(errorBox?.textContent).toContain("Model generation");
  expect(errorBox?.textContent).not.toContain("llm_generation");
  expect(errorBox?.textContent).toContain("codex/gpt-5.3-codex");
  expect(errorBox?.textContent).toContain(
    "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
  );
});

it("shows a partial dream run as revertible, with localized Partial badge, archived worker transcript link, unread items, and stale requests", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  const dreamThreadId = ThreadId.make("thread:dream:partial-1");
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{
        ...baseSnapshot,
        recentDreamRuns: [
          {
            id: "dream-run-partial",
            projectId: PROJECT_ID,
            trigger: "scheduled",
            status: "partial",
            modelSelection: null,
            threadId: dreamThreadId,
            summary: "",
            changedPaths: ["decisions.md"],
            revisionIds: ["rev-after-3"],
            revisions: [
              {
                relPath: "decisions.md",
                revisionId: "rev-after-3",
                beforeRevision: 2,
                afterRevision: 3,
              },
            ],
            errorMessage: "The dream worker stopped before calling dream_finish.",
            diagnostics: {
              codeDriftCount: 0,
              codeDriftPaths: [],
              weeklyRollupPaths: [],
              proposedTaskCount: 0,
              preservedOpenUserRequests: false,
              briefOutboxMessageId: null,
              error: {
                provider: null,
                model: null,
                stage: "worker",
                category: "interrupted",
                hint: "The dream stopped before finishing.",
              },
              remainingInputCount: 12,
              staleRequestIds: ["R-3"],
            },
            startedAt: "2026-11-28T03:00:00.000Z",
            completedAt: "2026-11-28T03:20:00.000Z",
            revertedAt: null,
          },
          {
            ...baseSnapshot.recentDreamRuns[0]!,
            id: "dream-run-no-thread",
            threadId: null,
          },
        ],
      }}
    />,
  );

  const card = screen.container.querySelector('[data-dream-run-id="dream-run-partial"]');
  expect(card?.textContent).toContain("Partial");
  expect(card?.textContent).not.toContain("partial");
  expect(card?.textContent).toContain("12 items left");
  expect(card?.textContent).toContain("Still wanted? R-3");
  expect(card?.textContent).toContain("Dream worker");
  expect(card?.textContent).toContain("Any edits it made were kept");
  expect(card?.textContent).toContain("Revert");

  const transcriptLink = card?.querySelector<HTMLAnchorElement>("a");
  expect(transcriptLink).not.toBeNull();
  expect(transcriptLink?.textContent).toContain("Transcript");
  expect(transcriptLink?.getAttribute("href")).toBe(
    `/${ENV_ID}/${encodeURIComponent(dreamThreadId)}`,
  );

  const noThreadCard = screen.container.querySelector('[data-dream-run-id="dream-run-no-thread"]');
  expect(noThreadCard?.querySelector("a")).toBeNull();
});

it("updates Review Policy maxRounds and escalateUnresolvedP1 via projectHubUpdateConfig", async () => {
  resetMocks();
  const baseSnapshot = makeSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    config: {
      ...baseSnapshot.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
    },
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
  );
  await openAdvancedSettings(screen);

  const section = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="review-policy"]',
  );
  expect(section).not.toBeNull();
  expect(section!.textContent).toContain("Max 2");

  const maxRoundsInput = page.getByLabelText("Max review rounds");
  await userEvent.clear(maxRoundsInput);
  await userEvent.type(maxRoundsInput, "3");
  await userEvent.click(page.getByRole("switch", { name: "Escalate unresolved P1" }));
  await userEvent.click(page.getByRole("button", { name: "Save Review Policy" }));

  await vi.waitFor(() => {
    expect(mockState.updateConfig).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: {
          maxRounds: 3,
          escalateUnresolvedP1: false,
        },
      },
    });
  });
});
