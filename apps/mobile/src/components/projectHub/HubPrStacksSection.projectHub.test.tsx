import { RegistryContext } from "@effect/atom-react";
import {
  createProjectHubPrStacks,
  type ProjectHubPrStacksBindings,
} from "@t3tools/client-runtime/project-hub-pr-stacks";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type ProjectHubPrStack,
  type ProjectHubPrStacksResponse,
} from "@t3tools/contracts";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { SplitPageLayout } from "../../features/layout/useSplitPage";
import { HubPrStacksSection } from "./HubPrStacksSection";
import type { HubEntry } from "./projectHubAtoms";

const env = EnvironmentId.make("devbox");
const projectId = ProjectId.make("hub-1");
const asOf = "2026-12-14T00:00:00.000Z";

const mocks = vi.hoisted(() => ({
  supportsPrStacks: true,
  appStateListeners: new Set<(state: string) => void>(),
  currentAppState: "active" as string,
  openURL: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
  onOpenHub: vi.fn(),
  store: null as ReturnType<typeof createProjectHubPrStacks> | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
  Linking: { openURL: (url: string) => mocks.openURL(url) },
  AppState: {
    get currentState() {
      return mocks.currentAppState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
  View: ({
    children,
    style,
    testID,
    accessibilityElementsHidden,
    accessibilityLabel,
    accessibilityRole,
    className,
  }: {
    children?: ReactNode;
    style?: React.CSSProperties;
    testID?: string;
    accessibilityElementsHidden?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    className?: string;
  }) => (
    <div
      style={style}
      data-testid={testID}
      data-class={className}
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-hidden={accessibilityElementsHidden || undefined}
    >
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    disabled,
    testID,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { selected?: boolean; disabled?: boolean };
    disabled?: boolean;
    testID?: string;
    className?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      data-class={className}
      data-role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-pressed={accessibilityState?.selected}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

vi.mock("../ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
    className,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
    className?: string;
  }) =>
    accessibilityRole === "header" ? (
      <h3 data-class={className}>{children}</h3>
    ) : (
      <span data-class={className}>{children}</span>
    ),
}));

vi.mock("../ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));

vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    accessibilityLabel,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    selected?: boolean;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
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
    <div data-testid="native-sheet">
      <div data-testid="native-sheet-title">{title}</div>
      <button type="button" aria-label="Close sheet" onClick={onClose}>
        Close
      </button>
      {children}
    </div>
  ),
}));

vi.mock("./HubHomeQuestion", () => ({
  HomeAction: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("../ui/SheetScrollView", () => ({
  SheetScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        env,
        {
          environment: {
            capabilities: {
              projectHub: true,
              projectHubHomeV1: true,
              ...(mocks.supportsPrStacks ? { projectHubPrStacksV1: true } : {}),
            },
          },
        },
      ],
    ]),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubPrStacks: Atom.make(() => mocks.store!),
  },
}));

function makeStack(
  rootNumber: number,
  size: number,
  overrides: Partial<ProjectHubPrStack> = {},
): ProjectHubPrStack {
  const prs = Array.from({ length: size }, (_, idx) => {
    const offset = size - 1 - idx;
    const number = rootNumber + offset;
    return {
      provider: SourceControlProviderKind.make("github"),
      host: "github.com",
      repository: "pangramlabs/t3code-project-hub",
      number,
      title:
        offset === size - 1 ? `feat(voice): tip PR #${number}` : `chore(voice): layer #${number}`,
      url: `https://github.com/pangramlabs/t3code-project-hub/pull/${number}`,
      graphiteUrl: `https://app.graphite.dev/github/pr/pangramlabs/t3code-project-hub/${number}`,
      authorLogin: "bglick13",
      headBranch: `feat/voice-${number}`,
      baseBranch: offset === 0 ? "main" : `feat/voice-${number - 1}`,
      isDraft: false,
      mergeability: "mergeable" as const,
      rebaseRequired: false,
      reviewDecision: (offset === size - 1 ? "review-required" : "approved") as
        | "review-required"
        | "approved",
      checksState: "passing" as const,
      viewerReviewRequested: false,
      labels: [],
      updatedAt: asOf,
      depth: offset,
      parentNumber: offset === 0 ? null : number - 1,
      isForkBranch: false,
      primaryProjectId: projectId,
      hubProjectIds: [projectId],
    };
  });
  return {
    stackKey: `github.com/pangramlabs/t3code-project-hub#root:${rootNumber}`,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "pangramlabs/t3code-project-hub",
    repoShort: "t3code-project-hub",
    trunkBranch: "main",
    primaryProjectId: projectId,
    primaryProjectTitle: "Project Hub",
    hubProjectIds: [projectId],
    size,
    isBranching: false,
    containsMine: true,
    ciStatus: "passing",
    ciFailingCount: 0,
    ciPassingCount: size,
    reviewState: "review_required",
    needsRestack: false,
    updatedAt: asOf,
    prs,
    ...overrides,
  };
}

const fivePrStack = makeStack(410, 5);
const twoPrStack = makeStack(310, 2, {
  ciStatus: "failing",
  ciFailingCount: 1,
  reviewState: "changes_requested",
});
const threePrStack = makeStack(210, 3, {
  ciStatus: "pending",
  needsRestack: true,
});
const standalonePr = makeStack(500, 1, {
  reviewState: "approved",
  prs: [
    {
      ...makeStack(500, 1).prs[0]!,
      title: "fix(ci): standalone release fix",
      reviewDecision: "approved",
    },
  ],
});

const mineResponse: ProjectHubPrStacksResponse = {
  scope: "mine",
  asOf,
  classificationState: "ready",
  classifierKind: "model",
  classifierModel: "claude-haiku-4-5",
  canRecategorize: true,
  stacks: [fivePrStack, threePrStack, twoPrStack, standalonePr],
  groups: [
    {
      id: "voice",
      label: "Voice Mode",
      summary: "Duplex audio engine",
      stackKeys: [fivePrStack.stackKey, threePrStack.stackKey, twoPrStack.stackKey],
    },
    {
      id: "infra",
      label: "Infra & CI",
      summary: null,
      stackKeys: [standalonePr.stackKey],
    },
  ],
  errors: [],
};

const allResponse: ProjectHubPrStacksResponse = {
  ...mineResponse,
  scope: "all",
  stacks: [fivePrStack],
  groups: [
    {
      id: "team",
      label: "Team Workstream",
      summary: null,
      stackKeys: [fivePrStack.stackKey],
    },
  ],
};

const sampleEntries: HubEntry[] = [
  {
    key: `${env}:${projectId}`,
    label: "Project Hub",
    supportsHome: true,
    projectRef: { environmentId: env, projectId },
    project: {
      id: projectId,
      environmentId: env,
      title: "Project Hub",
      workspaceRoot: "/home/ben/t3code",
    } as HubEntry["project"],
    summary: {
      enabled: true,
      projectId,
      goal: "",
      urgentUnreadCount: 0,
    } as HubEntry["summary"],
  },
];

async function setup(options: {
  readonly supportsPrStacks?: boolean;
  readonly canOperate?: boolean;
  readonly split?: SplitPageLayout | null;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.supportsPrStacks = options.supportsPrStacks ?? true;
  mocks.currentAppState = "active";
  mocks.appStateListeners.clear();
  mocks.openURL.mockClear();
  mocks.onOpenHub.mockClear();

  const read = vi
    .fn<ProjectHubPrStacksBindings["read"]>()
    .mockImplementation(async (_id, input) =>
      AsyncResult.success(input.scope === "all" ? allResponse : mineResponse),
    );
  const recategorize = vi.fn<ProjectHubPrStacksBindings["recategorize"]>().mockResolvedValue(
    AsyncResult.success({
      ...mineResponse,
      groups: [
        {
          id: "refreshed",
          label: "Refreshed Groups",
          summary: null,
          stackKeys: [fivePrStack.stackKey],
        },
      ],
      stacks: [fivePrStack],
    }),
  );

  const store = createProjectHubPrStacks({
    watchAccess: (_id, update) => {
      update({
        kind: "granted",
        epoch: "devbox",
        online: true,
        operate: options.canOperate ?? true,
      });
      return () => {};
    },
    read,
    recategorize,
  });
  mocks.store = store;

  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <RegistryContext value={registry}>
        <HubPrStacksSection
          entries={sampleEntries}
          environmentNames={new Map([[env, "Devbox"]])}
          split={options.split ?? null}
          onOpenHub={mocks.onOpenHub}
        />
      </RegistryContext>,
    );
  });

  return {
    container,
    read,
    recategorize,
    click: async (selector: string) => {
      const el = container.querySelector<HTMLButtonElement>(selector);
      expect(el).not.toBeNull();
      await act(async () => el!.click());
    },
    clickByText: async (text: string) => {
      const el = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === text,
      );
      expect(el).not.toBeNull();
      await act(async () => el!.click());
    },
    emitAppState: async (next: string) => {
      mocks.currentAppState = next;
      await act(async () => {
        for (const listener of mocks.appStateListeners) listener(next);
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      store.dispose();
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

it("omits PR Stacks cleanly when no connected host supports projectHubPrStacksV1", async () => {
  using screen = await setup({ supportsPrStacks: false });
  expect(screen.container.querySelector('[data-testid="pr-stacks-section"]')).toBeNull();
  expect(screen.read).not.toHaveBeenCalled();
});

it("renders 0-3 capped peeking layers, omits normal-state telemetry pills, and uses OLED-safe badges", async () => {
  using screen = await setup({ supportsPrStacks: true });
  const { container } = screen;

  expect(container.textContent).toContain("PR Stacks");
  expect(container.textContent).toContain("Voice Mode");
  expect(container.textContent).toContain("Infra & CI");

  const layerCount = (stackKey: string) =>
    container
      .querySelector(`[data-testid="pr-stack-card-${stackKey}"]`)
      ?.querySelectorAll('[data-testid="pr-stack-peek-layer"]').length;

  expect(layerCount(standalonePr.stackKey)).toBe(0);
  expect(layerCount(twoPrStack.stackKey)).toBe(1);
  expect(layerCount(threePrStack.stackKey)).toBe(2);
  expect(layerCount(fivePrStack.stackKey)).toBe(3);

  // Normal-state telemetry pills ("Passing", "Approved") are omitted on front deck cards.
  expect(container.textContent).not.toContain("Passing");
  expect(container.textContent).not.toContain("Approved");

  // Actionable pills render with themed OLED-safe classes (never bare text-warning/text-accent).
  expect(container.textContent).toContain("1 failing");
  expect(container.textContent).toContain("Changes requested");
  expect(container.textContent).toContain("Running");
  expect(container.textContent).toContain("Needs restack");
  const classTokens = Array.from(container.querySelectorAll("[data-class]")).flatMap((node) =>
    (node.getAttribute("data-class") ?? "").split(/\s+/).filter(Boolean),
  );
  expect(classTokens).not.toContain("text-warning");
  expect(classTokens).not.toContain("text-accent");
  expect(classTokens).toContain("text-warning-foreground");
  expect(classTokens).toContain("text-danger-foreground");
});

it("supports Mine/All scope toggle, Stacks only filter, and permission-gated Recategorize", async () => {
  using screen = await setup({ supportsPrStacks: true, canOperate: true });
  const { container } = screen;

  // Stacks only hides 1-PR standalone card while keeping multi-PR stacks.
  await screen.clickByText("Stacks only");
  expect(
    container.querySelector(`[data-testid="pr-stack-card-${standalonePr.stackKey}"]`),
  ).toBeNull();
  expect(
    container.querySelector(`[data-testid="pr-stack-card-${fivePrStack.stackKey}"]`),
  ).not.toBeNull();

  // Mine -> All triggers scope reload.
  await screen.clickByText("All");
  expect(container.textContent).toContain("Team Workstream");
  expect(screen.read).toHaveBeenCalledWith(env, { scope: "all", projectIds: [projectId] });

  // Recategorize triggers RPC and updates semantic groups.
  await screen.click('button[aria-label="Recategorize"]');
  expect(screen.recategorize).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Refreshed Groups");
});

it("hides Recategorize when user lacks operate permission", async () => {
  using screen = await setup({ supportsPrStacks: true, canOperate: false });
  expect(screen.container.querySelector('button[aria-label="Recategorize"]')).toBeNull();
});

it("opens HubPrStackSheet in top-to-bottom order with Graphite, GitHub, and Open Hub actions", async () => {
  using screen = await setup({ supportsPrStacks: true });
  const { container } = screen;

  await screen.click(`[data-testid="pr-stack-card-${fivePrStack.stackKey}"]`);
  expect(container.querySelector('[data-testid="native-sheet"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="native-sheet-title"]')?.textContent).toBe(
    "5-PR Stack · #410 → #414",
  );

  // Verify top-to-bottom order: Tip first down to Base above trunk branch.
  const rows = Array.from(container.querySelectorAll('[data-testid^="pr-stack-row-"]'));
  expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
    "pr-stack-row-414",
    "pr-stack-row-413",
    "pr-stack-row-412",
    "pr-stack-row-411",
    "pr-stack-row-410",
  ]);
  expect(rows[0]?.textContent).toContain("Tip");
  expect(rows[4]?.textContent).toContain("Base · merges first");
  expect(container.textContent).toContain("trunk branch");
  expect(container.textContent).toContain("CI passing");
  expect(container.textContent).toContain("Approved");

  // External Graphite and GitHub links use Linking.openURL.
  await screen.click('button[aria-label="Open tip in Graphite"]');
  expect(mocks.openURL).toHaveBeenCalledWith(
    "https://app.graphite.dev/github/pr/pangramlabs/t3code-project-hub/414",
  );
  await screen.click('button[aria-label="Open #410 on GitHub"]');
  expect(mocks.openURL).toHaveBeenCalledWith(
    "https://github.com/pangramlabs/t3code-project-hub/pull/410",
  );

  // Open Hub closes the sheet and navigates to the matched Hub.
  await screen.clickByText("Open Hub");
  expect(container.querySelector('[data-testid="native-sheet"]')).toBeNull();
  expect(mocks.onOpenHub).toHaveBeenCalledWith(env, projectId);
});

it("preserves loaded stacks across AppState background -> active without skeleton flash", async () => {
  using screen = await setup({ supportsPrStacks: true });
  const { container } = screen;

  const readsBefore = screen.read.mock.calls.length;
  expect(
    container.querySelector(`[data-testid="pr-stack-card-${fivePrStack.stackKey}"]`),
  ).not.toBeNull();

  await screen.emitAppState("background");
  expect(container.querySelector('[data-testid="pr-stacks-cold-placeholder"]')).toBeNull();
  expect(
    container.querySelector(`[data-testid="pr-stack-card-${fivePrStack.stackKey}"]`),
  ).not.toBeNull();

  await screen.emitAppState("active");
  expect(container.querySelector('[data-testid="pr-stacks-cold-placeholder"]')).toBeNull();
  expect(
    container.querySelector(`[data-testid="pr-stack-card-${fivePrStack.stackKey}"]`),
  ).not.toBeNull();
  expect(screen.read).toHaveBeenCalledTimes(readsBefore);
});

it("flows decks into two hinge-aligned columns in split Duo layout without horizontal overflow", async () => {
  using screen = await setup({
    supportsPrStacks: true,
    split: {
      mode: "split",
      contentWidth: 700,
      gap: 20,
      horizontalSafeInsetLeft: 12,
      horizontalSafeInsetRight: 80,
      alignedToHinge: true,
      leadingWidth: 350,
      trailingWidth: 330,
    },
  });
  const section = screen.container.querySelector<HTMLElement>('[data-testid="pr-stacks-section"]');
  const row = screen.container.querySelector<HTMLElement>('[data-testid="pr-stacks-split-row"]');
  expect(section).not.toBeNull();
  expect(row).not.toBeNull();
  expect(row!.style.flexDirection).toBe("row");
  expect(row!.style.columnGap).toBe("20px");

  // No ancestor from the split row through the section root may add horizontal padding,
  // or leadingWidth + gap + trailingWidth would spill onto the Duo hinge and right edge.
  let ancestor: HTMLElement | null = row!.parentElement;
  while (ancestor) {
    const tokens = (ancestor.getAttribute("data-class") ?? "").split(/\s+/).filter(Boolean);
    expect(tokens.some((token) => /^p[xlr]-/.test(token))).toBe(false);
    if (ancestor === section) break;
    ancestor = ancestor.parentElement;
  }

  const lanes = Array.from(row!.children) as HTMLElement[];
  expect(lanes.map((lane) => lane.style.width)).toEqual(["350px", "330px"]);
  for (const lane of lanes) {
    const tokens = (lane.getAttribute("data-class") ?? "").split(/\s+/).filter(Boolean);
    expect(tokens).toContain("px-4");
    expect(tokens).toContain("min-w-0");
  }
});

it("gives each non-hinge split lane flex:1 and inner px-4 padding for card separation", async () => {
  using screen = await setup({
    supportsPrStacks: true,
    split: {
      mode: "split",
      contentWidth: 800,
      gap: 1,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
      alignedToHinge: false,
      leadingWidth: null,
      trailingWidth: null,
    },
  });
  const row = screen.container.querySelector<HTMLElement>('[data-testid="pr-stacks-split-row"]');
  expect(row).not.toBeNull();
  const lanes = Array.from(row!.children) as HTMLElement[];
  expect(lanes.map((lane) => lane.style.flexGrow)).toEqual(["1", "1"]);
  expect(lanes.map((lane) => lane.style.width)).toEqual(["", ""]);
  for (const lane of lanes) {
    const tokens = (lane.getAttribute("data-class") ?? "").split(/\s+/).filter(Boolean);
    expect(tokens).toContain("px-4");
    expect(tokens).toContain("min-w-0");
  }
});

it("hydrates cached stacks without skeleton flash on remount, Mine/All return, and background refresh", async () => {
  using screen = await setup({ supportsPrStacks: true });
  const { container } = screen;
  const store = mocks.store!;

  expect(container.textContent).toContain("Voice Mode");
  const readsAfterInitial = screen.read.mock.calls.length;

  // Switch Mine -> All (cold) then back to Mine (cached -> instant, no extra read).
  await screen.clickByText("All");
  expect(container.textContent).toContain("Team Workstream");
  expect(screen.read).toHaveBeenCalledTimes(readsAfterInitial + 1);

  await screen.clickByText("Mine");
  expect(container.querySelector('[data-testid="pr-stacks-cold-placeholder"]')).toBeNull();
  expect(container.textContent).toContain("Voice Mode");
  expect(screen.read).toHaveBeenCalledTimes(readsAfterInitial + 1);

  // Simulate navigating away and returning to All Hubs (show([]) -> remount): hydrates cached
  // cards immediately with zero skeleton flash while running a non-blocking background refresh.
  await act(async () => {
    store.show([]);
    store.show([{ environmentId: env, projectId }]);
  });
  expect(container.querySelector('[data-testid="pr-stacks-cold-placeholder"]')).toBeNull();
  expect(container.textContent).toContain("Voice Mode");
  expect(screen.read).toHaveBeenCalledTimes(readsAfterInitial + 2);

  // Trigger a pending refresh: cards stay visible without skeleton and show quiet "Updating…".
  let resolveRefresh:
    | ((value: ReturnType<typeof AsyncResult.success<ProjectHubPrStacksResponse>>) => void)
    | undefined;
  screen.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
  );
  await act(async () => {
    store.refresh(env);
  });
  expect(container.querySelector('[data-testid="pr-stacks-cold-placeholder"]')).toBeNull();
  expect(container.textContent).toContain("Updating…");
  expect(container.textContent).toContain("Voice Mode");

  await act(async () => {
    resolveRefresh?.(AsyncResult.success({ ...mineResponse, topologyState: "ready" }));
  });
  expect(container.textContent).not.toContain("Updating…");
  expect(container.textContent).toContain("Voice Mode");
});
