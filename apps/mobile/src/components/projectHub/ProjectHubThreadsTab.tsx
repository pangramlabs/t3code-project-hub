import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  bucketProjectHubThreadEntries,
  joinProjectHubThreads,
  resolveProjectHubThreadEntryKey,
  resolveProjectHubThreadEntryRef,
  resolveProjectHubThreadEntryTitle,
  resolveProjectHubThreadEntryUpdatedAt,
  scopedHubThreadKey,
  type ProjectHubLaunchTarget,
  type ProjectHubThreadBucket,
  type ProjectHubThreadEntry,
} from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectBoardTask, ProjectHubSnapshot } from "@t3tools/contracts/projectHub";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { threadCanArchive } from "../../features/home/threadArchive";
import { useThreadListActions } from "../../features/home/useThreadListActions";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderIcon } from "../ProviderIcon";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { EmptyState } from "../ui/EmptyState";
import { Menu } from "../ui/Menu";
import { formatHubTimestamp } from "./projectHubUtils";

function bucketDotClassName(bucket: ProjectHubThreadBucket): string {
  switch (bucket) {
    case "waiting":
      return "bg-warning-foreground";
    case "working":
      return "bg-update-foreground";
    case "reminder":
      return "bg-update-foreground";
    case "settled":
      return "bg-foreground-muted";
    case "idle":
      return "bg-primary";
  }
}

function pullRequestIcon(state: string, isDraft: boolean | undefined): AppSymbolName {
  if (state === "merged") return PullRequestGlyph.merged;
  if (state === "closed") return PullRequestGlyph.closed;
  if (isDraft) return PullRequestGlyph.draft;
  return PullRequestGlyph.pullRequest;
}

function ThreadGroupSection(props: {
  readonly title: string;
  readonly count: number;
  readonly dotClassName: string;
  readonly defaultOpen: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(props.defaultOpen);
  if (props.count === 0) return null;

  return (
    <View className="gap-1.5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={props.title}
        onPress={() => setOpen((prev) => !prev)}
        className="flex-row items-center justify-between gap-2 px-1 py-1 active:opacity-70"
      >
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name={open ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
          <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
            {props.title}
          </Text>
          <View className="rounded-full bg-subtle px-1.5 py-0.5">
            <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
              {props.count}
            </Text>
          </View>
        </View>
        <View className={cn("size-2 rounded-full", props.dotClassName)} />
      </Pressable>
      {open ? (
        <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
          {props.children}
        </View>
      ) : null}
    </View>
  );
}

function WorkerThreadRow(props: {
  readonly entry: ProjectHubThreadEntry;
  readonly bucket: ProjectHubThreadBucket;
  readonly selected: boolean;
  readonly separated: boolean;
  readonly claimedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly providerDriver?: string | undefined;
  readonly providerIconUrl?: string | null | undefined;
  readonly busy: boolean;
  readonly canSettleOrUnsettle: boolean;
  readonly canUnsnooze: boolean;
  readonly canOperateThread: boolean;
  readonly onSelect: () => void;
  readonly onSettle: () => void;
  readonly onUnsettle: () => void;
  readonly onUnsnooze: () => void;
  readonly onRename: () => void;
  readonly onArchive: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { entry, bucket } = props;
  const ref = resolveProjectHubThreadEntryRef(entry);
  const title = resolveProjectHubThreadEntryTitle(entry);
  const updatedAt = resolveProjectHubThreadEntryUpdatedAt(entry);
  const liveShell = entry.kind === "local" ? entry.shell : entry.liveShell;
  const isRemote = entry.kind === "remote";
  const isOfflineRemote = isRemote && entry.reachability === "offline";
  const isUnavailableRemote = isRemote && entry.reachability === "unavailable";
  const canSettleEntry =
    props.canSettleOrUnsettle &&
    (isUnavailableRemote
      ? entry.record.settledAt === null
      : bucket !== "settled" && (bucket !== "working" || isOfflineRemote));
  const canUnsettleEntry =
    props.canSettleOrUnsettle && bucket === "settled" && !isUnavailableRemote;
  const showTrailingSettle =
    canSettleEntry && (bucket === "idle" || isOfflineRemote || isUnavailableRemote);
  const showTrailingUnsettle = canUnsettleEntry;

  const menuActions: MenuAction[] = [
    ...(liveShell !== null &&
    props.canUnsnooze &&
    bucket === "reminder" &&
    liveShell.snoozedUntil != null
      ? [{ id: "unsnooze", title: gt`Wake thread`, image: "clock" }]
      : []),
    ...(canSettleEntry
      ? [
          {
            id: "settle",
            title: gt({ context: "verb, thread action" })`Settle`,
            image: "checkmark",
          },
        ]
      : []),
    ...(canUnsettleEntry
      ? [
          {
            id: "unsettle",
            title: gt({ context: "verb, thread action" })`Un-settle`,
            image: "arrow.uturn.backward",
          },
        ]
      : []),
    ...(liveShell !== null && props.canOperateThread
      ? [
          {
            id: "rename",
            title: gt({ context: "verb, thread action" })`Rename`,
            image: "square.and.pencil",
          },
          {
            id: "archive",
            title: gt({ context: "verb, thread action" })`Archive`,
            image: "archivebox",
            attributes: { disabled: !threadCanArchive(liveShell.runtime) },
          } satisfies MenuAction,
        ]
      : []),
    { id: "copy-thread-id", title: gt`Copy thread ID`, image: "doc.on.doc" },
    ...(liveShell !== null && props.canOperateThread
      ? [
          {
            id: "delete",
            title: gt({ context: "verb, thread action" })`Delete`,
            image: "trash",
            attributes: { destructive: true },
          } satisfies MenuAction,
        ]
      : []),
  ];

  const handleMenuAction = ({
    nativeEvent,
  }: {
    readonly nativeEvent: { readonly event: string };
  }) => {
    switch (nativeEvent.event) {
      case "settle":
        props.onSettle();
        break;
      case "unsettle":
        props.onUnsettle();
        break;
      case "unsnooze":
        props.onUnsnooze();
        break;
      case "rename":
        props.onRename();
        break;
      case "archive":
        props.onArchive();
        break;
      case "delete":
        props.onDelete();
        break;
      case "copy-thread-id":
        copyTextWithHaptic(ref.threadId, { target: "thread-id" });
        break;
    }
  };

  return (
    <View
      className={cn(
        "gap-1.5 px-3 py-2.5",
        props.separated && "border-t border-border-subtle",
        props.selected && "bg-subtle/70",
      )}
    >
      <View className="flex-row items-start gap-2.5">
        <View className="min-w-0 flex-1">
          <Menu
            accessibilityLabel={title}
            actions={menuActions}
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: props.selected }}
              accessibilityLabel={title}
              onPress={props.onSelect}
              className="flex-row items-start gap-2.5 active:opacity-70"
            >
              <View className="mt-1 size-4 shrink-0 items-center justify-center">
                {bucket === "working" && !isOfflineRemote ? (
                  <AppActivityIndicator size="small" />
                ) : (
                  <View className={cn("size-2 rounded-full", bucketDotClassName(bucket))} />
                )}
              </View>

              <View className="min-w-0 flex-1 gap-1">
                <Text
                  textRole="footnote"
                  numberOfLines={2}
                  className={cn(
                    "font-t3-medium text-foreground",
                    props.selected && "font-t3-semibold",
                  )}
                >
                  {title}
                </Text>

                <View className="flex-row flex-wrap items-center gap-1.5">
                  {isRemote ? (
                    <View
                      className={cn(
                        "rounded-full px-1.5 py-0.5",
                        isOfflineRemote ? "bg-warning" : "bg-subtle",
                      )}
                    >
                      <Text
                        textRole="micro"
                        numberOfLines={1}
                        className={cn(
                          "font-t3-medium",
                          isOfflineRemote ? "text-warning-foreground" : "text-foreground-muted",
                        )}
                      >
                        {isOfflineRemote
                          ? gt`${{ machine: entry.environmentLabel }} · Offline`
                          : entry.environmentLabel}
                      </Text>
                    </View>
                  ) : null}
                  {liveShell !== null && props.providerDriver ? (
                    <View className="flex-row items-center gap-1">
                      <ProviderIcon
                        provider={props.providerDriver}
                        iconUrl={props.providerIconUrl}
                        size={12}
                      />
                      <Text textRole="micro" numberOfLines={1} className="text-foreground-muted">
                        {liveShell.modelSelection.model}
                      </Text>
                    </View>
                  ) : null}
                  {liveShell?.branch ? (
                    <View className="flex-row items-center gap-1">
                      <SymbolView
                        name="arrow.triangle.branch"
                        size={11}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text
                        textRole="micro"
                        numberOfLines={1}
                        className="max-w-[140px] font-mono text-foreground-muted"
                      >
                        {liveShell.branch}
                      </Text>
                    </View>
                  ) : null}
                  {bucket === "reminder" && liveShell?.snoozedUntil ? (
                    <View className="flex-row items-center gap-1 rounded-full bg-update px-1.5 py-0.5">
                      <SymbolView
                        name="clock"
                        size={10}
                        tintColorClassName="accent-update-foreground"
                      />
                      <Text textRole="micro" className="font-t3-medium text-update-foreground">
                        {formatHubTimestamp(liveShell.snoozedUntil, resolveMessage)}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </Pressable>
          </Menu>
        </View>

        <View className="shrink-0 items-end gap-1">
          <Text textRole="micro" className="text-foreground-muted">
            {formatHubTimestamp(updatedAt, resolveMessage)}
          </Text>
          {showTrailingSettle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Settle ${{ title }}`}
              disabled={props.busy}
              hitSlop={6}
              onPress={props.onSettle}
              className={cn(
                "rounded-full border border-border-subtle bg-screen px-2 py-0.5 active:opacity-70",
                props.busy && "opacity-45",
              )}
            >
              <Text textRole="micro" className="font-t3-medium text-foreground-muted">
                {gt({ context: "verb, marks a worker thread settled" })`Settle`}
              </Text>
            </Pressable>
          ) : showTrailingUnsettle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Un-settle ${{ title }}`}
              disabled={props.busy}
              hitSlop={6}
              onPress={props.onUnsettle}
              className={cn(
                "rounded-full border border-border-subtle bg-screen px-2 py-0.5 active:opacity-70",
                props.busy && "opacity-45",
              )}
            >
              <Text textRole="micro" className="font-t3-medium text-foreground-muted">
                {gt({ context: "verb, restores a settled worker thread" })`Un-settle`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {props.claimedTasks.length > 0 || (liveShell?.pullRequests.length ?? 0) > 0 ? (
        <View className="flex-row flex-wrap items-center gap-1.5 pl-6">
          {props.claimedTasks.map((task) => (
            <View key={task.id} className="rounded-full bg-warning px-2 py-0.5">
              <Text
                textRole="micro"
                numberOfLines={1}
                className="font-t3-medium text-warning-foreground"
              >
                #{task.seq} {task.title}
              </Text>
            </View>
          ))}
          {(liveShell?.pullRequests ?? []).slice(0, 3).map((pr) => {
            const prState = pr.snapshot?.state ?? "open";
            const checksFailed = pr.snapshot?.checksState === "failing";
            return (
              <View
                key={`${pr.repository}#${pr.number}`}
                className={cn(
                  "flex-row items-center gap-1 rounded-full px-2 py-0.5",
                  checksFailed
                    ? "bg-danger"
                    : prState === "merged"
                      ? "bg-adaptive-emerald-500-a12-a16"
                      : "bg-subtle",
                )}
              >
                <SymbolView
                  name={pullRequestIcon(prState, pr.snapshot?.isDraft)}
                  size={10}
                  tintColorClassName={
                    checksFailed ? "accent-danger-foreground" : "accent-foreground-muted"
                  }
                />
                <Text
                  textRole="micro"
                  className={cn(
                    "font-t3-medium",
                    checksFailed ? "text-danger-foreground" : "text-foreground-muted",
                  )}
                >
                  #{pr.number}
                  {checksFailed ? ` (${gt`Checks failed`})` : ""}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

export function ProjectHubThreadsTab(props: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly workerThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly threadEntries?: ReadonlyArray<ProjectHubThreadEntry> | undefined;
  readonly selectedThreadId?: ThreadId | null | undefined;
  readonly selectedThread?: ScopedThreadRef | null | undefined;
  readonly localEnvironmentLabel?: string | undefined;
  readonly remoteLaunchTargets?: ReadonlyArray<ProjectHubLaunchTarget> | undefined;
  readonly onStartLocalThread?: (() => void) | undefined;
  readonly onStartRemoteThread?: ((target: ProjectHubLaunchTarget) => void) | undefined;
  readonly scrollsToTop?: boolean;
  readonly onSelectThread: (ref: ScopedThreadRef) => void;
  readonly onSwitchToOverview: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const {
    archiveThread,
    confirmDeleteThread,
    renameThread,
    settleThread,
    unsettleThread,
    unsnoozeThread,
  } = useThreadListActions();
  const hubEnvironmentId = props.environmentId ?? props.workerThreads[0]?.environmentId ?? null;
  const hubProjectId = props.projectId ?? props.snapshot.projectId;
  const settleRemoteThread = useAtomCommand(serverEnvironment.projectHubSettleRemoteThread, {
    reportFailure: false,
  });
  const hasSettleRemoteThreadPermission = useAtomValue(
    serverEnvironment.projectHubSettleRemoteThread.permissionAtom(hubEnvironmentId),
  );
  const canSettleRemoteRecord =
    hubEnvironmentId !== null &&
    props.snapshot.supportsRemoteThreads === true &&
    hasSettleRemoteThreadPermission;
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const rowPermissionsByEnvironmentId = useAtomValue(threadRowPermissionsAtom);
  const [searchQuery, setSearchQuery] = useState("");
  const [busyThreadKey, setBusyThreadKey] = useState<string | null>(null);

  const coordinatorThreadId = props.snapshot.config?.coordinatorThreadId ?? null;
  const resolvedEntries: ReadonlyArray<ProjectHubThreadEntry> =
    props.threadEntries ??
    (hubEnvironmentId !== null
      ? joinProjectHubThreads({
          hubEnvironmentId,
          localShells: props.workerThreads,
          remoteThreads: props.snapshot.remoteThreads,
          supportsRemoteThreads: props.snapshot.supportsRemoteThreads,
          coordinatorThreadId,
        })
      : props.workerThreads
          .filter(
            (thread) =>
              thread.deletedAt === null &&
              thread.archivedAt === null &&
              (coordinatorThreadId === null || thread.id !== coordinatorThreadId),
          )
          .map((shell): ProjectHubThreadEntry => ({ kind: "local", shell })));

  const buckets = bucketProjectHubThreadEntries(resolvedEntries, {
    query: searchQuery,
  });

  const activeTimers = props.snapshot.timers.filter((timer) => timer.enabled);

  const claimedTasksByThreadKey = new Map<string, ProjectBoardTask[]>();
  for (const task of props.snapshot.tasks) {
    if (task.status === "claimed" && task.claimedByThreadId !== null) {
      const targetEnv = task.targetEnvironmentId ?? hubEnvironmentId;
      const key =
        targetEnv !== null
          ? scopedHubThreadKey(targetEnv, task.claimedByThreadId)
          : String(task.claimedByThreadId);
      const existing = claimedTasksByThreadKey.get(key) ?? [];
      existing.push(task);
      claimedTasksByThreadKey.set(key, existing);
    }
  }

  const handleSettle = async (entry: ProjectHubThreadEntry) => {
    const key = resolveProjectHubThreadEntryKey(entry);
    setBusyThreadKey(key);
    if (entry.kind === "local") {
      await settleThread(entry.shell);
    } else if (entry.liveShell !== null) {
      await settleThread(entry.liveShell);
      if (canSettleRemoteRecord && hubEnvironmentId !== null) {
        void settleRemoteThread({
          environmentId: hubEnvironmentId,
          input: {
            projectId: hubProjectId,
            remoteEnvironmentId: entry.record.remoteEnvironmentId,
            remoteThreadId: entry.record.remoteThreadId,
            settled: true,
          },
        });
      }
    } else if (canSettleRemoteRecord && hubEnvironmentId !== null) {
      await settleRemoteThread({
        environmentId: hubEnvironmentId,
        input: {
          projectId: hubProjectId,
          remoteEnvironmentId: entry.record.remoteEnvironmentId,
          remoteThreadId: entry.record.remoteThreadId,
          settled: true,
        },
      });
    }
    setBusyThreadKey((current) => (current === key ? null : current));
  };

  const handleUnsettle = async (entry: ProjectHubThreadEntry) => {
    const key = resolveProjectHubThreadEntryKey(entry);
    setBusyThreadKey(key);
    if (entry.kind === "local") {
      await unsettleThread(entry.shell);
    } else if (entry.liveShell !== null) {
      await unsettleThread(entry.liveShell);
      if (canSettleRemoteRecord && hubEnvironmentId !== null) {
        void settleRemoteThread({
          environmentId: hubEnvironmentId,
          input: {
            projectId: hubProjectId,
            remoteEnvironmentId: entry.record.remoteEnvironmentId,
            remoteThreadId: entry.record.remoteThreadId,
            settled: false,
          },
        });
      }
    } else if (canSettleRemoteRecord && hubEnvironmentId !== null) {
      await settleRemoteThread({
        environmentId: hubEnvironmentId,
        input: {
          projectId: hubProjectId,
          remoteEnvironmentId: entry.record.remoteEnvironmentId,
          remoteThreadId: entry.record.remoteThreadId,
          settled: false,
        },
      });
    }
    setBusyThreadKey((current) => (current === key ? null : current));
  };

  const handleUnsnooze = async (thread: EnvironmentThreadShell) => {
    const key = scopedHubThreadKey(thread.environmentId, thread.id);
    setBusyThreadKey(key);
    await unsnoozeThread(thread);
    setBusyThreadKey((current) => (current === key ? null : current));
  };

  const isSelectedEntry = (ref: ScopedThreadRef): boolean => {
    if (props.selectedThread != null) {
      return (
        props.selectedThread.environmentId === ref.environmentId &&
        props.selectedThread.threadId === ref.threadId
      );
    }
    return (
      props.selectedThreadId != null &&
      ref.threadId === props.selectedThreadId &&
      (hubEnvironmentId === null || ref.environmentId === hubEnvironmentId)
    );
  };

  const renderBucketRows = (
    entries: ReadonlyArray<ProjectHubThreadEntry>,
    bucket: ProjectHubThreadBucket,
  ) =>
    entries.map((entry, index) => {
      const ref = resolveProjectHubThreadEntryRef(entry);
      const key = resolveProjectHubThreadEntryKey(entry);
      const liveShell = entry.kind === "local" ? entry.shell : entry.liveShell;
      const rowPermissions =
        rowPermissionsByEnvironmentId.get(ref.environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
      const canTriage = rowPermissions.canOperateThread || rowPermissions.triageOnly;
      const settlementSupported = listEnvironments.settlementEnvironmentIds.has(ref.environmentId);
      const snoozeSupported = listEnvironments.snoozeEnvironmentIds.has(ref.environmentId);
      const canSettleOrUnsettle =
        entry.kind === "local"
          ? settlementSupported && canTriage
          : (liveShell !== null && settlementSupported && canTriage) || canSettleRemoteRecord;
      const providers = listEnvironments.providersByEnvironmentId.get(ref.environmentId);
      const providerInstanceId =
        liveShell !== null
          ? (liveShell.runtime?.providerInstanceId ?? liveShell.modelSelection.instanceId)
          : undefined;
      const providerSnapshot = providerInstanceId
        ? providers?.find((candidate) => candidate.instanceId === providerInstanceId)
        : undefined;
      return (
        <WorkerThreadRow
          key={key}
          entry={entry}
          bucket={bucket}
          selected={isSelectedEntry(ref)}
          separated={index > 0}
          claimedTasks={
            claimedTasksByThreadKey.get(key) ??
            claimedTasksByThreadKey.get(String(ref.threadId)) ??
            []
          }
          providerDriver={providerSnapshot?.driver ?? providerInstanceId}
          providerIconUrl={providerSnapshot?.iconUrl}
          busy={busyThreadKey === key}
          canSettleOrUnsettle={canSettleOrUnsettle}
          canUnsnooze={liveShell !== null && snoozeSupported && canTriage}
          canOperateThread={liveShell !== null && rowPermissions.canOperateThread}
          onSelect={() => props.onSelectThread(ref)}
          onSettle={() => void handleSettle(entry)}
          onUnsettle={() => void handleUnsettle(entry)}
          onUnsnooze={() => {
            if (liveShell) void handleUnsnooze(liveShell);
          }}
          onRename={() => {
            if (liveShell) renameThread(liveShell);
          }}
          onArchive={() => {
            if (!liveShell) return;
            void Promise.resolve(archiveThread(liveShell)).then((archived) => {
              if (
                archived &&
                entry.kind === "remote" &&
                canSettleRemoteRecord &&
                hubEnvironmentId !== null
              ) {
                void settleRemoteThread({
                  environmentId: hubEnvironmentId,
                  input: {
                    projectId: hubProjectId,
                    remoteEnvironmentId: entry.record.remoteEnvironmentId,
                    remoteThreadId: entry.record.remoteThreadId,
                    settled: true,
                  },
                });
              }
            });
          }}
          onDelete={() => {
            if (!liveShell) return;
            if (entry.kind === "remote" && canSettleRemoteRecord && hubEnvironmentId !== null) {
              confirmDeleteThread(liveShell, () => {
                void settleRemoteThread({
                  environmentId: hubEnvironmentId,
                  input: {
                    projectId: hubProjectId,
                    remoteEnvironmentId: entry.record.remoteEnvironmentId,
                    remoteThreadId: entry.record.remoteThreadId,
                    settled: true,
                  },
                });
              });
            } else {
              confirmDeleteThread(liveShell);
            }
          }}
        />
      );
    });

  const trimmedQuery = searchQuery.trim();
  const remoteLaunchTargets = props.remoteLaunchTargets ?? [];
  const showMachinePickerMenu =
    props.onStartLocalThread !== undefined &&
    props.onStartRemoteThread !== undefined &&
    remoteLaunchTargets.length > 0;
  const newThreadMenuActions: MenuAction[] = showMachinePickerMenu
    ? [
        {
          id: "local",
          title: gt`This machine`,
          ...(props.localEnvironmentLabel ? { subtitle: props.localEnvironmentLabel } : {}),
          image: "desktopcomputer",
        },
        ...remoteLaunchTargets.map((target) => ({
          id: `remote:${target.environmentId}:${target.projectId}`,
          title: target.environmentLabel,
          image: "laptopcomputer",
        })),
      ]
    : [];

  return (
    <View className="flex-1 bg-screen">
      <View className="flex-row items-center gap-2 border-b border-border-subtle bg-screen px-3 py-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2 rounded-xl border border-border-subtle bg-card px-2.5 py-1.5">
          <SymbolView
            name="magnifyingglass"
            size={14}
            tintColorClassName="accent-foreground-muted"
          />
          <AppTextInput
            accessibilityLabel={gt`Search project threads`}
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={gt`Search threads…`}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-0 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-0.5 text-sm text-foreground"
          />
          {searchQuery.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Clear search`}
              hitSlop={6}
              onPress={() => setSearchQuery("")}
              className="active:opacity-70"
            >
              <SymbolView
                name="xmark.circle.fill"
                size={15}
                tintColorClassName="accent-foreground-muted"
              />
            </Pressable>
          ) : null}
        </View>
        {showMachinePickerMenu ? (
          <Menu
            title={gt`New thread on…`}
            accessibilityLabel={gt`New thread on…`}
            actions={newThreadMenuActions}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "local") {
                props.onStartLocalThread?.();
                return;
              }
              const target = remoteLaunchTargets.find(
                (candidate) =>
                  `remote:${candidate.environmentId}:${candidate.projectId}` === nativeEvent.event,
              );
              if (target) props.onStartRemoteThread?.(target);
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`New thread on…`}
              hitSlop={6}
              className="size-8 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-card active:opacity-70"
            >
              <SymbolView name="plus" size={14} tintColorClassName="accent-foreground" />
            </Pressable>
          </Menu>
        ) : props.onStartLocalThread ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`New thread`}
            hitSlop={6}
            onPress={props.onStartLocalThread}
            className="size-8 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-card active:opacity-70"
          >
            <SymbolView name="plus" size={14} tintColorClassName="accent-foreground" />
          </Pressable>
        ) : null}
      </View>

      <ScrollView
        className="flex-1 bg-screen"
        contentContainerClassName="gap-4 px-3 py-3 pb-10"
        keyboardShouldPersistTaps="handled"
        scrollsToTop={props.scrollsToTop ?? true}
      >
        <ThreadGroupSection
          title={gt`Waiting on you`}
          count={buckets.waiting.length}
          dotClassName="bg-warning-foreground"
          defaultOpen
        >
          {renderBucketRows(buckets.waiting, "waiting")}
        </ThreadGroupSection>

        <ThreadGroupSection
          title={gt`Working`}
          count={buckets.working.length}
          dotClassName="bg-update-foreground"
          defaultOpen
        >
          {renderBucketRows(buckets.working, "working")}
        </ThreadGroupSection>

        <ThreadGroupSection
          title={gt`Idle`}
          count={buckets.idle.length}
          dotClassName="bg-primary"
          defaultOpen
        >
          {renderBucketRows(buckets.idle, "idle")}
        </ThreadGroupSection>

        {buckets.reminder.length > 0 || activeTimers.length > 0 ? (
          <ThreadGroupSection
            title={gt`Reminder set`}
            count={buckets.reminder.length + activeTimers.length}
            dotClassName="bg-update-foreground"
            defaultOpen
          >
            {renderBucketRows(buckets.reminder, "reminder")}
            {activeTimers.map((timer, index) => (
              <Pressable
                key={timer.id}
                accessibilityRole="button"
                accessibilityLabel={timer.title}
                onPress={props.onSwitchToOverview}
                className={cn(
                  "flex-row items-center justify-between gap-2.5 px-3 py-2.5 active:opacity-70",
                  (buckets.reminder.length > 0 || index > 0) && "border-t border-border-subtle",
                )}
              >
                <View className="min-w-0 flex-1 flex-row items-start gap-2">
                  <SymbolView
                    name="clock"
                    size={14}
                    tintColorClassName="accent-update-foreground"
                  />
                  <View className="min-w-0 flex-1">
                    <Text
                      textRole="footnote"
                      numberOfLines={1}
                      className="font-t3-medium text-foreground"
                    >
                      {timer.title}
                    </Text>
                    {timer.promptHint ? (
                      <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                        {timer.promptHint}
                      </Text>
                    ) : null}
                  </View>
                </View>
                {timer.nextFireAt ? (
                  <Text textRole="micro" className="shrink-0 text-update-foreground">
                    {formatHubTimestamp(timer.nextFireAt, resolveMessage)}
                  </Text>
                ) : null}
              </Pressable>
            ))}
          </ThreadGroupSection>
        ) : null}

        <ThreadGroupSection
          title={gt`Settled`}
          count={buckets.settled.length}
          dotClassName="bg-foreground-muted"
          defaultOpen={false}
        >
          {renderBucketRows(buckets.settled, "settled")}
        </ThreadGroupSection>

        {buckets.visible.length === 0 && activeTimers.length === 0 ? (
          <View className="py-8">
            <EmptyState
              title={
                trimmedQuery.length > 0
                  ? gt`No threads match “${{ query: searchQuery }}”`
                  : gt`No worker threads yet`
              }
              detail={
                trimmedQuery.length > 0
                  ? gt`Try a different title or branch search for “${{ query: trimmedQuery }}”.`
                  : gt`Ask the Coordinator to kick off tasks or delegate work in this project.`
              }
            />
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
