import { useAtomValue } from "@effect/atom-react";
import { supportsProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import type { ProjectHubHomeQuestion } from "@t3tools/contracts/projectHub";
import { Link, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";

import { isElectron } from "../../env";
import { useHubNavigation } from "../../hooks/useHubNavigation";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import type { SidebarHubEntry } from "../../sidebarProjectGrouping";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ProjectFavicon } from "../ProjectFavicon";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { useHubDiscovery, useRetryHubDiscovery } from "./hubDiscovery";
import { InMotionList } from "./InMotionList";
import { NeedsYouList, type HomeRow, type LaneProps } from "./NeedsYouList";
import { openNewProjectHubDialog } from "./NewProjectHubDialog";
import { PrStacksSection } from "./PrStacksSection";

declare module "@tanstack/react-router" {
  interface HistoryState {
    showThreads?: boolean;
  }
}

export function HubDiscoveryStatus({
  kind,
  onRetry,
  onThreads,
}: {
  kind: "resolving" | "unavailable";
  onRetry: () => void;
  onThreads: () => void;
}) {
  return (
    <SidebarInset className="h-dvh items-center justify-center">
      <p role="status" className="text-sm text-muted-foreground">
        {kind === "resolving" ? <T>Loading…</T> : <T>Could not load Hubs</T>}
      </p>
      <div className="mt-3 flex gap-2">
        {kind === "unavailable" ? (
          <Button size="sm" onClick={onRetry}>
            <T>Try again</T>
          </Button>
        ) : null}
        <Button variant="outline" size="sm" onClick={onThreads}>
          <T>Threads</T>
        </Button>
      </div>
    </SidebarInset>
  );
}

export function AllHubsPage() {
  const gt = useGT();
  const { entries, canCreateNewHub, shell } = useHubNavigation();
  const router = useRouter();
  const retry = useRetryHubDiscovery();
  if (entries.length === 0 && (shell.kind === "resolving" || shell.kind === "unavailable")) {
    return (
      <HubDiscoveryStatus
        kind={shell.kind}
        onRetry={retry}
        onThreads={() => void router.navigate({ to: "/", state: { showThreads: true } })}
      />
    );
  }
  const create = () => openNewProjectHubDialog({ preferredEnvironmentId: null });
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`All Hubs`)}
      role="main"
      className="h-dvh min-h-0"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="flex-1 font-medium">
          <T>All Hubs</T>
        </h1>
        {canCreateNewHub && entries.length > 0 ? (
          <Button size="sm" variant="outline" onClick={create}>
            <PlusIcon aria-hidden />
            <T>New Hub</T>
          </Button>
        ) : null}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        {entries.length > 0 ? (
          <div className="@container mx-auto max-w-5xl px-4 py-5 sm:px-6">
            <HubActivity entries={entries} />
            <PrStacksSection entries={entries} />
            <h2 className="mt-7 border-b pb-2 text-sm font-medium text-muted-foreground">
              <T>Hubs</T>
            </h2>
            <ul className="divide-y">
              {entries.map(
                ({
                  key,
                  member,
                  group,
                  environmentLabel,
                  projectRef,
                  unreadCount,
                  urgentCount,
                }) => (
                  <li key={key} className="h-8">
                    <Link
                      to="/project-hub/$environmentId/$projectId"
                      params={projectRef}
                      search={{ tab: "inbox" }}
                      className="flex h-full items-center gap-3 px-2 text-sm hover:bg-muted focus-visible:outline-ring"
                    >
                      <ProjectFavicon project={member} className="size-4 shrink-0" />
                      <span className="truncate font-medium">{group.displayName}</span>
                      {environmentLabel && environmentLabel !== member.workspaceRoot ? (
                        <span className="truncate text-muted-foreground">{environmentLabel}</span>
                      ) : null}
                      <span className="min-w-0 flex-1 truncate text-end text-xs text-muted-foreground">
                        {member.workspaceRoot}
                      </span>
                      {unreadCount > 0 ? (
                        <span aria-label={urgentCount > 0 ? gt`Urgent unread` : gt`Unread`}>
                          <Badge variant={urgentCount > 0 ? "destructive" : "warning"} size="sm">
                            {unreadCount}
                          </Badge>
                        </span>
                      ) : null}
                      <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
                    </Link>
                  </li>
                ),
              )}
            </ul>
          </div>
        ) : shell.kind === "none" ? (
          <div className="mx-auto flex max-w-sm flex-col items-center gap-4 py-5 text-center text-sm">
            {canCreateNewHub ? (
              <>
                <p>
                  <T>
                    A Hub gives one project an always-on Coordinator, shared memory and a task
                    board.
                  </T>
                </p>
                <Button onClick={create}>
                  <T>Set up a Hub</T>
                </Button>
              </>
            ) : null}
            <Button variant="outline" render={<Link to="/" />}>
              <T>Threads</T>
            </Button>
          </div>
        ) : null}
      </div>
    </SidebarInset>
  );
}

const windowSize = 8;
type Held = Pick<HomeRow, "key" | "projectRef"> & { question: ProjectHubHomeQuestion };

function HubActivity({ entries }: { entries: SidebarHubEntry[] }) {
  const { shell, failed } = useHubDiscovery();
  const retry = useRetryHubDiscovery();
  const configs = useServerConfigs();
  const home = useAtomValue(serverEnvironment.projectHubHome);
  const [start, setStart] = useState(0);
  const offset = Math.min(start, Math.floor((entries.length - 1) / windowSize) * windowSize);
  const visible = entries.slice(offset, offset + windowSize);
  const unsupported = new Map(
    visible.flatMap(({ projectRef: { environmentId }, member }) => {
      const config = configs.get(environmentId);
      return config && !supportsProjectHubHome(config.environment.capabilities)
        ? [[environmentId, member.environmentLabel] as const]
        : [];
    }),
  );
  const previews = visible.filter(({ projectRef }) => !unsupported.has(projectRef.environmentId));
  const [paged, setPaged] = useState(false);
  const [held, setHeld] = useState<Held[]>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scope home reads and invalidations to the visible Hub window.
  useEffect(() => {
    const show = () => home.show(document.hidden ? [] : previews.map((entry) => entry.projectRef));
    show();
    document.addEventListener("visibilitychange", show);
    return () => document.removeEventListener("visibilitychange", show);
  }, [home, previews]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release subscriptions only on exit, not when discovery reorders entries.
  useEffect(() => {
    window.addEventListener("focus", home.focus);
    return () => {
      window.removeEventListener("focus", home.focus);
      home.show([]);
    };
  }, [home]);

  const pending = ({ projectRef, question }: Held) => {
    const { id: messageId, answerRevision } = question;
    const answer = home.answer({ ...projectRef, messageId, answerRevision });
    return answer.kind !== "idle" && answer.kind !== "acknowledged";
  };
  const rows = useSyncExternalStoreWithSelector(home.subscribe, home.getSnapshot, undefined, () =>
    previews.map(({ key, group, environmentLabel, projectRef }) => {
      const state = home.page(projectRef.environmentId);
      const hub =
        "page" in state
          ? state.page?.hubs.find((item) => item.projectId === projectRef.projectId)
          : undefined;
      const name = environmentLabel
        ? `${group.displayName} · ${environmentLabel}`
        : group.displayName;
      const retained = held.flatMap((item) => {
        if (
          item.key !== key ||
          state.kind === "idle" ||
          hub?.needs.some((q) => q.id === item.question.id)
        )
          return [];
        return pending(item) ? [item.question] : [];
      });
      return { key, name, projectRef, hub, retained, state, ready: state.kind === "ready" };
    }),
  );
  const windowComplete =
    !paged &&
    !unsupported.size &&
    !failed.length &&
    (shell.kind === "one" || shell.kind === "many") &&
    rows.every(
      ({ state, hub }) =>
        (state.kind === "ready" || state.kind === "loading") && hub && !hub.nextQ && !hub.nextT,
    );
  const emptyScope = !windowComplete ? "none" : entries.length <= windowSize ? "all" : "window";
  const coldLoading = rows.some(({ state }) => state.kind === "loading" && !state.page);
  const loadingWithoutHub = rows.some(({ state, hub }) => state.kind === "loading" && !hub);
  const more: LaneProps["more"] = (row, lane) => {
    home.more(row.projectRef, lane);
    if (home.page(row.projectRef.environmentId).kind === "loading") setPaged(true);
  };
  // A competing reply can remove a preview. Retain its context only while the controller owns an unsent answer.
  const retain = ({ key, projectRef }: HomeRow, question: ProjectHubHomeQuestion) => {
    const others = held.filter(
      (item) => (item.key !== key || item.question.id !== question.id) && pending(item),
    );
    setHeld([...others, { key, projectRef, question }]);
  };
  const navigate = (next: number) => {
    setPaged(false);
    setStart(next);
  };
  return (
    <div className="space-y-3 wrap-anywhere">
      <div role="status" className="space-y-1 text-xs text-muted-foreground empty:hidden">
        {shell.kind === "resolving" ? (
          <p>
            <T>Checking Hubs…</T>
          </p>
        ) : null}
        {failed.length ? (
          <div className="flex flex-wrap items-center gap-2">
            <T>Some Hubs are unavailable.</T>
            <Button size="xs" variant="outline" onClick={retry}>
              <T>Try again</T>
            </Button>
          </div>
        ) : null}
        {Array.from(unsupported, ([id, label]) => (
          <p key={id}>
            {label ? <span className="font-medium">{label} · </span> : null}
            <T>Update the server to see questions and active work across Hubs.</T>
          </p>
        ))}
        {rows.map(({ key, name, projectRef, state, hub }) => {
          if (state.kind === "loading") return null;
          if (state.kind === "ready" && hub) return null;
          const { environmentId } = projectRef;
          const fallback = state.kind === "ready" || state.kind === "idle";
          return (
            <div key={key} className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{name}</span>
              {state.kind === "ready" && !hub ? <T>Preview unavailable</T> : null}
              {fallback ? (
                <Link
                  className="underline underline-offset-2 hover:text-foreground"
                  to="/project-hub/$environmentId/$projectId"
                  params={projectRef}
                  search={{ tab: "inbox" }}
                >
                  <T>Open in Hub</T>
                </Link>
              ) : (
                <>
                  {state.kind === "stale" ? (
                    <T>Updates may be out of date.</T>
                  ) : (
                    <T>Could not load updates.</T>
                  )}
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      if (state.reason === "offline") retry();
                      home.refresh(environmentId);
                    }}
                  >
                    <T>Try again</T>
                  </Button>
                </>
              )}
            </div>
          );
        })}
      </div>
      {rows.length > 0 ? (
        <div className="grid gap-6 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:gap-10">
          <NeedsYouList
            rows={rows}
            emptyScope={emptyScope}
            coldLoading={coldLoading}
            more={more}
            home={home}
            retain={retain}
          />
          <InMotionList rows={rows} emptyScope={emptyScope} more={more} />
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {offset > 0 ? (
          <Button variant="outline" size="sm" onClick={() => navigate(offset - windowSize)}>
            <T>Previous Hubs</T>
          </Button>
        ) : null}
        {paged ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setPaged(false);
              for (const id of new Set(rows.map((row) => row.projectRef.environmentId)))
                home.refresh(id);
            }}
          >
            <T>Back to first page</T>
          </Button>
        ) : null}
        {entries.length > offset + windowSize ? (
          <Button variant="outline" size="sm" onClick={() => navigate(offset + windowSize)}>
            <T>Next Hubs</T>
          </Button>
        ) : null}
      </div>
      {loadingWithoutHub ? (
        <p role="status" className="sr-only">
          <T>Checking for updates…</T>
        </p>
      ) : null}
    </div>
  );
}
