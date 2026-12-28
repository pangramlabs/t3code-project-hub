import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-overview-batch3");
const PROJECT_ID = ProjectId.make("proj-overview-batch3");

const updateConfigSpy = vi.fn();
const disableHubSpy = vi.fn();
const markAllReadSpy = vi.fn();
const grantReviewRoundSpy = vi.fn();
const confirmSpy = vi.fn();
const mockSettingsState = vi.hoisted(() => ({
  canUpdateConfig: true,
  canGrantReviewRound: true,
  grantReviewRoundHandler: null as ((payload: unknown) => Promise<unknown>) | null,
  serverConfig: null as ServerConfig | null,
}));

vi.mock("react-native", () => {
  const View = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="view" data-class={className}>
      {children}
    </div>
  );
  const ScrollView = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="scrollview" data-class={className}>
      {children}
    </div>
  );
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { readonly expanded?: boolean };
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, Text: View, View };
});

vi.mock("../../features/settings/ProjectRepositoriesSection", () => ({
  ProjectRepositoriesSection: () => null,
}));
vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../StatusPill", () => ({
  StatusPill: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    accessibilityLabel,
    onPress,
    disabled,
    selected,
  }: {
    label: string;
    accessibilityLabel?: string;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel ?? label}
      aria-pressed={selected}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: (options: { onConfirm: () => void }) => {
    confirmSpy(options);
    options.onConfirm();
  },
}));
vi.mock("../ui/SelectionRow", () => ({
  SelectionRow: ({
    title,
    subtitle,
    selected,
    disabled,
    onPress,
  }: {
    title: string;
    subtitle?: string;
    selected?: boolean;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      data-selection-row="true"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onPress}
    >
      {title}
      {subtitle ? ` — ${subtitle}` : ""}
    </button>
  ),
}));
vi.mock("../ui/Sheet", () => ({
  Sheet: ({
    title,
    children,
    onClose,
  }: {
    title: string;
    children?: ReactNode;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={title}>
      <button type="button" onClick={onClose}>
        Close sheet
      </button>
      {children}
    </div>
  ),
}));
vi.mock("../ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
    disabled,
    accessibilityLabel,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    />
  ),
}));
vi.mock("./ProjectHubAutomationsSection", () => ({
  ProjectHubAutomationsSection: () => null,
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({
    children,
    bottomOffset,
    enabled = true,
    keyboardShouldPersistTaps,
  }: import("react-native-keyboard-controller").KeyboardAwareScrollViewProps) => (
    <div data-clearance={enabled ? bottomOffset : undefined} data-taps={keyboardShouldPersistTaps}>
      {children}
    </div>
  ),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => mockSettingsState.serverConfig,
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenWebLink: vi.fn(),
}));
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));
vi.mock("../../state/server", () => {
  const allow = Atom.make(true);
  const updatePerm = () => Atom.make(() => mockSettingsState.canUpdateConfig);
  const grantReviewPerm = () => Atom.make(() => mockSettingsState.canGrantReviewRound);
  return {
    serverEnvironment: {
      projectHubUpdateConfig: { __mockKind: "updateConfig", permissionAtom: updatePerm },
      projectHubDisable: { __mockKind: "disableHub", permissionAtom: () => allow },
      projectHubOutboxAnswer: { permissionAtom: () => allow },
      projectHubOutboxList: { __mockKind: "listOutbox", permissionAtom: () => allow },
      projectHubOutboxMarkRead: { __mockKind: "markRead", permissionAtom: () => allow },
      projectHubOutboxMarkAllRead: { __mockKind: "markAllRead", permissionAtom: () => allow },
      projectHubOutboxDismiss: { __mockKind: "dismiss", permissionAtom: () => allow },
      projectHubGrantReviewRound: {
        __mockKind: "grantReviewRound",
        permissionAtom: grantReviewPerm,
      },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "updateConfig") updateConfigSpy(payload);
    if (cmd?.__mockKind === "disableHub") disableHubSpy(payload);
    if (cmd?.__mockKind === "markAllRead") {
      markAllReadSpy(payload);
      return { _tag: "Success" as const, value: { markedCount: 1 } };
    }
    if (cmd?.__mockKind === "grantReviewRound") {
      grantReviewRoundSpy(payload);
      if (mockSettingsState.grantReviewRoundHandler !== null) {
        return await mockSettingsState.grantReviewRoundHandler(payload);
      }
      return { _tag: "Success" as const, value: {} };
    }
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-12-09T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Calm mobile Overview",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
      },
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

it("edits Project Goal, flattened Quiet Hours, toggles DND, and turns off Project Hub from the native Hub settings sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset();
  disableHubSpy.mockReset();
  confirmSpy.mockReset();

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          onOpenThread={() => {}}
        />,
      );
    });

    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Hub settings"]',
    )!;
    expect(sheet).not.toBeNull();
    // Project Goal lives at the top of the Hub settings sheet.
    const sheetText = sheet.textContent ?? "";
    expect(sheetText.indexOf("Project Goal")).toBeGreaterThan(-1);
    expect(sheetText.indexOf("Project Goal")).toBeLessThan(sheetText.indexOf("Politeness & DND"));

    // Toggle Do Not Disturb switch.
    const dndSwitch = sheet.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Do Not Disturb"]',
    )!;
    await act(async () => {
      dndSwitch.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: { dndEnabled: true, dndPausedUntil: null },
      },
    });

    // Toggle Quiet hours switch.
    const quietSwitch = sheet.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Quiet hours"]',
    )!;
    await act(async () => {
      quietSwitch.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: { quietHours: { enabled: true } },
      },
    });

    // Open flat Quiet Hours schedule rows, step start hour, update timezone, and save.
    await act(async () => {
      sheet.querySelector<HTMLButtonElement>('button[aria-label="Edit quiet hours"]')!.click();
    });
    await act(async () => {
      sheet
        .querySelector<HTMLButtonElement>('button[aria-label="Increase quiet hours start"]')!
        .click();
    });
    const tzInput = sheet.querySelector<HTMLInputElement>(
      'input[aria-label="Quiet hours timezone"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        tzInput,
        "America/New_York",
      );
      tzInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = Array.from(sheet.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(updateConfigSpy).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: { startHour: 23, timezone: "America/New_York" },
        },
      },
    });

    // Destructive Turn off Project Hub runs through confirmation and calls disableHub.
    const turnOffBtn = sheet.querySelector<HTMLButtonElement>('button[aria-label="Turn off Hub"]')!;
    expect(turnOffBtn).not.toBeNull();
    await act(async () => {
      turnOffBtn.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(disableHubSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps Other and its actions in a keyboard-aware scroller in both Inbox and Read full brief", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(),
    supportsOutboxCustomAnswer: true,
    outbox: [
      {
        id: "question",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Ship this build?",
        body: "Rollout details.\n".repeat(8),
        options: [{ id: "ship", label: "Ship now" }],
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-12-09T10:00:00.000Z",
        deliveredAt: "2026-12-09T10:00:00.000Z",
        readAt: null,
      },
    ],
  };
  const button = (scope: Element, label: string) =>
    Array.from(scope.querySelectorAll("button")).find((item) => item.textContent === label)!;
  const checkReply = (scope: Element) => {
    act(() => button(scope, "Other…").click());
    const input = scope.querySelector('input[aria-label="Custom reply to Coordinator question"]');
    const scroller = input?.closest<HTMLElement>("[data-clearance]");
    expect(scope.contains(scroller ?? null)).toBe(true);
    expect(scroller?.dataset.taps).toBe("handled");
    expect(Number(scroller?.dataset.clearance)).toBeGreaterThanOrEqual(64 + 8 + 40);
    expect(scroller?.contains(button(scope, "Send reply"))).toBe(true);
    const cancel = button(scope, "Cancel");
    expect(scroller?.contains(cancel)).toBe(true);
    act(() => cancel.click());
  };
  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    checkReply(container);
    act(() => button(container, "Read full brief").click());
    checkReply(container.querySelector('[role="dialog"]')!);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("marks all unread Outbox alerts read in one tap from the mobile Inbox tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  markAllReadSpy.mockReset();

  const base = makeSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...base,
    outbox: [
      {
        id: "msg-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Build waiting for review",
        body: "Please check build logs.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-12-09T10:00:00.000Z",
        deliveredAt: "2026-12-09T10:00:00.000Z",
        readAt: null,
      },
    ],
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    const markAllBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Mark all read",
    );
    expect(markAllBtn).toBeDefined();

    // Unread and All filter chips share a nowrap non-shrinking row container so they never stack.
    const unreadBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Unread",
    );
    const allBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "All",
    );
    expect(unreadBtn).toBeDefined();
    expect(allBtn).toBeDefined();
    expect(unreadBtn!.parentElement).toBe(allBtn!.parentElement);
    const filterGroupClass = unreadBtn!.parentElement?.getAttribute("data-class") ?? "";
    expect(filterGroupClass).toContain("flex-row");
    expect(filterGroupClass).toContain("flex-nowrap");
    expect(filterGroupClass).toContain("shrink-0");

    await act(async () => {
      markAllBtn!.click();
    });
    expect(markAllReadSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("picks, tunes options for, clears, and permission-gates Implementation and Code Review worker models in mobile Hub settings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset();
  mockSettingsState.canUpdateConfig = true;
  mockSettingsState.serverConfig = {
    providers: [
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "authenticated" },
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            isDefault: true,
            isLegacy: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "authenticated" },
        models: [
          {
            slug: "gpt-6.2-astra",
            name: "GPT 6.2 Astra",
            isDefault: true,
            isLegacy: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning Effort",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ],
      },
    ],
  } as unknown as ServerConfig;

  const base = makeSnapshot();
  const implSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const reviewSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "medium" }],
  };
  const snapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      workerModelPreferences: {
        implementation: null,
        review: reviewSelection,
      },
    },
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          onOpenThread={() => {}}
        />,
      );
    });

    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Hub settings"]',
    )!;
    expect(sheet.textContent).toContain("Worker Models");
    expect(sheet.textContent).toContain("Implementation Worker");
    expect(sheet.textContent).toContain("Code Review Worker");
    expect(sheet.textContent).toContain("Claude · Claude Opus 5.5");

    // 1. Open Implementation Worker picker and choose Codex · GPT 6.2 Astra.
    const implTrigger = sheet.querySelector<HTMLButtonElement>(
      'button[aria-label="Implementation worker model"]',
    )!;
    await act(async () => {
      implTrigger.click();
    });
    const implSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Implementation Worker"]',
    )!;
    expect(implSheet).not.toBeNull();
    const astraRow = Array.from(implSheet.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("GPT 6.2 Astra"),
    )!;
    await act(async () => {
      astraRow.click();
    });
    expect(updateConfigSpy).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        workerModelPreferences: {
          implementation: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-astra",
          },
        },
      },
    });

    // 2. Tune Effort option chip on Code Review Worker -> High (preserves sibling implementation role).
    const highOptionChip = Array.from(sheet.querySelectorAll("button")).find(
      (btn) => btn.textContent === "High",
    )!;
    await act(async () => {
      highOptionChip.click();
    });
    expect(updateConfigSpy).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        workerModelPreferences: {
          review: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
      },
    });

    // 3. Re-render with both roles set, then Clear Implementation Worker back to null.
    await act(async () => {
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={{
            ...snapshot,
            config: {
              ...snapshot.config!,
              workerModelPreferences: {
                implementation: implSelection,
                review: reviewSelection,
              },
            },
          }}
          onOpenThread={() => {}}
        />,
      );
    });
    const clearImplBtn = sheet.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset implementation worker model to default"]',
    )!;
    await act(async () => {
      clearImplBtn.click();
    });
    expect(updateConfigSpy).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        workerModelPreferences: {
          implementation: null,
        },
      },
    });

    // 4. Permission denied disables pickers and hides Clear buttons.
    mockSettingsState.canUpdateConfig = false;
    const readOnlyContainer = document.createElement("div");
    const readOnlyRoot = createRoot(readOnlyContainer);
    try {
      await act(async () => {
        readOnlyRoot.render(
          <ProjectHubSettingsSheet
            open
            onClose={() => {}}
            environmentId={ENV_ID}
            projectId={PROJECT_ID}
            snapshot={{
              ...snapshot,
              config: {
                ...snapshot.config!,
                workerModelPreferences: {
                  implementation: implSelection,
                  review: reviewSelection,
                },
              },
            }}
            onOpenThread={() => {}}
          />,
        );
      });
      const readOnlySheet = readOnlyContainer.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Hub settings"]',
      )!;
      expect(
        readOnlySheet.querySelector<HTMLButtonElement>(
          'button[aria-label="Implementation worker model"]',
        )!.disabled,
      ).toBe(true);
      expect(
        readOnlySheet.querySelector<HTMLButtonElement>(
          'button[aria-label="Code review worker model"]',
        )!.disabled,
      ).toBe(true);
      expect(
        readOnlySheet.querySelector(
          'button[aria-label="Reset implementation worker model to default"]',
        ),
      ).toBeNull();
      expect(
        readOnlySheet.querySelector(
          'button[aria-label="Reset code review worker model to default"]',
        ),
      ).toBeNull();
    } finally {
      act(() => readOnlyRoot.unmount());
    }
  } finally {
    mockSettingsState.canUpdateConfig = true;
    mockSettingsState.serverConfig = null;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders mobile Caught-up Pulse sections when 0 unread, navigates to Board/Settings, expands Recently handled, and switches to All", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpenBoardTask = vi.fn();
  const onOpenHubSettings = vi.fn();
  const now = "2026-12-09T10:00:00.000Z";
  const base = makeSnapshot();

  const snapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        id: "task-review",
        projectId: PROJECT_ID,
        channelId: "ch-1",
        seq: 11,
        title: "Review release notes",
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
        linkedBranch: "feat/release-notes",
        reviewRound: 1,
        reviewBonusRounds: 0,
        review: {
          deliveryId: "del-1",
          branch: "feat/release-notes",
          headSha: "abc123",
          deliveredAt: now,
        },
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: "task-claimed",
        projectId: PROJECT_ID,
        channelId: "ch-1",
        seq: 12,
        title: "Polish iOS header",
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
      {
        id: "task-ready",
        projectId: PROJECT_ID,
        channelId: "ch-1",
        seq: 13,
        title: "Queued backlog item",
        description: "",
        status: "ready",
        priority: 1,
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
        id: "timer-next",
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Nightly digest check",
        promptHint: "Summarize daily changes",
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        cancelOnEventKey: null,
        enabled: true,
        nextFireAt: "2026-12-10T09:00:00.000Z",
        lastFiredAt: null,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    outbox: Array.from({ length: 6 }, (_, index) => ({
      id: `read-${index + 1}`,
      projectId: PROJECT_ID,
      level: "digest" as const,
      title: `Handled alert ${index + 1}`,
      body: `Detailed body for alert ${index + 1}`,
      dedupeKey: null,
      sourceRunId: null,
      relatedTaskId: null,
      relatedArtifactId: null,
      status: "read" as const,
      answer:
        index === 0
          ? { optionId: "yes", label: "Ship it", answeredAt: "2026-12-09T12:00:00.000Z" }
          : null,
      createdAt: `2026-12-09T0${index}:00:00.000Z`,
      deliveredAt: `2026-12-09T0${index}:00:00.000Z`,
      readAt: `2026-12-09T1${index < 5 ? index : 0}:00:00.000Z`,
    })),
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          onOpenBoardTask={onOpenBoardTask}
          onOpenHubSettings={onOpenHubSettings}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("All caught up");
    expect(text).toContain("In motion");
    expect(text).toContain("Review release notes");
    expect(text).toContain("Polish iOS header");
    expect(text).not.toContain("Queued backlog item");
    expect(text).toContain("Nightly digest check");
    expect(text).toContain("Recently handled");
    expect(text).toContain("Ship it");
    // Capped at 5 recently handled rows (oldest 6th read item omitted until View all).
    expect(text).toContain("Handled alert 1");
    expect(text).toContain("Handled alert 5");
    expect(text).not.toContain("Handled alert 6");

    // 1-tap jumps to Board task & Hub Settings (automations).
    const reviewTaskBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open task in review: Review release notes"]',
    );
    expect(reviewTaskBtn).not.toBeNull();
    await act(async () => {
      reviewTaskBtn!.click();
    });
    expect(onOpenBoardTask).toHaveBeenCalledWith("task-review");

    const timerBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open scheduled automations: Nightly digest check"]',
    );
    expect(timerBtn).not.toBeNull();
    await act(async () => {
      timerBtn!.click();
    });
    expect(onOpenHubSettings).toHaveBeenCalledTimes(1);

    // Tapping a Recently handled row expands its markdown body inline cleanly.
    const handledRowBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Handled alert 2"]',
    );
    expect(handledRowBtn?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      handledRowBtn!.click();
    });
    expect(handledRowBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Detailed body for alert 2");

    // View all switches filter to All, revealing all 6 items and hiding the caught-up pulse.
    const viewAllBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "View all",
    );
    expect(viewAllBtn).toBeDefined();
    await act(async () => {
      viewAllBtn!.click();
    });
    expect(container.textContent).not.toContain("In motion");
    expect(container.textContent).toContain("Handled alert 6");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("omits empty pulse sections when idle, hides pulse when unread exists, and keeps mobile Unread/All header pills non-wrapping", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const idleSnapshot = makeSnapshot();

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    // 1. Completely idle Hub shows only compact All caught up (no empty sections).
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          paneWidth={300}
          snapshot={idleSnapshot}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain("All caught up");
    expect(container.textContent).not.toContain("In motion");
    expect(container.textContent).not.toContain("Recently handled");

    // Verify Unread and All share a non-wrapping shrink-0 row with no nested flex-wrap ancestors.
    const unreadBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Unread",
    )!;
    const allBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "All",
    )!;
    expect(unreadBtn.parentElement).toBe(allBtn.parentElement);
    const pillsRowClass = unreadBtn.parentElement?.getAttribute("data-class") ?? "";
    expect(pillsRowClass).toContain("flex-nowrap");
    expect(pillsRowClass).toContain("shrink-0");
    expect(pillsRowClass).not.toContain("flex-wrap");
    const headerRowClass = unreadBtn.parentElement?.parentElement?.getAttribute("data-class") ?? "";
    expect(headerRowClass).not.toContain("flex-wrap");

    // 2. When unread alerts exist on a narrow closed-Duo pane (300px), normal feed renders without pulse
    // and Mark all read sits outside the Unread/All pill container so Unread/All never stack vertically.
    const unreadSnapshot: ProjectHubSnapshot = {
      ...idleSnapshot,
      outbox: [
        {
          id: "unread-1",
          projectId: PROJECT_ID,
          level: "attention",
          title: "Needs your input",
          body: "Review deployment plan.",
          dedupeKey: null,
          sourceRunId: null,
          relatedTaskId: null,
          relatedArtifactId: null,
          status: "delivered",
          answer: null,
          createdAt: "2026-12-09T10:00:00.000Z",
          deliveredAt: "2026-12-09T10:00:00.000Z",
          readAt: null,
        },
      ],
    };
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          paneWidth={300}
          snapshot={unreadSnapshot}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain("Needs your input");
    expect(container.textContent).not.toContain("All caught up");
    expect(container.textContent).not.toContain("In motion");
    const markAllBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Mark all read",
    )!;
    const narrowUnreadBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Unread",
    )!;
    expect(markAllBtn).toBeDefined();
    expect(markAllBtn.parentElement).not.toBe(narrowUnreadBtn.parentElement);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders +1 review round chip on a capped Outbox card on mobile and invokes projectHubGrantReviewRound", async () => {
  grantReviewRoundSpy.mockClear();
  const base = makeSnapshot();
  const cappedTask = {
    id: "mobile-task-capped-241",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq: 241,
    title: "Mobile capped review task",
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
  const cappedSnapshot: ProjectHubSnapshot = {
    ...base,
    supportsReviewRoundGrant: true,
    tasks: [cappedTask],
    outbox: [
      {
        id: "mobile-outbox-cap-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Review cap reached for #241",
        body: "Grant one more round to verify the blocker fix.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: cappedTask.id,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-12-11T11:00:00.000Z",
        deliveredAt: "2026-12-11T11:00:00.000Z",
        readAt: null,
      },
    ],
  };

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={cappedSnapshot}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    const grantBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "+1 review round",
    );
    expect(grantBtn).toBeDefined();

    await act(async () => {
      grantBtn!.click();
    });
    expect(grantReviewRoundSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        taskId: cappedTask.id,
        rounds: 1,
      },
    });

    // Rerender with reviewBonusRounds: 1 -> button disappears.
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={{
            ...cappedSnapshot,
            tasks: [{ ...cappedTask, reviewBonusRounds: 1 }],
          }}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    const afterGrantBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "+1 review round",
    );
    expect(afterGrantBtn).toBeUndefined();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides +1 review round on mobile when grant permission is denied and tracks overlapping grants per task", async () => {
  grantReviewRoundSpy.mockClear();
  const base = makeSnapshot();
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
  const taskA = makeCappedTask("mobile-overlap-a", 241, "Mobile capped A");
  const taskB = makeCappedTask("mobile-overlap-b", 242, "Mobile capped B");
  const snapshotWithTwoCapped: ProjectHubSnapshot = {
    ...base,
    supportsReviewRoundGrant: true,
    tasks: [taskA, taskB],
    outbox: [
      {
        id: "mobile-outbox-overlap-a",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Review cap reached for #241",
        body: "Grant one more round for A.",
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
        id: "mobile-outbox-overlap-b",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Review cap reached for #242",
        body: "Grant one more round for B.",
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
  };

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    // 1. Denied grant permission hides +1 review round chips.
    mockSettingsState.canGrantReviewRound = false;
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithTwoCapped}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    const deniedBtns = Array.from(container.querySelectorAll("button")).filter(
      (btn) => btn.textContent === "+1 review round",
    );
    expect(deniedBtns).toHaveLength(0);

    // 2. Overlapping grants for Task A and Task B maintain independent busy state.
    mockSettingsState.canGrantReviewRound = true;
    const resolvers = new Map<string, () => void>();
    mockSettingsState.grantReviewRoundHandler = (payload) => {
      const taskId = (payload as { readonly input: { readonly taskId: string } }).input.taskId;
      return new Promise((resolve) => {
        resolvers.set(taskId, () => resolve({ _tag: "Success" as const, value: {} }));
      });
    };

    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithTwoCapped}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    const getGrantButtons = () =>
      Array.from(container.querySelectorAll("button")).filter(
        (btn) => btn.textContent === "+1 review round" || btn.textContent === "Granting…",
      );
    expect(getGrantButtons()).toHaveLength(2);

    await act(async () => {
      getGrantButtons()[0]!.click();
    });
    expect(
      getGrantButtons().map((btn) => ({ text: btn.textContent, disabled: btn.disabled })),
    ).toEqual([
      { text: "Granting…", disabled: true },
      { text: "+1 review round", disabled: false },
    ]);

    await act(async () => {
      getGrantButtons()[1]!.click();
    });
    expect(
      getGrantButtons().map((btn) => ({ text: btn.textContent, disabled: btn.disabled })),
    ).toEqual([
      { text: "Granting…", disabled: true },
      { text: "Granting…", disabled: true },
    ]);

    // Resolving Task A clears only Task A; Task B remains disabled and Granting….
    await act(async () => {
      resolvers.get(taskA.id)!();
    });
    expect(
      getGrantButtons().map((btn) => ({ text: btn.textContent, disabled: btn.disabled })),
    ).toEqual([
      { text: "+1 review round", disabled: false },
      { text: "Granting…", disabled: true },
    ]);

    await act(async () => {
      resolvers.get(taskB.id)!();
    });
    expect(
      getGrantButtons().map((btn) => ({ text: btn.textContent, disabled: btn.disabled })),
    ).toEqual([
      { text: "+1 review round", disabled: false },
      { text: "+1 review round", disabled: false },
    ]);
  } finally {
    mockSettingsState.canGrantReviewRound = true;
    mockSettingsState.grantReviewRoundHandler = null;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders PR stack CLI chips in mobile Hub settings and saves graphite preference", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset().mockResolvedValue({ _tag: "Success" });
  const snapshot = makeSnapshot();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          onOpenThread={() => {}}
        />,
      );
    });
    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Hub settings"]',
    )!;
    const buttons = Array.from(sheet.querySelectorAll("button"));
    const graphiteChip = buttons.find((btn) => btn.textContent?.includes("Graphite (gt)"));
    expect(graphiteChip).toBeDefined();
    await act(async () => {
      graphiteChip!.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        prStackCli: "graphite",
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
