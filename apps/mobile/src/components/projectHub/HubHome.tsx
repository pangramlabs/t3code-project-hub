import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { ProjectHubHomeInput, type ProjectHubHomePage } from "@t3tools/contracts";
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
import { AppBar } from "../ui/AppBar";
import { Button } from "../ui/Button";
import { usePaneRole } from "../ui/Pane";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useContentTopInset } from "../ui/useBarInset";
import { RefreshControl } from "../ui/RefreshControl";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { HomeAction, HubHomeQuestion } from "./HubHomeQuestion";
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
            <View className="flex-row flex-wrap justify-between px-2">
              {start > 0 ? (
                <HomeAction
                  label={gt`Previous Hubs`}
                  onPress={() => change("allHubs", start - HUB_PAGE_SIZE)}
                />
              ) : null}
              {start + HUB_PAGE_SIZE < entries.length ? (
                <HomeAction
                  label={gt`Next Hubs`}
                  onPress={() => change("allHubs", start + HUB_PAGE_SIZE)}
                />
              ) : null}
            </View>
          </>
        ) : null}
        {!isDetail ? (
          <>
            <View className="min-h-12 flex-row items-center gap-3 pr-2 pl-4">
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
  const lane = (kind: "needs" | "motion") => {
    const needs = kind === "needs";
    const empty =
      emptyScope !== "none" &&
      rows.every(({ hub }) => hub && !hub[kind].length && !(needs ? hub.nextQ : hub.nextT));
    return (
      <View
        className="min-w-0 px-4 pb-4"
        style={
          split
            ? split.alignedToHinge
              ? { width: (needs ? split.leadingWidth : split.trailingWidth) ?? undefined }
              : { flex: 1 }
            : undefined
        }
      >
        <Text textRole="headline" className="py-2 font-t3-semibold">
          {needs ? gt`Needs you` : gt`In motion`}
        </Text>
        {empty ? (
          <Text textRole="footnote" className="text-foreground-muted">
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
          if (!hub || (!hub[kind].length && !more)) return null;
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
              <HomeAction label={entry.label} onPress={() => open()} />
              {needs
                ? hub.needs.map((question) => (
                    <HubHomeQuestion
                      key={question.id}
                      home={home}
                      question={question}
                      projectRef={projectRef}
                      onOpen={() => open()}
                    />
                  ))
                : hub.motion.map((task) => (
                    <Pressable
                      key={task.id}
                      accessibilityRole="button"
                      onPress={() => open(task.id)}
                      className="min-h-11 justify-center border-border-subtle py-2 active:opacity-70"
                      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                    >
                      <Text textRole="footnote">
                        {task.title}
                        {task.truncated ? "…" : ""}
                      </Text>
                    </Pressable>
                  ))}
              {more ? (
                <HomeAction
                  label={gt`More`}
                  disabled={page.kind !== "ready"}
                  onPress={() => onMore(projectRef, kind)}
                />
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
        if ((page.kind === "ready" || page.kind === "loading") && hub) return null;
        if (
          (page.kind === "loading" || page.kind === "failed" || page.kind === "stale") &&
          rows.find((row) => row.page === page)?.entry !== entry
        )
          return null;
        const fallback = page.kind === "idle" || page.kind === "ready";
        return (
          <View key={entry.key} className="px-4">
            <Text textRole="footnote">
              {fallback
                ? entry.label
                : rows
                    .filter((row) => row.page === page)
                    .map((row) => row.entry.label)
                    .join(" · ")}
            </Text>
            {fallback ? (
              <HomeAction
                label={gt`Open in Hub`}
                onPress={() => state.open(environmentId, projectId)}
              />
            ) : page.kind === "loading" ? (
              <Text textRole="footnote">{gt`Loading…`}</Text>
            ) : (
              <>
                <Text textRole="footnote">
                  {page.kind === "stale"
                    ? gt`This list may be out of date.`
                    : gt`Could not load Hub activity.`}
                </Text>
                <HomeAction label={gt`Retry`} onPress={() => home.refresh(environmentId)} />
              </>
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
