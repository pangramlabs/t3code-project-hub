import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectBoardPost,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import * as Atom from "effect/reactivity/Atom";
import { act, useImperativeHandle, useState, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-board-batch3");
const PROJECT_ID = ProjectId.make("proj-board-batch3");
const WORKER_THREAD_ID = ThreadId.make("thread-worker-222");

const completeTaskSpy = vi.fn();
const failTaskSpy = vi.fn();
const releaseLeaseSpy = vi.fn();
const updateTaskSpy = vi.fn();
const grantReviewRoundSpy = vi.fn();
const createPostSpy = vi.fn();
const scrollToIndexSpy = vi.fn();
const runAtomCommandMock = vi.fn(async () => ({
  _tag: "Success" as const,
  value: {
    posts: [] as ReadonlyArray<ProjectBoardPost>,
    nextCursor: null as string | null,
    hasMore: false,
    totalCount: 0,
  },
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
    accessibilityRole,
    accessibilityState,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; selected?: boolean };
    className?: string;
  }) => (
    <button
      type="button"
      role={accessibilityRole}
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-checked={accessibilityState?.checked}
      aria-selected={accessibilityState?.selected}
      data-class={className}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, View };
});

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@legendapp/list/react-native", () => ({
  LegendList: <T,>({
    ref,
    testID,
    data,
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListEmptyComponent,
    ListFooterComponent,
  }: {
    ref?: Ref<{ scrollToIndex: (params: unknown) => void }>;
    testID?: string;
    data: ReadonlyArray<T>;
    renderItem: (info: { item: T; index: number }) => ReactNode;
    keyExtractor: (item: T, index: number) => string;
    ListHeaderComponent?: ReactNode;
    ListEmptyComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => {
    useImperativeHandle(
      ref,
      () => ({
        scrollToIndex: (params: unknown) => {
          scrollToIndexSpy({ testID: testID ?? "board-list", params });
        },
      }),
      [testID],
    );
    return (
      <div data-testid={testID ?? "board-list"} data-legend-list="true">
        {ListHeaderComponent}
        {data.length === 0
          ? ListEmptyComponent
          : data.map((item, index) => (
              <div key={keyExtractor(item, index)}>{renderItem({ item, index })}</div>
            ))}
        {ListFooterComponent}
      </div>
    );
  },
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (...args: ReadonlyArray<unknown>) =>
    (runAtomCommandMock as (...inner: ReadonlyArray<unknown>) => unknown)(...args),
}));

vi.mock("../../state/entities", () => ({
  useThreadShells: () => [],
  useThreadTitlesForProjectRefs: () => new Map([[WORKER_THREAD_ID, "Design Worker"]]),
}));

vi.mock("../../state/presentation", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  return {
    environmentIdentitiesAtom: EffectAtom.make([]),
  };
});

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));

vi.mock("../../state/server", () => {
  const allow = Atom.make(true);
  return {
    serverEnvironment: {
      projectHubBoardCompleteTask: { __mockKind: "complete", permissionAtom: () => allow },
      projectHubBoardFailTask: { __mockKind: "fail", permissionAtom: () => allow },
      projectHubBoardReleaseLease: { __mockKind: "release", permissionAtom: () => allow },
      projectHubBoardUpdateTask: { __mockKind: "update", permissionAtom: () => allow },
      projectHubGrantReviewRound: { __mockKind: "grantRound", permissionAtom: () => allow },
      projectHubBoardPost: { __mockKind: "post", permissionAtom: () => allow },
      projectHubBoardGroomApply: { __mockKind: "groomApply", permissionAtom: () => allow },
      projectHubBoardGroomPreview: { __mockKind: "groomPreview", permissionAtom: () => allow },
      projectHubBoardListPosts: { __mockKind: "listPosts", permissionAtom: () => allow },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "complete") completeTaskSpy(payload);
    if (cmd?.__mockKind === "fail") failTaskSpy(payload);
    if (cmd?.__mockKind === "release") releaseLeaseSpy(payload);
    if (cmd?.__mockKind === "update") updateTaskSpy(payload);
    if (cmd?.__mockKind === "grantRound") grantReviewRoundSpy(payload);
    if (cmd?.__mockKind === "post") createPostSpy(payload);
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

vi.mock("../StatusPill", () => ({
  StatusPill: ({ label }: { label: string }) => <span data-testid="status-pill">{label}</span>,
}));
vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../ui/AppSymbol", () => ({
  SymbolView: ({ name, tintColorClassName }: { name: string; tintColorClassName?: string }) => (
    <span data-symbol={name} data-tint={tintColorClassName} />
  ),
}));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span data-class={className}>{children}</span>
  ),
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
    accessibilityLabel,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
    accessibilityLabel?: string;
  }) =>
    onPress ? (
      <button
        type="button"
        disabled={disabled}
        aria-pressed={selected}
        aria-label={accessibilityLabel ?? label}
        onClick={onPress}
      >
        {label}
      </button>
    ) : (
      <span aria-label={accessibilityLabel ?? label}>{label}</span>
    ),
}));
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
  }: {
    children?: ReactNode;
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction?: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div data-testid="menu">
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          data-menu-action={action.id}
          onClick={() => onPressAction?.({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../ui/SearchField", () => ({
  SearchField: ({
    accessibilityLabel,
    placeholder,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    placeholder?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      data-testid="search-field"
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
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
vi.mock("./ProjectHubBoardGroomingSheet", () => ({
  ProjectHubBoardGroomingSheet: () => null,
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => (
    <div data-testid="hub-markdown">{markdown}</div>
  ),
}));

import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import {
  createInitialProjectHubBoardState,
  type ProjectHubDeepLinkParams,
} from "./projectHubLayout";

const FIXED_NOW = "2026-12-09T10:00:00.000Z";
const EXPIRED_LEASE_ISO = "2020-01-01T00:00:00.000Z";

function makeTask(
  overrides: Partial<ProjectBoardTask> & { readonly id: string; readonly seq: number },
): ProjectBoardTask {
  return {
    projectId: PROJECT_ID,
    channelId: "chan-general",
    title: `Task ${overrides.seq}`,
    description: "",
    status: "ready",
    priority: 2,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    targetEnvironmentId: null,
    reviewRound: 0,
    reviewBonusRounds: 0,
    createdByThreadId: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    completedAt: null,
    ...overrides,
  };
}

function makePost(
  overrides: Partial<ProjectBoardPost> & { readonly id: string; readonly body: string },
): ProjectBoardPost {
  return {
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: null,
    authorKind: "worker",
    authorLabel: "Worker",
    authorThreadId: null,
    kind: "note",
    mentions: [],
    artifactIds: [],
    createdAt: FIXED_NOW,
    ...overrides,
  };
}

function makeSnapshot(
  tasks: ReadonlyArray<ProjectBoardTask>,
  recentPosts: ReadonlyArray<ProjectBoardPost> = [],
  overrides: Partial<ProjectHubSnapshot> = {},
): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "",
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
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    },
    channels: [
      {
        id: "chan-general",
        projectId: PROJECT_ID,
        name: "general",
        description: "",
        createdAt: FIXED_NOW,
      },
      {
        id: "chan-mobile",
        projectId: PROJECT_ID,
        name: "mobile",
        description: "",
        createdAt: FIXED_NOW,
      },
    ],
    tasks: [...tasks],
    recentPosts: [...recentPosts],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
    ...overrides,
  };
}

function BoardHarness(props: {
  readonly snapshot: ProjectHubSnapshot;
  readonly deepLink?: ProjectHubDeepLinkParams | null;
  readonly onSelectThread?: (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => void;
}) {
  const [boardState, setBoardState] = useState(() =>
    createInitialProjectHubBoardState(props.deepLink),
  );
  return (
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={props.snapshot}
      boardState={boardState}
      onBoardStateChange={setBoardState}
      onSelectThread={props.onSelectThread ?? (() => {})}
      onOpenArtifact={() => {}}
    />
  );
}

it("collapses Board chrome by default, renders scannable grouped task rows without inline action chips, and keeps search, filters, and task actions 1 tap away", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  completeTaskSpy.mockReset();
  failTaskSpy.mockReset();
  releaseLeaseSpy.mockReset();
  updateTaskSpy.mockReset();
  const onSelectThread = vi.fn();

  const tasks: ReadonlyArray<ProjectBoardTask> = [
    makeTask({
      id: "task-222",
      seq: 222,
      title: "Collapse mobile Board chrome",
      description: "## Summary\nKeep the **Board** fast and clean.",
      status: "claimed",
      priority: 1,
      labels: ["mobile", "ui-cleanup"],
      claimedByThreadId: WORKER_THREAD_ID,
      leaseExpiresAt: EXPIRED_LEASE_ISO,
      reviewRound: 1,
      review: {
        deliveryId: "del-222",
        headSha: "9bf9007596abcdef",
        branch: "t229-ui-cleanup-batch3",
        deliveredAt: FIXED_NOW,
        deliveredByThreadId: WORKER_THREAD_ID,
      },
    }),
    makeTask({
      id: "task-217",
      seq: 217,
      title: "Polish porcelain icon padding",
      description: "Adjust adaptive icon inset.",
      status: "ready",
      priority: 3,
      channelId: "chan-mobile",
      labels: ["mobile"],
    }),
  ];

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <BoardHarness
          snapshot={makeSnapshot(tasks, [], {
            boardGroomingSummary: { suggestionCount: 2, detectedAt: FIXED_NOW },
          })}
          onSelectThread={onSelectThread}
        />,
      );
    });

    // Search input is collapsed by default (0px until toggled).
    expect(container.querySelector('[data-testid="search-field"]')).toBeNull();

    // Inline Search and Filter & sort controls render directly in the Board toolbar's pinned trailing
    // group (outside the horizontal ScrollView) while Groom (N) scrolls with the toolbar chips and uses
    // themed text-primary-text for dark/light contrast.
    const initialSearchTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search board tasks and posts"]',
    )!;
    const initialFilterTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter and sort tasks"]',
    )!;
    expect(initialSearchTrigger).not.toBeNull();
    expect(initialFilterTrigger).not.toBeNull();
    expect(initialSearchTrigger.closest('[data-rn="scrollview"]')).toBeNull();
    expect(initialFilterTrigger.closest('[data-rn="scrollview"]')).toBeNull();
    const pinnedControlsGroup = initialSearchTrigger.parentElement!;
    expect(pinnedControlsGroup).toBe(initialFilterTrigger.parentElement);
    expect(pinnedControlsGroup.getAttribute("data-class")).toContain("shrink-0");
    expect(
      initialSearchTrigger
        .querySelector('[data-symbol="magnifyingglass"]')
        ?.getAttribute("data-tint"),
    ).toBe("accent-foreground-muted");
    expect(
      initialFilterTrigger
        .querySelector('[data-symbol="slider.horizontal.3"]')
        ?.getAttribute("data-tint"),
    ).toBe("accent-foreground-muted");

    const groomButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Groom Board ("]',
    );
    expect(groomButton).not.toBeNull();
    expect(groomButton!.closest('[data-rn="scrollview"]')).not.toBeNull();
    expect(groomButton!.querySelector('[data-class*="text-primary-text"]')).not.toBeNull();
    expect(groomButton!.querySelector('[data-class*="text-accent"]')).toBeNull();

    // Scannable grouped list rows show title, quiet metadata (#seq · Status · P1 / Round),
    // omit low-priority P3 noise, omit markdown blocks & inline action buttons on the list.
    const list = container.querySelector('[data-testid="board-list"]')!;
    expect(list.textContent).toContain(
      `#222 · In review · P1 · Round 1/${DEFAULT_PROJECT_HUB_REVIEW_POLICY.maxRounds}`,
    );
    expect(list.textContent).toContain("Lease expired");
    expect(list.textContent).toContain("Collapse mobile Board chrome");
    expect(list.textContent).toContain("Summary");
    expect(list.textContent).toContain("#217 · Ready");
    expect(list.textContent).not.toContain("P3");
    expect(list.querySelector('[data-testid="hub-markdown"]')).toBeNull();
    expect(list.textContent).not.toContain("Mark landed");
    expect(list.textContent).not.toContain("Fail");
    expect(list.textContent).not.toContain("Cancel");

    // 1 tap opens the native Task Detail sheet with full markdown, SHA, worker link, and actions.
    const row222 = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open task #222: Collapse mobile Board chrome"]',
    )!;
    expect(row222).not.toBeNull();
    await act(async () => {
      row222.click();
    });

    const detailSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Task #222"]',
    )!;
    expect(detailSheet).not.toBeNull();
    expect(detailSheet.querySelector('[data-testid="hub-markdown"]')?.textContent).toContain(
      "Keep the **Board** fast and clean.",
    );
    expect(detailSheet.textContent).toContain("9bf9007");
    expect(detailSheet.textContent).toContain("Design Worker");
    expect(detailSheet.textContent).toContain("Mark landed");
    expect(detailSheet.textContent).toContain("Fail");

    // Triggering Mark landed from the Task Detail sheet invokes completeTask with deliveryId.
    const markLandedBtn = Array.from(detailSheet.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Mark landed",
    )!;
    await act(async () => {
      markLandedBtn.click();
    });
    expect(completeTaskSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        taskId: "task-222",
        land: { deliveryId: "del-222" },
      },
    });

    // Tapping worker thread chip closes the Task Detail sheet and navigates to the worker thread.
    const workerBtn = Array.from(detailSheet.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Design Worker",
    )!;
    await act(async () => {
      workerBtn.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: WORKER_THREAD_ID,
    });
    expect(container.querySelector('[role="dialog"][aria-label="Task #222"]')).toBeNull();

    // 1 tap opens Search and filters tasks live; active state tints with accent-primary-text and Cancel uses text-primary-text.
    const searchTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search board tasks and posts"]',
    )!;
    await act(async () => {
      searchTrigger.click();
    });
    const activeSearchTrigger = pinnedControlsGroup.querySelector<HTMLButtonElement>(
      'button[aria-label="Close search"]',
    )!;
    expect(activeSearchTrigger.getAttribute("aria-selected")).toBe("true");
    expect(
      activeSearchTrigger
        .querySelector('[data-symbol="magnifyingglass"]')
        ?.getAttribute("data-tint"),
    ).toBe("accent-primary-text");
    const cancelSearchBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Cancel",
    )!;
    expect(cancelSearchBtn).not.toBeNull();
    expect(cancelSearchBtn.querySelector('[data-class*="text-primary-text"]')).not.toBeNull();
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="search-field"]')!;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchInput,
        "porcelain",
      );
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="board-list"]')?.textContent).toContain("#217");
    expect(container.querySelector('[data-testid="board-list"]')?.textContent).not.toContain(
      "#222",
    );

    // Collapsing search while query is active keeps a 1-tap clear chip visible and keeps Search tinted active.
    await act(async () => {
      cancelSearchBtn.click();
    });
    expect(container.querySelector('[data-testid="search-field"]')).toBeNull();
    const reopenedSearchTrigger = pinnedControlsGroup.querySelector<HTMLButtonElement>(
      'button[aria-label="Search board tasks and posts"]',
    )!;
    expect(reopenedSearchTrigger.getAttribute("aria-selected")).toBe("true");
    expect(
      reopenedSearchTrigger
        .querySelector('[data-symbol="magnifyingglass"]')
        ?.getAttribute("data-tint"),
    ).toBe("accent-primary-text");
    const clearQueryChip = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear board search"]',
    )!;
    expect(clearQueryChip).not.toBeNull();
    await act(async () => {
      clearQueryChip.click();
    });

    // 1 tap opens the Filter & sort sheet with Status, Sort, Channel, and Labels.
    const filterTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter and sort tasks"]',
    )!;
    await act(async () => {
      filterTrigger.click();
    });
    const filterSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Filter & sort"]',
    )!;
    expect(filterSheet).not.toBeNull();
    expect(filterSheet.textContent).toContain("Status");
    expect(filterSheet.textContent).toContain("Sort by");
    expect(filterSheet.textContent).toContain("Newest");
    expect(filterSheet.textContent).toContain("Oldest");

    const readyFilterChip = Array.from(filterSheet.querySelectorAll("button")).find((btn) =>
      btn.textContent?.startsWith("Ready ("),
    )!;
    await act(async () => {
      readyFilterChip.click();
    });
    const doneBtn = Array.from(filterSheet.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Done",
    )!;
    await act(async () => {
      doneBtn.click();
    });

    expect(container.querySelector('[data-testid="board-list"]')?.textContent).toContain("#217");
    expect(container.querySelector('[data-testid="board-list"]')?.textContent).not.toContain(
      "#222",
    );
    // Active filter switches the inline Filter button to its filled icon with accent-primary-text tint.
    const activeFilterTrigger = pinnedControlsGroup.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter and sort tasks"]',
    )!;
    expect(activeFilterTrigger.getAttribute("aria-selected")).toBe("true");
    expect(
      activeFilterTrigger
        .querySelector('[data-symbol="line.3.horizontal.decrease.circle.fill"]')
        ?.getAttribute("data-tint"),
    ).toBe("accent-primary-text");
    // Active status filter stays visible inline on the single Board bar and clears in 1 tap.
    const clearStatusChip = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear status filter"]',
    )!;
    expect(clearStatusChip).not.toBeNull();
    await act(async () => {
      clearStatusChip.click();
    });
    expect(container.querySelector('[data-testid="board-list"]')?.textContent).toContain("#222");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders Task Detail Sheet replies in a virtualized LegendList and scrolls directly to a deep-linked highlighted post", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  scrollToIndexSpy.mockReset();

  const task = makeTask({
    id: "task-222",
    seq: 222,
    title: "Virtualize task replies",
    description: "Keep long task threads fast.",
  });
  const replies: ReadonlyArray<ProjectBoardPost> = [
    makePost({
      id: "post-latest",
      taskId: task.id,
      body: "Latest reply",
      createdAt: "2026-12-09T10:03:00.000Z",
    }),
    makePost({
      id: "post-middle",
      taskId: task.id,
      body: "Middle reply",
      createdAt: "2026-12-09T10:02:00.000Z",
    }),
    makePost({
      id: "post-target",
      taskId: task.id,
      body: "Highlighted notification reply",
      createdAt: "2026-12-09T10:01:00.000Z",
    }),
  ];
  runAtomCommandMock.mockImplementation(async () => ({
    _tag: "Success" as const,
    value: {
      posts: replies,
      nextCursor: null,
      hasMore: false,
      totalCount: replies.length,
    },
  }));

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <BoardHarness
          snapshot={makeSnapshot([task], replies)}
          deepLink={{ taskId: task.id, postId: "post-target" }}
        />,
      );
    });

    const detailSheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Task #222"]',
    )!;
    expect(detailSheet).not.toBeNull();

    // Task Detail Sheet renders replies inside a virtualized LegendList rather than a plain ScrollView.
    const detailList = detailSheet.querySelector<HTMLElement>(
      '[data-testid="task-detail-list"][data-legend-list="true"]',
    );
    expect(detailList).not.toBeNull();
    expect(detailList?.textContent).toContain("Highlighted notification reply");

    // Highlight scroll targets the Task Detail LegendList at the highlighted reply's index (2).
    expect(scrollToIndexSpy).toHaveBeenCalledExactlyOnceWith({
      testID: "task-detail-list",
      params: {
        index: 2,
        animated: true,
        viewPosition: 0.25,
      },
    });
  } finally {
    runAtomCommandMock.mockImplementation(async () => ({
      _tag: "Success" as const,
      value: { posts: [], nextCursor: null, hasMore: false, totalCount: 0 },
    }));
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("never references undefined text-accent or accent-accent tokens in mobile Project Hub sources", () => {
  const directories = [
    NodePath.resolve(import.meta.dirname, "."),
    NodePath.resolve(import.meta.dirname, "../../features/project-hub"),
  ];
  const violations: string[] = [];
  for (const dir of directories) {
    for (const entry of NodeFS.readdirSync(dir)) {
      if ((!entry.endsWith(".ts") && !entry.endsWith(".tsx")) || entry.includes(".test.")) continue;
      const filePath = NodePath.join(dir, entry);
      const source = NodeFS.readFileSync(filePath, "utf8");
      if (/\b(?:text-accent|accent-accent)\b/.test(source)) {
        violations.push(entry);
      }
    }
  }
  expect(violations).toEqual([]);
});
