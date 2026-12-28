import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";

export function ProjectHubEmbeddedThread({
  environmentId,
  threadId,
  isCoordinatorThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isCoordinatorThread?: boolean | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const shell = useQuietThreadShell(threadRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(environmentId);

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

  if (shell === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <p className="text-xs text-muted-foreground" role="status">
          {snapshotLoaded ? gt`This thread is no longer available.` : gt`Loading thread...`}
        </p>
      </div>
    );
  }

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
