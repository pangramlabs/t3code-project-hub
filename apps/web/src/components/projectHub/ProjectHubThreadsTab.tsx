import { HubBrowserButton } from "./HubBrowser";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  bucketProjectHubThreadEntries,
  indexThreadShellsByScopedKey,
  joinProjectHubThreads,
  resolveProjectHubThreadEntryKey,
  resolveProjectHubThreadEntryRef,
  resolveProjectHubThreadEntryTitle,
  resolveProjectHubThreadEntryUpdatedAt,
  scopedHubThreadKey,
  type ProjectHubThreadBucket,
  type ProjectHubThreadEntry,
} from "@t3tools/client-runtime/project-hub-threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ProjectArtifactMeta,
  ProjectBoardTask,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileTextIcon,
  GitBranchIcon,
  ImageIcon,
  LayoutIcon,
  PinIcon,
  SearchIcon,
  Undo2Icon,
} from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { useThreadActions } from "../../hooks/useThreadActions";
import {
  useServerConfigs,
  useThreadShells,
  useThreadShellsForProjectRefs,
} from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied, useEnvironmentsWithScope } from "../../state/session";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { artifactKindLabel, formatHubTimestamp, formatTimerSchedule } from "./projectHubUtils";

function artifactKindIcon(kind: ProjectArtifactMeta["kind"]) {
  switch (kind) {
    case "html":
    case "canvas":
      return LayoutIcon;
    case "image":
      return ImageIcon;
    case "json":
    case "code_ref":
    case "file_ref":
      return FileCodeIcon;
    case "markdown":
      return FileTextIcon;
  }
}

function ThreadRow({
  entry,
  bucket,
  claimedTasks,
  artifacts,
  canSettleOrUnsettle,
  isSettlementBusy,
  onSelectThread,
  onSettleThread,
  onUnsettleThread,
  onOpenArtifact,
}: {
  readonly entry: ProjectHubThreadEntry;
  readonly bucket: ProjectHubThreadBucket;
  readonly claimedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly artifacts: ReadonlyArray<ProjectArtifactMeta>;
  readonly canSettleOrUnsettle: boolean;
  readonly isSettlementBusy: boolean;
  readonly onSelectThread: (ref: ScopedThreadRef) => void;
  readonly onSettleThread: (entry: ProjectHubThreadEntry) => void;
  readonly onUnsettleThread: (entry: ProjectHubThreadEntry) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const ref = resolveProjectHubThreadEntryRef(entry);
  const title = resolveProjectHubThreadEntryTitle(entry);
  const updatedAt = resolveProjectHubThreadEntryUpdatedAt(entry);
  const liveShell = entry.kind === "local" ? entry.shell : entry.liveShell;
  const isRemote = entry.kind === "remote";
  const isOfflineRemote = isRemote && entry.reachability === "offline";
  const isUnavailableRemote = isRemote && entry.reachability === "unavailable";
  const showSettle =
    canSettleOrUnsettle &&
    (isUnavailableRemote
      ? entry.record.settledAt === null
      : bucket !== "settled" && (bucket !== "working" || isOfflineRemote));
  const showUnsettle = canSettleOrUnsettle && bucket === "settled" && !isUnavailableRemote;
  const showLabeledAction =
    bucket === "idle" || bucket === "settled" || isOfflineRemote || isUnavailableRemote;

  const statusDotClass =
    bucket === "waiting"
      ? "bg-warning"
      : bucket === "working"
        ? "bg-info"
        : bucket === "reminder"
          ? "bg-info/70"
          : bucket === "settled"
            ? "bg-muted-foreground/40"
            : "bg-primary/60";

  return (
    <div
      data-hub-thread-row={ref.threadId}
      data-hub-thread-env={ref.environmentId}
      data-hub-thread-remote={isRemote ? "true" : "false"}
      className="group flex flex-col gap-1.5 px-2.5 py-2 transition-colors hover:bg-card"
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
          onClick={() => onSelectThread(ref)}
        >
          <span className="mt-1 flex size-3.5 shrink-0 items-center justify-center">
            {bucket === "working" && !isOfflineRemote ? (
              <Spinner size="xs" />
            ) : (
              <span className={cn("size-2 rounded-full", statusDotClass)} />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{title}</span>
              {isRemote ? (
                <Badge variant={isOfflineRemote ? "warning" : "outline"} size="sm">
                  {isOfflineRemote
                    ? gt`${{ machine: entry.environmentLabel }} · Offline`
                    : entry.environmentLabel}
                </Badge>
              ) : null}
            </span>
            {liveShell?.branch ? (
              <span className="mt-0.5 flex items-center gap-1 truncate text-xs text-muted-foreground">
                <GitBranchIcon className="size-3 shrink-0" />
                <span className="truncate font-mono">{liveShell.branch}</span>
              </span>
            ) : null}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {bucket === "reminder" && liveShell?.snoozedUntil ? (
            <Badge variant="info" size="sm">
              <ClockIcon className="size-2.5" />
              {formatHubTimestamp(liveShell.snoozedUntil, resolveMessage)}
            </Badge>
          ) : null}
          <span className="text-xs tabular-nums text-muted-foreground">
            {formatHubTimestamp(updatedAt, resolveMessage)}
          </span>
          {showSettle ? (
            <div
              className={cn(
                "transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
                showLabeledAction ? "opacity-75" : "opacity-0",
              )}
            >
              <SharedTooltipTrigger
                render={
                  <Button
                    size={showLabeledAction ? "micro" : "icon-xs"}
                    variant="ghost-muted"
                    disabled={isSettlementBusy}
                    aria-label={gt`Settle ${{ title }}`}
                    onClick={() => onSettleThread(entry)}
                  />
                }
                label={
                  <>
                    <T>Settle thread</T>
                  </>
                }
              >
                <CheckIcon className={showLabeledAction ? undefined : "size-3"} />
                {showLabeledAction ? <T>Settle</T> : null}
              </SharedTooltipTrigger>
            </div>
          ) : showUnsettle ? (
            <div className="opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              <SharedTooltipTrigger
                render={
                  <Button
                    size="micro"
                    variant="ghost-muted"
                    disabled={isSettlementBusy}
                    aria-label={gt`Un-settle ${{ title }}`}
                    onClick={() => onUnsettleThread(entry)}
                  />
                }
                label={
                  <>
                    <T>Un-settle thread</T>
                  </>
                }
              >
                <Undo2Icon />
                <T>Un-settle</T>
              </SharedTooltipTrigger>
            </div>
          ) : null}
          {!isRemote ? (
            <span className="inline-flex opacity-0 transition-opacity group-hover:opacity-100 has-focus-visible:opacity-100">
              <HubBrowserButton threadId={ref.threadId} threadTitle={title} />
            </span>
          ) : null}
          {liveShell !== null ? (
            <Button
              size="icon-xs"
              variant="ghost"
              className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
              aria-label={gt`Open ${{ title }} full screen`}
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: ref.environmentId, threadId: ref.threadId }}
                />
              }
            >
              <ExternalLinkIcon className="size-3" />
            </Button>
          ) : null}
        </div>
      </div>

      {claimedTasks.length > 0 || (liveShell?.pullRequests.length ?? 0) > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-5.5">
          {claimedTasks.map((task) => (
            <Badge key={task.id} variant="warning" size="sm">
              #{task.seq} {task.title}
            </Badge>
          ))}
          {(liveShell?.pullRequests ?? []).slice(0, 3).map((pr) => {
            const prState = pr.snapshot?.state ?? "open";
            const checksFailed = pr.snapshot?.checksState === "failing";
            const PrIcon =
              prState === "merged"
                ? PullRequestGlyph.merged
                : prState === "closed"
                  ? PullRequestGlyph.closed
                  : pr.snapshot?.isDraft
                    ? PullRequestGlyph.draft
                    : PullRequestGlyph.pullRequest;
            const variant =
              prState === "merged"
                ? "success"
                : checksFailed
                  ? "destructive"
                  : prState === "closed"
                    ? "secondary"
                    : "outline";
            return (
              <a
                key={`${pr.repository}#${pr.number}`}
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex"
              >
                <Badge variant={variant} size="sm">
                  <PrIcon className="size-2.5" />#{pr.number}
                  {checksFailed ? ` (${gt`Checks failed`})` : ""}
                </Badge>
              </a>
            );
          })}
        </div>
      ) : null}

      {artifacts.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pl-5.5 pt-0.5">
          {artifacts.slice(0, 3).map((artifact) => {
            const KindIcon = artifactKindIcon(artifact.kind);
            return (
              <button
                key={artifact.id}
                type="button"
                onClick={() => onOpenArtifact(artifact.id)}
                className="flex max-w-44 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
              >
                <KindIcon className="size-3 shrink-0" />
                <span className="truncate">{artifact.title}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function ThreadGroupSection({
  title,
  count,
  dotClass,
  defaultOpen,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly dotClass: string;
  readonly defaultOpen: boolean;
  readonly children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0) return null;

  return (
    <section className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex cursor-pointer items-center justify-between gap-2 px-1 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="flex items-center gap-1.5">
          {open ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
          <span>{title}</span>
          <span className="tabular-nums opacity-70">{count}</span>
        </span>
        <span className={cn("size-1.5 rounded-full", dotClass)} />
      </button>
      {open ? <div className="divide-y divide-border/50">{children}</div> : null}
    </section>
  );
}

export function ProjectHubThreadsTab({
  environmentId,
  projectId,
  snapshot,
  threadEntries,
  onSelectThread,
  onOpenArtifact,
  onSwitchToAutomation,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly threadEntries?: ReadonlyArray<ProjectHubThreadEntry> | undefined;
  readonly onSelectThread: (ref: ScopedThreadRef) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
  readonly onSwitchToAutomation: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { settleThread, unsettleThread } = useThreadActions();
  const settleRemoteThread = useAtomCommand(serverEnvironment.projectHubSettleRemoteThread, {
    reportFailure: false,
  });
  const hasSettleRemoteThreadPermission = useAtomValue(
    serverEnvironment.projectHubSettleRemoteThread.permissionAtom(environmentId),
  );
  const canSettleRemoteRecord =
    snapshot.supportsRemoteThreads === true && hasSettleRemoteThreadPermission;
  const serverConfigs = useServerConfigs();
  const canTriageThread = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const canSettleLocal = serverConfigs.has(environmentId) && canTriageThread;
  const [searchQuery, setSearchQuery] = useState("");
  const [artifactsOpen, setArtifactsOpen] = useState(true);
  const [busyThreadKeys, setBusyThreadKeys] = useState<ReadonlySet<string>>(() => new Set());
  const pendingThreadKeysRef = useRef<Set<string>>(new Set());

  const projectThreads = useThreadShellsForProjectRefs([scopeProjectRef(environmentId, projectId)]);
  const allThreadShells = useThreadShells(
    threadEntries === undefined &&
      snapshot.supportsRemoteThreads === true &&
      (snapshot.remoteThreads?.length ?? 0) > 0,
  );
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const loadedShellEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const environments = useEnvironmentIdentities();
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const coordinatorThreadId = snapshot.config?.coordinatorThreadId ?? null;
  const query = searchQuery.trim().toLowerCase();

  const resolvedEntries: ReadonlyArray<ProjectHubThreadEntry> =
    threadEntries ??
    joinProjectHubThreads({
      hubEnvironmentId: environmentId,
      localShells: projectThreads,
      remoteThreads: snapshot.remoteThreads,
      supportsRemoteThreads: snapshot.supportsRemoteThreads,
      coordinatorThreadId,
      connectedEnvironmentIds: new Set(connectedEnvironmentIds),
      loadedShellEnvironmentIds,
      connectedShellsByKey:
        allThreadShells.length > 0 ? indexThreadShellsByScopedKey(allThreadShells) : undefined,
      environmentLabels: new Map(
        environments.map((environment) => [environment.environmentId, environment.label] as const),
      ),
    });

  const canOperateRemoteLiveShell = (entry: Extract<ProjectHubThreadEntry, { kind: "remote" }>) =>
    entry.liveShell !== null &&
    serverConfigs.has(entry.record.remoteEnvironmentId) &&
    operableEnvironmentIds.has(entry.record.remoteEnvironmentId);

  const canSettleEntry = (entry: ProjectHubThreadEntry): boolean => {
    if (entry.kind === "local") return canSettleLocal;
    if (canOperateRemoteLiveShell(entry)) return true;
    return canSettleRemoteRecord;
  };

  const handleSettleOrUnsettleEntry = async (entry: ProjectHubThreadEntry, settled: boolean) => {
    const entryKey = resolveProjectHubThreadEntryKey(entry);
    if (!canSettleEntry(entry) || pendingThreadKeysRef.current.has(entryKey)) return;
    pendingThreadKeysRef.current.add(entryKey);
    setBusyThreadKeys((prev) => {
      const next = new Set(prev);
      next.add(entryKey);
      return next;
    });
    const ref = resolveProjectHubThreadEntryRef(entry);
    let failedCause: unknown = null;
    if (entry.kind === "local") {
      const result = settled ? await settleThread(ref) : await unsettleThread(ref);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        failedCause = squashAtomCommandFailure(result);
      }
    } else if (canOperateRemoteLiveShell(entry)) {
      const liveResult = settled ? await settleThread(ref) : await unsettleThread(ref);
      if (liveResult._tag === "Failure" && !isAtomCommandInterrupted(liveResult)) {
        if (canSettleRemoteRecord) {
          const fallback = await settleRemoteThread({
            environmentId,
            input: {
              projectId,
              remoteEnvironmentId: entry.record.remoteEnvironmentId,
              remoteThreadId: entry.record.remoteThreadId,
              settled,
            },
          });
          if (fallback._tag === "Failure" && !isAtomCommandInterrupted(fallback)) {
            failedCause = squashAtomCommandFailure(fallback);
          }
        } else {
          failedCause = squashAtomCommandFailure(liveResult);
        }
      } else if (canSettleRemoteRecord) {
        // Keep the Hub's cached settlement state aligned if the remote machine later goes offline.
        void settleRemoteThread({
          environmentId,
          input: {
            projectId,
            remoteEnvironmentId: entry.record.remoteEnvironmentId,
            remoteThreadId: entry.record.remoteThreadId,
            settled,
          },
        });
      }
    } else if (canSettleRemoteRecord) {
      const result = await settleRemoteThread({
        environmentId,
        input: {
          projectId,
          remoteEnvironmentId: entry.record.remoteEnvironmentId,
          remoteThreadId: entry.record.remoteThreadId,
          settled,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        failedCause = squashAtomCommandFailure(result);
      }
    }
    pendingThreadKeysRef.current.delete(entryKey);
    setBusyThreadKeys((prev) => {
      if (!prev.has(entryKey)) return prev;
      const next = new Set(prev);
      next.delete(entryKey);
      return next;
    });
    if (failedCause !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: settled ? gt`Failed to settle thread` : gt`Failed to un-settle thread`,
          description: thrownErrorMessage(failedCause, resolveMessage) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const {
    waiting: waitingThreads,
    working: workingThreads,
    idle: idleThreads,
    reminder: reminderThreads,
    settled: settledThreads,
    visible: visibleThreads,
  } = bucketProjectHubThreadEntries(resolvedEntries, {
    query: searchQuery,
  });

  const activeArtifacts = [...snapshot.artifacts]
    .filter((artifact) => artifact.archivedAt === null)
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  const activeTimers = snapshot.timers.filter((timer) => timer.enabled);

  const claimedTasksByThreadKey = new Map<string, ProjectBoardTask[]>();
  for (const task of snapshot.tasks) {
    if (task.status === "claimed" && task.claimedByThreadId !== null) {
      const key = scopedHubThreadKey(
        task.targetEnvironmentId ?? environmentId,
        task.claimedByThreadId,
      );
      const existing = claimedTasksByThreadKey.get(key) ?? [];
      existing.push(task);
      claimedTasksByThreadKey.set(key, existing);
    }
  }

  const artifactsByThreadKey = new Map<string, ProjectArtifactMeta[]>();
  for (const artifact of activeArtifacts) {
    if (artifact.sourceThreadId !== null) {
      const key = scopedHubThreadKey(environmentId, artifact.sourceThreadId);
      const existing = artifactsByThreadKey.get(key) ?? [];
      existing.push(artifact);
      artifactsByThreadKey.set(key, existing);
    }
  }

  const renderRow = (entry: ProjectHubThreadEntry, bucket: ProjectHubThreadBucket) => {
    const key = resolveProjectHubThreadEntryKey(entry);
    return (
      <ThreadRow
        key={key}
        entry={entry}
        bucket={bucket}
        claimedTasks={claimedTasksByThreadKey.get(key) ?? []}
        artifacts={artifactsByThreadKey.get(key) ?? []}
        canSettleOrUnsettle={canSettleEntry(entry)}
        isSettlementBusy={busyThreadKeys.has(key)}
        onSelectThread={onSelectThread}
        onSettleThread={(target) => void handleSettleOrUnsettleEntry(target, true)}
        onUnsettleThread={(target) => void handleSettleOrUnsettleEntry(target, false)}
        onOpenArtifact={onOpenArtifact}
      />
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border/60 px-3 py-2">
        <div className="flex items-center gap-2">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            size="sm"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={gt`Search threads...`}
            aria-label={gt`Search project threads`}
          />
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-3">
          {activeArtifacts.length > 0 ? (
            <section className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setArtifactsOpen((prev) => !prev)}
                className="flex cursor-pointer items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {artifactsOpen ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                <span>
                  <T>Artifacts</T>
                </span>
                <span className="tabular-nums opacity-70">{activeArtifacts.length}</span>
              </button>

              {artifactsOpen ? (
                <div className="flex gap-2.5 overflow-x-auto pb-1">
                  {activeArtifacts.slice(0, 12).map((artifact) => {
                    const KindIcon = artifactKindIcon(artifact.kind);
                    return (
                      <button
                        key={artifact.id}
                        type="button"
                        data-threads-artifact-card={artifact.id}
                        onClick={() => onOpenArtifact(artifact.id)}
                        className="group relative flex w-44 shrink-0 cursor-pointer flex-col justify-between gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2 text-left transition-colors hover:border-foreground/30 hover:bg-accent/30"
                      >
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-medium text-foreground">
                              {artifact.title}
                            </span>
                            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                              {formatHubTimestamp(artifact.updatedAt, resolveMessage)}
                            </span>
                          </div>
                          <p className="line-clamp-2 text-2xs leading-snug text-muted-foreground">
                            {artifact.summary || artifact.slug}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                          <span className="flex items-center gap-1">
                            <KindIcon className="size-3 shrink-0" />
                            {artifactKindLabel(artifact.kind, resolveMessage)}
                          </span>
                          {artifact.pinned ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="flex items-center gap-0.5">
                                <PinIcon className="size-2.5 shrink-0" />
                                <T>Pinned</T>
                              </span>
                            </>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}

          <ThreadGroupSection
            title={gt`Waiting on you`}
            count={waitingThreads.length}
            dotClass="bg-warning"
            defaultOpen
          >
            {waitingThreads.map((entry) => renderRow(entry, "waiting"))}
          </ThreadGroupSection>

          <ThreadGroupSection
            title={gt`Working`}
            count={workingThreads.length}
            dotClass="bg-info"
            defaultOpen
          >
            {workingThreads.map((entry) => renderRow(entry, "working"))}
          </ThreadGroupSection>

          <ThreadGroupSection
            title={gt`Idle`}
            count={idleThreads.length}
            dotClass="bg-primary/60"
            defaultOpen
          >
            {idleThreads.map((entry) => renderRow(entry, "idle"))}
          </ThreadGroupSection>

          {reminderThreads.length > 0 || activeTimers.length > 0 ? (
            <ThreadGroupSection
              title={gt`Reminder set`}
              count={reminderThreads.length + activeTimers.length}
              dotClass="bg-info/70"
              defaultOpen
            >
              {reminderThreads.map((entry) => renderRow(entry, "reminder"))}
              {activeTimers.map((timer) => (
                <button
                  key={timer.id}
                  type="button"
                  onClick={onSwitchToAutomation}
                  className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-left transition-colors hover:bg-card"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <ClockIcon className="mt-0.5 size-3.5 shrink-0 text-info" />
                    <div className="min-w-0">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {timer.title}
                      </span>
                      {timer.promptHint ? (
                        <span className="block truncate text-xs text-muted-foreground">
                          {timer.promptHint}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <Badge variant="info" size="sm" className="shrink-0">
                    {timer.nextFireAt
                      ? formatHubTimestamp(timer.nextFireAt, resolveMessage)
                      : formatTimerSchedule(timer.schedule, resolveMessage)}
                  </Badge>
                </button>
              ))}
            </ThreadGroupSection>
          ) : null}

          <ThreadGroupSection
            title={gt`Settled`}
            count={settledThreads.length}
            dotClass="bg-muted-foreground/40"
            defaultOpen={false}
          >
            {settledThreads.map((entry) => renderRow(entry, "settled"))}
          </ThreadGroupSection>

          {visibleThreads.length === 0 && activeTimers.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
              <p className="text-sm font-medium text-foreground">
                {query.length > 0 ? (
                  <T>
                    No threads match <Var>{searchQuery}</Var>
                  </T>
                ) : (
                  <T>No worker threads yet</T>
                )}
              </p>
              <p className="max-w-xs text-xs text-muted-foreground">
                <T>
                  Ask the Coordinator on the left to kick off tasks, or click + above to start a
                  thread in this project.
                </T>
              </p>
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
