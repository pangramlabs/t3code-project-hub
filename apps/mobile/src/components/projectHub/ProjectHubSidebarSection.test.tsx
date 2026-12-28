import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { mSource } from "gt-react-native";
import { legacyHubMessages } from "../../i18n/legacyHubMessages";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-sidebar");
const ALPHA_ID = ProjectId.make("proj-alpha");
const BETA_ID = ProjectId.make("proj-beta");
const GAMMA_ID = ProjectId.make("proj-gamma");
const DELTA_ID = ProjectId.make("proj-delta");
const EPSILON_ID = ProjectId.make("proj-epsilon");
vi.mock("react-native", () => {
  const View = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="view" data-class={className}>
      {children}
    </div>
  );
  const Pressable = ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; selected?: boolean };
    className?: string;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
      data-class={className}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Pressable, View, StyleSheet: { hairlineWidth: 1 } };
});

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string; text?: string } | null;
  }) => (
    <span data-testid="hub-sidebar-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji"
        ? projectIcon.emoji
        : projectIcon?.kind === "monogram"
          ? projectIcon.text
          : projectTitle.slice(0, 2)}
    </span>
  ),
}));

vi.mock("../ui/Button", () => ({}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span data-class={className}>{children}</span>
  ),
}));

vi.mock("../../state/entities", () => ({}));
vi.mock("../../state/environments", () => ({}));
vi.mock("./projectHubAtoms", () => ({}));
vi.mock("./NewProjectHubSheet", () => ({}));

function makeSummary(
  projectId: ProjectId,
  overrides: Partial<ProjectHubSummary> = {},
): ProjectHubSummary {
  return {
    projectId,
    enabled: true,
    goal: "",
    coordinatorThreadId: null,
    unreadOutboxCount: 0,
    urgentUnreadCount: 0,
    unreadUrgentOutbox: [],
    readyTaskCount: 0,
    claimedTaskCount: 0,
    blockedTaskCount: 0,
    pendingInboxCount: 0,
    ...overrides,
  };
}

import { ProjectHubSidebarSection } from "./ProjectHubSidebarSection";

function makeProject(
  id: ProjectId,
  title: string,
  projectIcon?: EnvironmentProject["projectIcon"],
): EnvironmentProject {
  return {
    id,
    environmentId: ENV_ID,
    title,
    workspaceRoot: `/home/ben/${title.toLowerCase()}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon: projectIcon ?? null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

it("shows every Hub with its goal, actionable count and active selection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const projects = [
    makeProject(EPSILON_ID, "Epsilon"),
    makeProject(BETA_ID, "Beta", { kind: "monogram", text: "BT", color: "emerald" }),
    makeProject(ALPHA_ID, "Alpha", { kind: "emoji", emoji: "🚀" }),
    makeProject(DELTA_ID, "Delta"),
    makeProject(GAMMA_ID, "Gamma"),
  ];
  const entries = projects.map((project) => ({
    project,
    projectRef: { environmentId: ENV_ID, projectId: project.id },
    key: ENV_ID + ":" + project.id,
    label: project.title,
    supportsHome: true,
    summary: makeSummary(
      project.id,
      project.id === ALPHA_ID
        ? { goal: "Ship Home", urgentUnreadCount: 1 }
        : project.id === GAMMA_ID
          ? { attentionUnreadCount: 3 }
          : { unreadOutboxCount: 2 },
    ),
  }));
  const onOpenProjectHub = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubSidebarSection
          entries={entries}
          activeHubKey={ENV_ID + ":" + BETA_ID}
          onOpenProjectHub={onOpenProjectHub}
        />,
      );
    });
    const favicons = Array.from(container.querySelectorAll('[data-testid="hub-sidebar-favicon"]'));
    expect(favicons.map((n) => n.getAttribute("data-title"))).toEqual([
      "Epsilon",
      "Beta",
      "Alpha",
      "Delta",
      "Gamma",
    ]);
    expect(container.textContent).toContain("Ship Home");
    for (const retired of legacyHubMessages(0, 0, 0, 5, "Alpha")) {
      expect(container.textContent).not.toContain(mSource(retired));
    }
    const alphaRow = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open Project Hub for Alpha"]',
    )!;
    const betaRow = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open Project Hub for Beta"]',
    )!;
    expect(betaRow.getAttribute("aria-selected")).toBe("true");
    expect(alphaRow.getAttribute("aria-selected")).toBe("false");

    expect(
      alphaRow.querySelector(
        '[data-class*="rounded-full"][data-class*="bg-danger"] [data-class*="text-danger-foreground"]',
      )?.textContent,
    ).toBe("1");
    const gammaRow = container.querySelector('[aria-label="Open Project Hub for Gamma"]')!;
    expect(
      gammaRow.querySelector(
        '[data-class*="rounded-full"][data-class*="bg-warning"] [data-class*="text-warning-foreground"]',
      )?.textContent,
    ).toBe("3");
    expect(betaRow.textContent).not.toContain("2");

    // Tapping a Hub row calls onOpenProjectHub.
    await act(async () => {
      alphaRow.click();
    });
    expect(onOpenProjectHub).toHaveBeenCalledWith(ENV_ID, ALPHA_ID);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
