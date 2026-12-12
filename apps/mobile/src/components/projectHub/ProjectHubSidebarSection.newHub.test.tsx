import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, type ProjectHubSummary } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-new-hub");

const mocks = vi.hoisted(() => ({
  canEnable: true,
  connected: true,
  summaries: new Map<string, ProjectHubSummary>(),
}));

vi.mock("react-native", () => ({
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-class={className}>{children}</div>
  ),
  Pressable: ({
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
  ),
}));

vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span data-class={className}>{children}</span>
  ),
}));

vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        ENV_ID,
        {
          environment: { capabilities: { projectHub: true } },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      {
        environmentId: ENV_ID,
        label: "Devbox",
        connection: { phase: mocks.connected ? "connected" : "disconnected" },
      },
    ],
  }),
}));

vi.mock("./projectHubAtoms", () => ({
  projectHubEnablePermittedEnvironmentsAtom: (key: string) => {
    const ids = JSON.parse(key) as EnvironmentId[];
    return Atom.make(mocks.canEnable ? new Set(ids) : new Set());
  },
}));

vi.mock("./NewProjectHubSheet", () => ({
  NewProjectHubSheet: ({
    onClose,
    onOpenProjectHub,
  }: {
    onClose: () => void;
    onOpenProjectHub: (environmentId: EnvironmentId, projectId: ProjectId) => void;
  }) => (
    <div data-testid="mock-new-project-hub-sheet">
      <button type="button" onClick={() => onOpenProjectHub(ENV_ID, ProjectId.make("created-hub"))}>
        Finish Hub
      </button>
      <button type="button" onClick={onClose}>
        Close Sheet
      </button>
    </div>
  ),
}));

import { NewHubAction } from "./ProjectHubSidebarSection";

function makeProject(id: string, title: string): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId: ENV_ID,
    title,
    workspaceRoot: `/home/ben/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("ProjectHubSidebarSection inline + New Project Hub trigger", () => {
  it("renders the + button when 0 Hubs are enabled, opens NewProjectHubSheet, and never uses text-accent", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.canEnable = true;
    mocks.connected = true;
    mocks.summaries = new Map();

    const registry = AtomRegistry.make();
    const onOpenProjectHub = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewHubAction
              summaries={mocks.summaries}
              projects={[makeProject("alpha", "Alpha")]}
              onOpenProjectHub={onOpenProjectHub}
            />
          </RegistryContext.Provider>,
        );
      });

      // Valid primary-text token used instead of nonexistent text-accent.
      expect(container.querySelector('[data-class*="text-accent"]')).toBeNull();
      expect(container.querySelector('[data-class*="text-primary-text"]')).not.toBeNull();

      const plusBtn = container.querySelector<HTMLButtonElement>('[aria-label="New Project Hub"]');
      expect(plusBtn).not.toBeNull();

      await act(async () => {
        plusBtn!.click();
      });
      expect(container.querySelector('[data-testid="mock-new-project-hub-sheet"]')).not.toBeNull();

      const finishBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Finish Hub",
      )!;
      await act(async () => {
        finishBtn.click();
      });

      expect(onOpenProjectHub).toHaveBeenCalledWith(ENV_ID, ProjectId.make("created-hub"));
      expect(container.querySelector('[data-testid="mock-new-project-hub-sheet"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("hides the + button and empty Hubs section when permission is denied", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.canEnable = false;
    mocks.connected = true;
    mocks.summaries = new Map();

    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewHubAction
              summaries={mocks.summaries}
              projects={[makeProject("alpha", "Alpha")]}
              onOpenProjectHub={vi.fn()}
            />
          </RegistryContext.Provider>,
        );
      });

      expect(container.querySelector('[aria-label="New Project Hub"]')).toBeNull();
      expect(container.querySelector('[aria-label="Hubs"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
