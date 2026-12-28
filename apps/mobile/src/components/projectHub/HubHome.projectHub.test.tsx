vi.mock("expo-device", () => ({ isDevice: false }));
vi.mock("react-native-svg", () => ({
  default: "svg",
  Svg: "svg",
  Path: "path",
  Circle: "circle",
  G: "g",
  Rect: "rect",
}));
vi.mock("expo-image", () => ({ Image: "img" }));
import { RegistryContext } from "@effect/atom-react";
import { createProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubHomePage } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import Animated from "react-native-reanimated";
import { expect, it, vi } from "vite-plus/test";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { HubHome, type HomeThreadsProps } from "./HubHome";

const env = EnvironmentId.make("phone");
const mocks = vi.hoisted(() => ({
  route: "Home",
  restore: false,
  split: false,
  android: process.env.T3_MOBILE_TEST_PLATFORM === "android",
  fontScale: 1,
  select: vi.fn(),
  save: vi.fn(),
  openTab: vi.fn(),
  scrollRef: vi.fn(),
}));
vi.mock("@react-navigation/native", () => {
  const getState = () => ({ index: 0, routes: [{ name: mocks.route }] });
  const isFocused = () => mocks.route === "Home";
  return {
    useNavigation: () => ({ getState, isFocused }),
    useNavigationState: (get: (state: ReturnType<typeof getState>) => unknown) => get(getState()),
    useIsFocused: isFocused,
  };
});
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useWorkspacePaneState: () => ({
    panes: { primarySidebarVisible: mocks.split, contentPaneWidth: 800 },
  }),
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: mocks.split },
    openWorkspaceTab: mocks.openTab,
    revealPrimarySidebar: vi.fn(),
  }),
}));
vi.mock("../../features/layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.select,
}));
vi.mock("../../features/layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabsSelector: () => false,
  useWorkspaceTabControls: () => ({ bottomClearance: 52 }),
}));
vi.mock("../../features/layout/useSplitPage", () => ({
  useSplitPage: () => ({
    mode: mocks.split ? "split" : "single",
    fontScale: mocks.fontScale,
    gap: 20,
    horizontalSafeInsetLeft: 12,
    horizontalSafeInsetRight: 80,
    alignedToHinge: true,
    leadingWidth: 350,
    trailingWidth: 330,
  }),
}));
vi.mock("../../lib/appState", () => ({ subscribeAppActive: () => () => {} }));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ ViewPrototypes: { T3NativeControls_ScrollEdgeBleed: {} } }),
  requireNativeView: () => "scroll-edge-bleed",
}));
vi.mock("react-native-screens", () => ({
  Screen: "div",
  ScreenStackHeaderConfig: "div",
  ScreenStack: "div",
  ScreenStackItem: "div",
  ScrollViewMarker: ({ children }: { children: ReactNode }) => <div data-marker>{children}</div>,
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () =>
    mocks.split && !mocks.android ? { safeArea: { left: 12, right: 80, bottom: 64 } } : null,
  useNativeLayoutMetrics: () => ({ safeArea: { left: 4, right: 72, bottom: 0 } }),
}));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => !mocks.android,
}));
vi.mock("../ui/useBarInset", () => ({ useContentTopInset: () => (mocks.android ? 0 : 44) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Platform: { OS: mocks.android ? "android" : "ios" },
  useWindowDimensions: () => ({ width: mocks.android ? 900 : 390 }),
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  StyleSheet: { hairlineWidth: 1 },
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
      data-direction={style?.flexDirection}
      data-testid={testID}
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-hidden={accessibilityElementsHidden || undefined}
      className={className}
    >
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    disabled: boolean;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock("../ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../ui/RefreshControl", () => ({ RefreshControl: () => <div data-refresh /> }));
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/AppText", () => ({
  AppTextInput: () => <input />,
  AppText: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) =>
    accessibilityRole === "header" ? <h2>{children}</h2> : <span>{children}</span>,
}));
vi.mock("../ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));
vi.mock("../ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    selected,
    onSelect,
  }: import("../ui/SegmentedControl").SegmentedControlProps<string>) => (
    <div role="tablist">
      {options.map(({ value, label }) => (
        <button
          key={value}
          role="tab"
          aria-selected={selected === value}
          onClick={() => onSelect(value)}
        >
          {label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("expo-glass-effect", () => ({ GlassView: "div" }));
vi.mock("uniwind", () => ({ withUniwind: () => "div" }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../state/query", () => ({}));
vi.mock("react-native-reanimated", () => ({
  default: {
    ScrollView: ({
      children,
      ref,
      refreshControl,
      animatedProps,
    }: {
      children: ReactNode;
      ref: React.Ref<HTMLDivElement>;
      refreshControl: ReactNode;
      animatedProps: unknown;
    }) => (
      <div ref={ref} data-scroll-view data-insets={!!animatedProps}>
        {refreshControl}
        {children}
      </div>
    ),
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({
    children,
    ScrollViewComponent,
    refreshControl,
    contentContainerStyle,
    bottomOffset,
    keyboardShouldPersistTaps,
  }: import("react-native-keyboard-controller").KeyboardAwareScrollViewProps) => {
    const ScrollView = ScrollViewComponent ?? Animated.ScrollView;
    return (
      <div
        data-clipping
        style={contentContainerStyle as React.CSSProperties}
        data-clearance={bottomOffset}
        data-taps={keyboardShouldPersistTaps}
      >
        <ScrollView ref={mocks.scrollRef} animatedProps={{}} refreshControl={refreshControl}>
          {children}
        </ScrollView>
      </div>
    );
  },
}));
vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({ projectTitle, size }: { projectTitle: string; size?: number }) => (
    <i data-favicon={projectTitle} data-size={size} />
  ),
}));
vi.mock("./NewProjectHubSheet", () => ({ NewProjectHubSheet: () => <div>Hub setup</div> }));
vi.mock("./HubPrStackSheet", () => ({ HubPrStackSheet: () => null, PR_STACK_PILL_TONES: {} }));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => new Map([[env, { environment: { capabilities: { projectHub: true } } }]]),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [{ environmentId: env, connection: { phase: "connected" } }],
  }),
}));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: { retryNow: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.save }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(() => AsyncResult.success({ directThreadsOpen: mocks.restore })),
  saveMobilePreferences: {},
}));
vi.mock("../../state/shell", () => ({
  environmentShell: {
    statusAtom: Atom.family(() => Atom.make("live")),
    hasSnapshotAtom: Atom.family(() => Atom.make(true)),
  },
}));
vi.mock("../../state/workspace", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make(() => [
      { environmentId: env, isEnabled: true, connectionState: "connected" },
    ]),
    isReadyAtom: Atom.make(true),
    leftOutEnvironmentIdsAtom: Atom.make(new Set()),
  },
}));
vi.mock("../../state/projects", () => ({
  environmentProjects: { projectsAtom: Atom.make(() => projects) },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubEnable: { permissionAtom: () => Atom.make(true) },
    configValueAtom: () => config,
    projectHubSummariesLive: () => summaries,
    projectHubHome: Atom.make(() => home),
  },
}));
const projects = Array.from({ length: 9 }, (_, index) => ({
  id: ProjectId.make(String(index)),
  title: "Hub " + index,
  environmentId: env,
}));
const config = Atom.make({
  environment: { capabilities: { projectHub: true, projectHubHomeV1: true } },
});
const result = (count: number) =>
  AsyncResult.success({
    summaries: projects
      .slice(0, count)
      .map((project) => ({ enabled: true, projectId: project.id, goal: "", urgentUnreadCount: 0 })),
  });
const summaries = Atom.make<
  AsyncResult.AsyncResult<{ summaries: { enabled: boolean; projectId: ProjectId }[] }>
>(AsyncResult.initial());
const page: ProjectHubHomePage = {
  asOf: "2026-01-01T00:00:00.000Z",
  hubs: projects
    .slice(0, 2)
    .map(({ id }) => ({ projectId: id, needs: [], motion: [], nextQ: null, nextT: null })),
};
const read = vi.fn<Parameters<typeof createProjectHubHome>[0]["read"]>();
let invalidateSummaries: (() => void) | null = null;
const home = createProjectHubHome({
  read,
  answer: vi.fn(),
  watchAccess: (_, update) => {
    update({ kind: "granted", epoch: "session", online: true, operate: true });
    return () => {};
  },
  watchSummaries: (_, invalidate) => {
    invalidateSummaries = invalidate;
    return () => {
      invalidateSummaries = null;
    };
  },
});
async function setup(
  count: number,
  mode: "compact" | "split" | "deep" | "old" | "direct" = "compact",
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.route = mode === "deep" ? "Thread" : "Home";
  mocks.restore = mode === "direct";
  mocks.split = mode === "split";
  mocks.fontScale = 1;
  mocks.select.mockClear();
  mocks.save.mockClear();
  mocks.openTab.mockClear();
  home.dispose();
  read.mockReset().mockResolvedValue(AsyncResult.success(page));
  const registry = AtomRegistry.make();
  if (count >= 0) registry.set(summaries, result(count));
  if (mode === "old")
    registry.set(config, {
      environment: { capabilities: { projectHub: true, projectHubHomeV1: false } },
    });
  const container = document.createElement("div");
  const root = createRoot(container);
  const threads = vi.fn(({ header }: HomeThreadsProps) => <div>{header}Thread list</div>);
  const render = async (native = false) =>
    act(async () => {
      root.render(
        <RegistryContext value={registry}>
          {native ? (
            <NativePrimaryColumnContext
              value={{
                presented: true,
                selectedThreadKey: null,
                selectedIssueKey: null,
                selectedPullRequestKey: null,
              }}
            >
              <HubHome>{threads}</HubHome>
            </NativePrimaryColumnContext>
          ) : (
            <HubHome>{threads}</HubHome>
          )}
          {mocks.split ? (
            <HubHome
              placement={native ? "detail" : "sidebar"}
              renderFrame={(content) => (native ? content : <aside>{content}</aside>)}
            >
              {threads}
            </HubHome>
          ) : null}
        </RegistryContext>,
      );
    });
  await render();
  return {
    container,
    threads,
    render,
    update: async (n: number) => act(async () => registry.set(summaries, result(n))),
    press: async (label: string) =>
      act(async () => {
        Array.from(container.querySelectorAll("button"))
          .find((b) => b.textContent === label)!
          .click();
      }),
    [Symbol.dispose]() {
      act(() => root.unmount());
      home.dispose();
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

it("registers the animated iOS scroll view inside the keyboard clipping wrapper", async () => {
  using screen = await setup(2);
  const { container } = screen;
  expect(container.querySelector("[data-marker] [data-clipping]")).toBeNull();
  const scroll = container.querySelector(
    mocks.android
      ? "[data-clipping] > [data-scroll-view]"
      : "[data-clipping] > scroll-edge-bleed > [data-marker] > [data-scroll-view]:only-child",
  );
  expect(scroll).not.toBeNull();
  expect(mocks.scrollRef).toHaveBeenCalledWith(scroll);
  expect(scroll?.getAttribute("data-insets")).toBe("true");
  expect(scroll?.querySelector("[data-refresh]")).not.toBeNull();
});

it("keeps classic Home during discovery and after zero Hubs, without redirecting on later enable", async () => {
  using screen = await setup(-1);
  expect(screen.container.textContent).toContain("Thread list");
  await screen.update(0);
  expect(screen.container.textContent).toContain("Thread list");
  await screen.update(1);
  expect(mocks.select).not.toHaveBeenCalled();
});
it("selects one Hub once and keeps its directory after back and reconnect", async () => {
  using screen = await setup(1, "split");
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith({
    name: "ProjectHub",
    params: { environmentId: env, projectId: projects[0]!.id, tab: "inbox" },
  });
  mocks.route = "ProjectHub";
  await screen.render();
  mocks.route = "Home";
  await screen.render();
  await screen.update(2);
  await screen.update(1);
  expect(mocks.select).toHaveBeenCalledOnce();
  expect(screen.container.textContent).toContain("Hub 0");
  expect(read).not.toHaveBeenCalled();
});
it("never replaces a cold deep link or redirects on its return", async () => {
  using screen = await setup(1, "deep");
  mocks.route = "Home";
  await screen.render();
  expect(mocks.select).not.toHaveBeenCalled();
});
it("gives split Home a single page owner and mounts thread work only on explicit expansion", async () => {
  using screen = await setup(2, "split");
  expect(read).toHaveBeenCalledOnce();
  expect(screen.container.textContent).toContain("No questions waiting.");
  expect(screen.container.querySelector('[data-direction="row"]')).not.toBeNull();
  expect(
    screen.container.querySelector('[data-taps="handled"][data-clearance="120"]'),
  ).not.toBeNull();
  expect(screen.threads).not.toHaveBeenCalled();
  const sidebar = screen.container.querySelector("aside");
  expect(sidebar?.textContent).toContain("Hub 0");
  expect(sidebar?.querySelector("h2")?.textContent).toBe("Hubs");
  expect(
    sidebar?.querySelector('[aria-label="New Project Hub"] [data-symbol="plus"]'),
  ).not.toBeNull();
  expect(screen.container.querySelectorAll('[role="tablist"]')).toHaveLength(1);
  const scroll = sidebar?.querySelector<HTMLElement>("[data-taps]");
  expect(scroll?.style.paddingLeft).toBe(mocks.android ? "0px" : "12px");
  expect(scroll?.style.paddingRight).toBe(mocks.android ? "0px" : "80px");
  expect(scroll?.style.paddingBottom).toBe(mocks.android ? "52px" : "64px");
  const lanes = screen.container.querySelector<HTMLElement>('[data-direction="row"]')!;
  expect(lanes.style.paddingRight).toBe("");
  expect(Array.from(lanes.children, (lane) => (lane as HTMLElement).style.width)).toEqual([
    "350px",
    "330px",
  ]);
  await screen.press("Direct");
  expect(sidebar?.textContent).toContain("Thread list");
  expect(sidebar?.querySelector('[aria-selected="true"]')?.textContent).toBe("Direct");
  expect(screen.container.textContent?.match(/Thread list/g)).toHaveLength(1);
  expect(mocks.save).toHaveBeenCalledWith({ directThreadsOpen: true });
  expect(home.page(env).kind).toBe("idle");
  await screen.press("Hubs");
  expect(screen.container.textContent).not.toContain("Thread list");
  expect(mocks.save).toHaveBeenCalledWith({ directThreadsOpen: false });
});
it("moves triage to Duo detail and stacks the lanes for large type", async () => {
  using screen = await setup(2);
  mocks.split = true;
  mocks.fontScale = 2;
  await screen.render(true);
  expect(screen.container.textContent?.match(/Needs you/g)).toHaveLength(1);
  expect(screen.container.querySelectorAll('[role="tablist"]')).toHaveLength(1);
  expect(screen.container.querySelector("h2")?.textContent).toBe("Hubs");
  expect(screen.container.querySelectorAll('[aria-label="New Project Hub"]')).toHaveLength(1);
  expect(screen.container.querySelector('[data-direction="row"]')).toBeNull();
  expect(screen.threads).not.toHaveBeenCalled();
});
it("shows one update notice and one directory for six Hubs on an older host", async () => {
  using screen = await setup(6, "old");
  const { container } = screen;
  expect(read).not.toHaveBeenCalled();
  expect(container.textContent?.match(/Update the server/g)).toHaveLength(1);
  expect(container.textContent).not.toMatch(/Open in Hub|Needs you|In motion|No questions waiting/);
  expect(container.querySelectorAll('[aria-label^="Open Project Hub for"]')).toHaveLength(6);
  expect(container.querySelector("h2")?.textContent).toBe("Hubs");
  const scroll = container.querySelector<HTMLElement>("[data-taps]")!;
  expect(scroll.style.paddingLeft).toBe(mocks.android ? "130px" : "4px");
  expect(scroll.style.paddingRight).toBe(mocks.android ? "130px" : "72px");
  expect(scroll.style.paddingTop).toBe(mocks.android ? "8px" : "44px");
  expect(scroll.style.paddingBottom).toBe("52px");
  expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe("All Hubs");
  await screen.press("Hubs");
  expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe("Hubs");
  expect(container.querySelector("input")).not.toBeNull();
  expect(container.textContent).not.toContain("Update the server");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="New Project Hub"]')!.click(),
  );
  expect(container.textContent).toContain("Hub setup");
});
it("keeps stale results distinct from loading, retry and incomplete windows", async () => {
  using screen = await setup(9);
  expect(read.mock.calls[0]?.[1].hubs).toHaveLength(8);
  read.mockImplementation(async (_, input) =>
    AsyncResult.success({
      asOf: page.asOf,
      hubs: input.hubs.map(({ projectId }) => ({
        projectId,
        needs: [],
        motion: [],
        nextQ: null,
        nextT: null,
      })),
    }),
  );
  await act(async () => home.refresh(env));
  expect(screen.container.textContent).not.toContain("No questions waiting.");
  expect(screen.container.textContent).toContain("No questions waiting in these Hubs.");
  expect(screen.container.textContent).toContain("No tasks in motion in these Hubs.");
  const next = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
  read.mockReturnValueOnce(next.promise);
  await act(async () => home.refresh(env));
  expect(screen.container.textContent).not.toContain("Loading…");
  await act(async () => next.resolve(AsyncResult.failure(Cause.fail("offline"))));
  expect(screen.container.textContent).toContain("This list may be out of date.");
  await screen.press("Retry");
  expect(read).toHaveBeenCalledTimes(4);
  await screen.press("Next Hubs");
  mocks.split = true;
  await screen.render(true);
  expect(read.mock.calls.at(-1)?.[1].hubs).toEqual([{ projectId: projects[8]!.id }]);
});

it("keeps inline options visible and lanes quiet during summary-triggered background refreshes", async () => {
  vi.useFakeTimers();
  try {
    const question = {
      id: "q-1",
      title: "Ship release?",
      bodyPreview: "Checks are green.",
      createdAt: page.asOf,
      answerRevision: 1,
      level: "attention" as const,
      truncated: false,
      action: {
        kind: "inline" as const,
        options: [
          { id: "yes", label: "Ship now" },
          { id: "no", label: "Hold" },
        ],
      },
    };
    using screen = await setup(2);
    read.mockResolvedValueOnce(
      AsyncResult.success({
        ...page,
        hubs: [{ ...page.hubs[0]!, needs: [question] }, page.hubs[1]!],
      }),
    );
    await act(async () => home.refresh(env));
    expect(screen.container.textContent).toContain("Ship now");
    expect(
      Array.from(screen.container.querySelectorAll("button")).filter(
        (button) => button.textContent === "Open in Hub",
      ),
    ).toHaveLength(1);
    expect(screen.container.querySelector('[data-favicon="Hub 0"][data-size="16"]')).not.toBeNull();
    expect(screen.container.textContent).not.toContain("More");
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
    read.mockReturnValueOnce(pending.promise);
    await act(async () => {
      invalidateSummaries?.();
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(home.page(env).kind).toBe("loading");
    expect(screen.container.textContent).not.toContain("Loading…");
    expect(
      Array.from(screen.container.querySelectorAll("button")).filter(
        (button) => button.textContent === "Open in Hub",
      ),
    ).toHaveLength(1);
    const shipButton = Array.from(screen.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Ship now",
    );
    expect(shipButton?.disabled).toBe(true);
    await act(async () =>
      pending.resolve(
        AsyncResult.success({
          ...page,
          hubs: [{ ...page.hubs[0]!, needs: [question] }, page.hubs[1]!],
        }),
      ),
    );
    expect(shipButton?.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("restores a saved Direct list with scoped filtering, without mounting triage", async () => {
  using screen = await setup(2, "direct");
  const filter = screen.threads.mock.calls.at(-1)?.[0].filter;
  const thread = { id: ThreadId.make("worker"), projectId: projects[0]!.id, environmentId: env };
  expect(filter?.(thread)).toBe(false);
  expect(filter?.({ ...thread, environmentId: EnvironmentId.make("other") })).toBe(true);
  expect(read).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});
it("opens a task on its Board and lets an unfocused sidebar return to All Hubs", async () => {
  using screen = await setup(2, "split");
  const task = {
    id: "task",
    title: "Publish",
    truncated: false,
    seq: 2,
    updatedAt: page.asOf,
    leaseExpiresAt: page.asOf,
  };
  read.mockResolvedValueOnce(
    AsyncResult.success({ ...page, hubs: [{ ...page.hubs[0]!, motion: [task] }, page.hubs[1]!] }),
  );
  await act(async () => home.refresh(env));
  await screen.press("Publish");
  expect(mocks.select).toHaveBeenCalledWith({
    name: "ProjectHub",
    params: { projectId: projects[0]!.id, environmentId: env, tab: "board", taskId: "task" },
  });
  mocks.route = "ProjectHub";
  await screen.render();
  expect(home.page(env).kind).toBe("idle");
  await screen.press("All Hubs");
  expect(mocks.openTab).toHaveBeenCalledWith("threads", { columns: false });
});

it("renders static cold-start placeholder rows without animation and renders cached questions directly during warm reloads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.route = "Home";
  mocks.restore = false;
  mocks.split = false;
  mocks.fontScale = 1;
  home.dispose();
  const cold = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
  read.mockReset().mockReturnValueOnce(cold.promise);
  const registry = AtomRegistry.make();
  registry.set(summaries, result(2));
  registry.set(config, {
    environment: { capabilities: { projectHub: true, projectHubHomeV1: true } },
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const threads = vi.fn(({ header }: HomeThreadsProps) => <div>{header}Thread list</div>);
  try {
    await act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <HubHome>{threads}</HubHome>
        </RegistryContext>,
      );
    });
    expect(home.page(env).kind).toBe("loading");
    expect(container.textContent).not.toContain("Loading…");
    const placeholder = container.querySelector('[data-testid="hub-home-cold-placeholder"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.getAttribute("aria-label")).toBe("Loading…");
    expect(placeholder?.getAttribute("role")).toBe("progressbar");
    expect(placeholder?.children).toHaveLength(2);
    expect(placeholder?.children[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder?.children[1]?.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder?.innerHTML).not.toMatch(/animate-pulse|animate-skeleton|animate-spin/);

    const question = {
      id: "q-cold",
      title: "Approve rollout?",
      bodyPreview: "Canary looks healthy.",
      createdAt: page.asOf,
      answerRevision: 1,
      level: "attention" as const,
      truncated: false,
      action: {
        kind: "inline" as const,
        options: [{ id: "yes", label: "Approve" }],
      },
    };
    const loadedPage: ProjectHubHomePage = {
      ...page,
      hubs: [{ ...page.hubs[0]!, needs: [question] }, page.hubs[1]!],
    };
    await act(async () => cold.resolve(AsyncResult.success(loadedPage)));
    expect(container.querySelector('[data-testid="hub-home-cold-placeholder"]')).toBeNull();
    expect(container.textContent).toContain("Approve rollout?");

    // Warm reload (loading with cached page): renders cached questions directly with no placeholder.
    const warm = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
    read.mockReturnValueOnce(warm.promise);
    await act(async () => home.refresh(env));
    expect(home.page(env).kind).toBe("loading");
    expect(container.querySelector('[data-testid="hub-home-cold-placeholder"]')).toBeNull();
    expect(container.textContent).toContain("Approve rollout?");
    await act(async () => warm.resolve(AsyncResult.success(loadedPage)));

    // Navigating away and returning hydrates the cached page immediately while revalidating.
    const remount = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
    read.mockReturnValueOnce(remount.promise);
    mocks.route = "ProjectHub";
    await act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <HubHome>{threads}</HubHome>
        </RegistryContext>,
      );
    });
    expect(home.page(env).kind).toBe("idle");
    mocks.route = "Home";
    await act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <HubHome>{threads}</HubHome>
        </RegistryContext>,
      );
    });
    expect(home.page(env).kind).toBe("loading");
    expect(container.querySelector('[data-testid="hub-home-cold-placeholder"]')).toBeNull();
    expect(container.textContent).toContain("Approve rollout?");
    await act(async () => remount.resolve(AsyncResult.success(loadedPage)));
  } finally {
    act(() => root.unmount());
    home.dispose();
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
