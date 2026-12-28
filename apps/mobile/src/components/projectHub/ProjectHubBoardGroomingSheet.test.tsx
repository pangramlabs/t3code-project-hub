import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectBoardGroomingReport,
  ProjectHubBoardGroomApplyResult,
} from "@t3tools/contracts/projectHub";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-groom");
const PROJECT_ID = ProjectId.make("proj-mobile-groom");
const NOW = "2026-12-01T12:00:00.000Z";
const LATER = "2026-12-01T12:05:00.000Z";

const mockState = vi.hoisted(() => ({
  apply: vi.fn<
    (payload: unknown) => Promise<{
      readonly _tag: "Success";
      readonly value: ProjectHubBoardGroomApplyResult;
    }>
  >(),
  alert: vi.fn(),
}));

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div data-rn="view">{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  const Modal = ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? <div data-rn="modal">{children}</div> : null;
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
  }) => (
    <button
      type="button"
      role={accessibilityRole}
      aria-checked={accessibilityState?.checked}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Modal, Platform: { OS: "ios" }, Pressable, ScrollView, Text: View, View };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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
vi.mock("../ui/Dialog", () => ({
  alert: (...args: unknown[]) => mockState.alert(...args),
}));
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubBoardGroomApply: { __mockKind: "apply" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "apply") {
      return await mockState.apply(payload);
    }
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { ProjectHubBoardGroomingSheet } from "./ProjectHubBoardGroomingSheet";

const REPORT: ProjectBoardGroomingReport = {
  projectId: PROJECT_ID,
  detectedAt: NOW,
  suggestionCount: 3,
  suggestions: [
    {
      id: "close_stale_parent:task-52",
      category: "close_stale_parent",
      taskId: "task-52",
      taskSeq: 52,
      taskTitle: "Epic: Board hygiene",
      currentStatus: "ready",
      targetStatus: "completed",
      completedChildSeqs: [53, 54],
      expectedCompletedTaskIds: ["task-53", "task-54"],
      expectedUpdatedAt: NOW,
      reason: "raw server reason should not be displayed",
    },
    {
      id: "merge_duplicate_label:Bug=>bug",
      category: "merge_duplicate_label",
      fromLabel: "Bug",
      toLabel: "bug",
      matchKind: "exact",
      tasks: [
        { taskId: "task-1", seq: 1, title: "Fix crash", expectedUpdatedAt: NOW },
        { taskId: "task-2", seq: 2, title: "Fix scroll", expectedUpdatedAt: NOW },
      ],
      canonicalUsageCount: 4,
      reason: "raw server exact reason",
    },
    {
      id: "merge_duplicate_label:dreamign=>dreaming",
      category: "merge_duplicate_label",
      fromLabel: "dreamign",
      toLabel: "dreaming",
      matchKind: "fuzzy",
      tasks: [{ taskId: "task-3", seq: 3, title: "Dream typo", expectedUpdatedAt: NOW }],
      canonicalUsageCount: 5,
      reason: "raw server fuzzy reason",
    },
  ],
};

function renderSheet(props: {
  readonly visible: boolean;
  readonly report: ProjectBoardGroomingReport | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly isStale?: boolean;
  readonly onClose?: () => void;
  readonly onRetryPreview?: () => void;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const renderWithProps = (nextProps: typeof props) => {
    act(() => {
      root.render(
        <ProjectHubBoardGroomingSheet
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          visible={nextProps.visible}
          onClose={nextProps.onClose ?? vi.fn()}
          report={nextProps.report}
          loading={nextProps.loading ?? false}
          error={nextProps.error ?? null}
          isStale={nextProps.isStale ?? false}
          onRetryPreview={nextProps.onRetryPreview ?? vi.fn()}
        />,
      );
    });
  };
  renderWithProps(props);
  return {
    container,
    rerender: renderWithProps,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

it("previews grouped Board grooming suggestions with fuzzy matches unchecked by default, preserves selection on stale refresh, and applies only checked actions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockState.apply.mockReset();
  mockState.alert.mockReset();
  mockState.apply.mockResolvedValue({
    _tag: "Success",
    value: {
      appliedCount: 1,
      skippedCount: 0,
      appliedSuggestionIds: ["close_stale_parent:task-52"],
      skipped: [],
      updatedTaskIds: ["task-52"],
    },
  });

  const onClose = vi.fn();
  const onRetryPreview = vi.fn();
  const view = renderSheet({ visible: true, report: REPORT, onClose, onRetryPreview });
  try {
    expect(view.container.textContent).toContain("Groom Board");
    expect(view.container.textContent).toContain("Stale parent tasks");
    expect(view.container.textContent).toContain("Duplicate or typo labels");
    expect(view.container.textContent).toContain("#52 Epic: Board hygiene");
    // Localized statuses & client-formatted diff summaries (NOT raw server reason).
    expect(view.container.textContent).toContain("Ready → Completed");
    expect(view.container.textContent).toContain("All 2 child tasks (#53, #54) are completed.");
    expect(view.container.textContent).toContain("Fuzzy match");
    expect(view.container.textContent).not.toContain("raw server reason");
    // Exact + close parent selected by default (2 of 3); fuzzy merge unchecked by default.
    expect(view.container.textContent).toContain("Apply selected (2)");

    const findButton = (text: string) =>
      Array.from(view.container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes(text),
      );

    const parentCheckbox = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select #52: Close stale parent"]',
    );
    const mergeCheckbox = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select: Merge label Bug to bug"]',
    );
    const fuzzyCheckbox = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select: Merge label dreamign to dreaming"]',
    );
    expect(parentCheckbox?.getAttribute("aria-checked")).toBe("true");
    expect(mergeCheckbox?.getAttribute("aria-checked")).toBe("true");
    expect(fuzzyCheckbox?.getAttribute("aria-checked")).toBe("false");

    // Uncheck the exact label merge item.
    await act(async () => {
      mergeCheckbox?.click();
    });
    expect(view.container.textContent).toContain("Apply selected (1)");

    // Mark preview stale -> banner + Refresh preview button appear; refreshing preserves the user's unchecked choice.
    view.rerender({ visible: true, report: REPORT, isStale: true, onClose, onRetryPreview });
    expect(view.container.textContent).toContain(
      "The Board changed since this preview was generated.",
    );
    await act(async () => {
      findButton("Refresh preview")?.click();
    });
    expect(onRetryPreview).toHaveBeenCalledTimes(1);

    const refreshedReport: ProjectBoardGroomingReport = {
      ...REPORT,
      detectedAt: LATER,
    };
    view.rerender({
      visible: true,
      report: refreshedReport,
      isStale: false,
      onClose,
      onRetryPreview,
    });
    expect(view.container.textContent).toContain("Apply selected (1)");
    expect(
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Select: Merge label Bug to bug"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // Select none disables Apply button.
    await act(async () => {
      findButton("Select none")?.click();
    });
    expect(findButton("Apply selected (0)")?.disabled).toBe(true);

    // Select all re-enables all 3, then uncheck both merges and apply only close_stale_parent.
    await act(async () => {
      findButton("Select all")?.click();
    });
    expect(view.container.textContent).toContain("Apply selected (3)");
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Select: Merge label Bug to bug"]')
        ?.click();
      view.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Select: Merge label dreamign to dreaming"]',
        )
        ?.click();
    });
    await act(async () => {
      findButton("Apply selected (1)")?.click();
    });

    expect(mockState.apply).toHaveBeenCalledTimes(1);
    expect(mockState.apply).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        actions: [
          {
            suggestionId: "close_stale_parent:task-52",
            category: "close_stale_parent",
            taskId: "task-52",
            expectedStatus: "ready",
            expectedUpdatedAt: NOW,
            expectedCompletedTaskIds: ["task-53", "task-54"],
          },
        ],
      },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});
