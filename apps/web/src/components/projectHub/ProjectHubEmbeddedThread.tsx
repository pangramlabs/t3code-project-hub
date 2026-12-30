import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ProjectHubThreadEntry } from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubRemoteThreadStatus } from "@t3tools/contracts/projectHub";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { RefreshCwIcon, ServerOffIcon, Settings2Icon } from "lucide-react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { LinkedThreadPane } from "../chat/LinkedThreadPane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { formatHubTimestamp } from "./projectHubUtils";

type RemoteProjectHubThreadEntry = Extract<ProjectHubThreadEntry, { kind: "remote" }>;

function remoteStatusLabel(
  status: ProjectHubRemoteThreadStatus,
  gt: ReturnType<typeof useGT>,
): string {
  switch (status) {
    case "working":
      return gt`Working`;
    case "waiting":
      return gt`Waiting on you`;
    case "idle":
      return gt`Idle`;
    case "completed":
      return gt`Completed`;
    case "failed":
      return gt`Failed`;
    case "cancelled":
      return gt`Cancelled`;
    case "settled":
      return gt`Settled`;
  }
}

export function ProjectHubEmbeddedThread({
  environmentId,
  threadId,
  hubEnvironmentId,
  remoteEntry,
  isCoordinatorThread,
  onRetryReachability,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly hubEnvironmentId?: EnvironmentId | undefined;
  readonly remoteEntry?: RemoteProjectHubThreadEntry | null | undefined;
  readonly isCoordinatorThread?: boolean | undefined;
  readonly onRetryReachability?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const shell = useQuietThreadShell(threadRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(environmentId);
  const viaEnvironmentId = hubEnvironmentId ?? environmentId;
  const isRemote = viaEnvironmentId !== environmentId;

  const openFull = () => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };

  if (isRemote && remoteEntry?.reachability === "via-link") {
    const surface = linkedThreadSurface({
      viaEnvironmentId,
      environmentId,
      threadId,
      label: remoteEntry.environmentLabel,
      title: remoteEntry.record.title || null,
    });
    return (
      <div data-hub-linked-thread-pane className="flex min-h-0 flex-1 flex-col">
        <LinkedThreadPane
          key={surface.id}
          panelRef={scopeThreadRef(viaEnvironmentId, threadId)}
          surface={surface}
          visible
        />
      </div>
    );
  }

  if (isRemote && remoteEntry?.reachability === "unavailable") {
    return (
      <div
        data-hub-unavailable-thread-card
        className="flex min-h-0 flex-1 items-center justify-center p-6"
      >
        <p className="text-xs text-muted-foreground" role="status">
          {gt`This thread is no longer available.`}
        </p>
      </div>
    );
  }

  const renderOfflineCard = () => {
    const machineLabel = remoteEntry?.environmentLabel ?? environmentId;
    const lastStatus = remoteEntry ? remoteStatusLabel(remoteEntry.record.lastStatus, gt) : null;
    const updatedLabel = remoteEntry
      ? formatHubTimestamp(remoteEntry.record.updatedAt, resolveMessage)
      : null;

    return (
      <div
        data-hub-offline-thread-card
        className="flex min-h-0 flex-1 items-center justify-center p-6"
      >
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerOffIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>
                <Var>{machineLabel}</Var> is offline
              </T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                This thread runs on <Var>{machineLabel}</Var>. Bring it online or connect to it to
                inspect and interact with the live conversation.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {lastStatus || updatedLabel ? (
              <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
                {lastStatus ? (
                  <Badge variant="outline" size="sm">
                    <T>
                      Last status: <Var>{lastStatus}</Var>
                    </T>
                  </Badge>
                ) : null}
                {updatedLabel ? (
                  <span className="tabular-nums">
                    <T>
                      Updated <Var>{updatedLabel}</Var>
                    </T>
                  </span>
                ) : null}
              </div>
            ) : null}
            {remoteEntry?.record.lastError ? (
              <p className="max-w-sm text-center text-xs text-muted-foreground">
                {remoteEntry.record.lastError}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {onRetryReachability ? (
                <Button size="sm" variant="outline" onClick={onRetryReachability}>
                  <RefreshCwIcon />
                  <T>Retry</T>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void navigate({ to: "/settings/connections" })}
              >
                <Settings2Icon />
                <T>Open Environments</T>
              </Button>
            </div>
          </EmptyContent>
        </Empty>
      </div>
    );
  };

  if (isRemote && remoteEntry?.reachability === "offline") {
    return renderOfflineCard();
  }

  if (shell !== null) {
    return (
      <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={environmentId}
              threadId={threadId}
              routeKind="server"
              embedded={panel}
              {...(isCoordinatorThread === true ? { isCoordinatorThread: true } : {})}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </div>
    );
  }

  if (isRemote) {
    return renderOfflineCard();
  }

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <p className="text-xs text-muted-foreground" role="status">
        {snapshotLoaded ? gt`This thread is no longer available.` : gt`Loading thread...`}
      </p>
    </div>
  );
}
