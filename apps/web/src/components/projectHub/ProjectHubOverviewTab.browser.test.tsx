import { resetProjectHubCatchUpStoreForTests } from "@t3tools/client-runtime/project-hub-catch-up";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  type ProjectHubAttentionPolicy,
  type ProjectHubCatchUpBrief,
  type ProjectHubCoordinatorSessionState,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-overview");
const PROJECT_ID = ProjectId.make("proj-overview");
const updateConfigSpy = vi.fn();
const disableHubSpy = vi.fn();
const acknowledgeVisitSpy = vi.fn();
const markAllOutboxReadSpy = vi.fn();
const grantReviewRoundSpy = vi.fn();
const listOutboxMock = vi.fn<
  (payload: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly projectId: ProjectId;
      readonly unreadOnly?: boolean;
      readonly urgentOnly?: boolean;
      readonly cursor?: string;
      readonly limit?: number;
    };
  }) => Promise<unknown>
>();
let mockCanDisableHub = true;
let mockCanGrantReviewRound = true;
let mockGrantReviewRoundHandler: ((payload: unknown) => Promise<unknown>) | null = null;
let mockAcknowledgeVisitResponse: Record<string, unknown> = {
  wasSuppressed: false,
  dndPaused: false,
  pausedUntil: null,
  lastUserVisitAt: "2026-11-28T15:00:00.000Z",
  previousVisitAt: null,
  brief: null,
  config: null,
};
let mockProjectHubFederationCapability: boolean | undefined = true;
let mockEnvironmentProviders: ReadonlyArray<ServerProvider> = [];

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [
        ENV_ID,
        {
          environment: {
            capabilities:
              mockProjectHubFederationCapability === undefined
                ? {}
                : { projectHubFederation: mockProjectHubFederationCapability },
          },
        },
      ],
    ])) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowPermission = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubUpdateConfig: {
        ...actual.serverEnvironment.projectHubUpdateConfig,
        __mockKind: "updateConfig",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubDisable: {
        ...actual.serverEnvironment.projectHubDisable,
        __mockKind: "disableHub",
        permissionAtom: () => Atom.make(mockCanDisableHub),
      } as never,
      projectHubAcknowledgeVisit: {
        ...actual.serverEnvironment.projectHubAcknowledgeVisit,
        __mockKind: "acknowledgeVisit",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubOutboxList: {
        ...actual.serverEnvironment.projectHubOutboxList,
        __mockKind: "listOutbox",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubOutboxMarkRead: {
        ...actual.serverEnvironment.projectHubOutboxMarkRead,
        __mockKind: "markOutboxRead",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubOutboxMarkAllRead: {
        ...actual.serverEnvironment.projectHubOutboxMarkAllRead,
        __mockKind: "markAllOutboxRead",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubOutboxDismiss: {
        ...actual.serverEnvironment.projectHubOutboxDismiss,
        __mockKind: "dismissOutbox",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubOutboxAnswer: {
        ...actual.serverEnvironment.projectHubOutboxAnswer,
        __mockKind: "answerOutbox",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubGrantReviewRound: {
        ...actual.serverEnvironment.projectHubGrantReviewRound,
        __mockKind: "grantReviewRound",
        permissionAtom: () => Atom.make(() => mockCanGrantReviewRound),
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "listOutbox") {
      return await listOutboxMock(payload as never);
    }
    if (cmd?.__mockKind === "acknowledgeVisit") {
      acknowledgeVisitSpy(cmd, payload);
      return { _tag: "Success" as const, value: mockAcknowledgeVisitResponse };
    }
    if (cmd?.__mockKind === "disableHub") {
      disableHubSpy(cmd, payload);
      return { _tag: "Success" as const, value: {} };
    }
    if (cmd?.__mockKind === "markAllOutboxRead") {
      markAllOutboxReadSpy(cmd, payload);
      return { _tag: "Success" as const, value: { markedCount: 2 } };
    }
    if (cmd?.__mockKind === "grantReviewRound") {
      grantReviewRoundSpy(cmd, payload);
      if (mockGrantReviewRoundHandler !== null) {
        return await mockGrantReviewRoundHandler(payload);
      }
      return { _tag: "Success" as const, value: {} };
    }
    updateConfigSpy(cmd, payload);
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () =>
    mockEnvironmentProviders.length > 0 ? new Map([[ENV_ID, mockEnvironmentProviders]]) : new Map(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_SERVER_SETTINGS) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
  Link: (({ children }: { readonly children?: ReactNode }) => <a>{children}</a>) as never,
}));

import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";

function makeSnapshot(
  allowCrossProjectMessages: boolean,
  attentionPolicy: ProjectHubAttentionPolicy = {
    mode: "balanced",
    digestIntervalMinutes: 60,
    quietHours: null,
  },
  serverTimeZone?: string,
): ProjectHubSnapshot {
  const now = "2026-11-28T15:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship federated Project Hubs",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy,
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
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages,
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
    recentInbox: [
      {
        id: "inbox-cross-1",
        projectId: PROJECT_ID,
        kind: "cross_project_message",
        sourceType: "system",
        sourceId: "proj-alpha",
        dedupeKey: "cross-project:proj-alpha:friction-1",
        priority: 20,
        payload: {
          sourceProjectId: "proj-alpha",
          sourceProjectTitle: "Alpha Platform",
          hopCount: 1,
          body: "Reported CLI friction",
        },
        status: "pending",
        coalescedIntoBatchId: null,
        coordinatorRunId: null,
        createdAt: now,
        processedAt: null,
      },
    ],
    recentDreamRuns: [],
    inboxCounts: { ...DEFAULT_PROJECT_INBOX_STATUS_COUNTS, pending: 1 },
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
    revision: 1,
  };
}

it("toggles allowCrossProjectMessages from Hub Settings when server supports federation", async () => {
  mockProjectHubFederationCapability = true;
  updateConfigSpy.mockClear();
  await using _screen = await render(
    <ProjectHubSettingsSheet
      open
      onOpenChange={() => {}}
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot(true)}
    />,
  );

  const toggle = page.getByRole("switch", { name: "Allow cross-project messages" });
  await expect.element(toggle).toBeChecked();

  await userEvent.click(toggle);
  expect(updateConfigSpy).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        allowCrossProjectMessages: false,
      },
    }),
  );
});

it("hides allowCrossProjectMessages switch against pre-T-210 servers lacking capabilities.projectHubFederation", async () => {
  for (const capability of [undefined, false] as const) {
    mockProjectHubFederationCapability = capability;
    await using _screen = await render(
      <ProjectHubSettingsSheet
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot(true)}
      />,
    );

    await expect
      .element(page.getByRole("switch", { name: "Allow cross-project messages" }))
      .not.toBeInTheDocument();
  }
});

it("summarizes active timers in Hub Settings and jumps to Automation when clicked", async () => {
  mockProjectHubFederationCapability = true;
  const onNavigateTab = vi.fn();
  const base = makeSnapshot(true);
  const snapshot: ProjectHubSnapshot = {
    ...base,
    timers: [
      {
        id: "timer-1",
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Morning digest",
        promptHint: "Summarize overnight runs",
        schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "Asia/Tokyo" },
        cancelOnEventKey: null,
        enabled: true,
        nextFireAt: "2026-12-10T09:00:00.000Z",
        lastFiredAt: null,
        createdByThreadId: null,
        createdAt: "2026-12-09T01:00:00.000Z",
        updatedAt: "2026-12-09T01:00:00.000Z",
      },
    ],
  };
  await using _screen = await render(
    <ProjectHubSettingsSheet
      open
      onOpenChange={() => {}}
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      onNavigateTab={onNavigateTab}
    />,
  );
  await expect.element(page.getByText(/1 active timer/)).toBeVisible();
  const openAutomation = page.getByRole("button", { name: "Open Automation" });
  await expect.element(openAutomation).toBeVisible();
  await userEvent.click(openAutomation);
  expect(onNavigateTab).toHaveBeenCalledWith("automation");
});

it("edits Politeness level, Do Not Disturb, and Quiet Hours from Hub Settings", async () => {
  mockProjectHubFederationCapability = true;
  updateConfigSpy.mockClear();
  await using _screen = await render(
    <ProjectHubSettingsSheet
      open
      onOpenChange={() => {}}
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot(true, {
        mode: "balanced",
        digestIntervalMinutes: 60,
        dedupeWindowMinutes: 60,
        quietHours: { enabled: false, startHour: 22, endHour: 7 },
      })}
    />,
  );

  // Switch politeness level from Balanced -> Quiet using minimal partial patch.
  await userEvent.click(page.getByRole("button", { name: "Quiet" }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          mode: "quiet",
        },
      },
    }),
  );

  // Enable Do Not Disturb using minimal partial patch.
  const dndSwitch = page.getByRole("switch", { name: "Do Not Disturb" });
  await expect.element(dndSwitch).not.toBeChecked();
  await userEvent.click(dndSwitch);
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          dndEnabled: true,
          dndPausedUntil: null,
        },
      },
    }),
  );

  // Enable Quiet Hours sends ONLY { quietHours: { enabled: true } } without overwriting sibling fields.
  const quietSwitch = page.getByRole("switch", { name: "Enable quiet hours" });
  await userEvent.click(quietSwitch);
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            enabled: true,
          },
        },
      },
    }),
  );

  // Editing only timezone sends ONLY { quietHours: { timezone: "America/New_York" } }.
  const tzInput = page.getByLabelText("Quiet hours timezone");
  await userEvent.type(tzInput, "America/New_York");
  await userEvent.click(page.getByRole("button", { name: "Save quiet hours" }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            timezone: "America/New_York",
          },
        },
      },
    }),
  );

  // Clearing the previously set timezone sends ONLY { quietHours: { timezone: null } }.
  await userEvent.clear(tzInput);
  await userEvent.click(page.getByRole("button", { name: "Save quiet hours" }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            timezone: null,
          },
        },
      },
    }),
  );

  // Toggling Quiet Hours off sends ONLY { quietHours: { enabled: false } }.
  await userEvent.click(quietSwitch);
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            enabled: false,
          },
        },
      },
    }),
  );
});

it("renders out-of-hours Catch-Up Brief with linked PRs, merged PRs, one-click Re-enable DND, and server-backed Dismiss", async () => {
  resetProjectHubCatchUpStoreForTests();
  updateConfigSpy.mockClear();
  acknowledgeVisitSpy.mockClear();
  const futurePause = "2099-11-28T16:00:00.000Z";
  const brief: ProjectHubCatchUpBrief = {
    since: "2026-11-28T02:00:00.000Z",
    generatedAt: "2026-11-28T14:00:00.000Z",
    triggeredBy: "dnd",
    pausedUntil: futurePause,
    completedTasks: [
      {
        id: "task-done-1",
        seq: 12,
        title: "Merge outbox engine",
        status: "completed",
        resultSummary: "All tests green",
        linkedPrUrl: "https://github.com/t3code/t3code/pull/412",
        updatedAt: "2026-11-28T10:00:00.000Z",
      },
    ],
    completedTasksTotal: 1,
    blockedOrFailedTasks: [
      {
        id: "task-blk-1",
        seq: 13,
        title: "Fix flaky CI step",
        status: "blocked",
        resultSummary: "Waiting on credentials",
        linkedPrUrl: null,
        updatedAt: "2026-11-28T11:00:00.000Z",
      },
    ],
    blockedOrFailedTasksTotal: 1,
    unreadOutbox: [
      {
        id: "outbox-1",
        level: "attention",
        title: "Nightly build digest",
        body: "3 PRs merged overnight",
        status: "delivered",
        createdAt: "2026-11-28T09:00:00.000Z",
      },
    ],
    unreadOutboxTotal: 1,
    recentDecisionsAndReviews: [
      {
        id: "post-1",
        kind: "decision",
        authorLabel: "Coordinator",
        body: "Keep DND pause bounded to 4 hours.",
        taskId: null,
        createdAt: "2026-11-28T08:00:00.000Z",
      },
    ],
    recentDecisionsAndReviewsTotal: 1,
    mergedPullRequests: [
      {
        id: "ev-pr-412",
        prKey: "github:t3code/t3code#412",
        number: 412,
        repository: "t3code/t3code",
        title: "Fix catch-up brief merges",
        url: "https://github.com/t3code/t3code/pull/412",
        baseBranch: "main",
        mergedBy: "octocat",
        mergedAt: "2026-11-28T10:05:00.000Z",
      },
    ],
    mergedPullRequestsTotal: 1,
  };
  mockAcknowledgeVisitResponse = {
    wasSuppressed: true,
    dndPaused: true,
    pausedUntil: futurePause,
    lastUserVisitAt: "2026-11-28T14:00:00.000Z",
    previousVisitAt: "2026-11-28T02:00:00.000Z",
    brief,
    config: null,
  };

  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot(
        true,
        {
          mode: "balanced",
          digestIntervalMinutes: 60,
          dndEnabled: true,
          dndPausedUntil: futurePause,
          quietHours: { enabled: true, startHour: 22, endHour: 7 },
        },
        "Europe/London",
      )}
    />,
  );

  await expect.element(page.getByText("Catch-Up Brief")).toBeVisible();
  await expect.element(page.getByText("DND paused for this session")).toBeVisible();
  await expect.element(page.getByText("#12 Merge outbox engine")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "PR #412" })).toBeVisible();
  await expect.element(page.getByText("#13 Fix flaky CI step")).toBeVisible();
  await expect.element(page.getByText("Nightly build digest")).toBeVisible();
  await expect.element(page.getByText("Keep DND pause bounded to 4 hours.")).toBeVisible();
  await expect.element(page.getByText("Merged Pull Requests")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "#412 Fix catch-up brief merges" }))
    .toBeVisible();
  expect(acknowledgeVisitSpy).toHaveBeenCalledTimes(1);

  // One-click Re-enable DND sends minimal partial patch clearing only dndPausedUntil.
  await userEvent.click(page.getByRole("button", { name: "Re-enable DND" }).first());
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          dndPausedUntil: null,
        },
      },
    }),
  );

  // Dismiss removes the Catch-Up Brief card and notifies server to clear persisted brief.
  await userEvent.click(page.getByRole("button", { name: "Dismiss catch-up brief" }));
  await expect.element(page.getByText("Catch-Up Brief")).not.toBeInTheDocument();
  expect(acknowledgeVisitSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        dismissBrief: true,
      },
    }),
  );

  // Quiet hours timezone placeholder reflects server timezone inside Hub Settings.
  await userEvent.click(page.getByRole("button", { name: "Configure" }));
  await expect
    .element(page.getByLabelText("Quiet hours timezone"))
    .toHaveAttribute("placeholder", "Europe/London");
});

const TEST_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-28T15:00:00.000Z",
    models: [
      {
        slug: "gpt-astra",
        name: "GPT Astra",
        isCustom: false,
        capabilities: {},
      },
      {
        slug: "gpt-nova",
        name: "GPT Nova",
        isCustom: false,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-28T15:00:00.000Z",
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

function makeSnapshotWithCoordinatorModel(input: {
  readonly coordinatorModelSelection: ModelSelection | null;
  readonly coordinatorSession?: ProjectHubCoordinatorSessionState | undefined;
}): ProjectHubSnapshot {
  const base = makeSnapshot(true);
  return {
    ...base,
    config: {
      ...base.config!,
      coordinatorModelSelection: input.coordinatorModelSelection,
    },
    ...(input.coordinatorSession === undefined
      ? {}
      : { coordinatorSession: input.coordinatorSession }),
  };
}

it("displays, updates, and clears the Coordinator Model via projectHubUpdateConfig", async () => {
  mockEnvironmentProviders = TEST_PROVIDERS;
  updateConfigSpy.mockClear();

  try {
    // 1. Unset -> shows Inherit default, allows picking a model.
    {
      await using _screen = await render(
        <ProjectHubSettingsSheet
          open
          onOpenChange={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshotWithCoordinatorModel({ coordinatorModelSelection: null })}
        />,
      );

      const trigger = page.getByRole("button", { name: /^Coordinator model:/ });
      await expect.element(trigger).toBeVisible();
      await expect.element(trigger).toHaveTextContent("Inherit default");
      await expect
        .element(page.getByRole("button", { name: "Reset coordinator model to default" }))
        .not.toBeInTheDocument();

      await userEvent.click(trigger);
      await userEvent.click(page.getByRole("option", { name: /GPT Nova/ }));

      expect(updateConfigSpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          environmentId: ENV_ID,
          input: {
            projectId: PROJECT_ID,
            coordinatorModelSelection: {
              instanceId: "codex",
              model: "gpt-nova",
            },
          },
        }),
      );
    }

    // 2. Configured -> shows model and Clear button resetting to null.
    {
      updateConfigSpy.mockClear();
      await using _screen = await render(
        <ProjectHubSettingsSheet
          open
          onOpenChange={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshotWithCoordinatorModel({
            coordinatorModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-nova",
            },
            coordinatorSession: {
              activeModel: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-nova",
              },
              fallbackFor: null,
            },
          })}
        />,
      );

      await expect
        .element(page.getByRole("button", { name: /^Coordinator model:/ }))
        .toHaveTextContent("Nova");
      const clearButton = page.getByRole("button", { name: "Reset coordinator model to default" });
      await expect.element(clearButton).toBeVisible();
      await userEvent.click(clearButton);

      expect(updateConfigSpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          environmentId: ENV_ID,
          input: {
            projectId: PROJECT_ID,
            coordinatorModelSelection: null,
          },
        }),
      );
    }
  } finally {
    mockEnvironmentProviders = [];
  }
});

it("shows fallback status banner with one-click Return to primary and pending fallback cancel", async () => {
  mockEnvironmentProviders = TEST_PROVIDERS;
  updateConfigSpy.mockClear();

  const primary: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-astra",
  };
  const fallback: ModelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
  };

  try {
    // 1. Active fallback session -> shows On fallback badge, banner, and Return to primary button.
    {
      await using _screen = await render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshotWithCoordinatorModel({
            coordinatorModelSelection: primary,
            coordinatorSession: {
              activeModel: fallback,
              fallbackFor: primary,
            },
          })}
        />,
      );

      await expect.element(page.getByText("On fallback")).toBeVisible();
      await expect
        .element(
          page.getByText(
            "Currently running on fallback model Claude/claude-opus-5-5 instead of Codex/gpt-astra.",
          ),
        )
        .toBeVisible();
      const returnBtn = page.getByRole("button", { name: "Return to primary" });
      await expect.element(returnBtn).toBeVisible();
      await userEvent.click(returnBtn);

      expect(updateConfigSpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          environmentId: ENV_ID,
          input: {
            projectId: PROJECT_ID,
            coordinatorModelSelection: primary,
          },
        }),
      );
    }

    // 2. Queued fallback switch -> shows Fallback pending badge and Cancel fallback button.
    {
      updateConfigSpy.mockClear();
      await using _screen = await render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshotWithCoordinatorModel({
            coordinatorModelSelection: primary,
            coordinatorSession: {
              activeModel: primary,
              fallbackFor: null,
              fallbackPending: true,
            },
          })}
        />,
      );

      await expect.element(page.getByText("Fallback pending")).toBeVisible();
      const cancelBtn = page.getByRole("button", { name: "Cancel fallback" });
      await expect.element(cancelBtn).toBeVisible();
      await userEvent.click(cancelBtn);

      expect(updateConfigSpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          environmentId: ENV_ID,
          input: {
            projectId: PROJECT_ID,
            coordinatorModelSelection: primary,
          },
        }),
      );
    }
  } finally {
    mockEnvironmentProviders = [];
  }
});

it("requires confirmation before turning off Project Hub and respects disable permission", async () => {
  disableHubSpy.mockClear();
  mockCanDisableHub = true;

  try {
    await using _screen = await render(
      <ProjectHubSettingsSheet
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot(true)}
      />,
    );

    const turnOffButton = page.getByRole("button", { name: "Turn off Hub" });
    await expect.element(turnOffButton).toBeVisible();
    await userEvent.click(turnOffButton);

    await expect.element(page.getByText("Turn off Project Hub?")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Turning the Hub off stops Coordinator wakes and scheduled timers. All Memory, Board, and Artifact data stays intact so you can re-enable the Hub anytime.",
        ),
      )
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(disableHubSpy).not.toHaveBeenCalled();

    await userEvent.click(turnOffButton);
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Turn off Hub" }));

    expect(disableHubSpy).toHaveBeenCalledTimes(1);
    expect(disableHubSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID },
      }),
    );

    // Without disable permission, the Turn off Hub control is hidden in Hub Settings.
    mockCanDisableHub = false;
    await using _hiddenScreen = await render(
      <ProjectHubSettingsSheet
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot(true)}
      />,
    );
    await expect
      .element(page.getByRole("button", { name: "Turn off Hub" }))
      .not.toBeInTheDocument();
  } finally {
    mockCanDisableHub = true;
  }
});

it("expands long Outbox briefs inline and opens the scrollable full-brief reader dialog", async () => {
  updateConfigSpy.mockClear();
  const longBody = [
    "## Nightly Dream Summary",
    "",
    "- Consolidated 4 architectural decisions into `memory/architecture.md`.",
    "- Flagged drift between `OutboxQuestion.tsx` and mobile layout.",
    "- Proposed 2 follow-up tasks on the Board.",
    "",
    "### Detailed Notes",
    "Paragraph one explains the full context across web, desktop, and mobile surfaces so nothing is hidden behind an unexpandable truncation.",
    "",
    "Final line of the nightly brief: ALL_SECTIONS_READABLE_MARKER.",
  ].join("\n");

  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(true),
    supportsOutboxCustomAnswer: true,
    outbox: [
      {
        id: "dream-brief-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Nightly Dream Brief",
        body: longBody,
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        options: [
          { id: "approve", label: "Approve tasks", recommended: true },
          { id: "skip", label: "Skip for now" },
        ],
        answer: null,
        createdAt: "2026-12-01T03:00:00.000Z",
        deliveredAt: "2026-12-01T03:00:00.000Z",
        readAt: null,
      },
    ],
  };

  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      catchUpBrief={null}
    />,
  );

  // Inline toggle switches between Read more and Show less.
  const readMoreButton = page.getByRole("button", { name: "Read more" });
  await expect.element(readMoreButton).toBeVisible();
  await userEvent.click(readMoreButton);
  await expect.element(page.getByRole("button", { name: "Show less" })).toBeVisible();
  await expect.element(page.getByText(/ALL_SECTIONS_READABLE_MARKER/)).toBeVisible();

  // Full brief reader dialog shows full Markdown, choices, and actions.
  await userEvent.click(page.getByRole("button", { name: "Read full brief" }));
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/ALL_SECTIONS_READABLE_MARKER/)).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Other…" })).toBeVisible();

  await userEvent.click(dialog.getByRole("button", { name: "Mark Read" }));
  expect(updateConfigSpy).toHaveBeenCalledWith(
    expect.objectContaining({ __mockKind: "markOutboxRead" }),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "dream-brief-1" },
    }),
  );
});

it("keeps a very long Dream Brief scrollable inside the Read full brief dialog", async () => {
  const paragraphs = Array.from(
    { length: 45 },
    (_, i) =>
      `Paragraph ${i + 1}: Consolidated topic memory, resolved contradictions, and kept dated provenance intact for the verification run.`,
  );
  const longBody = `${paragraphs.join("\n\n")}\n\nFINAL_BOTTOM_LINE_MARKER`;
  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(true),
    outbox: [
      {
        id: "dream-brief-long",
        projectId: PROJECT_ID,
        level: "digest",
        title: "Dream Brief",
        body: longBody,
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        createdAt: "2026-12-01T10:00:00.000Z",
        deliveredAt: "2026-12-01T10:00:00.000Z",
        readAt: null,
      },
    ],
  };

  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      catchUpBrief={null}
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Read full brief" }));
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();

  const dialogEl = dialog.element();
  const viewportEl = dialogEl.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  expect(viewportEl).not.toBeNull();
  const rect = dialogEl.getBoundingClientRect();
  expect(rect.height).toBeLessThanOrEqual(window.innerHeight);
  expect(viewportEl!.scrollHeight).toBeGreaterThan(viewportEl!.clientHeight);

  viewportEl!.scrollTop = viewportEl!.scrollHeight;
  expect(viewportEl!.scrollTop).toBeGreaterThan(0);
  await expect.element(dialog.getByText(/FINAL_BOTTOM_LINE_MARKER/)).toBeVisible();
});

it("displays exact server unread counts beyond snapshot caps and paginates older Outbox alerts", async () => {
  const newestAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-newest",
    projectId: PROJECT_ID,
    level: "attention",
    title: "Newest Outbox Alert",
    body: "Recent alert inside the bounded snapshot.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    createdAt: "2026-12-01T12:00:00.000Z",
    deliveredAt: "2026-12-01T12:00:00.000Z",
    readAt: null,
  };
  const olderUnreadAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-older-unread",
    projectId: PROJECT_ID,
    level: "attention",
    title: "Older Unread Alert Beyond 100",
    body: "This older alert was outside the snapshot cap.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    createdAt: "2026-11-25T10:00:00.000Z",
    deliveredAt: "2026-11-25T10:00:00.000Z",
    readAt: null,
  };
  const olderReadAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-older-read",
    projectId: PROJECT_ID,
    level: "digest",
    title: "Older Read Digest",
    body: "Older archived read digest.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "read",
    createdAt: "2026-11-20T09:00:00.000Z",
    deliveredAt: "2026-11-20T09:00:00.000Z",
    readAt: "2026-11-20T10:00:00.000Z",
  };

  listOutboxMock.mockReset();
  listOutboxMock.mockImplementation(async ({ input }) => {
    if (input.unreadOnly === true && input.cursor === undefined) {
      return {
        _tag: "Success",
        value: {
          messages: [newestAlert],
          nextCursor: "cursor-unread-1",
          hasMore: true,
          totalCount: 125,
          unreadCount: 125,
          urgentUnreadCount: 3,
        },
      };
    }
    if (input.unreadOnly === true && input.cursor === "cursor-unread-1") {
      return {
        _tag: "Success",
        value: {
          messages: [olderUnreadAlert],
          nextCursor: null,
          hasMore: false,
          totalCount: 125,
          unreadCount: 125,
          urgentUnreadCount: 3,
        },
      };
    }
    if (input.unreadOnly === undefined && input.cursor === undefined) {
      return {
        _tag: "Success",
        value: {
          messages: [newestAlert],
          nextCursor: "cursor-all-1",
          hasMore: true,
          totalCount: 180,
          unreadCount: 125,
          urgentUnreadCount: 3,
        },
      };
    }
    return {
      _tag: "Success",
      value: {
        messages: [olderReadAlert],
        nextCursor: null,
        hasMore: false,
        totalCount: 180,
        unreadCount: 125,
        urgentUnreadCount: 3,
      },
    };
  });

  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(true),
    outbox: [newestAlert],
    outboxCounts: {
      total: 180,
      unread: 125,
      urgentUnread: 3,
      pending: 0,
      delivered: 125,
      read: 50,
      dismissed: 5,
      suppressed: 0,
    },
  };

  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      catchUpBrief={null}
    />,
  );

  // Badges and All toggle reflect exact server SQL counts, not the 1-item snapshot slice.
  await expect.element(page.getByText("125 unread")).toBeVisible();
  await expect.element(page.getByText("3 urgent")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "All (180)" })).toBeVisible();
  await expect.element(page.getByText("Showing 1 of 125")).toBeVisible();

  // Clicking "Load older" fetches page 2 in Unread view.
  await userEvent.click(page.getByRole("button", { name: "Load older" }));
  await expect.element(page.getByText("Older Unread Alert Beyond 100")).toBeVisible();
  await expect.element(page.getByText("Showing 2 of 125")).toBeVisible();

  // Switching to All loads older read messages via cursor pagination too.
  await userEvent.click(page.getByRole("button", { name: "All (180)" }));
  await expect.element(page.getByText("Showing 1 of 180")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Load older" }));
  await expect.element(page.getByText("Older Read Digest")).toBeVisible();
});

it("reconciles older paged Outbox alerts on remote cross-device reads and retains live alerts after snapshot rollover", async () => {
  const newestAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-newest",
    projectId: PROJECT_ID,
    level: "attention",
    title: "Newest Snapshot Alert",
    body: "Inside bounded snapshot.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    createdAt: "2026-12-01T12:00:00.000Z",
    deliveredAt: "2026-12-01T12:00:00.000Z",
    readAt: null,
  };
  const olderPagedAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-older-remote-read",
    projectId: PROJECT_ID,
    level: "attention",
    title: "Older Paged Alert Marked Read Remotely",
    body: "Outside bounded snapshot windows.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    createdAt: "2026-11-20T10:00:00.000Z",
    deliveredAt: "2026-11-20T10:00:00.000Z",
    readAt: null,
  };
  const liveMidAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-live-mid",
    projectId: PROJECT_ID,
    level: "attention",
    title: "Live Alert That Ages Out",
    body: "Arrives live then ages out of bounded snapshot.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    createdAt: "2026-12-01T13:00:00.000Z",
    deliveredAt: "2026-12-01T13:00:00.000Z",
    readAt: null,
  };
  const brandNewAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-brand-new",
    projectId: PROJECT_ID,
    level: "attention",
    title: "Brand New Post-Rollover Alert",
    body: "Pushes liveMidAlert out of snapshot.outbox.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    createdAt: "2026-12-01T14:00:00.000Z",
    deliveredAt: "2026-12-01T14:00:00.000Z",
    readAt: null,
  };

  let serverState: "initial" | "older_marked_read" | "rolled_over" = "initial";
  listOutboxMock.mockReset();
  listOutboxMock.mockImplementation(async ({ input }) => {
    if (serverState === "initial") {
      if (input.cursor === undefined) {
        return {
          _tag: "Success",
          value: {
            messages: [newestAlert],
            nextCursor: "cur-1",
            hasMore: true,
            totalCount: 120,
            unreadCount: 120,
            urgentUnreadCount: 0,
          },
        };
      }
      return {
        _tag: "Success",
        value: {
          messages: [olderPagedAlert],
          nextCursor: "cur-2",
          hasMore: true,
          totalCount: 120,
          unreadCount: 120,
          urgentUnreadCount: 0,
        },
      };
    }
    if (serverState === "older_marked_read") {
      // Remote device marked olderPagedAlert read: server no longer returns it in unreadOnly!
      return {
        _tag: "Success",
        value: {
          messages: [newestAlert],
          nextCursor: "cur-after-read",
          hasMore: true,
          totalCount: 119,
          unreadCount: 119,
          urgentUnreadCount: 0,
        },
      };
    }
    // Simulate a transient refresh error during rollover to prove client-side live accumulation
    // itself preserves liveMidAlert even without waiting on a refresh!
    return {
      _tag: "Failure",
      cause: new Error("offline"),
    };
  });

  const makeOutboxSnapshot = (
    outbox: ProjectHubSnapshot["outbox"],
    unread: number,
    read: number,
  ): ProjectHubSnapshot => ({
    ...makeSnapshot(true),
    outbox,
    outboxCounts: {
      total: unread + read,
      unread,
      urgentUnread: 0,
      pending: 0,
      delivered: unread,
      read,
      dismissed: 0,
      suppressed: 0,
    },
  });

  await using screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([newestAlert], 120, 10)}
      catchUpBrief={null}
    />,
  );

  // 1. Load older page containing olderPagedAlert (which is outside snapshot.outbox).
  await expect.element(page.getByText("Newest Snapshot Alert")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Load older" }));
  await expect.element(page.getByText("Older Paged Alert Marked Read Remotely")).toBeVisible();

  // 2. Remote device marks olderPagedAlert read -> outboxCounts.unread drops 120 -> 119 while
  // snapshot.outbox still only contains newestAlert. If the first reconciliation attempt fails,
  // a later snapshot with the exact same signature still retries and drops olderPagedAlert!
  serverState = "rolled_over";
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([newestAlert], 119, 11)}
      catchUpBrief={null}
    />,
  );
  await expect.element(page.getByText("119 unread")).toBeVisible();
  await expect.element(page.getByText("Older Paged Alert Marked Read Remotely")).toBeVisible();

  serverState = "older_marked_read";
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([newestAlert], 119, 11)}
      catchUpBrief={null}
    />,
  );
  await expect
    .element(page.getByText("Older Paged Alert Marked Read Remotely"))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Newest Snapshot Alert")).toBeVisible();

  // 3. Live alert arrives in snapshot, then ages out of snapshot.outbox when a newer alert rolls in.
  // Live accumulation keeps liveMidAlert visible and ordered between brandNewAlert and newestAlert!
  serverState = "rolled_over";
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([liveMidAlert, newestAlert], 120, 11)}
      catchUpBrief={null}
    />,
  );
  await expect.element(page.getByText("Live Alert That Ages Out")).toBeVisible();

  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([brandNewAlert], 225, 11)}
      catchUpBrief={null}
    />,
  );
  await expect.element(page.getByText("Brand New Post-Rollover Alert")).toBeVisible();
  await expect.element(page.getByText("Live Alert That Ages Out")).toBeVisible();
  await expect.element(page.getByText("Newest Snapshot Alert")).toBeVisible();
});

it("hides Delivering alerts during normal delivery and humanizes outbox and timer enums", async () => {
  const base = makeSnapshot(false);
  const snapshot: ProjectHubSnapshot = {
    ...base,
    outbox: [
      {
        id: "outbox-humanized-1",
        projectId: PROJECT_ID,
        title: "Need sign-off on PR",
        body: "Please review the diff.",
        level: "attention",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        deliverAfter: null,
        deliveredAt: "2026-12-09T02:00:00.000Z",
        readAt: null,
        createdAt: "2026-12-09T02:00:00.000Z",
      },
    ],
    timers: [
      {
        id: "timer-humanized-1",
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Morning digest",
        promptHint: "Summarize overnight runs",
        schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "UTC" },
        cancelOnEventKey: null,
        enabled: true,
        nextFireAt: "2026-12-10T09:00:00.000Z",
        lastFiredAt: null,
        createdByThreadId: null,
        createdAt: "2026-12-09T01:00:00.000Z",
        updatedAt: "2026-12-09T01:00:00.000Z",
      },
    ],
  };

  await using screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      catchUpBrief={null}
    />,
  );

  expect(screen.container.textContent).not.toContain("Delivering alerts");
  await expect.element(page.getByText("Action needed", { exact: true })).toBeVisible();
  expect(page.getByText("delivered", { exact: true }).query()).toBeNull();
  expect(page.getByText("fixed_time", { exact: true }).query()).toBeNull();
});

it("marks all unread Outbox alerts read in one click via projectHubOutboxMarkAllRead", async () => {
  markAllOutboxReadSpy.mockClear();
  const base = makeSnapshot(false);
  const snapshot: ProjectHubSnapshot = {
    ...base,
    outbox: [
      {
        id: "outbox-batch-1",
        projectId: PROJECT_ID,
        title: "First unread alert",
        body: "Needs review.",
        level: "attention",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        deliverAfter: null,
        deliveredAt: "2026-12-09T02:00:00.000Z",
        readAt: null,
        createdAt: "2026-12-09T02:00:00.000Z",
      },
      {
        id: "outbox-batch-2",
        projectId: PROJECT_ID,
        title: "Second unread alert",
        body: "Release published.",
        level: "digest",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        deliverAfter: null,
        deliveredAt: "2026-12-09T02:05:00.000Z",
        readAt: null,
        createdAt: "2026-12-09T02:05:00.000Z",
      },
    ],
  };

  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
      catchUpBrief={null}
    />,
  );

  const markAllBtn = page.getByRole("button", { name: "Mark all read" });
  await expect.element(markAllBtn).toBeVisible();
  await userEvent.click(markAllBtn);
  expect(markAllOutboxReadSpy).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    }),
  );
});

it("keeps open unanswered decision questions visible and answerable in Inbox unread view after Mark Read and Mark all read", async () => {
  markAllOutboxReadSpy.mockClear();
  updateConfigSpy.mockClear();
  const base = makeSnapshot(false);
  const questionOne: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-q-mark-read",
    projectId: PROJECT_ID,
    title: "Approve release cut?",
    body: "Ready to tag tonight's release.",
    level: "attention",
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
    deliveredAt: "2026-12-09T02:10:00.000Z",
    readAt: null,
    createdAt: "2026-12-09T02:10:00.000Z",
  };
  const questionTwo: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-q-mark-all",
    projectId: PROJECT_ID,
    title: "Keep canary enabled?",
    body: "Canary metrics are flat.",
    level: "attention",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    options: [
      { id: "keep", label: "Keep canary" },
      { id: "stop", label: "Stop canary" },
    ],
    answer: null,
    deliverAfter: null,
    deliveredAt: "2026-12-09T02:05:00.000Z",
    readAt: null,
    createdAt: "2026-12-09T02:05:00.000Z",
  };
  const plainAlert: ProjectHubSnapshot["outbox"][number] = {
    id: "outbox-plain-notice",
    projectId: PROJECT_ID,
    title: "Plain release note",
    body: "FYI build completed.",
    level: "digest",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: null,
    relatedArtifactId: null,
    status: "delivered",
    answer: null,
    deliverAfter: null,
    deliveredAt: "2026-12-09T02:00:00.000Z",
    readAt: null,
    createdAt: "2026-12-09T02:00:00.000Z",
  };

  const makeOutboxSnapshot = (
    outbox: ProjectHubSnapshot["outbox"],
    unread: number,
    read: number,
  ): ProjectHubSnapshot => ({
    ...base,
    outbox,
    outboxCounts: {
      total: outbox.length,
      unread,
      urgentUnread: 0,
      pending: 0,
      delivered: unread,
      read,
      dismissed: 0,
      suppressed: 0,
    },
  });

  await using screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([questionOne, questionTwo, plainAlert], 3, 0)}
      catchUpBrief={null}
    />,
  );

  await expect.element(page.getByText("3 unread")).toBeVisible();
  const q1Row = screen.container.querySelector('[data-outbox-message-id="outbox-q-mark-read"]');
  expect(q1Row).not.toBeNull();

  // 1. Mark Read on questionOne -> server marks it read; question stays visible (once) and answerable.
  const q1MarkRead = page.getByRole("button", { name: "Mark Read" }).first();
  await userEvent.click(q1MarkRead);
  expect(updateConfigSpy).toHaveBeenCalledWith(
    expect.objectContaining({ __mockKind: "markOutboxRead" }),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "outbox-q-mark-read" },
    }),
  );

  const readAt = "2026-12-09T02:15:00.000Z";
  const questionOneRead = { ...questionOne, status: "read" as const, readAt };
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([questionOneRead, questionTwo, plainAlert], 2, 1)}
      catchUpBrief={null}
    />,
  );

  await expect.element(page.getByText("2 unread")).toBeVisible();
  await expect.element(page.getByText("Approve release cut?")).toBeVisible();
  expect(
    screen.container.querySelectorAll('[data-outbox-message-id="outbox-q-mark-read"]'),
  ).toHaveLength(1);

  // 2. Mark all read -> unread badge clears and plain alert disappears, but both open questions stay visible.
  await userEvent.click(page.getByRole("button", { name: "Mark all read" }));
  expect(markAllOutboxReadSpy).toHaveBeenCalledTimes(1);

  const questionTwoRead = { ...questionTwo, status: "read" as const, readAt };
  const plainAlertRead = { ...plainAlert, status: "read" as const, readAt };
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([questionOneRead, questionTwoRead, plainAlertRead], 0, 3)}
      catchUpBrief={null}
    />,
  );

  await expect.element(page.getByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
  await expect.element(page.getByText("Plain release note")).not.toBeInTheDocument();
  await expect.element(page.getByText("Approve release cut?")).toBeVisible();
  await expect.element(page.getByText("Keep canary enabled?")).toBeVisible();
  expect(
    screen.container.querySelectorAll('[data-outbox-message-id="outbox-q-mark-read"]'),
  ).toHaveLength(1);
  expect(
    screen.container.querySelectorAll('[data-outbox-message-id="outbox-q-mark-all"]'),
  ).toHaveLength(1);

  // 3. The retained read question is still answerable, and answering removes it from Unread.
  await userEvent.click(page.getByRole("button", { name: /Ship it/ }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.objectContaining({ __mockKind: "answerOutbox" }),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "outbox-q-mark-read", optionId: "ship" },
    }),
  );

  const questionOneAnswered = {
    ...questionOneRead,
    answer: { optionId: "ship", label: "Ship it", answeredAt: "2026-12-09T02:16:00.000Z" },
  };
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeOutboxSnapshot([questionOneAnswered, questionTwoRead, plainAlertRead], 0, 3)}
      catchUpBrief={null}
    />,
  );

  await expect.element(page.getByText("Approve release cut?")).not.toBeInTheDocument();
  await expect.element(page.getByText("Keep canary enabled?")).toBeVisible();
});

it("renders Caught-up Pulse on web when 0 unread, jumps to Board/Automation, expands Recently handled, and hides pulse when idle or unread", async () => {
  resetProjectHubCatchUpStoreForTests();
  const onNavigateTab = vi.fn();
  const base = makeSnapshot(false);
  const now = "2026-12-09T10:00:00.000Z";

  const pulseSnapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        id: "task-web-review",
        projectId: PROJECT_ID,
        channelId: "ch-1",
        seq: 41,
        title: "Verify web Caught-up Pulse",
        description: "",
        status: "claimed",
        priority: 1,
        labels: [],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: "t239-inbox-caught-up-pulse",
        reviewRound: 1,
        reviewBonusRounds: 0,
        review: {
          deliveryId: "del-web-1",
          branch: "t239-inbox-caught-up-pulse",
          headSha: "deadbeef",
          deliveredAt: now,
        },
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: "task-web-claimed",
        projectId: PROJECT_ID,
        channelId: "ch-1",
        seq: 42,
        title: "Refine mobile header pills",
        description: "",
        status: "claimed",
        priority: 5,
        labels: [],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
    timers: [
      {
        id: "timer-web-next",
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Morning release digest",
        promptHint: "Digest updates",
        schedule: { type: "fixed_time", timeOfDay: "08:00" },
        cancelOnEventKey: null,
        enabled: true,
        nextFireAt: "2026-12-10T08:00:00.000Z",
        lastFiredAt: null,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    outbox: Array.from({ length: 6 }, (_, index) => ({
      id: `web-read-${index + 1}`,
      projectId: PROJECT_ID,
      level: "digest" as const,
      title: `Handled web note ${index + 1}`,
      body: `Full body details for web note ${index + 1}`,
      dedupeKey: null,
      sourceRunId: null,
      relatedTaskId: null,
      relatedArtifactId: null,
      status: "read" as const,
      answer:
        index === 0
          ? { optionId: "approve", label: "Approved", answeredAt: "2026-12-09T12:00:00.000Z" }
          : null,
      createdAt: `2026-12-09T0${index}:00:00.000Z`,
      deliveredAt: `2026-12-09T0${index}:00:00.000Z`,
      readAt: `2026-12-09T1${index < 5 ? index : 0}:00:00.000Z`,
    })),
    outboxCounts: {
      total: 6,
      unread: 0,
      urgentUnread: 0,
      pending: 0,
      delivered: 0,
      read: 6,
      dismissed: 0,
      suppressed: 0,
    },
  };

  await using screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={pulseSnapshot}
      catchUpBrief={null}
      onNavigateTab={onNavigateTab}
    />,
  );

  // 1. Pulse renders compact strip, In motion tasks + timer, and up to 5 Recently handled rows.
  await expect.element(page.getByText("All caught up")).toBeVisible();
  await expect.element(page.getByText("In motion")).toBeVisible();
  await expect.element(page.getByText("Verify web Caught-up Pulse")).toBeVisible();
  await expect.element(page.getByText("Refine mobile header pills")).toBeVisible();
  await expect.element(page.getByText("Morning release digest")).toBeVisible();
  await expect.element(page.getByText("Recently handled")).toBeVisible();
  await expect.element(page.getByText("Approved")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-inbox-pulse-handled-id]")).toHaveLength(5);
  expect(screen.container.textContent).not.toContain("Handled web note 6");

  // 2. Clicking task row jumps to Board with that task focused; clicking timer jumps to Automation.
  await userEvent.click(page.getByRole("button", { name: /Verify web Caught-up Pulse/ }));
  expect(onNavigateTab).toHaveBeenCalledWith("board", {
    boardStatus: "all",
    boardTaskId: "task-web-review",
  });

  await userEvent.click(page.getByRole("button", { name: /Morning release digest/ }));
  expect(onNavigateTab).toHaveBeenCalledWith("automation");

  // 3. Clicking a Recently handled row expands its markdown body inline.
  const handledButton = page.getByRole("button", { name: /Handled web note 2/ });
  await userEvent.click(handledButton);
  await expect.element(page.getByText("Full body details for web note 2")).toBeVisible();

  // 4. Clicking View all switches filter to "all" showing all 6 rows.
  await userEvent.click(page.getByRole("button", { name: "View all" }));
  await expect.element(page.getByText("Handled web note 6")).toBeVisible();
  expect(screen.container.querySelector("[data-inbox-caught-up-pulse]")).toBeNull();

  // Switch back to Unread and rerender completely idle Hub -> omits empty sections.
  await userEvent.click(page.getByRole("button", { name: "Unread" }));
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={{
        ...base,
        tasks: [],
        timers: [],
        outbox: [],
        outboxCounts: {
          total: 0,
          unread: 0,
          urgentUnread: 0,
          pending: 0,
          delivered: 0,
          read: 0,
          dismissed: 0,
          suppressed: 0,
        },
      }}
      catchUpBrief={null}
      onNavigateTab={onNavigateTab}
    />,
  );
  await expect.element(page.getByText("All caught up")).toBeVisible();
  expect(screen.container.querySelector('[data-inbox-pulse-section="in-motion"]')).toBeNull();
  expect(
    screen.container.querySelector('[data-inbox-pulse-section="recently-handled"]'),
  ).toBeNull();

  // 5. When an unread message arrives, normal unread feed renders and Caught-up Pulse hides.
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={{
        ...pulseSnapshot,
        outbox: [
          {
            id: "web-unread-1",
            projectId: PROJECT_ID,
            level: "attention",
            title: "Fresh unread alert",
            body: "Action required.",
            dedupeKey: null,
            sourceRunId: null,
            relatedTaskId: null,
            relatedArtifactId: null,
            status: "delivered",
            answer: null,
            createdAt: "2026-12-09T14:00:00.000Z",
            deliveredAt: "2026-12-09T14:00:00.000Z",
            readAt: null,
          },
          ...pulseSnapshot.outbox,
        ],
        outboxCounts: {
          total: 7,
          unread: 1,
          urgentUnread: 0,
          pending: 0,
          delivered: 1,
          read: 6,
          dismissed: 0,
          suppressed: 0,
        },
      }}
      catchUpBrief={null}
      onNavigateTab={onNavigateTab}
    />,
  );
  await expect.element(page.getByText("Fresh unread alert")).toBeVisible();
  expect(screen.container.querySelector("[data-inbox-caught-up-pulse]")).toBeNull();
});

it("edits Review policy directly in Web Hub SettingsSheet and persists via projectHubUpdateConfig", async () => {
  updateConfigSpy.mockClear();
  const snapshot = makeSnapshot(true);
  await using screen = await render(
    <ProjectHubSettingsSheet
      open
      onOpenChange={() => {}}
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshot}
    />,
  );

  const section = page.getByRole("region", { name: "Review policy" });
  await expect.element(section).toBeVisible();
  const maxInput = page.getByLabelText("Max review rounds");
  await expect.element(maxInput).toHaveValue(4);

  await userEvent.clear(maxInput);
  await userEvent.type(maxInput, "6");
  await page.getByRole("switch", { name: "Escalate unresolved P1" }).click();
  await page.getByRole("button", { name: "Save Review Policy" }).click();

  expect(updateConfigSpy).toHaveBeenCalledWith(
    expect.objectContaining({ __mockKind: "updateConfig" }),
    {
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: { maxRounds: 6, escalateUnresolvedP1: false },
      },
    },
  );
  expect(screen.container).toBeTruthy();
});

it("renders +1 review round on capped Outbox card, invokes projectHubGrantReviewRound, and hides once cap rises", async () => {
  grantReviewRoundSpy.mockClear();
  const base = makeSnapshot(true);
  const cappedTask = {
    id: "task-review-capped",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq: 241,
    title: "Review capped task",
    description: "",
    status: "claimed" as const,
    priority: 1,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    targetEnvironmentId: null,
    reviewRound: 2,
    reviewBonusRounds: 0,
    createdByThreadId: null,
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    completedAt: null,
  };
  const outboxMessage = {
    id: "outbox-review-cap-1",
    projectId: PROJECT_ID,
    level: "attention" as const,
    title: "Review cap reached for #241",
    body: "Unresolved P1 blocker remains after 2/2 review rounds.",
    dedupeKey: null,
    sourceRunId: null,
    relatedTaskId: cappedTask.id,
    relatedArtifactId: null,
    status: "delivered" as const,
    answer: null,
    createdAt: "2026-12-11T11:00:00.000Z",
    deliveredAt: "2026-12-11T11:00:00.000Z",
    readAt: null,
  };
  const cappedSnapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
    },
    supportsReviewRoundGrant: true,
    tasks: [cappedTask],
    outbox: [outboxMessage],
    outboxCounts: {
      total: 1,
      unread: 1,
      urgentUnread: 0,
      pending: 0,
      delivered: 1,
      read: 0,
      dismissed: 0,
      suppressed: 0,
    },
  };

  await using screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={cappedSnapshot}
      catchUpBrief={null}
    />,
  );

  const grantButton = page.getByRole("button", { name: "+1 review round" });
  await expect.element(grantButton).toBeVisible();
  await grantButton.click();

  expect(grantReviewRoundSpy).toHaveBeenCalledWith(
    expect.objectContaining({ __mockKind: "grantReviewRound" }),
    {
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        taskId: cappedTask.id,
        rounds: 1,
      },
    },
  );

  // Once the host raises reviewBonusRounds to 1 (effective cap 3 > reviewRound 2), the button disappears.
  await screen.rerender(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={{
        ...cappedSnapshot,
        tasks: [{ ...cappedTask, reviewBonusRounds: 1 }],
      }}
      catchUpBrief={null}
    />,
  );
  await expect
    .element(page.getByRole("button", { name: "+1 review round" }))
    .not.toBeInTheDocument();
});

it("hides +1 review round when grant permission is denied and tracks overlapping Outbox grants per task", async () => {
  grantReviewRoundSpy.mockClear();
  const base = makeSnapshot(true);
  const makeCappedTask = (id: string, seq: number, title: string) => ({
    id,
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq,
    title,
    description: "",
    status: "claimed" as const,
    priority: 1,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    targetEnvironmentId: null,
    reviewRound: 2,
    reviewBonusRounds: 0,
    createdByThreadId: null,
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    completedAt: null,
  });
  const taskA = makeCappedTask("task-overlap-a", 241, "Capped task A");
  const taskB = makeCappedTask("task-overlap-b", 242, "Capped task B");
  const snapshotWithTwoCapped: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
    },
    supportsReviewRoundGrant: true,
    tasks: [taskA, taskB],
    outbox: [
      {
        id: "outbox-overlap-a",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Review cap reached for #241",
        body: "Task A needs another round.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: taskA.id,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-12-11T11:01:00.000Z",
        deliveredAt: "2026-12-11T11:01:00.000Z",
        readAt: null,
      },
      {
        id: "outbox-overlap-b",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Review cap reached for #242",
        body: "Task B needs another round.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: taskB.id,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-12-11T11:00:00.000Z",
        deliveredAt: "2026-12-11T11:00:00.000Z",
        readAt: null,
      },
    ],
    outboxCounts: {
      total: 2,
      unread: 2,
      urgentUnread: 0,
      pending: 0,
      delivered: 2,
      read: 0,
      dismissed: 0,
      suppressed: 0,
    },
  };

  try {
    // 1. Denied grant permission hides +1 review round buttons even when tasks are capped.
    mockCanGrantReviewRound = false;
    {
      await using _deniedScreen = await render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithTwoCapped}
          catchUpBrief={null}
        />,
      );
      await expect
        .element(page.getByRole("button", { name: "+1 review round" }))
        .not.toBeInTheDocument();
    }

    // 2. Overlapping grants for Task A and Task B keep independent busy state.
    mockCanGrantReviewRound = true;
    const resolvers = new Map<string, () => void>();
    mockGrantReviewRoundHandler = (payload) => {
      const taskId = (payload as { readonly input: { readonly taskId: string } }).input.taskId;
      return new Promise((resolve) => {
        resolvers.set(taskId, () => resolve({ _tag: "Success" as const, value: {} }));
      });
    };

    await using screen = await render(
      <ProjectHubOverviewTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={snapshotWithTwoCapped}
        catchUpBrief={null}
      />,
    );

    const buttons = () =>
      Array.from(screen.container.querySelectorAll("button")).filter(
        (btn) => btn.textContent === "+1 review round" || btn.textContent === "Granting…",
      );
    expect(buttons()).toHaveLength(2);

    // Click Task A then Task B while Task A is still in flight.
    await page.getByRole("button", { name: "+1 review round" }).first().click();
    await expect.element(page.getByRole("button", { name: "Granting…" })).toBeDisabled();
    await page.getByRole("button", { name: "+1 review round" }).click();

    expect(buttons().map((btn) => ({ text: btn.textContent, disabled: btn.disabled }))).toEqual([
      { text: "Granting…", disabled: true },
      { text: "Granting…", disabled: true },
    ]);

    // Resolving Task A clears only Task A; Task B stays Granting… and disabled until resolved.
    resolvers.get(taskA.id)!();
    await expect.element(page.getByRole("button", { name: "+1 review round" })).toBeVisible();
    expect(buttons().map((btn) => ({ text: btn.textContent, disabled: btn.disabled }))).toEqual([
      { text: "+1 review round", disabled: false },
      { text: "Granting…", disabled: true },
    ]);

    resolvers.get(taskB.id)!();
    await expect.element(page.getByRole("button", { name: "Granting…" })).not.toBeInTheDocument();
  } finally {
    mockCanGrantReviewRound = true;
    mockGrantReviewRoundHandler = null;
  }
});
