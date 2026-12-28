import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectHubSnapshot,
  type ProjectProvisionalHabit,
} from "@t3tools/contracts/projectHub";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-memory");
const PROJECT_ID = ProjectId.make("proj-mobile-memory");
const NOW = "2026-12-01T12:00:00.000Z";

const mockState = vi.hoisted(() => ({
  canOperate: true,
  search: vi.fn(),
  promote: vi.fn(),
  keep: vi.fn(),
  dismiss: vi.fn(),
  restore: vi.fn(),
  pruneStale: vi.fn(),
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

vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
    accessibilityLabel?: string;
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
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}));
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const perm = () => Atom.make(() => mockState.canOperate);
  return {
    serverEnvironment: {
      projectHubMemoryRead: { __mockKind: "read" },
      projectHubMemorySearch: { __mockKind: "search" },
      projectHubHabitPromote: { __mockKind: "promote", permissionAtom: perm },
      projectHubHabitKeep: { __mockKind: "keep", permissionAtom: perm },
      projectHubHabitDismiss: { __mockKind: "dismiss", permissionAtom: perm },
      projectHubHabitRestore: { __mockKind: "restore", permissionAtom: perm },
      projectHubHabitPruneStale: { __mockKind: "pruneStale", permissionAtom: perm },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "search") return mockState.search(payload);
    if (cmd?.__mockKind === "promote") mockState.promote(payload);
    if (cmd?.__mockKind === "keep") mockState.keep(payload);
    if (cmd?.__mockKind === "dismiss") mockState.dismiss(payload);
    if (cmd?.__mockKind === "restore") mockState.restore(payload);
    if (cmd?.__mockKind === "pruneStale") mockState.pruneStale(payload);
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";

function makeSnapshot(
  provisionalHabits: ReadonlyArray<ProjectProvisionalHabit>,
): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Mobile Move 2 test",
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
      inboxCoalesceMs: 5000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [
      {
        projectId: PROJECT_ID,
        relPath: "INSTRUCTIONS.md",
        revision: 3,
        sha256: "sha1",
        byteSize: 200,
        summary: "Standing project rules",
        pinned: true,
        updatedByThreadId: null,
        updatedByActor: "user",
        updatedAt: NOW,
      },
      {
        projectId: PROJECT_ID,
        relPath: "facts/2026-12-01.md",
        revision: 1,
        sha256: "sha2",
        byteSize: 120,
        summary: "Dated observations",
        pinned: false,
        updatedByThreadId: null,
        updatedByActor: "dream",
        updatedAt: NOW,
      },
    ],
    provisionalHabits: [...provisionalHabits],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

function renderMobileMemoryTab(snapshot: ProjectHubSnapshot) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <ProjectHubMemoryTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={snapshot}
        onOpenThread={() => {}}
      />,
    );
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

it("labels Project Rules and Facts and shows Suggested Rules only when present with permission gating", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockState.canOperate = true;
  mockState.promote.mockReset();
  mockState.keep.mockReset();
  mockState.dismiss.mockReset();
  mockState.restore.mockReset();
  mockState.pruneStale.mockReset();

  // 1. Empty provisional habits -> banner hidden, Laws & Facts labels shown.
  const emptyView = renderMobileMemoryTab(makeSnapshot([]));
  try {
    expect(emptyView.container.textContent).toContain("Project Rules");
    expect(emptyView.container.textContent).toContain("Facts");
    expect(emptyView.container.textContent).not.toContain("Suggested Rules");
  } finally {
    emptyView.unmount();
  }

  // 2. Populated provisional habits -> compact collapsed bar + 1-tap prune + expand actions.
  const habits: ReadonlyArray<ProjectProvisionalHabit> = [
    {
      id: "mob-stale",
      projectId: PROJECT_ID,
      title: "Switch model habit",
      ruleText: "Avoid old model workaround.",
      rationale: "Superseded after upgrade.",
      source: "dream",
      sourceModelKey: "claudeAgent/claude-opus-5-5",
      status: "stale",
      staleReason: "model_changed",
      createdAt: NOW,
      updatedAt: NOW,
      lastConfirmedAt: NOW,
    },
    {
      id: "mob-dismissed",
      projectId: PROJECT_ID,
      title: "Dismissed habit",
      ruleText: "Old note.",
      rationale: "",
      source: "coordinator",
      sourceModelKey: null,
      status: "dismissed",
      staleReason: null,
      createdAt: "2026-11-28T12:00:00.000Z",
      updatedAt: NOW,
      lastConfirmedAt: NOW,
    },
  ];

  const view = renderMobileMemoryTab(makeSnapshot(habits));
  try {
    expect(view.container.textContent).toContain("Suggested Rules");
    expect(view.container.textContent).toContain("1 stale");
    expect(view.container.textContent).not.toContain("Avoid old model workaround.");

    const findButton = (text: string) =>
      Array.from(view.container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes(text),
      );

    await act(async () => {
      findButton("Prune stale (1)")?.click();
    });
    expect(mockState.pruneStale).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle Suggested Rules"]')
        ?.click();
    });
    expect(view.container.textContent).toContain("Stale · model changed");
    expect(view.container.textContent).toContain("Dream · claudeAgent/claude-opus-5-5");
    expect(view.container.textContent).toContain("Suggested ");
    expect(view.container.textContent).not.toContain("Confirmed ");
    expect(view.container.textContent).toContain("Avoid old model workaround.");

    await act(async () => {
      findButton("Approve")?.click();
    });
    expect(mockState.promote).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, habitId: "mob-stale" },
    });

    await act(async () => {
      findButton("Keep")?.click();
    });
    expect(mockState.keep).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, habitId: "mob-stale" },
    });

    await act(async () => {
      findButton("Show dismissed (1)")?.click();
    });
    expect(view.container.textContent).toContain("Dismissed habit");
    expect(view.container.textContent).toContain("Confirmed ");

    await act(async () => {
      findButton("Restore")?.click();
    });
    expect(mockState.restore).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, habitId: "mob-dismissed" },
    });
  } finally {
    view.unmount();
  }

  // 3. Permission denied hides mutation chips.
  mockState.canOperate = false;
  const readOnlyView = renderMobileMemoryTab(makeSnapshot(habits));
  try {
    expect(readOnlyView.container.textContent).not.toContain("Prune stale");
    await act(async () => {
      readOnlyView.container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle Suggested Rules"]')
        ?.click();
    });
    expect(readOnlyView.container.textContent).not.toContain("Approve");
    expect(readOnlyView.container.textContent).not.toContain("Keep");
  } finally {
    readOnlyView.unmount();
  }
});

it("renders a collapsible folder tree with clean basenames, smart defaults, and search auto-expansion on mobile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const baseSnapshot = makeSnapshot([]);
  const treeSnapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    memoryFiles: [
      ...baseSnapshot.memoryFiles,
      {
        projectId: PROJECT_ID,
        relPath: "decisions/001-v0-architecture.md",
        revision: 2,
        sha256: "sha3",
        byteSize: 180,
        summary: "Architecture baseline",
        pinned: false,
        updatedByThreadId: null,
        updatedByActor: "coordinator",
        updatedAt: NOW,
      },
      {
        projectId: PROJECT_ID,
        relPath: "episodic/2026-11-28.md",
        revision: 1,
        sha256: "sha4",
        byteSize: 95,
        summary: "Daily dream log",
        pinned: false,
        updatedByThreadId: null,
        updatedByActor: "dream",
        updatedAt: NOW,
      },
    ],
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <ProjectHubMemoryTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={treeSnapshot}
        onOpenThread={() => {}}
      />,
    );
  });

  try {
    const decisionsToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle folder decisions"]',
    );
    const episodicToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle folder episodic"]',
    );
    expect(decisionsToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(episodicToggle?.getAttribute("aria-expanded")).toBe("false");

    // Clean basename inside decisions/, while episodic/ is collapsed by default.
    const decisionButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open memory file decisions/001-v0-architecture.md"]',
    );
    expect(decisionButton).not.toBeNull();
    expect(decisionButton?.textContent).toContain("001-v0-architecture.md");
    expect(decisionButton?.textContent).not.toContain("decisions/001-v0-architecture.md");
    expect(
      container.querySelector('button[aria-label="Open memory file episodic/2026-11-28.md"]'),
    ).toBeNull();

    // Expand episodic/ and collapse decisions/, then confirm toggles persist across snapshot updates.
    act(() => {
      episodicToggle?.click();
      decisionsToggle?.click();
    });
    expect(episodicToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(decisionsToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(
      container.querySelector('button[aria-label="Open memory file episodic/2026-11-28.md"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        'button[aria-label="Open memory file decisions/001-v0-architecture.md"]',
      ),
    ).toBeNull();

    act(() => {
      root.render(
        <ProjectHubMemoryTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={{ ...treeSnapshot, revision: 2 }}
          onOpenThread={() => {}}
        />,
      );
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder episodic"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder decisions"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    // Search query auto-expands collapsed decisions/ to show matches, then clearing restores overrides.
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search project memory"]',
    )!;
    const setInputValue = (value: string) => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      valueSetter?.call(searchInput, value);
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    };

    act(() => {
      setInputValue("v0-architecture");
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder decisions"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      container.querySelector(
        'button[aria-label="Open memory file decisions/001-v0-architecture.md"]',
      ),
    ).not.toBeNull();

    // Clearing the search query restores prior manual overrides (decisions/ was collapsed).
    act(() => {
      setInputValue("");
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder decisions"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    // Re-filter, collapse decisions/ during the active filter, submit search, open the hit, and tap
    // "All files": selecting the hit re-expands its ancestor folder in the active filter state too.
    act(() => {
      setInputValue("v0-architecture");
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder decisions"]')
        ?.click();
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder decisions"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    mockState.search.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        hits: [
          {
            relPath: "decisions/001-v0-architecture.md",
            snippet: "Core architecture match",
            revision: 2,
          },
        ],
      },
    });
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "Search")
        ?.click();
    });
    const hitButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open memory file decisions/001-v0-architecture.md"]',
    );
    expect(hitButton).not.toBeNull();
    await act(async () => {
      hitButton?.click();
    });
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "All files")
        ?.click();
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Toggle folder decisions"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
  } finally {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
});
