import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { supportsProjectHubPrStacks } from "@t3tools/client-runtime/project-hub-pr-stacks";
import { ProjectHubHomeInput, type ProjectHubHomePage } from "@t3tools/contracts/projectHub";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { forwardRef, use, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from "react-native";
import Animated, { type AnimatedScrollViewProps } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { environmentCatalog } from "../../connection/catalog";
import { useWorkspacePaneState } from "../../features/layout/adaptive-workspace-context";
import { useSplitPage, type SplitPageLayout } from "../../features/layout/useSplitPage";
import { useWorkspaceTabControls } from "../../features/layout/workspace/WorkspaceTabsContext";
import { subscribeAppActive } from "../../lib/appState";
import { useHardwareBack } from "../../lib/backHandler";
import {
  ANDROID_READING_MAX_WIDTH,
  deriveCenteredContentHorizontalPadding,
} from "../../lib/layout";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { NativeScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { AppBar } from "../ui/AppBar";
import { SymbolView } from "../ui/AppSymbol";
import { Button } from "../ui/Button";
import { usePaneRole } from "../ui/Pane";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useContentTopInset } from "../ui/useBarInset";
import { RefreshControl } from "../ui/RefreshControl";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { HomeAction, HubHomeQuestion } from "./HubHomeQuestion";
import { HubPrStacksSection } from "./HubPrStacksSection";
import { OutboxScrollView } from "./OutboxQuestion";
import { NewHubAction, ProjectHubSidebarSection } from "./ProjectHubSidebarSection";
import type { HubEntry } from "./projectHubAtoms";
import { useHubHome, type HomeStore, type HubHomeState } from "./useHubHome";

export interface HomeThreadsProps {
  header: React.ReactElement;
  filter: HubHomeState["filter"];
}

export function HubHome(props: {
  placement?: "home" | "sidebar" | "detail";
  children?: (props: HomeThreadsProps) => ReactNode;
  renderFrame?: (content: ReactNode) => ReactNode;
  emptyDetail?: ReactNode;
}) {
  const gt = useGT();
  const home = useAtomValue(serverEnvironment.projectHubHome);
  const state = useHubHome(props.placement ?? "home");
  const { entries, open, view, showThreads, showTriage, isDetail, change } = state;
  const back = () => change("directory");
  useHardwareBack(
    state.active &&
      !state.isSidebar &&
      !!entries.length &&
      (view === "direct" || view === "allHubs"),
    () => {
      back();
      return true;
    },
  );
  const create = (
    <NewHubAction
      standalone={!entries.length}
      projects={state.projects}
      summaries={state.summaries}
      onOpenProjectHub={open}
    />
  );
  if (showThreads) {
    const header = entries.length ? (
      <HomeSwitcher state={state} />
    ) : (
      <View className="items-start px-4">
        {create}
        <DiscoveryRetry state={state} />
      </View>
    );
    const content = props.children?.({ header, filter: state.filter });
    return props.renderFrame ? props.renderFrame(content) : content;
  }
  if (isDetail && !showTriage) {
    if (!entries.length || view === "direct" || !state.active) return props.emptyDetail;
    return (
      <View className="flex-1 items-center justify-center bg-screen">
        <Button size="compact" label={gt`All Hubs`} onPress={() => change("allHubs")} />
      </View>
    );
  }
  const content = <HubContent state={state} home={home} create={create} />;
  return props.renderFrame ? props.renderFrame(content) : content;
}

function HomeSwitcher({ state }: { state: HubHomeState }) {
  const gt = useGT();
  return (
    <View className="px-4 py-2">
      <SegmentedControl
        size="compact"
        role="tab"
        selected={
          state.showThreads
            ? "direct"
            : state.active && state.view === "allHubs"
              ? "allHubs"
              : "directory"
        }
        options={[
          { value: "allHubs", label: gt`All Hubs` },
          {
            value: "directory",
            label: gt({ context: "sidebar section listing Project Hubs" })`Hubs`,
          },
          { value: "direct", label: gt`Direct`, accessibilityLabel: gt`Direct threads` },
        ]}
        onSelect={state.change}
      />
    </View>
  );
}

function DiscoveryRetry({ state }: { state: HubHomeState }) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  if (!state.failed.length || (!state.entries.length && state.shell.kind !== "unavailable"))
    return null;
  return (
    <View className="px-2">
      <Text
        textRole="footnote"
        className="text-foreground-muted"
      >{gt`Some Hubs may be missing.`}</Text>
      <HomeAction
        label={gt`Retry`}
        onPress={() => {
          for (const environmentId of state.failed) {
            registry.refresh(
              serverEnvironment.projectHubSummariesLive({ environmentId, input: {} }),
            );
            void retry(environmentId);
          }
        }}
      />
    </View>
  );
}

const HUB_PAGE_SIZE = 8;
const canRequest = Schema.is(ProjectHubHomeInput);
function supportsPage(entry: HubEntry) {
  return entry.supportsHome && canRequest({ hubs: [{ projectId: entry.project.id }] });
}

// The marker needs a direct native scroll child. The keyboard controller mounts its
// clipping view outside this slot and needs the animated scroll view's ref and props.
const HubScrollView = forwardRef<ScrollViewInstance, AnimatedScrollViewProps>(
  function HubScrollView(props, ref) {
    const primary = use(NativePrimaryColumnContext);
    const sidebar = usePaneRole() === "sidebar" && primary !== null;
    return (
      <NativeScrollViewMarker style={{ flex: 1 }}>
        <Animated.ScrollView {...props} ref={ref} className={sidebar ? "bg-drawer" : "bg-screen"} />
      </NativeScrollViewMarker>
    );
  },
);

function HubContent({
  state,
  home,
  create,
}: {
  state: HubHomeState;
  home: HomeStore;
  create: ReactNode;
}) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const { entries, change, isDetail, showTriage, activeHubKey, open } = state;
  const workspace = useWorkspaceTabControls();
  const insets = useSafeAreaInsets();
  const { panes } = useWorkspacePaneState();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const screenMetrics = useNativeLayoutMetrics();
  const contentSideInsets = useNativeWorkspaceColumnsSupported()
    ? (columnMetrics ?? screenMetrics)?.safeArea
    : undefined;
  const contentTopInset = useContentTopInset();
  const { width } = useWindowDimensions();
  const page = useSplitPage();
  const split = showTriage && page.mode === "split" && (page.fontScale ?? 1) < 1.5 ? page : null;
  // A physical hinge fixes both lane widths and their position within the safe area.
  const androidListGutter =
    Platform.OS === "android" && !state.isSidebar && !split?.alignedToHinge
      ? deriveCenteredContentHorizontalPadding({
          viewportWidth: isDetail ? panes.contentPaneWidth : width,
          maxContentWidth: ANDROID_READING_MAX_WIDTH,
          minimumPadding: 0,
        })
      : 0;
  const paddingLeft =
    (contentSideInsets?.left ?? split?.horizontalSafeInsetLeft ?? 0) + androidListGutter;
  const paddingRight =
    (contentSideInsets?.right ?? split?.horizontalSafeInsetRight ?? 0) + androidListGutter;
  const bottomClearance = Math.max(
    columnMetrics?.safeArea.bottom ?? insets.bottom,
    24,
    workspace?.bottomClearance ?? 0,
  );
  const [search, setSearch] = useState("");
  const { offset } = state;
  const start = offset < entries.length ? offset : 0;
  const [depth, setDepth] = useState<"first" | "more">("first");
  const visibleEntries = entries.slice(start, start + HUB_PAGE_SIZE);
  const refs = visibleEntries.filter(supportsPage).map((entry) => entry.projectRef);
  const ids = new Set(refs.map((ref) => ref.environmentId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only visible triage owns the runtime page. Reordering updates the existing grouped requests.
  useEffect(() => {
    if (showTriage) home.show(refs);
  }, [showTriage, home, refs]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release live requests on cover or fold and refresh on foreground.
  useEffect(() => {
    if (!showTriage) return;
    const unsubscribe = subscribeAppActive(home.focus);
    return () => {
      unsubscribe();
      home.show([]);
    };
  }, [home, showTriage]);
  const refresh = () => {
    if (showTriage) {
      setDepth("first");
      for (const id of ids) home.refresh(id);
      for (const id of new Set(entries.map((entry) => entry.projectRef.environmentId))) {
        const cfg = registry.get(serverEnvironment.configValueAtom(id));
        if (supportsProjectHubPrStacks(cfg?.environment.capabilities)) {
          registry.get(serverEnvironment.projectHubPrStacks).refresh(id);
        }
      }
      return;
    }
    for (const id of new Set(entries.map((e) => e.project.environmentId))) {
      registry.refresh(serverEnvironment.projectHubSummariesLive({ environmentId: id, input: {} }));
    }
  };
  const query = showTriage ? "" : search.trim().toLocaleLowerCase();
  const filtered = entries.filter(
    (e) =>
      !query ||
      e.label.toLocaleLowerCase().includes(query) ||
      e.summary.goal.toLocaleLowerCase().includes(query),
  );
  const hubs = gt({ context: "sidebar section listing Project Hubs" })`Hubs`;
  return (
    <>
      <AppBar embedded title={showTriage ? gt`All Hubs` : hubs} />
      <OutboxScrollView
        {...(Platform.OS === "ios" && { ScrollViewComponent: HubScrollView })}
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{
          paddingTop: contentTopInset + (Platform.OS === "android" ? 8 : 0),
          paddingLeft,
          paddingRight,
          paddingBottom: bottomClearance,
        }}
        refreshControl={
          <RefreshControl
            refreshing={false}
            onRefresh={refresh}
            progressViewOffset={contentTopInset}
          />
        }
      >
        {!isDetail ? (
          <HomeSwitcher state={state} />
        ) : !panes.primarySidebarVisible ? (
          <View className="items-start px-4 py-2">
            <Button size="compact" label={hubs} onPress={() => change("directory")} />
          </View>
        ) : null}
        <DiscoveryRetry state={state} />
        {showTriage ? (
          <>
            <Triage
              home={home}
              state={state}
              entries={visibleEntries}
              split={split}
              paged={depth === "more"}
              windowPartial={start > 0 || entries.length > HUB_PAGE_SIZE}
              onMore={(ref, lane) => {
                setDepth("more");
                home.more(ref, lane);
              }}
            />
            {start > 0 || start + HUB_PAGE_SIZE < entries.length ? (
              <View className="flex-row flex-wrap justify-between px-4">
                {start > 0 ? (
                  <HomeAction
                    tone="muted"
                    label={gt`Previous Hubs`}
                    onPress={() => change("allHubs", start - HUB_PAGE_SIZE)}
                  />
                ) : null}
                {start + HUB_PAGE_SIZE < entries.length ? (
                  <HomeAction
                    tone="muted"
                    label={gt`Next Hubs`}
                    onPress={() => change("allHubs", start + HUB_PAGE_SIZE)}
                  />
                ) : null}
              </View>
            ) : null}
            <HubPrStacksSection
              entries={entries}
              environmentNames={state.environmentNames}
              split={split}
              onOpenHub={open}
            />
          </>
        ) : null}
        {!isDetail ? (
          <>
            <View
              className="min-h-12 flex-row items-center gap-3 border-border-subtle pr-2 pl-4"
              style={showTriage ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
            >
              <Text accessibilityRole="header" textRole="headline" className="font-t3-semibold">
                {hubs}
              </Text>
              <View className="min-w-0 flex-1">
                {!showTriage ? (
                  <AppTextInput
                    accessibilityLabel={gt`Search Hubs`}
                    placeholder={gt`Search Hubs`}
                    value={search}
                    onChangeText={setSearch}
                    autoCorrect={false}
                    clearButtonMode="while-editing"
                    returnKeyType="search"
                    className="min-h-11 py-2"
                  />
                ) : null}
              </View>
              {create}
            </View>
            <ProjectHubSidebarSection
              entries={filtered}
              activeHubKey={activeHubKey}
              onOpenProjectHub={open}
            />
          </>
        ) : null}
      </OutboxScrollView>
    </>
  );
}

type Row = {
  entry: HubEntry;
  hub: ProjectHubHomePage["hubs"][number] | undefined;
  page: ReturnType<HomeStore["page"]>;
};
function readWindow(home: HomeStore, entries: readonly HubEntry[], _version: number): Row[] {
  return entries.map((entry) => {
    const page = supportsPage(entry)
      ? home.page(entry.project.environmentId)
      : ({ kind: "idle" } as const);
    const hub =
      "page" in page ? page.page?.hubs.find((h) => h.projectId === entry.project.id) : undefined;
    return { entry, hub, page };
  });
}

function ColdLoadingPlaceholder({ label }: { label: string }) {
  return (
    <View
      testID="hub-home-cold-placeholder"
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
    >
      {[0, 1].map((index) => (
        <View
          key={index}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="gap-2.5 border-border-subtle py-3"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <View className="flex-row items-center justify-between gap-2">
            <View className="h-3 w-28 rounded bg-grouped-card" />
            <View className="h-3 w-16 rounded bg-grouped-card" />
          </View>
          <View className="gap-1.5">
            <View
              className={
                index === 0
                  ? "h-4 w-3/4 rounded bg-grouped-card"
                  : "h-4 w-2/3 rounded bg-grouped-card"
              }
            />
            <View
              className={
                index === 0
                  ? "h-3.5 w-11/12 rounded bg-grouped-card"
                  : "h-3.5 w-5/6 rounded bg-grouped-card"
              }
            />
          </View>
          <View className="flex-row gap-2 pt-0.5">
            <View className="h-7 w-20 rounded-full bg-grouped-card" />
            <View className="h-7 w-16 rounded-full bg-grouped-card" />
          </View>
        </View>
      ))}
    </View>
  );
}

function Triage({
  home,
  state,
  entries,
  split,
  paged,
  windowPartial,
  onMore,
}: {
  home: HomeStore;
  state: HubHomeState;
  entries: readonly HubEntry[];
  split: SplitPageLayout | null;
  paged: boolean;
  windowPartial: boolean;
  onMore: HomeStore["more"];
}) {
  const gt = useGT();
  const version = useSyncExternalStore(home.subscribe, home.getSnapshot);
  const unsupported = new Set(
    entries.filter((entry) => !entry.supportsHome).map((entry) => entry.projectRef.environmentId),
  );
  const rows = readWindow(
    home,
    entries.filter((entry) => entry.supportsHome),
    version,
  );
  const windowComplete =
    !paged &&
    !unsupported.size &&
    !state.failed.length &&
    state.shell.kind !== "resolving" &&
    rows.every(({ page, hub }) => (page.kind === "ready" || page.kind === "loading") && hub);
  const emptyScope = !windowComplete ? "none" : windowPartial ? "window" : "all";
  const hasColdLoadingHost = rows.some(({ page }) => page.kind === "loading" && !page.page);
  const hasLoadedNeeds = rows.some(({ hub }) =>
    Boolean(hub && (hub.needs.length > 0 || hub.nextQ)),
  );
  const lane = (kind: "needs" | "motion") => {
    const needs = kind === "needs";
    const empty =
      emptyScope !== "none" &&
      rows.every(({ hub }) => hub && !hub[kind].length && !(needs ? hub.nextQ : hub.nextT));
    const showColdPlaceholder = needs && hasColdLoadingHost && !hasLoadedNeeds;
    const laneStyle = split
      ? split.alignedToHinge
        ? { width: (needs ? split.leadingWidth : split.trailingWidth) ?? undefined }
        : { flex: 1 }
      : !needs
        ? { borderTopWidth: StyleSheet.hairlineWidth }
        : undefined;
    return (
      <View className="min-w-0 border-border-subtle px-4 pb-4" style={laneStyle}>
        <Text textRole="headline" className="py-2.5 font-t3-semibold">
          {needs ? gt`Needs you` : gt`In motion`}
        </Text>
        {showColdPlaceholder ? <ColdLoadingPlaceholder label={gt`Loading…`} /> : null}
        {empty ? (
          <Text textRole="footnote" className="pb-1 text-foreground-muted">
            {emptyScope === "all"
              ? needs
                ? gt`No questions waiting.`
                : gt`No tasks in motion.`
              : needs
                ? gt`No questions waiting in these Hubs.`
                : gt`No tasks in motion in these Hubs.`}
          </Text>
        ) : null}
        {rows.map(({ entry, hub, page }) => {
          const more = needs ? hub?.nextQ : hub?.nextT;
          const items = hub ? hub[kind] : [];
          if (!hub || (!items.length && !more)) return null;
          const { projectRef } = entry;
          const open = (taskId?: string) =>
            state.open(
              projectRef.environmentId,
              projectRef.projectId,
              needs ? "inbox" : "board",
              taskId,
            );
          return (
            <View key={entry.key}>
              {needs ? (
                hub.needs.map((question) => (
                  <HubHomeQuestion
                    key={question.id}
                    home={home}
                    project={entry.project}
                    hubLabel={entry.label}
                    projectRef={projectRef}
                    question={question}
                    onOpen={() => open()}
                  />
                ))
              ) : hub.motion.length > 0 ? (
                <View
                  className="border-border-subtle pt-2.5"
                  style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => open()}
                    hitSlop={6}
                    className="flex-row items-center gap-1.5 pb-1 active:opacity-70"
                  >
                    <ProjectFavicon
                      environmentId={entry.project.environmentId}
                      projectTitle={entry.project.title}
                      workspaceRoot={entry.project.workspaceRoot}
                      faviconPath={entry.project.faviconPath}
                      projectIcon={entry.project.projectIcon}
                      size={16}
                    />
                    <Text
                      textRole="caption"
                      numberOfLines={1}
                      className="shrink font-t3-medium text-foreground-muted"
                    >
                      {entry.label}
                    </Text>
                  </Pressable>
                  {hub.motion.map((task, index) => (
                    <Pressable
                      key={task.id}
                      accessibilityRole="button"
                      onPress={() => open(task.id)}
                      className="min-h-11 flex-row items-center justify-between gap-2 border-border-subtle py-2 active:opacity-70"
                      style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                    >
                      <Text textRole="footnote" className="min-w-0 flex-1 text-foreground">
                        {task.title}
                        {task.truncated ? "…" : ""}
                      </Text>
                      <SymbolView
                        name="chevron.right"
                        size={11}
                        tintColorClassName="accent-chevron"
                      />
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {more ? (
                <View
                  className="flex-row items-center justify-between gap-2 border-border-subtle py-1"
                  style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <ProjectFavicon
                      environmentId={entry.project.environmentId}
                      projectTitle={entry.project.title}
                      workspaceRoot={entry.project.workspaceRoot}
                      faviconPath={entry.project.faviconPath}
                      projectIcon={entry.project.projectIcon}
                      size={14}
                    />
                    <Text
                      textRole="caption"
                      numberOfLines={1}
                      className="shrink font-t3-medium text-foreground-muted"
                    >
                      {entry.label}
                    </Text>
                  </View>
                  <HomeAction
                    tone="muted"
                    label={gt`More`}
                    disabled={page.kind !== "ready"}
                    onPress={() => onMore(projectRef, kind)}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    );
  };
  return (
    <>
      {Array.from(unsupported, (id) => (
        <View
          key={id}
          className="mx-4 border-border-subtle py-3"
          style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
        >
          <Text textRole="footnote" className="text-foreground-muted">
            {state.environmentNames.size > 1 ? (
              <Text className="font-t3-medium">{state.environmentNames.get(id)} · </Text>
            ) : null}
            {gt`Update the server to see questions and active work across Hubs.`}
          </Text>
        </View>
      ))}
      {rows.map(({ entry, hub, page }) => {
        const { environmentId, projectId } = entry.projectRef;
        if (page.kind === "loading") return null;
        if (page.kind === "ready" && hub) return null;
        if (
          (page.kind === "failed" || page.kind === "stale") &&
          rows.find((row) => row.page === page)?.entry !== entry
        )
          return null;
        const fallback = page.kind === "idle" || page.kind === "ready";
        return (
          <View
            key={entry.key}
            className="flex-row flex-wrap items-center justify-between gap-2 border-border-subtle px-4 py-2"
            style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
          >
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {fallback
                  ? entry.label
                  : rows
                      .filter((row) => row.page === page)
                      .map((row) => row.entry.label)
                      .join(" · ")}
              </Text>
              {!fallback ? (
                <Text textRole="caption" className="text-foreground-muted">
                  {page.kind === "stale"
                    ? gt`This list may be out of date.`
                    : gt`Could not load Hub activity.`}
                </Text>
              ) : null}
            </View>
            {fallback ? (
              <HomeAction
                tone="muted"
                label={gt`Open in Hub`}
                onPress={() => state.open(environmentId, projectId)}
              />
            ) : (
              <HomeAction label={gt`Retry`} onPress={() => home.refresh(environmentId)} />
            )}
          </View>
        );
      })}
      {rows.length > 0 ? (
        <View style={split ? { flexDirection: "row", columnGap: split.gap } : undefined}>
          {lane("needs")}
          {lane("motion")}
        </View>
      ) : null}
    </>
  );
}
