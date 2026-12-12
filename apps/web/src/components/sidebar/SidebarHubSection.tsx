import { DndContext, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { OrbitIcon, PlusIcon } from "lucide-react";
import { memo } from "react";
import { useHubJumps, type HubTarget, type useHubNavigation } from "../../hooks/useHubNavigation";
import { useProjectHubRouteKey } from "../../hooks/useProjectHubRouteKey";
import { openNewProjectHubDialog } from "../projectHub/NewProjectHubDialog";
import { useSidebarMobile } from "../ui/sidebar";
import { cn } from "~/lib/utils";
import type { SidebarHubEntry } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { useQuietThreadShell } from "../../state/entities";
import { resolveSidebarFolderDot } from "../Sidebar.logic";
import { FOLDER_DOT_CLASS_NAME, FOLDER_DOT_LABEL } from "./SidebarProjectFolderHeader";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
const noop = () => {};
// useSensor memoizes options by identity, so they live at module scope.
const HUB_SENSOR_OPTIONS = { distance: 6, onAttach: noop, onFinish: noop };
const HUB_DRAG_MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];

export function SidebarHubSection({
  navigation,
}: {
  navigation: ReturnType<typeof useHubNavigation>;
}) {
  const gt = useGT();
  const { targets, entries, canCreateNewHub } = navigation;
  const { open, hint } = useHubJumps(navigation);
  const activeKey = useProjectHubRouteKey();
  const allActive = useLocation({
    select: (location) =>
      location.pathname === "/all-hubs" ||
      (location.pathname === "/" &&
        !location.state.showThreads &&
        (navigation.shell.kind === "one" || navigation.shell.kind === "many")),
  });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const reorderHubs = useUiStateStore((store) => store.reorderHubs);
  const sensors = useSensors(useSensor(SidebarPointerSensor, HUB_SENSOR_OPTIONS));
  const keys = entries.map((entry) => entry.key);
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) reorderHubs(keys, String(active.id), String(over.id));
  };
  return (
    <section
      aria-label={gt({ context: "sidebar section listing Project Hubs" })`Hubs`}
      className="flex min-h-0 flex-1 flex-col px-2"
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-sidebar-border">
        <button
          type="button"
          aria-current={allActive ? "page" : undefined}
          className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md px-(--sidebar-row-content-inset) text-sm font-medium hover:bg-sidebar-row-hover aria-[current=page]:bg-sidebar-row-active"
          onClick={() => open(targets[0]!)}
        >
          <OrbitIcon aria-hidden className="size-4" />
          <T>All Hubs</T>
          <span className="ms-auto text-xs text-sidebar-muted-foreground">{hint(targets[0]!)}</span>
        </button>
        {canCreateNewHub ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            data-testid="sidebar-new-hub-button"
            aria-label={gt`New Project Hub`}
            title={gt`New Project Hub`}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              openNewProjectHubDialog({ preferredEnvironmentId: null });
            }}
          >
            <PlusIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={HUB_DRAG_MODIFIERS}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={keys} strategy={verticalListSortingStrategy}>
            <ul className="divide-y divide-sidebar-border">
              {entries.map((entry, index) => (
                <SidebarHubRow
                  key={entry.key}
                  entry={entry}
                  isActive={entry.key === activeKey}
                  target={targets[index + 1]!}
                  hint={hint(targets[index + 1]!)}
                  onOpen={open}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      </div>
    </section>
  );
}

const SidebarHubRow = memo(function SidebarHubRow(props: {
  entry: SidebarHubEntry;
  target: HubTarget;
  hint: string | null;
  isActive: boolean;
  onOpen: (target: HubTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { entry } = props;
  const coordinator = useQuietThreadShell(
    entry.coordinatorThreadId
      ? scopeThreadRef(entry.projectRef.environmentId, entry.coordinatorThreadId)
      : null,
  );
  const status = coordinator ? resolveSidebarFolderDot([coordinator]) : null;
  // Pointer only: the sidebar's other sortable lists have no keyboard reordering either.
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: entry.key,
  });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("h-8 list-none", isDragging && "relative z-10")}
    >
      <button
        type="button"
        data-testid="sidebar-hub-row"
        {...listeners}
        aria-current={props.isActive ? "page" : undefined}
        onClick={() => props.onOpen(props.target)}
        className={cn(
          "flex h-full w-full cursor-pointer items-center gap-2.5 rounded-md px-(--sidebar-row-content-inset) text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : "text-sidebar-foreground/90 hover:bg-sidebar-row-hover",
        )}
      >
        <ProjectFavicon
          project={entry.member}
          monogramTitle={entry.group.displayName}
          className="size-4 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate">
          {entry.group.displayName}
          {entry.environmentLabel ? (
            <span className="text-sidebar-muted-foreground"> · {entry.environmentLabel}</span>
          ) : null}
        </span>
        {status === "attention" || status === "failed" ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[status])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[status])}</span>
          </span>
        ) : null}
        {props.hint ? (
          <span className="text-xs text-sidebar-muted-foreground">{props.hint}</span>
        ) : entry.unreadCount > 0 ? (
          <span aria-label={entry.urgentCount > 0 ? gt`Urgent unread` : gt`Unread`}>
            <Badge variant={entry.urgentCount > 0 ? "destructive" : "warning"} size="sm">
              {entry.unreadCount}
            </Badge>
          </span>
        ) : null}
      </button>
    </li>
  );
});
