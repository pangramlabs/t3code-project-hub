import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { GlobeIcon, Maximize2Icon, XIcon } from "lucide-react";
import { createContext, lazy, type ReactNode, Suspense, use, useEffect, useState } from "react";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Button } from "../ui/button";

const HubPreview = lazy(() => import("./HubPreview"));
const OpenBrowser = createContext<((id: ThreadId) => void) | null>(null);

export function HubBrowserButton({
  threadId,
  onOpen,
  threadTitle,
  size = "icon-xs",
}: {
  threadId: ThreadId;
  onOpen?: () => void;
  threadTitle?: string;
  size?: "icon-xs" | "icon-sm";
}) {
  const open = use(OpenBrowser);
  const gt = useGT();
  if (!open) return null;
  return (
    <Button
      size={size}
      variant="ghost"
      title={gt`Open browser`}
      aria-label={
        threadTitle !== undefined
          ? gt`Open browser for ${{ title: threadTitle }}`
          : gt`Open browser`
      }
      onClick={() => {
        onOpen?.();
        open(threadId);
      }}
    >
      <GlobeIcon className={size === "icon-sm" ? "size-3.5" : undefined} />
    </Button>
  );
}

export function HubBrowserLayout({
  threads,
  currentThreadId,
  children,
}: {
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "id" | "title" | "environmentId" | "archivedAt" | "deletedAt">
  >;
  currentThreadId: ThreadId | null;
  children: ReactNode;
}) {
  const gt = useGT();
  const [id, open] = useState<ThreadId | null>(null);
  const thread = id && threads.find((t) => t.id === id && !t.archivedAt && !t.deletedAt);
  if (id && !thread) open(null);
  const { fits, observeRow } = useSplitFits(420 + 360);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen for the command palette while this Hub is mounted.
  useEffect(() => {
    const handleOpen = () => {
      if (currentThreadId) open(currentThreadId);
    };
    window.addEventListener("t3:hub-open-browser", handleOpen);
    return () => window.removeEventListener("t3:hub-open-browser", handleOpen);
  }, [currentThreadId]);
  return (
    <div ref={observeRow} className="flex min-h-0 min-w-0 flex-1">
      <OpenBrowser value={open}>
        <div className={thread && !fits ? "hidden" : "flex min-h-0 min-w-0 flex-1"}>{children}</div>
      </OpenBrowser>
      {thread ? (
        <ResizablePane
          as="aside"
          aria-label={gt`Browser`}
          resizable={fits}
          storageKey="t3code.projectHub.browserWidth"
          edge="left"
          defaultWidth={560}
          defaultWidthFraction={0.35}
          minWidth={360}
          maxWidth={1400}
          contentMinWidth={420}
          resizeLabel={gt`Resize browser`}
          className="flex flex-col border-s bg-background"
        >
          <div className="flex h-(--workspace-topbar-height) shrink-0 items-center gap-1.5 border-b px-3">
            <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="flex-1 truncate text-xs font-medium">{thread.title}</span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Open thread full screen`}
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: thread.environmentId, threadId: thread.id }}
                />
              }
            >
              <Maximize2Icon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Close browser pane`}
              onClick={() => open(null)}
            >
              <XIcon />
            </Button>
          </div>
          <Suspense fallback={null}>
            <HubPreview key={thread.id} environmentId={thread.environmentId} threadId={thread.id} />
          </Suspense>
        </ResizablePane>
      ) : null}
    </div>
  );
}
