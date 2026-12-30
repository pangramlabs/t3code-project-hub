import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, useNavigationState } from "@react-navigation/native";
import { directThreadFilter } from "@t3tools/client-runtime/project-hub-shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use, useEffect } from "react";

import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../../features/layout/workspace/WorkspaceTabsContext";
import {
  NativePrimaryColumnContext,
  NativeWorkspaceTabActivityContext,
} from "../../native/v5-workspace-context";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { hubDirectoryAtom } from "./projectHubAtoms";

type View = { kind: "directory" } | { kind: "allHubs"; offset: number } | { kind: "direct" };
// One landing per app registry, including retained tab slots and the two JS columns.
const viewAtom = Atom.make<View | null>(null).pipe(Atom.keepAlive);
export type HomeStore = Atom.Type<typeof serverEnvironment.projectHubHome>;

export function useHubHome(placement: "home" | "sidebar" | "detail") {
  const registry = use(RegistryContext);
  const directory = useAtomValue(hubDirectoryAtom);
  const { entries, shell } = directory;
  const selectedView = useAtomValue(viewAtom);
  const view = selectedView?.kind;
  const saved = useAtomValue(mobilePreferencesAtom, (result) =>
    AsyncResult.isInitial(result)
      ? null
      : AsyncResult.isSuccess(result) && result.value.directThreadsOpen === true,
  );
  const workspace = useWorkspaceTabControls();
  const save = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const { layout, openWorkspaceTab, revealPrimarySidebar } = useAdaptiveWorkspaceLayout();
  const primary = use(NativePrimaryColumnContext);
  const tab = use(NativeWorkspaceTabActivityContext);
  const navigation = useNavigation();
  const focused = useIsFocused();
  const current = useNavigationState((state) => state?.routes[state.index]);
  const selected =
    current?.name === "ProjectHub"
      ? (current.params as { environmentId: string; projectId: string })
      : null;
  const activeHubKey =
    primary?.selectedProjectHubKey ??
    (selected ? selected.environmentId + ":" + selected.projectId : null);
  const select = useSelectWorkspaceDetail();
  const open = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    tab: "inbox" | "board" = "inbox",
    taskId?: string,
  ) => {
    if (registry.get(viewAtom) === null) registry.set(viewAtom, { kind: "directory" });
    select({
      name: "ProjectHub",
      params: { environmentId, projectId, tab, ...(taskId && { taskId }) },
    });
  };
  const threadSearch = useWorkspaceTabsSelector(
    ({ tabs }) => tabs.threads.searchMode === "active" || !!tabs.threads.query,
  );
  const active = tab?.active !== false && current?.name === "Home" && focused;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only the Home route can select initial detail, after discovery and before a remount or reconnect.
  useEffect(() => {
    if (placement !== "home" || registry.get(viewAtom) !== null) return;
    const state = navigation.getState();
    if (
      !active ||
      !navigation.isFocused() ||
      state?.routes[state.index]?.name !== "Home" ||
      threadSearch
    ) {
      registry.set(viewAtom, { kind: "directory" });
      return;
    }
    if (shell.kind === "resolving" || saved === null) return;
    if (shell.kind === "one") {
      open(shell.ref.environmentId, shell.ref.projectId);
      return;
    }
    registry.set(
      viewAtom,
      shell.kind === "many"
        ? saved
          ? { kind: "direct" }
          : { kind: "allHubs", offset: 0 }
        : { kind: "directory" },
    );
  }, [placement, registry, navigation, active, threadSearch, shell, saved, open]);

  const change = (next: View["kind"], offset = 0) => {
    registry.set(viewAtom, next === "allHubs" ? { kind: next, offset } : { kind: next });
    if ((view === "direct") !== (next === "direct"))
      void save({ directThreadsOpen: next === "direct" });
    if (threadSearch) workspace?.cancelSearch("threads");
    if (next === "directory" && layout.usesSplitView) revealPrimarySidebar();
    if (next === "allHubs" && !active) openWorkspaceTab("threads", { columns: false });
  };
  const isSidebar =
    placement === "sidebar" || (placement === "home" && layout.usesSplitView && !!primary);
  const isDetail =
    placement === "detail" || (placement === "home" && layout.usesSplitView && !primary);
  const classic = !entries.length;
  const direct = view === "direct" || !!threadSearch;
  const filter =
    direct && !classic && !isDetail
      ? directThreadFilter(
          entries.map(({ projectRef, summary }) => ({
            projectRef,
            coordinatorThreadId: summary.coordinatorThreadId,
            remoteThreads: summary.remoteThreadRefs,
          })),
        )
      : undefined;
  return {
    ...directory,
    activeHubKey,
    open,
    change,
    view,
    offset: selectedView?.kind === "allHubs" ? selectedView.offset : 0,
    active,
    isDetail,
    isSidebar,
    showThreads: !isDetail && (classic || direct),
    filter,
    showTriage: !classic && !isSidebar && active && view === "allHubs" && !threadSearch,
  };
}

export type HubHomeState = ReturnType<typeof useHubHome>;
