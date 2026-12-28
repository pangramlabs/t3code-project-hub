import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  bucketProjectHubThreads,
  type ProjectHubThreadBucket,
} from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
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
      return "bg-warning";
    case "working":
      return "bg-update";
    case "reminder":
      return "bg-update";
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
  readonly thread: EnvironmentThreadShell;
  readonly bucket: ProjectHubThreadBucket;
  readonly selected: boolean;
  readonly separated: boolean;
  readonly claimedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly providerDriver: string;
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
  const { thread, bucket } = props;
  const showTrailingSettle = bucket === "idle" && props.canSettleOrUnsettle;
  const showTrailingUnsettle = bucket === "settled" && props.canSettleOrUnsettle;

  const menuActions: MenuAction[] = [
    ...(props.canUnsnooze && bucket === "reminder" && thread.snoozedUntil != null
      ? [{ id: "unsnooze", title: gt`Wake thread`, image: "clock" }]
      : []),
    ...(props.canSettleOrUnsettle && bucket !== "settled" && bucket !== "working"
      ? [
          {
            id: "settle",
            title: gt({ context: "verb, thread action" })`Settle`,
            image: "checkmark",
          },
        ]
      : []),
    ...(props.canSettleOrUnsettle && bucket === "settled"
      ? [
          {
            id: "unsettle",
            title: gt({ context: "verb, thread action" })`Un-settle`,
            image: "arrow.uturn.backward",
          },
        ]
      : []),
    ...(props.canOperateThread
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
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          } satisfies MenuAction,
        ]
      : []),
    { id: "copy-thread-id", title: gt`Copy thread ID`, image: "doc.on.doc" },
    ...(props.canOperateThread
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
        copyTextWithHaptic(thread.id, { target: "thread-id" });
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
            accessibilityLabel={thread.title}
            actions={menuActions}
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: props.selected }}
              accessibilityLabel={thread.title}
              onPress={props.onSelect}
              className="flex-row items-start gap-2.5 active:opacity-70"
            >
              <View className="mt-1 size-4 shrink-0 items-center justify-center">
                {bucket === "working" ? (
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
                  {thread.title}
                </Text>

                <View className="flex-row flex-wrap items-center gap-1.5">
                  <View className="flex-row items-center gap-1">
                    <ProviderIcon
                      provider={props.providerDriver}
                      iconUrl={props.providerIconUrl}
                      size={12}
                    />
                    <Text textRole="micro" numberOfLines={1} className="text-foreground-muted">
                      {thread.modelSelection.model}
                    </Text>
                  </View>
                  {thread.branch ? (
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
                        {thread.branch}
                      </Text>
                    </View>
                  ) : null}
                  {bucket === "reminder" && thread.snoozedUntil ? (
                    <View className="flex-row items-center gap-1 rounded-full bg-update/15 px-1.5 py-0.5">
                      <SymbolView
                        name="clock"
                        size={10}
                        tintColorClassName="accent-update-foreground"
                      />
                      <Text textRole="micro" className="font-t3-medium text-update-foreground">
                        {formatHubTimestamp(thread.snoozedUntil, resolveMessage)}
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
            {formatHubTimestamp(thread.updatedAt, resolveMessage)}
          </Text>
          {showTrailingSettle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Settle ${{ title: thread.title }}`}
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
              accessibilityLabel={gt`Un-settle ${{ title: thread.title }}`}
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

      {props.claimedTasks.length > 0 || thread.pullRequests.length > 0 ? (
        <View className="flex-row flex-wrap items-center gap-1.5 pl-6">
          {props.claimedTasks.map((task) => (
            <View key={task.id} className="rounded-full bg-warning/15 px-2 py-0.5">
              <Text
                textRole="micro"
                numberOfLines={1}
                className="font-t3-medium text-warning-foreground"
              >
                #{task.seq} {task.title}
              </Text>
            </View>
          ))}
          {thread.pullRequests.slice(0, 3).map((pr) => {
            const prState = pr.snapshot?.state ?? "open";
            const checksFailed = pr.snapshot?.checksState === "failing";
            return (
              <View
                key={`${pr.repository}#${pr.number}`}
                className={cn(
                  "flex-row items-center gap-1 rounded-full px-2 py-0.5",
                  checksFailed
                    ? "bg-danger/15"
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
  readonly snapshot: ProjectHubSnapshot;
  readonly workerThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedThreadId: ThreadId | null;
  readonly scrollsToTop?: boolean;
  readonly onSelectThread: (threadId: ThreadId) => void;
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
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const rowPermissionsByEnvironmentId = useAtomValue(threadRowPermissionsAtom);
  const [searchQuery, setSearchQuery] = useState("");
  const [busyThreadId, setBusyThreadId] = useState<ThreadId | null>(null);

  const coordinatorThreadId = props.snapshot.config?.coordinatorThreadId ?? null;
  const buckets = bucketProjectHubThreads(props.workerThreads, {
    coordinatorThreadId,
    query: searchQuery,
  });

  const activeTimers = props.snapshot.timers.filter((timer) => timer.enabled);

  const claimedTasksByThreadId = new Map<string, ProjectBoardTask[]>();
  for (const task of props.snapshot.tasks) {
    if (task.status === "claimed" && task.claimedByThreadId !== null) {
      const existing = claimedTasksByThreadId.get(task.claimedByThreadId) ?? [];
      existing.push(task);
      claimedTasksByThreadId.set(task.claimedByThreadId, existing);
    }
  }

  const handleSettle = async (thread: EnvironmentThreadShell) => {
    setBusyThreadId(thread.id);
    await settleThread(thread);
    setBusyThreadId((current) => (current === thread.id ? null : current));
  };

  const handleUnsettle = async (thread: EnvironmentThreadShell) => {
    setBusyThreadId(thread.id);
    await unsettleThread(thread);
    setBusyThreadId((current) => (current === thread.id ? null : current));
  };

  const handleUnsnooze = async (thread: EnvironmentThreadShell) => {
    setBusyThreadId(thread.id);
    await unsnoozeThread(thread);
    setBusyThreadId((current) => (current === thread.id ? null : current));
  };

  const renderBucketRows = (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    bucket: ProjectHubThreadBucket,
  ) =>
    threads.map((thread, index) => {
      const rowPermissions =
        rowPermissionsByEnvironmentId.get(thread.environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
      const canTriage = rowPermissions.canOperateThread || rowPermissions.triageOnly;
      const settlementSupported = listEnvironments.settlementEnvironmentIds.has(
        thread.environmentId,
      );
      const snoozeSupported = listEnvironments.snoozeEnvironmentIds.has(thread.environmentId);
      const providers = listEnvironments.providersByEnvironmentId.get(thread.environmentId);
      const providerInstanceId =
        thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
      const providerSnapshot = providers?.find(
        (candidate) => candidate.instanceId === providerInstanceId,
      );
      return (
        <WorkerThreadRow
          key={thread.id}
          thread={thread}
          bucket={bucket}
          selected={props.selectedThreadId === thread.id}
          separated={index > 0}
          claimedTasks={claimedTasksByThreadId.get(thread.id) ?? []}
          providerDriver={providerSnapshot?.driver ?? providerInstanceId}
          providerIconUrl={providerSnapshot?.iconUrl}
          busy={busyThreadId === thread.id}
          canSettleOrUnsettle={settlementSupported && canTriage}
          canUnsnooze={snoozeSupported && canTriage}
          canOperateThread={rowPermissions.canOperateThread}
          onSelect={() => props.onSelectThread(thread.id)}
          onSettle={() => void handleSettle(thread)}
          onUnsettle={() => void handleUnsettle(thread)}
          onUnsnooze={() => void handleUnsnooze(thread)}
          onRename={() => renameThread(thread)}
          onArchive={() => void archiveThread(thread)}
          onDelete={() => confirmDeleteThread(thread)}
        />
      );
    });

  const trimmedQuery = searchQuery.trim();

  return (
    <View className="flex-1 bg-screen">
      <View className="border-b border-border-subtle bg-screen px-3 py-2">
        <View className="flex-row items-center gap-2 rounded-xl border border-border-subtle bg-card px-2.5 py-1.5">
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
          dotClassName="bg-warning"
          defaultOpen
        >
          {renderBucketRows(buckets.waiting, "waiting")}
        </ThreadGroupSection>

        <ThreadGroupSection
          title={gt`Working`}
          count={buckets.working.length}
          dotClassName="bg-update"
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
            dotClassName="bg-update"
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
