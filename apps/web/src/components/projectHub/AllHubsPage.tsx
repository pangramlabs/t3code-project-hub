import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { isElectron } from "../../env";
import { useHubNavigation } from "../../hooks/useHubNavigation";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { ProjectFavicon } from "../ProjectFavicon";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { openNewProjectHubDialog } from "./NewProjectHubDialog";

export function AllHubsPage() {
  const gt = useGT();
  const { entries, canCreateNewHub } = useHubNavigation();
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
        <ul className="mx-auto max-w-4xl divide-y px-6 py-5">
          {entries.map(({ key, member, group, environmentLabel, projectRef, urgentCount }) => (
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
                {urgentCount > 0 ? (
                  <span aria-label={gt`Urgent unread`} className="text-destructive tabular-nums">
                    {urgentCount}
                  </span>
                ) : null}
                <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
        {entries.length === 0 ? (
          <div className="mx-auto flex max-w-sm flex-col items-center gap-4 text-center text-sm">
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
