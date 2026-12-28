import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  bucketProjectHubThreads,
  type ProjectHubThreadBucket,
} from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, MessageSquareIcon, OrbitIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { formatHubTimestamp } from "./projectHubUtils";

const SEARCH_INPUT_THRESHOLD = 6;

export interface ExpandedArtifactThreadOption {
  readonly thread: EnvironmentThreadShell;
  readonly bucket: ProjectHubThreadBucket;
  readonly isArtifactAuthor: boolean;
}

export interface ExpandedArtifactThreadGroups {
  readonly artifactAuthor: ExpandedArtifactThreadOption | null;
  readonly activeThreads: ReadonlyArray<ExpandedArtifactThreadOption>;
  readonly settledThreads: ReadonlyArray<ExpandedArtifactThreadOption>;
  readonly selectableWorkerCount: number;
}

export function resolveSelectableExpandedWorkerThreads(
  projectThreads: ReadonlyArray<EnvironmentThreadShell>,
  coordinatorThreadId: ThreadId | null,
): ReadonlyMap<ThreadId, EnvironmentThreadShell> {
  const { visible } = bucketProjectHubThreads(projectThreads, { coordinatorThreadId });
  return new Map(visible.map((thread) => [thread.id, thread] as const));
}

export function orderExpandedArtifactThreads(
  projectThreads: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    readonly coordinatorThreadId: ThreadId | null;
    readonly artifactAuthorThreadId: ThreadId | null;
    readonly query?: string | null | undefined;
  },
): ExpandedArtifactThreadGroups {
  const unfiltered = bucketProjectHubThreads(projectThreads, {
    coordinatorThreadId: options.coordinatorThreadId,
  });
  const buckets = bucketProjectHubThreads(projectThreads, {
    coordinatorThreadId: options.coordinatorThreadId,
    query: options.query,
  });

  const authorId =
    options.artifactAuthorThreadId !== null &&
    options.artifactAuthorThreadId !== options.coordinatorThreadId
      ? options.artifactAuthorThreadId
      : null;

  const activeOrdered: ReadonlyArray<ExpandedArtifactThreadOption> = [
    ...buckets.waiting.map((thread) => ({
      thread,
      bucket: "waiting" as const,
      isArtifactAuthor: thread.id === authorId,
    })),
    ...buckets.working.map((thread) => ({
      thread,
      bucket: "working" as const,
      isArtifactAuthor: thread.id === authorId,
    })),
    ...buckets.idle.map((thread) => ({
      thread,
      bucket: "idle" as const,
      isArtifactAuthor: thread.id === authorId,
    })),
    ...buckets.reminder.map((thread) => ({
      thread,
      bucket: "reminder" as const,
      isArtifactAuthor: thread.id === authorId,
    })),
  ];

  const settledOrdered: ReadonlyArray<ExpandedArtifactThreadOption> = buckets.settled.map(
    (thread) => ({
      thread,
      bucket: "settled" as const,
      isArtifactAuthor: thread.id === authorId,
    }),
  );

  const artifactAuthor =
    authorId === null
      ? null
      : (activeOrdered.find((entry) => entry.isArtifactAuthor) ??
        settledOrdered.find((entry) => entry.isArtifactAuthor) ??
        null);

  return {
    artifactAuthor,
    activeThreads:
      artifactAuthor === null
        ? activeOrdered
        : activeOrdered.filter((entry) => entry.thread.id !== artifactAuthor.thread.id),
    settledThreads:
      artifactAuthor === null
        ? settledOrdered
        : settledOrdered.filter((entry) => entry.thread.id !== artifactAuthor.thread.id),
    selectableWorkerCount: unfiltered.visible.length,
  };
}

function ThreadStatusIndicator({ bucket }: { readonly bucket: ProjectHubThreadBucket }) {
  if (bucket === "working") {
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
        <Spinner size="xs" />
      </span>
    );
  }
  const dotClass =
    bucket === "waiting"
      ? "bg-warning"
      : bucket === "reminder"
        ? "bg-info/70"
        : bucket === "settled"
          ? "bg-muted-foreground/40"
          : "bg-primary/60";
  return (
    <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
      <span className={cn("size-2 rounded-full", dotClass)} />
    </span>
  );
}

export function ExpandedArtifactThreadPicker({
  projectThreads,
  coordinatorThreadId,
  selectedWorkerThread,
  artifactAuthorThreadId,
  onSelectThread,
}: {
  readonly projectThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly coordinatorThreadId: ThreadId | null;
  readonly selectedWorkerThread: EnvironmentThreadShell | null;
  readonly artifactAuthorThreadId: ThreadId | null;
  readonly onSelectThread: (threadId: ThreadId | null) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [query, setQuery] = useState("");

  const coordinatorLabel = gt`Coordinator`;
  const activeLabel = selectedWorkerThread?.title ?? coordinatorLabel;
  const normalizedQuery = query.trim().toLowerCase();
  const showCoordinatorOption =
    normalizedQuery.length === 0 || coordinatorLabel.toLowerCase().includes(normalizedQuery);
  const isCoordinatorArtifactAuthor =
    coordinatorThreadId !== null && artifactAuthorThreadId === coordinatorThreadId;

  const { artifactAuthor, activeThreads, settledThreads, selectableWorkerCount } =
    orderExpandedArtifactThreads(projectThreads, {
      coordinatorThreadId,
      artifactAuthorThreadId,
      query,
    });

  const showSearch = selectableWorkerCount >= SEARCH_INPUT_THRESHOLD;
  const hasAnyResults =
    showCoordinatorOption ||
    artifactAuthor !== null ||
    activeThreads.length > 0 ||
    settledThreads.length > 0;
  // Base UI focuses a Menu.List on click open; keep small menus without a filter as they were.
  const Items = showSearch ? MenuPrimitive.List : Fragment;

  const menu = (
    <Menu
      onOpenChange={(open) => {
        if (!open) setQuery("");
      }}
    >
      <MenuTrigger
        aria-label={gt`Switch chat thread (${{ thread: activeLabel }})`}
        render={<Button size="xs" variant="outline" className="min-w-0 max-w-full" />}
      >
        {selectedWorkerThread === null ? (
          <OrbitIcon aria-hidden="true" />
        ) : (
          <MessageSquareIcon aria-hidden="true" />
        )}
        <span className="max-w-44 truncate">{activeLabel}</span>
        <ChevronDownIcon aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup align="start" className="w-72">
        {showSearch ? (
          <MenuSearchInput
            autoFocus
            render={<MenuPrimitive.Input />}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt`Filter threads...`}
            aria-label={gt`Filter project threads`}
          />
        ) : null}
        <Items>
          {showCoordinatorOption ? (
            <MenuItem onClick={() => onSelectThread(null)}>
              <CheckIcon
                aria-hidden="true"
                className={selectedWorkerThread === null ? "opacity-100" : "opacity-0"}
              />
              <OrbitIcon aria-hidden="true" />
              <MenuItemLabel>{coordinatorLabel}</MenuItemLabel>
              {isCoordinatorArtifactAuthor ? (
                <span className="ms-auto flex shrink-0 items-center ps-2">
                  <Badge variant="info" size="sm">
                    <T context="badge for the thread that produced or updated this artifact">
                      Artifact author
                    </T>
                  </Badge>
                </span>
              ) : null}
            </MenuItem>
          ) : null}

          {artifactAuthor !== null ? (
            <MenuItem onClick={() => onSelectThread(artifactAuthor.thread.id)}>
              <CheckIcon
                aria-hidden="true"
                className={
                  selectedWorkerThread?.id === artifactAuthor.thread.id
                    ? "opacity-100"
                    : "opacity-0"
                }
              />
              <ThreadStatusIndicator bucket={artifactAuthor.bucket} />
              <MenuItemLabel>{artifactAuthor.thread.title}</MenuItemLabel>
              <span className="ms-auto flex shrink-0 items-center ps-2">
                <Badge variant="info" size="sm">
                  <T context="badge for the thread that produced or updated this artifact">
                    Artifact author
                  </T>
                </Badge>
              </span>
            </MenuItem>
          ) : null}

          {activeThreads.length > 0 ? (
            <>
              {showCoordinatorOption || artifactAuthor !== null ? <MenuSeparator /> : null}
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Project threads</T>
                </MenuGroupLabel>
                {activeThreads.map((entry) => (
                  <MenuItem key={entry.thread.id} onClick={() => onSelectThread(entry.thread.id)}>
                    <CheckIcon
                      aria-hidden="true"
                      className={
                        selectedWorkerThread?.id === entry.thread.id ? "opacity-100" : "opacity-0"
                      }
                    />
                    <ThreadStatusIndicator bucket={entry.bucket} />
                    <MenuItemLabel>{entry.thread.title}</MenuItemLabel>
                    <MenuItemDetail>
                      {formatHubTimestamp(entry.thread.updatedAt, resolveMessage)}
                    </MenuItemDetail>
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          ) : null}

          {settledThreads.length > 0 ? (
            <>
              {showCoordinatorOption || artifactAuthor !== null || activeThreads.length > 0 ? (
                <MenuSeparator />
              ) : null}
              <MenuGroup>
                <MenuGroupLabel>
                  <T context="project hub thread group">Settled</T>
                </MenuGroupLabel>
                {settledThreads.map((entry) => (
                  <MenuItem key={entry.thread.id} onClick={() => onSelectThread(entry.thread.id)}>
                    <CheckIcon
                      aria-hidden="true"
                      className={
                        selectedWorkerThread?.id === entry.thread.id ? "opacity-100" : "opacity-0"
                      }
                    />
                    <ThreadStatusIndicator bucket={entry.bucket} />
                    <MenuItemLabel>{entry.thread.title}</MenuItemLabel>
                    <MenuItemDetail>
                      {formatHubTimestamp(entry.thread.updatedAt, resolveMessage)}
                    </MenuItemDetail>
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          ) : null}

          {!hasAnyResults ? (
            <div className="px-2 py-2 text-center text-xs text-muted-foreground">
              <T>No matching threads</T>
            </div>
          ) : null}
        </Items>
      </MenuPopup>
    </Menu>
  );

  return (
    <div className="min-w-0 max-w-full">
      {showSearch ? (
        <MenuPrimitive.FilterProvider filter={null}>{menu}</MenuPrimitive.FilterProvider>
      ) : (
        menu
      )}
    </div>
  );
}
