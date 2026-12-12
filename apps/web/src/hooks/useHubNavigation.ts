import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useRouter } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { threadShortcutContext, useThreadJumpHintsVisible } from "../components/Sidebar.logic";
import {
  projectHubEnablePermittedEnvironmentsAtom,
  projectHubSummariesAcrossAtom,
  projectHubSummaryKey,
} from "../components/projectHub/projectHubUtils";
import { useSidebarMobile } from "../components/ui/sidebar";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../shortcuts/dispatcher";
import {
  buildSidebarHubEntries,
  buildSidebarProjectSnapshots,
  type SidebarHubEntry,
} from "../sidebarProjectGrouping";
import { useProjects, useServerConfigs } from "../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../state/environments";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useUiStateStore } from "../uiStateStore";
import { useClientSettings } from "./useSettings";
import { useThreadRouteRef } from "./useThreadRouteTarget";

export function hubTargets(entries: readonly SidebarHubEntry[]) {
  return [null, ...entries].map((entry, index) => ({
    entry,
    command: threadJumpCommandForIndex(index),
    destination: entry
      ? ({
          to: "/project-hub/$environmentId/$projectId",
          params: entry.projectRef,
          search: { tab: "inbox" },
        } as const)
      : ({ to: "/all-hubs" } as const),
  }));
}

export type HubTarget = ReturnType<typeof hubTargets>[number];

// mergeWithDefaultKeybindings retains the default objects. Only lift their desktop gate,
// leaving custom shortcuts and their when clauses alone.
export function hubKeybindings(bindings: ResolvedKeybindingsConfig): ResolvedKeybindingsConfig {
  return bindings.map((rule) =>
    threadJumpIndexFromCommand(rule.command) !== null && DEFAULT_RESOLVED_KEYBINDINGS.includes(rule)
      ? { ...rule, whenAst: { type: "not", node: { type: "identifier", name: "modelPickerOpen" } } }
      : rule,
  );
}

export function useHubNavigation() {
  const projects = useProjects();
  const configs = useServerConfigs();
  const ids = useConnectedEnvironmentIds()
    .filter((id) => configs.get(id)?.environment.capabilities.projectHub)
    .toSorted();
  const key = JSON.stringify(ids);
  const summaries = useAtomValue(projectHubSummariesAcrossAtom(key));
  const canCreateNewHub = useAtomValue(projectHubEnablePermittedEnvironmentsAtom(key)).size > 0;
  const order = useUiStateStore((store) => store.hubOrder);
  const settings = useClientSettings(selectProjectGroupingSettings);
  const resolve = useMessages();
  const labels = new Map(useEnvironmentIdentities().map((env) => [env.environmentId, env.label]));
  // Grouping the entire catalog first can collapse sibling Hubs on the same checkout.
  const groups = !summaries.size
    ? []
    : projects.flatMap((project) =>
        project.archivedAt == null &&
        summaries.get(projectHubSummaryKey(project.environmentId, project.id))?.enabled
          ? buildSidebarProjectSnapshots(
              {
                projects: [project],
                settings,
                primaryEnvironmentId: null,
                resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
              },
              resolve,
            )
          : [],
      );
  const rows = buildSidebarHubEntries({
    groups,
    order,
    getSummary: (ref) => summaries.get(projectHubSummaryKey(ref.environmentId, ref.projectId)),
    resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
  });
  const byLabel = new Set<string>();
  const repeated = new Set<string>();
  const labelKey = (entry: SidebarHubEntry) =>
    JSON.stringify([entry.group.displayName, entry.environmentLabel]);
  for (const entry of rows) {
    const key = labelKey(entry);
    if (byLabel.has(key)) repeated.add(key);
    byLabel.add(key);
  }
  const entries = rows.map((entry) =>
    repeated.has(labelKey(entry))
      ? { ...entry, environmentLabel: entry.member.workspaceRoot }
      : entry,
  );
  const bindings = useAtomValue(primaryServerKeybindingsAtom);
  const keybindings = entries.length && !isElectron ? hubKeybindings(bindings) : bindings;
  return { entries, targets: hubTargets(entries), canCreateNewHub, summaries, keybindings };
}

export function useHubJumps({ targets, keybindings }: ReturnType<typeof useHubNavigation>) {
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const jumps = targets.slice(0, 9);
  const route = useThreadRouteRef();
  const showHints = useThreadJumpHintsVisible(keybindings, route);
  const open = (target: HubTarget) => {
    if (isMobile) setOpenMobile(false);
    void router.navigate(target.destination);
  };
  const jump = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      isCommandPaletteOpen() ||
      isModelPickerOpen() ||
      isInsideKeybindingCapture(event.target)
    )
      return;
    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      matchCommand: (candidate) => threadJumpIndexFromCommand(candidate) !== null,
      readContext: () => threadShortcutContext(route),
    });
    const index = threadJumpIndexFromCommand(command ?? "");
    if (index === null || blockConfirmationShortcut(event)) return;
    const target = jumps[index];
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    open(target);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listen after focused widgets have claimed their shortcuts
  useEffect(() => {
    const listener = (event: KeyboardEvent) => jump(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  const hint = (target: HubTarget) =>
    showHints && target.command ? shortcutLabelForCommand(keybindings, target.command) : null;
  return { open, hint };
}
