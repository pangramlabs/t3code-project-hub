import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import * as Atom from "effect/reactivity/Atom";
import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-ws");
const PROJECT_ID = ProjectId.make("proj-hub-ws");
const COORD_THREAD_ID = ThreadId.make("thread-coord");

let mockedSplitPage: {
  readonly mode: "single" | "split";
  readonly contentWidth: number;
  readonly leadingWidth: number | null;
  readonly gap: number;
  readonly trailingWidth: number | null;
  readonly alignedToHinge: boolean;
  readonly horizontalSafeInsetLeft: number;
  readonly horizontalSafeInsetRight: number;
} = {
  mode: "single",
  contentWidth: 402,
  leadingWidth: null,
  gap: 0,
  trailingWidth: null,
  alignedToHinge: false,
  horizontalSafeInsetLeft: 0,
  horizontalSafeInsetRight: 0,
};
let mockedSplitOrder: "coordinator-left" | "hub-left" = "coordinator-left";
const setSplitOrderSpy = vi.fn((order: "coordinator-left" | "hub-left") => {
  mockedSplitOrder = order;
});
let mockedCoordinatorViewMode: "all" | "for_me" = "for_me";
const setCoordinatorViewModeSpy = vi.fn((mode: "all" | "for_me") => {
  mockedCoordinatorViewMode = mode;
});
const keyboardDismissSpy = vi.fn();

vi.mock("react-native", () => {
  const View = ({
    children,
    style,
    pointerEvents,
    accessibilityElementsHidden,
  }: {
    children?: ReactNode;
    style?: CSSProperties;
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
  }) => (
    <div
      data-rn="view"
      data-pointer-events={pointerEvents}
      data-a11y-hidden={accessibilityElementsHidden ? "true" : "false"}
      data-style={style ? JSON.stringify(style) : undefined}
    >
      {children}
    </div>
  );
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  const Pressable = ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { selected?: boolean };
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return {
    Keyboard: { dismiss: () => keyboardDismissSpy() },
    Platform: { OS: "ios" },
    Pressable,
    ScrollView,
    View,
  };
});

vi.mock("../../features/agent-awareness/notificationScreenState", () => ({
  clearVisibleProjectHubPane: vi.fn(),
  setVisibleProjectHubPane: vi.fn(),
}));

vi.mock("../../features/layout/useSplitPage", () => ({
  useSplitPage: () => mockedSplitPage,
}));

vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => null,
}));

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubEnable: { permissionAtom: () => Atom.make(true) },
    projectHubAcknowledgeVisit: { permissionAtom: () => Atom.make(false) },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

vi.mock("../../state/useCoordinatorThreadViewMode", () => ({
  useCoordinatorThreadViewMode: () =>
    [mockedCoordinatorViewMode, setCoordinatorViewModeSpy] as const,
}));

vi.mock("../../state/useProjectHubSplitOrder", () => ({
  useProjectHubSplitOrder: () => [mockedSplitOrder, setSplitOrderSpy] as const,
}));

vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/Button", () => ({ Button: () => null }));
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <div data-testid="empty-state">{title}</div>,
}));
vi.mock("../ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    selected,
    onSelect,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    selected: string;
    onSelect: (value: string) => void;
  }) => (
    <div data-testid="segmented-control" data-selected={selected}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-segment={option.value}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("./OutboxQuestion", () => ({
  CoordinatorOutboxQuestions: ({
    customDraftsById,
    onCustomDraftChange,
  }: {
    customDraftsById?: ReadonlyMap<
      string,
      { open: boolean; text: string; expectedRevision?: number }
    >;
    onCustomDraftChange?: (
      messageId: string,
      next: { open: boolean; text: string; expectedRevision?: number } | undefined,
    ) => void;
  }) => (
    <div
      data-testid="coordinator-outbox-card"
      data-draft-text={customDraftsById?.get("msg-decision-1")?.text ?? ""}
    >
      <button
        type="button"
        data-testid="coordinator-set-draft"
        onClick={() =>
          onCustomDraftChange?.("msg-decision-1", {
            open: true,
            text: "Wait for QA sign-off",
            expectedRevision: 0,
          })
        }
      >
        Draft
      </button>
    </div>
  ),
}));
vi.mock("./ProjectHubSettingsSheet", () => ({
  ProjectHubSettingsSheet: ({ open }: { open: boolean }) =>
    open ? <div data-testid="hub-settings-sheet" /> : null,
}));
vi.mock("./ProjectHubOverviewTab", () => ({
  ProjectHubOverviewTab: ({
    scrollsToTop,
    onOpenThreads,
    onOpenBoardStatus,
    customDraftsById,
  }: {
    scrollsToTop?: boolean;
    onOpenThreads?: () => void;
    onOpenBoardStatus?: (statusFilter: string) => void;
    customDraftsById?: ReadonlyMap<
      string,
      { open: boolean; text: string; expectedRevision?: number }
    >;
  }) => (
    <div
      data-testid="hub-overview"
      data-scrolls-to-top={String(scrollsToTop)}
      data-draft-text={customDraftsById?.get("msg-decision-1")?.text ?? ""}
    >
      {onOpenThreads ? (
        <button type="button" data-testid="overview-open-threads" onClick={onOpenThreads}>
          Open Threads
        </button>
      ) : null}
      {onOpenBoardStatus ? (
        <button
          type="button"
          data-testid="overview-open-blocked-board"
          onClick={() => onOpenBoardStatus("blocked")}
        >
          Open Blocked Board
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock("./ProjectHubThreadsTab", () => ({
  ProjectHubThreadsTab: ({
    scrollsToTop,
    onSelectThread,
  }: {
    scrollsToTop?: boolean;
    onSelectThread: (ref: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }) => void;
  }) => (
    <div data-testid="hub-threads" data-scrolls-to-top={String(scrollsToTop)}>
      <button
        type="button"
        data-testid="select-worker-thread"
        onClick={() =>
          onSelectThread({
            environmentId: ENV_ID,
            threadId: ThreadId.make("thread-worker-99"),
          })
        }
      >
        Select Worker
      </button>
    </div>
  ),
}));
vi.mock("./ProjectHubBoardTab", () => ({
  ProjectHubBoardTab: ({
    scrollsToTop,
    boardState,
  }: {
    scrollsToTop?: boolean;
    boardState?: { statusFilter: string };
  }) => (
    <div
      data-testid="hub-board"
      data-scrolls-to-top={String(scrollsToTop)}
      data-status-filter={boardState?.statusFilter ?? ""}
    />
  ),
}));
vi.mock("./ProjectHubMemoryTab", () => ({
  ProjectHubMemoryTab: ({ scrollsToTop }: { scrollsToTop?: boolean }) => (
    <div data-testid="hub-memory" data-scrolls-to-top={String(scrollsToTop)} />
  ),
}));
vi.mock("./ProjectHubArtifactsTab", () => ({
  ProjectHubArtifactsTab: ({ scrollsToTop }: { scrollsToTop?: boolean }) => (
    <div data-testid="hub-artifacts" data-scrolls-to-top={String(scrollsToTop)} />
  ),
}));

import { CoordinatorThreadViewToggle } from "./CoordinatorThreadViewToggle";
import { ProjectHubWorkspace } from "./ProjectHubWorkspace";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "",
      coordinatorThreadId: COORD_THREAD_ID,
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
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("defers mounting the compact thread pane until visible, dismisses keyboard on switch, and tracks scrollsToTop without collapsing to 0x0", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  keyboardDismissSpy.mockClear();
  mockedSplitOrder = "coordinator-left";
  setSplitOrderSpy.mockClear();
  mockedSplitPage = {
    mode: "single",
    contentWidth: 402,
    leadingWidth: null,
    gap: 0,
    trailingWidth: null,
    alignedToHinge: false,
    horizontalSafeInsetLeft: 0,
    horizontalSafeInsetRight: 0,
  };

  const renderThreadPane = vi.fn(
    (
      ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
      isVisible: boolean,
    ) => (
      <div
        data-testid="embedded-thread"
        data-thread-id={ref.threadId}
        data-visible={String(isVisible)}
      />
    ),
  );

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={renderThreadPane}
        />,
      );
    });

    // Initial compact render opens on Hub; thread pane must NOT mount hidden at 0x0,
    // Keyboard.dismiss() must not fire spuriously, and Hub tab owns scrollsToTop.
    expect(renderThreadPane).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="embedded-thread"]')).toBeNull();
    expect(keyboardDismissSpy).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="hub-overview"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");

    // Switch Hub tab to Board via the underline tab strip and verify Board owns scrollsToTop while Hub is visible.
    const boardTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Board"]');
    expect(boardTab).not.toBeNull();
    await act(async () => {
      boardTab!.click();
    });
    expect(
      container.querySelector('[data-testid="hub-board"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");
    expect(keyboardDismissSpy).not.toHaveBeenCalled();

    // Switch to Coordinator pane: dismisses outgoing Hub keyboard, relinquishes Board scrollsToTop,
    // and mounts Coordinator inside full-size flex container with isVisible = true.
    const coordinatorTab = container.querySelector<HTMLButtonElement>('[data-segment="thread"]');
    expect(coordinatorTab).not.toBeNull();
    await act(async () => {
      coordinatorTab!.click();
    });

    expect(keyboardDismissSpy).toHaveBeenCalledTimes(1);
    const embeddedThread = container.querySelector('[data-testid="embedded-thread"]');
    expect(embeddedThread).not.toBeNull();
    expect(embeddedThread?.getAttribute("data-visible")).toBe("true");
    expect(
      container.querySelector('[data-testid="hub-board"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("false");

    // Switch back to Hub: dismisses Coordinator keyboard, restores Board scrollsToTop, and keeps
    // Coordinator mounted (preserving scroll/draft) with isVisible = false via full-bounds overlay.
    const hubTab = container.querySelector<HTMLButtonElement>('[data-segment="hub"]');
    expect(hubTab).not.toBeNull();
    await act(async () => {
      hubTab!.click();
    });

    expect(keyboardDismissSpy).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="hub-board"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");

    const hiddenThread = container.querySelector('[data-testid="embedded-thread"]');
    expect(hiddenThread).not.toBeNull();
    expect(hiddenThread?.getAttribute("data-visible")).toBe("false");

    const threadHost = hiddenThread!.closest('[data-a11y-hidden="true"]');
    expect(threadHost).not.toBeNull();
    const hostStyle = JSON.parse(threadHost!.getAttribute("data-style") ?? "{}") as Record<
      string,
      unknown
    >;
    expect(hostStyle.display).toBeUndefined();
    expect(hostStyle.width).toBeUndefined();
    expect(hostStyle.height).toBeUndefined();
    expect(hostStyle.position).toBe("absolute");
    expect(hostStyle.opacity).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("defaults to coordinator-left in split mode, hides the compact toggle, and swaps panes while keeping the left pane hinge-aligned", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  keyboardDismissSpy.mockClear();
  mockedSplitOrder = "coordinator-left";
  setSplitOrderSpy.mockClear();
  mockedSplitPage = {
    mode: "split",
    contentWidth: 875,
    leadingWidth: 399,
    gap: 1,
    trailingWidth: 475,
    alignedToHinge: true,
    horizontalSafeInsetLeft: 76,
    horizontalSafeInsetRight: 0,
  };

  const renderThreadPane = vi.fn(
    (
      ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
      isVisible: boolean,
    ) => (
      <div
        data-testid="embedded-thread"
        data-thread-id={ref.threadId}
        data-visible={String(isVisible)}
      />
    ),
  );

  const container = document.createElement("div");
  const root = createRoot(container);

  const renderWorkspace = () => (
    <ProjectHubWorkspace
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot()}
      activeWorkerCount={0}
      renderThreadPane={renderThreadPane}
    />
  );

  try {
    await act(async () => {
      root.render(renderWorkspace());
    });

    expect(keyboardDismissSpy).not.toHaveBeenCalled();
    // Compact Hub | Coordinator toggle is hidden in split mode.
    expect(container.querySelector('[data-segment="hub"]')).toBeNull();
    expect(container.querySelector('[data-segment="thread"]')).toBeNull();

    const embeddedThread = container.querySelector('[data-testid="embedded-thread"]');
    expect(embeddedThread).not.toBeNull();
    expect(embeddedThread?.getAttribute("data-visible")).toBe("true");
    expect(
      container.querySelector('[data-testid="hub-overview"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");

    // Default order is coordinator-left (row) with the left (thread) pane locked to leadingWidth=399.
    const splitRow = [...container.querySelectorAll('[data-rn="view"]')].find((el) => {
      const style = JSON.parse(el.getAttribute("data-style") ?? "{}") as Record<string, unknown>;
      return style.flexDirection === "row" || style.flexDirection === "row-reverse";
    });
    expect(splitRow).toBeDefined();
    expect(JSON.parse(splitRow!.getAttribute("data-style") ?? "{}")).toMatchObject({
      flexDirection: "row",
      paddingLeft: 76,
      paddingRight: 0,
    });
    const threadHost = splitRow!.children[0] as HTMLElement;
    const hubHost = splitRow!.children[2] as HTMLElement;
    expect(JSON.parse(threadHost.getAttribute("data-style") ?? "{}")).toMatchObject({
      width: 399,
    });
    expect(JSON.parse(hubHost.getAttribute("data-style") ?? "{}")).toMatchObject({ flex: 1 });

    // Tapping Swap panes persists hub-left and flips row-reverse while keeping the left (Hub) pane at leadingWidth=399.
    const swapButton = container.querySelector<HTMLButtonElement>('[aria-label="Swap panes"]');
    expect(swapButton).not.toBeNull();
    await act(async () => {
      swapButton!.click();
    });
    expect(setSplitOrderSpy).toHaveBeenCalledWith("hub-left");

    await act(async () => {
      root.render(renderWorkspace());
    });
    expect(JSON.parse(splitRow!.getAttribute("data-style") ?? "{}")).toMatchObject({
      flexDirection: "row-reverse",
      paddingLeft: 76,
      paddingRight: 0,
    });
    expect(JSON.parse(hubHost.getAttribute("data-style") ?? "{}")).toMatchObject({ width: 399 });
    expect(JSON.parse(threadHost.getAttribute("data-style") ?? "{}")).toMatchObject({ flex: 1 });

    // Coordinator thread header renders the inline For me | All activity tab toggle defaulting to For me
    // (no duplicate SegmentedControl in the thread pane header).
    expect(container.querySelector('[data-testid="segmented-control"]')).toBeNull();
    const forMeTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="For me"]',
    );
    const allActivityTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="All activity"]',
    );
    expect(forMeTab).not.toBeNull();
    expect(allActivityTab).not.toBeNull();
    expect(forMeTab?.getAttribute("aria-selected")).toBe("true");
    expect(allActivityTab?.getAttribute("aria-selected")).toBe("false");
    const toggleRow = forMeTab!.parentElement;
    expect(toggleRow).toBe(allActivityTab!.parentElement);
    const tabOrder = Array.from(
      toggleRow?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [],
    ).map((button) => button.getAttribute("aria-label"));
    expect(tabOrder).toEqual(["For me", "All activity"]);
    await act(async () => {
      allActivityTab!.click();
    });
    expect(setCoordinatorViewModeSpy).toHaveBeenCalledWith("all");
  } finally {
    mockedSplitOrder = "coordinator-left";
    setSplitOrderSpy.mockClear();
    mockedCoordinatorViewMode = "for_me";
    setCoordinatorViewModeSpy.mockClear();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("suppresses the duplicate Coordinator Outbox card when Overview is visible in split mode and restores it on other tabs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedSplitOrder = "coordinator-left";
  mockedSplitPage = {
    mode: "split",
    contentWidth: 875,
    leadingWidth: 399,
    gap: 1,
    trailingWidth: 475,
    alignedToHinge: true,
    horizontalSafeInsetLeft: 76,
    horizontalSafeInsetRight: 0,
  };

  const base = makeSnapshot();
  const snapshotWithQuestion: ProjectHubSnapshot = {
    ...base,
    outbox: [
      {
        id: "msg-decision-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Pick rollout channel",
        body: "Should we ship to TestFlight first?",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        options: [
          { id: "a", label: "TestFlight first", recommended: true },
          { id: "b", label: "Direct to App Store" },
        ],
        answer: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        deliveredAt: "2026-01-01T00:00:00.000Z",
        readAt: null,
      },
    ],
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithQuestion}
          activeWorkerCount={0}
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });

    // Inbox is active in split mode: Coordinator shows the one-line note instead of duplicating the Outbox card.
    expect(container.querySelector('[data-testid="coordinator-outbox-card"]')).toBeNull();
    expect(container.textContent).toContain("1 decision waiting · answer in Inbox →");
    // Inbox tab #1 carries the unread badge in HubUnderlineTabBar.
    const inboxTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Inbox (1)"]',
    );
    expect(inboxTab).not.toBeNull();
    expect(inboxTab?.textContent).toContain("Inbox");
    expect(inboxTab?.textContent).toContain("1");

    // Switching Hub to Board restores the full Coordinator Outbox card.
    const boardTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Board"]');
    await act(async () => {
      boardTab!.click();
    });
    expect(container.querySelector('[data-testid="coordinator-outbox-card"]')).not.toBeNull();
    expect(container.textContent).not.toContain("decision waiting · answer in Inbox");

    // In single mode, compact toggle displays unread count on Hub and open question count on Coordinator.
    mockedSplitPage = {
      mode: "single",
      contentWidth: 466,
      leadingWidth: null,
      gap: 0,
      trailingWidth: null,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    };
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithQuestion}
          activeWorkerCount={0}
          hubSettingsOpen
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });
    expect(container.querySelector('[data-segment="hub"]')?.textContent).toBe("Hub · 1");
    expect(container.querySelector('[data-segment="thread"]')?.textContent).toBe("Coordinator · 1");
    // Hub Settings sheet is reachable from any tab (including Board).
    expect(container.querySelector('[data-testid="hub-settings-sheet"]')).not.toBeNull();
  } finally {
    mockedSplitOrder = "coordinator-left";
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("opens a worker thread in place from the Threads tab and returns via the Coordinator back pill", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedSplitOrder = "coordinator-left";
  mockedSplitPage = {
    mode: "split",
    contentWidth: 875,
    leadingWidth: 399,
    gap: 1,
    trailingWidth: 475,
    alignedToHinge: true,
    horizontalSafeInsetLeft: 76,
    horizontalSafeInsetRight: 0,
  };

  const base = makeSnapshot();
  const snapshotWithUnread: ProjectHubSnapshot = {
    ...base,
    outbox: [
      {
        id: "msg-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Decision needed",
        body: "Pick A or B",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        deliveredAt: "2026-01-01T00:00:00.000Z",
        readAt: null,
      },
    ],
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithUnread}
          activeWorkerCount={3}
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });

    // Underline tab strip displays clean untruncated tab labels without parenthetical count clipping.
    expect(container.querySelector('[role="tab"][aria-label="Threads"]')?.textContent).toBe(
      "Threads",
    );

    const coordNodeBefore = container.querySelector<HTMLElement>(
      `[data-testid="embedded-thread"][data-thread-id="${COORD_THREAD_ID}"]`,
    );
    expect(coordNodeBefore).not.toBeNull();
    expect(coordNodeBefore?.getAttribute("data-visible")).toBe("true");

    // Jump to Threads from Overview and tap a worker to open it in place.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="overview-open-threads"]')!.click();
    });
    expect(container.querySelector('[data-testid="hub-threads"]')).not.toBeNull();

    keyboardDismissSpy.mockClear();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="select-worker-thread"]')!.click();
    });
    // Coordinator stays mounted off-layer (preserving scroll/draft) while Worker renders on top.
    expect(keyboardDismissSpy).toHaveBeenCalledTimes(1);
    const coordNodeHidden = container.querySelector<HTMLElement>(
      `[data-testid="embedded-thread"][data-thread-id="${COORD_THREAD_ID}"]`,
    );
    const workerNode = container.querySelector<HTMLElement>(
      '[data-testid="embedded-thread"][data-thread-id="thread-worker-99"]',
    );
    expect(coordNodeHidden).toBe(coordNodeBefore);
    expect(coordNodeHidden?.getAttribute("data-visible")).toBe("false");
    expect(workerNode).not.toBeNull();
    expect(workerNode?.getAttribute("data-visible")).toBe("true");

    // Leading filled Coordinator back pill does not misplace non-question Outbox counts onto Coordinator;
    // the unread badge lives on Inbox instead.
    expect(container.querySelector('[role="tab"][aria-label="Inbox (1)"]')).not.toBeNull();
    const backPill = container.querySelector<HTMLButtonElement>('[aria-label="Coordinator"]');
    expect(backPill).not.toBeNull();
    await act(async () => {
      backPill!.click();
    });
    expect(
      container.querySelector('[data-testid="embedded-thread"][data-thread-id="thread-worker-99"]'),
    ).toBeNull();
    const coordNodeRestored = container.querySelector<HTMLElement>(
      `[data-testid="embedded-thread"][data-thread-id="${COORD_THREAD_ID}"]`,
    );
    expect(coordNodeRestored).toBe(coordNodeBefore);
    expect(coordNodeRestored?.getAttribute("data-visible")).toBe("true");
  } finally {
    mockedSplitOrder = "coordinator-left";
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("preserves unsent Outbox custom reply drafts across compact-to-split unfold and fold back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedSplitOrder = "coordinator-left";
  mockedSplitPage = {
    mode: "single",
    contentWidth: 402,
    leadingWidth: null,
    gap: 0,
    trailingWidth: null,
    alignedToHinge: false,
    horizontalSafeInsetLeft: 0,
    horizontalSafeInsetRight: 0,
  };

  const base = makeSnapshot();
  const snapshotWithQuestion: ProjectHubSnapshot = {
    ...base,
    supportsOutboxCustomAnswer: true,
    outbox: [
      {
        id: "msg-decision-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Pick rollout channel",
        body: "Ship to TestFlight first?",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        options: [
          { id: "a", label: "TestFlight first", recommended: true },
          { id: "b", label: "Direct to App Store" },
        ],
        answer: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        deliveredAt: "2026-01-01T00:00:00.000Z",
        readAt: null,
      },
    ],
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  const renderWorkspace = () => (
    <ProjectHubWorkspace
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={snapshotWithQuestion}
      activeWorkerCount={0}
      renderThreadPane={(threadId, isVisible) => (
        <div
          data-testid="embedded-thread"
          data-thread-id={threadId}
          data-visible={String(isVisible)}
        />
      )}
    />
  );

  try {
    await act(async () => {
      root.render(renderWorkspace());
    });

    // Switch to Coordinator pane on cover and start an "Other" draft.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-segment="thread"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="coordinator-set-draft"]')!.click();
    });
    expect(
      container
        .querySelector('[data-testid="coordinator-outbox-card"]')
        ?.getAttribute("data-draft-text"),
    ).toBe("Wait for QA sign-off");

    // Unfold to split mode while Overview is active: Coordinator Outbox swaps to pointer note,
    // and Overview inherits the exact in-progress custom reply draft.
    mockedSplitPage = {
      mode: "split",
      contentWidth: 875,
      leadingWidth: 399,
      gap: 1,
      trailingWidth: 475,
      alignedToHinge: true,
      horizontalSafeInsetLeft: 76,
      horizontalSafeInsetRight: 0,
    };
    await act(async () => {
      root.render(renderWorkspace());
    });
    expect(container.querySelector('[data-testid="coordinator-outbox-card"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="hub-overview"]')?.getAttribute("data-draft-text"),
    ).toBe("Wait for QA sign-off");

    // Fold back to compact Coordinator pane: draft is still intact.
    mockedSplitPage = {
      mode: "single",
      contentWidth: 402,
      leadingWidth: null,
      gap: 0,
      trailingWidth: null,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    };
    await act(async () => {
      root.render(renderWorkspace());
    });
    expect(
      container
        .querySelector('[data-testid="coordinator-outbox-card"]')
        ?.getAttribute("data-draft-text"),
    ).toBe("Wait for QA sign-off");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("allows returning from a worker thread back to the Coordinator setup pane when coordinatorThreadId is null", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedSplitOrder = "coordinator-left";
  mockedSplitPage = {
    mode: "split",
    contentWidth: 875,
    leadingWidth: 399,
    gap: 1,
    trailingWidth: 475,
    alignedToHinge: true,
    horizontalSafeInsetLeft: 76,
    horizontalSafeInsetRight: 0,
  };

  const base = makeSnapshot();
  const snapshotWithoutCoordinator: ProjectHubSnapshot = {
    ...base,
    config: { ...base.config!, coordinatorThreadId: null },
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithoutCoordinator}
          activeWorkerCount={1}
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });

    expect(container.querySelector('[data-testid="empty-state"]')?.textContent).toBe(
      "No coordinator thread yet",
    );

    // Open a worker thread from Threads.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Threads"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="select-worker-thread"]')!.click();
    });
    expect(
      container.querySelector('[data-testid="embedded-thread"]')?.getAttribute("data-thread-id"),
    ).toBe("thread-worker-99");

    // Coordinator back pill is shown even when coordinatorThreadId is null and returns to setup pane.
    const backPill = container.querySelector<HTMLButtonElement>('[aria-label="Coordinator"]');
    expect(backPill).not.toBeNull();
    await act(async () => {
      backPill!.click();
    });
    expect(container.querySelector('[data-testid="embedded-thread"]')).toBeNull();
    expect(container.querySelector('[data-testid="empty-state"]')?.textContent).toBe(
      "No coordinator thread yet",
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("combines compact pane toggle and hub tabs on one row in unfolded portrait (>= 600pt single pane)", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedSplitPage = {
    mode: "single",
    contentWidth: 669,
    leadingWidth: null,
    gap: 0,
    trailingWidth: null,
    alignedToHinge: false,
    horizontalSafeInsetLeft: 0,
    horizontalSafeInsetRight: 0,
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });

    const compactToggle = container
      .querySelector('[data-segment="hub"]')
      ?.closest('[data-testid="segmented-control"]');
    const inboxTab = container.querySelector('[role="tab"][aria-label="Inbox"]');
    const hubTabsScroll = inboxTab?.closest('[data-rn="scrollview"]');
    expect(compactToggle).not.toBeNull();
    expect(inboxTab).not.toBeNull();
    expect(hubTabsScroll).not.toBeNull();
    // Both the Hub/Coordinator switcher and the underline tab strip share the same immediate parent header row,
    // and the compact Hub/Coordinator toggle reserves explicit non-zero Yoga width for native iOS UISegmentedControl.
    expect(compactToggle!.parentElement?.parentElement).toBe(
      hubTabsScroll!.parentElement?.parentElement,
    );
    const toggleWrapperStyle = JSON.parse(
      compactToggle!.parentElement?.getAttribute("data-style") ?? "{}",
    ) as Record<string, unknown>;
    expect(typeof toggleWrapperStyle.width).toBe("number");
    expect(toggleWrapperStyle.width as number).toBeGreaterThanOrEqual(196);
    expect(container.querySelectorAll('[role="tab"][aria-label="Inbox"]')).toHaveLength(1);

    // Tapping a Board status cell from Overview switches to Board with that status filter applied.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="overview-open-blocked-board"]')!
        .click();
    });
    const boardEl = container.querySelector('[data-testid="hub-board"]');
    expect(boardEl?.getAttribute("data-status-filter")).toBe("blocked");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("collapses the compact Coordinator pane header to one inline toggle + Expand row without repeating Coordinator", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedCoordinatorViewMode = "for_me";
  setCoordinatorViewModeSpy.mockClear();
  mockedSplitPage = {
    mode: "single",
    contentWidth: 402,
    leadingWidth: null,
    gap: 0,
    trailingWidth: null,
    alignedToHinge: false,
    horizontalSafeInsetLeft: 0,
    horizontalSafeInsetRight: 0,
  };

  const onOpenFullscreenThread = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          onOpenFullscreenThread={onOpenFullscreenThread}
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-segment="thread"]')!.click();
    });

    // Only the top Hub | Coordinator switcher uses SegmentedControl; no second capsule stacked below.
    expect(container.querySelectorAll('[data-testid="segmented-control"]')).toHaveLength(1);

    const forMeTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="For me"]',
    );
    const allActivityTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="All activity"]',
    );
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[role="button"][aria-label="Expand"]',
    );
    expect(forMeTab).not.toBeNull();
    expect(allActivityTab).not.toBeNull();
    expect(expandButton).not.toBeNull();
    expect(forMeTab?.getAttribute("aria-selected")).toBe("true");
    expect(allActivityTab?.getAttribute("aria-selected")).toBe("false");

    // Inline toggle and Expand button share one single slim header row without a redundant Coordinator title.
    const headerRow = expandButton!.parentElement;
    expect(headerRow).not.toBeNull();
    expect(forMeTab!.parentElement?.parentElement).toBe(headerRow);
    expect(headerRow?.textContent).not.toContain("Coordinator");

    await act(async () => {
      allActivityTab!.click();
    });
    expect(setCoordinatorViewModeSpy).toHaveBeenCalledWith("all");

    await act(async () => {
      expandButton!.click();
    });
    expect(onOpenFullscreenThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: COORD_THREAD_ID,
    });
  } finally {
    mockedCoordinatorViewMode = "for_me";
    setCoordinatorViewModeSpy.mockClear();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders Coordinator title, inline view toggle, and Expand in one row in split-pane mode, and preserves worker thread header controls", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockedCoordinatorViewMode = "for_me";
  setCoordinatorViewModeSpy.mockClear();
  mockedSplitOrder = "coordinator-left";
  mockedSplitPage = {
    mode: "split",
    contentWidth: 875,
    leadingWidth: 399,
    gap: 1,
    trailingWidth: 475,
    alignedToHinge: true,
    horizontalSafeInsetLeft: 76,
    horizontalSafeInsetRight: 0,
  };

  const onOpenFullscreenThread = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={1}
          onOpenFullscreenThread={onOpenFullscreenThread}
          renderThreadPane={(ref, isVisible) => (
            <div
              data-testid="embedded-thread"
              data-thread-id={ref.threadId}
              data-visible={String(isVisible)}
            />
          )}
        />,
      );
    });

    const forMeTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="For me"]',
    );
    const allActivityTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="All activity"]',
    );
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[role="button"][aria-label="Expand"]',
    );
    expect(forMeTab).not.toBeNull();
    expect(allActivityTab).not.toBeNull();
    expect(expandButton).not.toBeNull();

    // Split-pane Coordinator header combines Coordinator title + inline toggle + Expand in one row.
    const rightGroup = expandButton!.parentElement;
    const headerRow = rightGroup?.parentElement;
    expect(headerRow).not.toBeNull();
    expect(forMeTab!.parentElement?.parentElement).toBe(rightGroup);
    expect(headerRow?.textContent).toContain("Coordinator");
    expect(headerRow?.textContent).toContain("For me");
    expect(headerRow?.textContent).toContain("All activity");

    await act(async () => {
      allActivityTab!.click();
    });
    expect(setCoordinatorViewModeSpy).toHaveBeenCalledWith("all");

    await act(async () => {
      expandButton!.click();
    });
    expect(onOpenFullscreenThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: COORD_THREAD_ID,
    });

    // Inspecting a worker thread shows the < Coordinator back pill, worker title, and Expand button.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Threads"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="select-worker-thread"]')!.click();
    });

    expect(container.querySelector('[role="tab"][aria-label="For me"]')).toBeNull();
    const backPill = container.querySelector<HTMLButtonElement>(
      '[role="button"][aria-label="Coordinator"]',
    );
    const workerExpand = container.querySelector<HTMLButtonElement>(
      '[role="button"][aria-label="Expand"]',
    );
    expect(backPill).not.toBeNull();
    expect(workerExpand).not.toBeNull();
    const workerHeaderRow = workerExpand!.parentElement;
    expect(workerHeaderRow?.textContent).toContain("Coordinator");
    expect(workerHeaderRow?.textContent).toContain("Worker thread");

    await act(async () => {
      workerExpand!.click();
    });
    expect(onOpenFullscreenThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: ThreadId.make("thread-worker-99"),
    });
  } finally {
    mockedSplitOrder = "coordinator-left";
    mockedCoordinatorViewMode = "for_me";
    setCoordinatorViewModeSpy.mockClear();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps CoordinatorThreadViewToggle defaulting to the segmented variant for fullscreen threads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(<CoordinatorThreadViewToggle mode="for_me" onChange={onChange} />);
    });

    const segmentedControl = container.querySelector('[data-testid="segmented-control"]');
    expect(segmentedControl).not.toBeNull();
    expect(segmentedControl?.getAttribute("data-selected")).toBe("for_me");
    const allButton = container.querySelector<HTMLButtonElement>('[data-segment="all"]');
    expect(allButton).not.toBeNull();
    await act(async () => {
      allButton!.click();
    });
    expect(onChange).toHaveBeenCalledWith("all");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders the inline Talk button in compact and split Coordinator headers only when onOpenCall is provided", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpenCall = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    // Compact Coordinator header with onOpenCall renders Talk inline beside Expand.
    mockedSplitPage = {
      mode: "single",
      contentWidth: 402,
      leadingWidth: null,
      gap: 0,
      trailingWidth: null,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    };
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={() => <div data-testid="thread-pane" />}
          onOpenCall={onOpenCall}
        />,
      );
    });
    // Switch to Coordinator compact pane.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-segment="thread"]')!.click();
    });
    const compactTalkBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="project-hub-talk-button"]',
    );
    expect(compactTalkBtn).not.toBeNull();
    act(() => compactTalkBtn!.click());
    expect(onOpenCall).toHaveBeenCalledTimes(1);

    // Split Coordinator header also renders Talk inline; omitted when onOpenCall is undefined.
    mockedSplitPage = {
      mode: "split",
      contentWidth: 900,
      leadingWidth: 440,
      gap: 20,
      trailingWidth: 440,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    };
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={() => <div data-testid="thread-pane" />}
          onOpenCall={onOpenCall}
        />,
      );
    });
    const splitTalkBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="project-hub-talk-button"]',
    );
    expect(splitTalkBtn).not.toBeNull();
    act(() => splitTalkBtn!.click());
    expect(onOpenCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={() => <div data-testid="thread-pane" />}
        />,
      );
    });
    expect(container.querySelector('[data-testid="project-hub-talk-button"]')).toBeNull();
  } finally {
    mockedSplitPage = {
      mode: "single",
      contentWidth: 402,
      leadingWidth: null,
      gap: 0,
      trailingWidth: null,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    };
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
