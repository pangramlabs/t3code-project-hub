import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  type ProjectHubSnapshot,
  type ProjectHubTimer,
} from "@t3tools/contracts/projectHub";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-overview");
const PROJECT_ID = ProjectId.make("proj-mobile-overview");
const markReadSpy = vi.fn();
const dismissSpy = vi.fn();
const listOutboxSpy = vi.fn();
const updateConfigSpy = vi.fn();
const timerSpies = {
  createTimer: vi.fn(),
  updateTimer: vi.fn(),
  cancelTimer: vi.fn(),
  resumeTimer: vi.fn(),
};
const timerAccess = { allowed: true };
const alertSpy = vi.fn();
const pickers: {
  current: {
    mode: string;
    value: Date;
    is24Hour?: boolean;
    onValueChange: (event: unknown, selected: Date) => void;
  } | null;
} = { current: null };
const systemClock: { is24Hour: boolean | undefined } = { is24Hour: undefined };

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
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, Text: View, View };
});

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string; text?: string } | null;
  }) => (
    <span data-testid="mobile-project-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji"
        ? projectIcon.emoji
        : projectIcon?.kind === "monogram"
          ? projectIcon.text
          : projectTitle.slice(0, 2)}
    </span>
  ),
}));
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
    onPress,
    disabled,
    selected,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
  }) => (
    <button type="button" disabled={disabled} aria-pressed={selected} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({ alert: (...args: unknown[]) => alertSpy(...args) }));
vi.mock("../ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    onSelect: (value: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} type="button" onClick={() => onSelect(value)}>
        {label}
      </button>
    )),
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
vi.mock("@expo/ui/community/datetime-picker", () => ({
  DateTimePicker: (props: NonNullable<typeof pickers.current>) => {
    pickers.current = props;
    return <div data-picker={props.mode} />;
  },
}));
vi.mock("../ui/SelectionRow", () => ({ SelectionRow: () => null }));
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
vi.mock("../../features/threads/useMessageTimeFormatter", () => ({
  useSystem24HourClock: () => systemClock.is24Hour,
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown, compact }: { markdown: string; compact?: boolean }) => (
    <div data-markdown={compact ? "compact" : "full"}>{markdown}</div>
  ),
}));
vi.mock("./OutboxQuestion", async () => ({
  OutboxScrollView: (await import("react-native")).ScrollView,
  OutboxQuestionChoices: ({
    message,
    customReplyDraft,
    onCustomReplyDraftChange,
  }: {
    message: { readonly id: string };
    customReplyDraft?: {
      readonly open: boolean;
      readonly text: string;
      readonly expectedRevision?: number;
    };
    onCustomReplyDraftChange?: (
      next:
        | { readonly open: boolean; readonly text: string; readonly expectedRevision?: number }
        | undefined,
    ) => void;
  }) => (
    <div
      data-testid="outbox-choices"
      data-message-id={message.id}
      data-draft-open={String(customReplyDraft?.open === true)}
      data-draft-text={customReplyDraft?.text ?? ""}
    >
      <button
        type="button"
        aria-label={`Draft other for ${message.id}`}
        onClick={() =>
          onCustomReplyDraftChange?.({
            open: true,
            text: "Keep staging build until Monday",
            expectedRevision: 0,
          })
        }
      >
        Draft other
      </button>
    </div>
  ),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenWebLink: vi.fn(),
}));
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const deny = Atom.make(false);
  const timerCommand = (kind: string) => ({
    __mockKind: kind,
    permissionAtom: () => (timerAccess.allowed ? allow : deny),
  });
  return {
    serverEnvironment: {
      projectHubTimerCreate: timerCommand("createTimer"),
      projectHubTimerUpdate: timerCommand("updateTimer"),
      projectHubTimerCancel: timerCommand("cancelTimer"),
      projectHubTimerResume: timerCommand("resumeTimer"),
      projectHubUpdateConfig: {
        __mockKind: "updateConfig",
        permissionAtom: () => allow,
      },
      projectHubDisable: {
        permissionAtom: () => allow,
      },
      projectHubWake: {
        permissionAtom: () => allow,
      },
      projectHubOutboxList: {
        __mockKind: "listOutbox",
        permissionAtom: () => allow,
      },
      projectHubOutboxMarkRead: {
        __mockKind: "markRead",
        permissionAtom: () => allow,
      },
      projectHubOutboxMarkAllRead: {
        __mockKind: "markAllRead",
        permissionAtom: () => allow,
      },
      projectHubOutboxDismiss: {
        __mockKind: "dismiss",
        permissionAtom: () => allow,
      },
      projectHubGrantReviewRound: {
        __mockKind: "grantReviewRound",
        permissionAtom: () => allow,
      },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "listOutbox") return await listOutboxSpy(payload);
    if (cmd?.__mockKind === "markRead") markReadSpy(payload);
    if (cmd?.__mockKind === "dismiss") dismissSpy(payload);
    if (cmd?.__mockKind === "updateConfig") updateConfigSpy(payload);
    if (cmd?.__mockKind !== undefined && cmd.__mockKind in timerSpies) {
      return await timerSpies[cmd.__mockKind as keyof typeof timerSpies](payload);
    }
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";

function makeSnapshot(outboxBody: string): ProjectHubSnapshot {
  const now = "2026-12-01T03:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Keep mobile Hub ergonomic",
      coordinatorThreadId: null,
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
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [
      {
        id: "brief-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Nightly Dream Brief",
        body: outboxBody,
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        createdAt: now,
        deliveredAt: now,
        readAt: null,
      },
    ],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("expands long mobile Outbox briefs inline and opens the full scrollable Sheet reader", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  markReadSpy.mockClear();
  dismissSpy.mockClear();
  const longBrief = [
    "# Nightly Dream Brief",
    "Line 1: consolidated memory",
    "Line 2: verified tasks",
    "Line 3: audited PRs",
    "Line 4: checked regressions",
    "Line 5: queued next actions",
    "Line 6: FULL_BRIEF_MOBILE_END",
  ].join("\n");

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot(longBrief)}
          activeWorkerCount={2}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    // Collapsed by default inside max-h-40 wrapper, with Read more & Read full brief controls.
    const findButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent === label);

    const readMore = findButton("Read more");
    expect(readMore).toBeDefined();
    act(() => {
      readMore!.click();
    });
    expect(findButton("Show less")).toBeDefined();

    // Open full-screen reader sheet.
    const readFull = findButton("Read full brief");
    expect(readFull).toBeDefined();
    act(() => {
      readFull!.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-label")).toBe("Nightly Dream Brief");
    expect(dialog!.querySelector('[data-markdown="full"]')?.textContent).toContain(
      "FULL_BRIEF_MOBILE_END",
    );

    const sheetMarkRead = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Mark read",
    );
    expect(sheetMarkRead).toBeDefined();
    await act(async () => {
      sheetMarkRead!.click();
    });
    expect(markReadSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "brief-1" },
    });

    const sheetDismiss = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Dismiss",
    );
    expect(sheetDismiss).toBeDefined();
    await act(async () => {
      sheetDismiss!.click();
    });
    expect(dismissSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "brief-1" },
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("omits duplicate identity card, raw workspaceRoot, standalone Wake button, and inline Turn off card from Inbox while keeping Project settings and Turn off Hub inside Hub settings sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpenProjectSettings = vi.fn();
  const project = {
    id: PROJECT_ID,
    environmentId: ENV_ID,
    title: "Pangram Verify",
    workspaceRoot: "/home/ben/pangram-internal",
    repositoryIdentity: null,
    defaultModelSelection: null,
    projectIcon: { kind: "emoji" as const, emoji: "🚀" },
    faviconPath: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const snapshot = makeSnapshot("Short brief");
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          project={project}
          snapshot={snapshot}
          activeWorkerCount={1}
          onOpenProjectSettings={onOpenProjectSettings}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    // Main Inbox no longer duplicates AppBar identity/Wake/Settings or places config/Turn off Hub inline.
    expect(container.querySelector('[data-testid="mobile-project-favicon"]')).toBeNull();
    expect(container.textContent).not.toContain("/home/ben/pangram-internal");
    expect(container.textContent).not.toContain("Wake Coordinator");
    expect(container.textContent).not.toContain("Turn off Project Hub");
    expect(container.textContent).not.toContain("Project Goal");

    // Opening the Hub settings sheet exposes Project Goal, Project settings, and Turn off Project Hub.
    await act(async () => {
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          project={project}
          snapshot={snapshot}
          onOpenProjectSettings={onOpenProjectSettings}
          onOpenThread={() => {}}
        />,
      );
    });
    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Hub settings"]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain("Project Goal");
    expect(sheet!.textContent).toContain("Turn off Project Hub");

    const settingsBtn = sheet!.querySelector<HTMLButtonElement>(
      'button[aria-label="Project settings for Pangram Verify"]',
    );
    expect(settingsBtn).not.toBeNull();
    act(() => {
      settingsBtn!.click();
    });
    expect(onOpenProjectSettings).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("displays exact unread counts beyond snapshot caps and paginates older Outbox alerts on Mobile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listOutboxSpy.mockReset();

  const base = makeSnapshot("Newest mobile alert");
  const newestItem = base.outbox[0]!;
  const olderUnreadItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "brief-old-unread",
    title: "Older Mobile Unread Alert",
    body: "Older alert outside the 100-item snapshot cap.",
    createdAt: "2026-11-25T03:00:00.000Z",
    deliveredAt: "2026-11-25T03:00:00.000Z",
  };
  const olderReadItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "brief-old-read",
    title: "Older Mobile Read Alert",
    body: "Older read message.",
    status: "read",
    createdAt: "2026-11-20T03:00:00.000Z",
    deliveredAt: "2026-11-20T03:00:00.000Z",
    readAt: "2026-11-20T04:00:00.000Z",
  };

  listOutboxSpy.mockImplementation(
    async (payload: {
      readonly input: { readonly unreadOnly?: boolean; readonly cursor?: string };
    }) => {
      if (payload.input.unreadOnly === true && payload.input.cursor === undefined) {
        return {
          _tag: "Success",
          value: {
            messages: [newestItem],
            nextCursor: "mob-cur-unread",
            hasMore: true,
            totalCount: 114,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      if (payload.input.unreadOnly === true && payload.input.cursor === "mob-cur-unread") {
        return {
          _tag: "Success",
          value: {
            messages: [olderUnreadItem],
            nextCursor: null,
            hasMore: false,
            totalCount: 114,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      if (payload.input.unreadOnly === undefined && payload.input.cursor === undefined) {
        return {
          _tag: "Success",
          value: {
            messages: [newestItem],
            nextCursor: "mob-cur-all",
            hasMore: true,
            totalCount: 150,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      return {
        _tag: "Success",
        value: {
          messages: [olderReadItem],
          nextCursor: null,
          hasMore: false,
          totalCount: 150,
          unreadCount: 114,
          urgentUnreadCount: 0,
        },
      };
    },
  );

  const snapshot: ProjectHubSnapshot = {
    ...base,
    outboxCounts: {
      total: 150,
      unread: 114,
      urgentUnread: 0,
      pending: 0,
      delivered: 114,
      read: 36,
      dismissed: 0,
      suppressed: 0,
    },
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
          activeWorkerCount={1}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    // Exact unread badge (114) and partial indicator render even though snapshot.outbox has 1 item.
    expect(container.textContent).toContain("114");
    expect(container.textContent).toContain("Showing 1 of 114");

    const loadOlderUnread = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Load older",
    );
    expect(loadOlderUnread).toBeDefined();
    await act(async () => {
      loadOlderUnread!.click();
    });
    expect(container.textContent).toContain("Older Mobile Unread Alert");

    // Switching to All loads older read history cleanly.
    const allChip = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "All",
    );
    expect(allChip).toBeDefined();
    await act(async () => {
      allChip!.click();
    });
    expect(container.textContent).toContain("Showing 1 of 150");
    const loadOlderAll = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Load older",
    );
    expect(loadOlderAll).toBeDefined();
    await act(async () => {
      loadOlderAll!.click();
    });
    expect(container.textContent).toContain("Older Mobile Read Alert");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("reconciles older paged Outbox alerts on remote cross-device reads and retains live alerts after snapshot rollover on Mobile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listOutboxSpy.mockReset();

  const base = makeSnapshot("Initial snapshot body");
  const newestItem: ProjectHubSnapshot["outbox"][number] = {
    ...base.outbox[0]!,
    title: "Newest mobile snapshot alert",
    body: "Body for newest snapshot item",
  };
  const olderPagedItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "mob-older-remote-read",
    title: "Older Mobile Alert Marked Read Remotely",
    body: "Body for older remote read item",
    createdAt: "2026-11-20T03:00:00.000Z",
    deliveredAt: "2026-11-20T03:00:00.000Z",
  };
  const liveMidItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "mob-live-mid",
    title: "Mobile Live Alert That Ages Out",
    body: "Body for live mid item",
    createdAt: "2026-12-01T05:00:00.000Z",
    deliveredAt: "2026-12-01T05:00:00.000Z",
  };
  const postRolloverItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "mob-post-rollover",
    title: "Mobile Brand New Post-Rollover Alert",
    body: "Body for post rollover item",
    createdAt: "2026-12-01T06:00:00.000Z",
    deliveredAt: "2026-12-01T06:00:00.000Z",
  };

  let serverState: "initial" | "older_marked_read" | "rolled_over" = "initial";
  listOutboxSpy.mockImplementation(
    async (payload: { readonly input: { readonly cursor?: string } }) => {
      if (serverState === "initial") {
        if (payload.input.cursor === undefined) {
          return {
            _tag: "Success",
            value: {
              messages: [newestItem],
              nextCursor: "mob-cur-1",
              hasMore: true,
              totalCount: 114,
              unreadCount: 114,
              urgentUnreadCount: 0,
            },
          };
        }
        return {
          _tag: "Success",
          value: {
            messages: [olderPagedItem],
            nextCursor: "mob-cur-2",
            hasMore: true,
            totalCount: 114,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      if (serverState === "older_marked_read") {
        return {
          _tag: "Success",
          value: {
            messages: [newestItem],
            nextCursor: "mob-cur-after-read",
            hasMore: true,
            totalCount: 113,
            unreadCount: 113,
            urgentUnreadCount: 0,
          },
        };
      }
      return {
        _tag: "Failure",
        cause: new Error("offline"),
      };
    },
  );

  const makeSnap = (
    outbox: ProjectHubSnapshot["outbox"],
    unread: number,
    read: number,
  ): ProjectHubSnapshot => ({
    ...base,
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

  const container = document.createElement("div");
  const root = createRoot(container);
  const renderWith = async (snap: ProjectHubSnapshot) => {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snap}
          activeWorkerCount={1}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
  };

  try {
    await renderWith(makeSnap([newestItem], 114, 20));
    const loadOlder = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Load older",
    );
    expect(loadOlder).toBeDefined();
    await act(async () => {
      loadOlder!.click();
    });
    expect(container.textContent).toContain("Older Mobile Alert Marked Read Remotely");

    // Remote cross-device read drops unread 114 -> 113 while olderPagedItem is outside snapshot.outbox.
    serverState = "older_marked_read";
    await renderWith(makeSnap([newestItem], 113, 21));
    expect(container.textContent).toContain("113");
    expect(container.textContent).not.toContain("Older Mobile Alert Marked Read Remotely");
    expect(container.textContent).toContain("Newest mobile snapshot alert");

    // Live item arrives, then ages out of snapshot.outbox -> stays visible & ordered.
    serverState = "rolled_over";
    await renderWith(makeSnap([liveMidItem, newestItem], 114, 21));
    expect(container.textContent).toContain("Mobile Live Alert That Ages Out");

    await renderWith(makeSnap([postRolloverItem], 220, 21));
    const text = container.textContent ?? "";
    expect(text).toContain("Mobile Brand New Post-Rollover Alert");
    expect(text).toContain("Mobile Live Alert That Ages Out");
    expect(text).toContain("Newest mobile snapshot alert");
    expect(text.indexOf("Mobile Brand New Post-Rollover Alert")).toBeLessThan(
      text.indexOf("Mobile Live Alert That Ages Out"),
    );
    expect(text.indexOf("Mobile Live Alert That Ages Out")).toBeLessThan(
      text.indexOf("Newest mobile snapshot alert"),
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("updates Review policy maxRounds and escalateUnresolvedP1 from Mobile Hub settings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset();
  const base = makeSnapshot("Mobile review policy test");
  const snapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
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
    );
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain("Review policy");
    expect(sheet!.textContent).toContain("Max 2");

    const increaseBtn = Array.from(sheet!.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("aria-label") === "Increase max review rounds",
    );
    expect(increaseBtn).toBeDefined();
    await act(async () => {
      increaseBtn!.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: { maxRounds: 3 },
      },
    });

    const escalateSwitch = sheet!.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Escalate unresolved P1"]',
    );
    expect(escalateSwitch).not.toBeNull();
    expect(escalateSwitch!.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      escalateSwitch!.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: { escalateUnresolvedP1: false },
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

function makeTimer(overrides: Partial<ProjectHubTimer>): ProjectHubTimer {
  const now = "2026-12-01T03:00:00.000Z";
  return {
    id: "timer-ci",
    projectId: PROJECT_ID,
    kind: "interval",
    title: "CI Watchdog",
    promptHint: "Check CI",
    schedule: { type: "interval", everyMs: 30 * 60_000 },
    cancelOnEventKey: "ci:green",
    enabled: true,
    nextFireAt: "2099-01-01T00:00:00.000Z",
    lastFiredAt: null,
    createdByThreadId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function withOverview(
  snapshot: ProjectHubSnapshot,
  run: (container: HTMLElement) => Promise<void>,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset();
  alertSpy.mockReset();
  pickers.current = null;
  systemClock.is24Hour = undefined;
  timerAccess.allowed = true;
  for (const spy of Object.values(timerSpies)) {
    spy.mockReset();
    spy.mockResolvedValue({ _tag: "Success", value: {} });
  }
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
    await run(container);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
}

const byLabel = (scope: ParentNode, label: string) =>
  scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const byText = (scope: ParentNode, text: string) =>
  Array.from(scope.querySelectorAll("button")).find((button) => button.textContent === text);
const press = async (button: HTMLElement | null | undefined) => {
  expect(button).toBeTruthy();
  await act(async () => {
    button!.click();
  });
};
const typeInto = (scope: ParentNode, label: string, value: string) => {
  const input = scope.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

it("surfaces active DND suppression banner on Inbox with quick Configure action into Hub settings sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = makeSnapshot("Hub settings test");
  const snapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      attentionPolicy: { ...base.config!.attentionPolicy, dndEnabled: true },
    },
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
    expect(container.textContent).not.toContain("Politeness & DND");
    expect(container.textContent).not.toContain("Review policy");
    expect(container.textContent).not.toContain("Turn off Project Hub");
    expect(container.textContent).toContain("DND active");

    await press(byText(container, "Configure"));
    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Hub settings"]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain("Project Goal");
    expect(sheet!.textContent).toContain("Politeness & DND");
    expect(sheet!.textContent).toContain("Review policy");
    expect(sheet!.textContent).toContain("Turn off Project Hub");

    await press(byText(sheet!, "Close sheet"));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).not.toContain("Politeness & DND");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("lists scheduled automations with pause, resume and cancel controls on Mobile", async () => {
  const base = makeSnapshot("Automations list test");
  await withOverview(base, async (container) => {
    expect(container.textContent).toContain("Scheduled Automations");
    expect(container.textContent).toContain(
      "Schedule recurring checks, daily summaries, or one-time follow-ups for this project.",
    );
  });

  await withOverview(
    {
      ...base,
      timers: [
        makeTimer({}),
        makeTimer({
          id: "timer-digest",
          kind: "fixed_time",
          title: "Daily Digest",
          schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "UTC" },
          enabled: false,
          nextFireAt: null,
        }),
        makeTimer({
          id: "timer-release",
          kind: "followup",
          title: "Release Follow-Up",
          schedule: { type: "once", runAt: "2099-01-01T00:00:00.000Z" },
        }),
        makeTimer({
          id: "timer-fired",
          kind: "followup",
          title: "Fired Follow-Up",
          schedule: { type: "once", runAt: "2026-11-01T00:00:00.000Z" },
          enabled: false,
          nextFireAt: null,
        }),
        makeTimer({ id: "timer-dream", kind: "dream", title: "Dream Timer Row" }),
      ],
    },
    async (container) => {
      const text = container.textContent ?? "";
      expect(text).toContain("Every 30 minutes · Next run in ");
      expect(text).toMatch(/Daily at .*\(UTC\) · Paused/);
      // Dreams belong to Dreaming, and a one-time automation that already fired is done.
      expect(text).not.toContain("Dream Timer Row");
      expect(text).not.toContain("Fired Follow-Up");

      const ciSwitch = byLabel(container, "Enable CI Watchdog")!;
      expect(ciSwitch.getAttribute("aria-checked")).toBe("true");
      await press(ciSwitch);
      expect(timerSpies.cancelTimer).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, timerId: "timer-ci" },
      });

      const digestSwitch = byLabel(container, "Enable Daily Digest")!;
      expect(digestSwitch.getAttribute("aria-checked")).toBe("false");
      await press(digestSwitch);
      expect(timerSpies.resumeTimer).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, timerId: "timer-digest" },
      });
      // A paused automation is edited after it resumes.
      expect(byLabel(container, "Edit automation Daily Digest")!.disabled).toBe(true);

      // A canceled one-time automation cannot resume, so it has a cancel button and no switch.
      expect(byLabel(container, "Enable Release Follow-Up")).toBeNull();
      await press(byLabel(container, "Cancel automation Release Follow-Up"));
      expect(timerSpies.cancelTimer).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, timerId: "timer-release" },
      });

      timerSpies.cancelTimer.mockResolvedValue({ _tag: "Failure", cause: new Error("offline") });
      await press(ciSwitch);
      expect(alertSpy).toHaveBeenCalledWith("Could not update automation", "Error");
    },
  );
});

it("creates automations from the Mobile schedule sheet: weekdays at a picked time and an interval in hours", async () => {
  const base = makeSnapshot("Automation create test");
  await withOverview({ ...base, serverTimeZone: "America/New_York" }, async (container) => {
    await press(byLabel(container, "New automation"));
    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="New automation"]',
    )!;
    const create = byText(sheet, "Create automation")!;
    expect(create.disabled).toBe(true);

    typeInto(sheet, "Automation title", "  Daily PR triage ");
    typeInto(sheet, "Automation instructions", "Triage open PRs");
    expect(create.disabled).toBe(false);
    expect(sheet.querySelector<HTMLInputElement>('input[aria-label="Timezone"]')!.value).toBe(
      "America/New_York",
    );

    await press(
      Array.from(sheet.querySelectorAll("button")).find((button) =>
        button.getAttribute("aria-label")?.startsWith("Time, "),
      ),
    );
    expect(pickers.current?.mode).toBe("time");
    act(() => pickers.current!.onValueChange(null, new Date(2000, 0, 1, 14, 45)));

    await press(byText(sheet, "Weekdays"));
    expect(byText(sheet, "Sat")!.getAttribute("aria-pressed")).toBe("false");
    await press(byText(sheet, "Fri"));
    expect(sheet.textContent).toContain("Mon, Tue, Wed, Thu at ");

    await press(create);
    expect(timerSpies.createTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Daily PR triage",
        promptHint: "Triage open PRs",
        schedule: {
          type: "fixed_time",
          timeOfDay: "14:45",
          weekdays: [1, 2, 3, 4],
          timezone: "America/New_York",
        },
      },
    });
    expect(container.querySelector('[role="dialog"][aria-label="New automation"]')).toBeNull();

    // A failed save keeps the sheet open with what was typed.
    timerSpies.createTimer.mockResolvedValue({ _tag: "Failure", cause: new Error("offline") });
    await press(byLabel(container, "New automation"));
    const intervalSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="New automation"]',
    )!;
    typeInto(intervalSheet, "Automation title", "CI sweep");
    await press(byText(intervalSheet, "Interval"));
    typeInto(intervalSheet, "Interval count", "0");
    expect(intervalSheet.textContent).toContain("Enter an interval between 1 minute and 365 days.");
    expect(byText(intervalSheet, "Create automation")!.disabled).toBe(true);
    typeInto(intervalSheet, "Interval count", "2");
    await press(byText(intervalSheet, "Hours"));
    expect(intervalSheet.textContent).toContain("Every 2 hours");
    await press(byText(intervalSheet, "Create automation"));
    expect(timerSpies.createTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        kind: "interval",
        title: "CI sweep",
        promptHint: "",
        schedule: { type: "interval", everyMs: 7_200_000 },
      },
    });
    expect(alertSpy).toHaveBeenCalledWith("Failed to schedule automation", "Error");
    expect(container.querySelector('[role="dialog"][aria-label="New automation"]')).not.toBeNull();
  });
});

it("edits an automation in place and schedules a one-time run from the Mobile sheet", async () => {
  const base = makeSnapshot("Automation edit test");
  await withOverview({ ...base, timers: [makeTimer({})] }, async (container) => {
    await press(byLabel(container, "Edit automation CI Watchdog"));
    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Edit automation"]',
    )!;
    expect(
      sheet.querySelector<HTMLInputElement>('input[aria-label="Automation title"]')!.value,
    ).toBe("CI Watchdog");
    expect(sheet.querySelector<HTMLInputElement>('input[aria-label="Interval count"]')!.value).toBe(
      "30",
    );
    // Saving untouched sends nothing.
    await press(byText(sheet, "Save automation"));
    expect(timerSpies.updateTimer).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"][aria-label="Edit automation"]')).toBeNull();

    // A rename sends the title alone, so the schedule, prompt and event key stay as the server has them.
    await press(byLabel(container, "Edit automation CI Watchdog"));
    typeInto(
      container.querySelector('[role="dialog"][aria-label="Edit automation"]')!,
      "Automation title",
      "CI Watchdog v2 ",
    );
    await press(byText(container, "Save automation"));
    expect(timerSpies.updateTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, timerId: "timer-ci", title: "CI Watchdog v2" },
    });
    expect(container.querySelector('[role="dialog"][aria-label="Edit automation"]')).toBeNull();

    // A schedule edit sends the schedule alone.
    await press(byLabel(container, "Edit automation CI Watchdog"));
    const scheduleSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Edit automation"]',
    )!;
    typeInto(scheduleSheet, "Interval count", "3");
    await press(byText(scheduleSheet, "Days"));
    await press(byText(scheduleSheet, "Save automation"));
    expect(timerSpies.updateTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        timerId: "timer-ci",
        schedule: { type: "interval", everyMs: 3 * 86_400_000 },
      },
    });
    expect(container.querySelector('[role="dialog"][aria-label="Edit automation"]')).toBeNull();

    await press(byLabel(container, "New automation"));
    const onceSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="New automation"]',
    )!;
    typeInto(onceSheet, "Automation title", "Release check");
    await press(byText(onceSheet, "Once"));
    await press(
      Array.from(onceSheet.querySelectorAll("button")).find((button) =>
        button.getAttribute("aria-label")?.startsWith("Date, "),
      ),
    );
    expect(pickers.current?.mode).toBe("date");
    const runAt = new Date(2031, 2, 4, 10, 15);
    act(() => pickers.current!.onValueChange(null, runAt));
    await press(byText(onceSheet, "Create automation"));
    expect(timerSpies.createTimer).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Release check",
        promptHint: "",
        schedule: { type: "once", runAt: runAt.toISOString() },
      },
    });
  });
});

it("locks Mobile automation controls without timer permission", async () => {
  const base = makeSnapshot("Automation permission test");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  timerAccess.allowed = false;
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
          snapshot={{ ...base, timers: [makeTimer({})] }}
          onOpenThread={() => {}}
        />,
      );
    });
    expect(byLabel(container, "New automation")).toBeNull();
    expect(byLabel(container, "Enable CI Watchdog")!.disabled).toBe(true);
    expect(byLabel(container, "Edit automation CI Watchdog")!.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    timerAccess.allowed = true;
    vi.unstubAllGlobals();
  }
});

it("opens the Mobile one-time picker on the saved instant and only moves it when the minute changes", async () => {
  const base = makeSnapshot("Automation once test");
  const original = "2099-03-04T10:15:45.123Z";
  await withOverview(
    {
      ...base,
      timers: [
        makeTimer({
          id: "timer-once",
          kind: "followup",
          title: "Release check",
          schedule: { type: "once", runAt: original },
        }),
      ],
    },
    async (container) => {
      const openPicker = async (prefix: string) =>
        press(
          Array.from(container.querySelectorAll("button")).find((button) =>
            button.getAttribute("aria-label")?.startsWith(prefix),
          ),
        );

      // Confirming the minute the picker opened on keeps the seconds and offset of the saved instant.
      await press(byLabel(container, "Edit automation Release check"));
      await openPicker("Time, ");
      expect(pickers.current!.value.toISOString()).toBe(original);
      act(() => pickers.current!.onValueChange(null, new Date("2099-03-04T10:15:00.000Z")));
      typeInto(container, "Automation title", "Release check v2");
      await press(byText(container, "Save automation"));
      expect(timerSpies.updateTimer).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, timerId: "timer-once", title: "Release check v2" },
      });

      // Another minute is a real move.
      await press(byLabel(container, "Edit automation Release check"));
      await openPicker("Time, ");
      act(() => pickers.current!.onValueChange(null, new Date("2099-03-04T11:40:00.000Z")));
      await press(byText(container, "Save automation"));
      expect(timerSpies.updateTimer).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          timerId: "timer-once",
          schedule: { type: "once", runAt: "2099-03-04T11:40:00.000Z" },
        },
      });

      // Moving it into the past is refused in the sheet.
      await press(byLabel(container, "Edit automation Release check"));
      await openPicker("Date, ");
      act(() => pickers.current!.onValueChange(null, new Date("2020-03-04T10:15:00.000Z")));
      await press(byText(container, "Save automation"));
      const sheet = container.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(sheet.textContent).toContain("Pick a date and time in the future.");
      expect(timerSpies.updateTimer).toHaveBeenCalledTimes(2);
    },
  );
});

it("follows Android's 24-hour clock setting in the Mobile schedule labels and time picker", async () => {
  const base = makeSnapshot("Automation clock test");
  const timers = [
    makeTimer({
      id: "timer-digest",
      kind: "fixed_time",
      title: "Daily Digest",
      schedule: { type: "fixed_time", timeOfDay: "14:30", timezone: "UTC" },
    }),
  ];
  const openTimePicker = async (container: HTMLElement) => {
    await press(byLabel(container, "Edit automation Daily Digest"));
    const row = Array.from(container.querySelectorAll("button")).find((button) =>
      button.getAttribute("aria-label")?.startsWith("Time, "),
    )!;
    await press(row);
    return row.getAttribute("aria-label");
  };

  await withOverview({ ...base, timers }, async (container) => {
    expect(container.textContent).toContain("Daily at 2:30 PM (UTC)");
    expect(await openTimePicker(container)).toBe("Time, 2:30 PM");
    expect(pickers.current!.is24Hour).toBeUndefined();
  });

  await withOverview({ ...base, timers }, async (container) => {
    // withOverview resets the clock before rendering, so flip it and render the sheet after.
    systemClock.is24Hour = true;
    expect(await openTimePicker(container)).toBe("Time, 14:30");
    expect(pickers.current!.is24Hour).toBe(true);
    expect(container.textContent).toContain("Daily at 14:30 (UTC)");
  });
});

it("focuses the mobile Inbox tab on Outbox alerts with flat hairline rows and collapses cleanly when all caught up", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = makeSnapshot("Choose the rollout plan");
  const snapshot: ProjectHubSnapshot = {
    ...base,
    config: { ...base.config!, coordinatorThreadId: ThreadId.make("coord-1") },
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

    const text = container.textContent ?? "";
    expect(text).toContain("Inbox");
    expect(text).toContain("Choose the rollout plan");
    expect(text).not.toContain("Jump to Coordinator");
    expect(text).not.toContain("Project Goal");
    expect(text).not.toContain("Active threads");

    // When all Outbox items are answered/read, Inbox collapses cleanly to "All caught up".
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={{ ...snapshot, outbox: [] }}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain("All caught up");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps read-but-unanswered decisions visible in Overview instead of showing All caught up and preserves Other reply drafts across 560pt resize", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = makeSnapshot("Keep staging or ship now?");
  const readUnansweredSnapshot: ProjectHubSnapshot = {
    ...base,
    supportsOutboxCustomAnswer: true,
    outbox: [
      {
        ...base.outbox[0]!,
        id: "msg-read-unanswered",
        title: "Read decision still waiting",
        status: "read",
        readAt: "2026-12-01T02:05:00.000Z",
        options: [
          { id: "a", label: "Keep staging", recommended: true },
          { id: "b", label: "Ship now" },
        ],
        answer: null,
      },
    ],
    outboxCounts: {
      total: 1,
      unread: 0,
      urgentUnread: 0,
      pending: 0,
      delivered: 0,
      read: 1,
      dismissed: 0,
      suppressed: 0,
    },
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={readUnansweredSnapshot}
          workerThreads={[]}
          activeWorkerCount={0}
          paneWidth={466}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    // Even with 0 unread messages in the default Unread filter, a read-but-unanswered decision stays visible.
    expect(container.textContent).toContain("Read decision still waiting");
    expect(container.textContent).not.toContain("All caught up");

    const choicesBefore = container.querySelector<HTMLElement>(
      '[data-testid="outbox-choices"][data-message-id="msg-read-unanswered"]',
    );
    expect(choicesBefore).not.toBeNull();
    await press(byLabel(container, "Draft other for msg-read-unanswered"));
    expect(choicesBefore!.getAttribute("data-draft-text")).toBe("Keep staging build until Monday");

    // Crossing the 560pt threshold into side-by-side layout keeps both the DOM subtree and the draft intact.
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={readUnansweredSnapshot}
          workerThreads={[]}
          activeWorkerCount={0}
          paneWidth={669}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
    const choicesAfter = container.querySelector<HTMLElement>(
      '[data-testid="outbox-choices"][data-message-id="msg-read-unanswered"]',
    );
    expect(choicesAfter).toBe(choicesBefore);
    expect(choicesAfter?.getAttribute("data-draft-open")).toBe("true");
    expect(choicesAfter?.getAttribute("data-draft-text")).toBe("Keep staging build until Monday");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
