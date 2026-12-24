import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  buildMemoryFileTree,
  expandMemoryAncestorFolders,
  filterMemoryFiles,
  flattenVisibleMemoryTree,
  sortMemoryFiles,
  toggleMemoryFolderExpanded,
  type MemoryFolderExpandedOverrides,
  type MemoryTreeFolderNode,
} from "@t3tools/client-runtime/project-hub-memory-tree";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  classifyMemoryFileTier,
  PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS,
  type EnvironmentId,
  type ProjectHubSnapshot,
  type ProjectId,
  type ProjectMemoryFile,
  type ProjectMemorySearchHit,
  type ProjectProvisionalHabit,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveMemoryLinkPath } from "@t3tools/shared/memoryLinks";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import {
  createInitialMemorySearchState,
  createLatestRequestTracker,
  reduceMemorySearchClear,
  reduceMemorySearchError,
  reduceMemorySearchStart,
  reduceMemorySearchSuccess,
} from "./projectHubRequestState";
import {
  formatByteSize,
  formatHubTimestamp,
  formatHubTimestampWithDate,
  isHabitReconfirmedAfterCreation,
} from "./projectHubUtils";

export function ProjectHubMemoryTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly scrollsToTop?: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, snapshot } = props;

  const sortedFiles = sortMemoryFiles(snapshot.memoryFiles);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [folderOverrides, setFolderOverrides] = useState<MemoryFolderExpandedOverrides>({});
  const [searchFolderOverrides, setSearchFolderOverrides] = useState<MemoryFolderExpandedOverrides>(
    {},
  );
  const [fileRequestNonce, setFileRequestNonce] = useState(0);
  const [resolvedFileNonce, setResolvedFileNonce] = useState(-1);
  const [loadedFile, setLoadedFile] = useState<ProjectMemoryFile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchState, setSearchState] = useState(() =>
    createInitialMemorySearchState<ProjectMemorySearchHit>(),
  );
  const searchTrackerRef = useRef(createLatestRequestTracker());

  const searchMemory = useAtomCommand(serverEnvironment.projectHubMemorySearch, {
    reportFailure: false,
  });
  const promoteHabit = useAtomCommand(serverEnvironment.projectHubHabitPromote, {
    reportFailure: false,
  });
  const keepHabit = useAtomCommand(serverEnvironment.projectHubHabitKeep, {
    reportFailure: false,
  });
  const dismissHabit = useAtomCommand(serverEnvironment.projectHubHabitDismiss, {
    reportFailure: false,
  });
  const restoreHabit = useAtomCommand(serverEnvironment.projectHubHabitRestore, {
    reportFailure: false,
  });
  const pruneStaleHabits = useAtomCommand(serverEnvironment.projectHubHabitPruneStale, {
    reportFailure: false,
  });

  const canPromoteHabit = useAtomValue(
    serverEnvironment.projectHubHabitPromote.permissionAtom(environmentId),
  );
  const canKeepHabit = useAtomValue(
    serverEnvironment.projectHubHabitKeep.permissionAtom(environmentId),
  );
  const canDismissHabit = useAtomValue(
    serverEnvironment.projectHubHabitDismiss.permissionAtom(environmentId),
  );
  const canRestoreHabit = useAtomValue(
    serverEnvironment.projectHubHabitRestore.permissionAtom(environmentId),
  );
  const canPruneStaleHabits = useAtomValue(
    serverEnvironment.projectHubHabitPruneStale.permissionAtom(environmentId),
  );

  const [habitsExpanded, setHabitsExpanded] = useState(false);
  const [showDismissedHabits, setShowDismissedHabits] = useState(false);
  const [busyHabitId, setBusyHabitId] = useState<string | null>(null);
  const [pruningStaleHabits, setPruningStaleHabits] = useState(false);

  const allHabits = snapshot.provisionalHabits ?? [];
  const staleHabits = allHabits.filter((habit) => habit.status === "stale");
  const activeHabits = allHabits.filter((habit) => habit.status === "active");
  const dismissedHabits = allHabits.filter((habit) => habit.status === "dismissed");
  const openHabits = [...staleHabits, ...activeHabits];
  const hasHabitSurface = openHabits.length > 0 || dismissedHabits.length > 0;
  const visibleHabits = showDismissedHabits ? [...openHabits, ...dismissedHabits] : openHabits;
  const habitsBusy = busyHabitId !== null || pruningStaleHabits;

  const loadingFile = selectedPath !== null && resolvedFileNonce !== fileRequestNonce;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected memory file content from the server RPC.
  useEffect(() => {
    if (selectedPath === null) return;
    let cancelled = false;
    const expectedNonce = fileRequestNonce;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubMemoryRead,
        { environmentId, input: { projectId, relPath: selectedPath } },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        setLoadedFile(result.value);
        setLoadError(null);
      } else {
        setLoadedFile(null);
        setLoadError(formatEnvironmentQueryError(result.cause, resolveMessage));
      }
      setResolvedFileNonce(expectedNonce);
    })();
    return () => {
      cancelled = true;
    };
  }, [resolveMessage, registry, environmentId, projectId, selectedPath, fileRequestNonce]);

  const handleSelectFile = (relPath: string) => {
    setLoadError(null);
    setSelectedPath(relPath);
    setFolderOverrides((prev) => expandMemoryAncestorFolders(prev, relPath));
    setSearchFolderOverrides((prev) => expandMemoryAncestorFolders(prev, relPath));
    setFileRequestNonce((prev) => prev + 1);
  };

  const handleClearSearch = () => {
    searchTrackerRef.current.invalidate();
    setSearchQuery("");
    setSearchFolderOverrides({});
    setSearchState(reduceMemorySearchClear());
  };

  const handleSearch = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      searchTrackerRef.current.invalidate();
      setSearchState(reduceMemorySearchClear());
      return;
    }
    const requestId = searchTrackerRef.current.next();
    setSearchState((prev) => reduceMemorySearchStart(prev));
    const result = await searchMemory({
      environmentId,
      input: { projectId, query: trimmed, limit: 25 },
    });
    if (!searchTrackerRef.current.isCurrent(requestId)) {
      return;
    }
    if (result._tag === "Success") {
      setSearchState(reduceMemorySearchSuccess(result.value.hits));
    } else {
      setSearchState(
        reduceMemorySearchError(formatEnvironmentQueryError(result.cause, resolveMessage)),
      );
    }
  };

  const handlePromoteHabit = async (habit: ProjectProvisionalHabit) => {
    if (!canPromoteHabit || habitsBusy) return;
    setBusyHabitId(habit.id);
    const result = await promoteHabit({
      environmentId,
      input: { projectId, habitId: habit.id },
    });
    setBusyHabitId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to promote habit`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleKeepHabit = async (habit: ProjectProvisionalHabit) => {
    if (!canKeepHabit || habitsBusy) return;
    setBusyHabitId(habit.id);
    const result = await keepHabit({
      environmentId,
      input: { projectId, habitId: habit.id },
    });
    setBusyHabitId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to reconfirm habit`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleDismissHabit = async (habit: ProjectProvisionalHabit) => {
    if (!canDismissHabit || habitsBusy) return;
    setBusyHabitId(habit.id);
    const result = await dismissHabit({
      environmentId,
      input: { projectId, habitId: habit.id },
    });
    setBusyHabitId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to dismiss habit`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleRestoreHabit = async (habit: ProjectProvisionalHabit) => {
    if (!canRestoreHabit || habitsBusy) return;
    setBusyHabitId(habit.id);
    const result = await restoreHabit({
      environmentId,
      input: { projectId, habitId: habit.id },
    });
    setBusyHabitId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to restore habit`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handlePruneStaleHabits = async () => {
    if (!canPruneStaleHabits || habitsBusy || staleHabits.length === 0) return;
    setPruningStaleHabits(true);
    const result = await pruneStaleHabits({
      environmentId,
      input: { projectId },
    });
    setPruningStaleHabits(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to prune stale habits`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const formatHabitSourceLabel = (source: ProjectProvisionalHabit["source"]): string => {
    switch (source) {
      case "dream":
        return gt({ context: "provisional habit source" })`Dream`;
      case "coordinator":
        return gt({ context: "provisional habit source" })`Coordinator`;
      case "worker":
        return gt({ context: "provisional habit source" })`Worker`;
    }
  };

  const hasFilterQuery = searchQuery.trim().length > 0;
  const visibleFiles = hasFilterQuery ? filterMemoryFiles(sortedFiles, searchQuery) : sortedFiles;
  const memoryTree = buildMemoryFileTree(visibleFiles);
  const visibleTreeRows = flattenVisibleMemoryTree(memoryTree, {
    overrides: hasFilterQuery ? searchFolderOverrides : folderOverrides,
    forceExpandAll: hasFilterQuery,
  });

  const handleToggleFolder = (folder: MemoryTreeFolderNode) => {
    if (hasFilterQuery) {
      setSearchFolderOverrides((prev) => toggleMemoryFolderExpanded(prev, folder, true));
      return;
    }
    setFolderOverrides((prev) => toggleMemoryFolderExpanded(prev, folder, false));
  };

  if (selectedPath !== null) {
    const selectedMeta = sortedFiles.find((file) => file.relPath === selectedPath) ?? null;
    const selectedTier = classifyMemoryFileTier(selectedPath);
    return (
      <View className="flex-1 bg-screen">
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
          <Chip
            label={gt`All files`}
            icon="chevron.left"
            size="small"
            onPress={() => {
              setSelectedPath(null);
              setLoadedFile(null);
              setLoadError(null);
            }}
          />
          <Text
            textRole="caption"
            numberOfLines={1}
            className="min-w-0 flex-1 text-right font-t3-semibold text-foreground-muted"
          >
            {selectedPath}
          </Text>
        </View>

        <ScrollView
          className="flex-1"
          contentContainerClassName="gap-3 px-4 py-4 pb-10"
          scrollsToTop={props.scrollsToTop ?? true}
        >
          <View className="gap-1.5 rounded-2xl border border-border-subtle bg-card p-4">
            <View className="flex-row flex-wrap items-center gap-2">
              {selectedMeta?.pinned || loadedFile?.pinned ? (
                <SymbolView name="pin" size={14} tintColorClassName="accent-primary-text" />
              ) : null}
              <Text textRole="footnote" className="font-t3-semibold text-foreground" selectable>
                {selectedPath}
              </Text>
              {selectedTier === "laws" ? (
                <View className="rounded-full bg-update px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                    <T>Project Rules</T>
                  </Text>
                </View>
              ) : selectedTier === "facts" ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    <T>Facts</T>
                  </Text>
                </View>
              ) : null}
              {loadedFile ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt`r${{ revision: loadedFile.revision }}`}
                  </Text>
                </View>
              ) : null}
            </View>
            {loadedFile?.summary || selectedMeta?.summary ? (
              <Text textRole="label" className="text-foreground-muted">
                {loadedFile?.summary || selectedMeta?.summary}
              </Text>
            ) : null}
            {loadedFile ? (
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Updated ${{ when: formatHubTimestamp(loadedFile.updatedAt, resolveMessage) }} · ${{ size: formatByteSize(loadedFile.byteSize) }}`}
              </Text>
            ) : null}
            {selectedTier === "laws" ? (
              <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`First ${{ limit: PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS.toLocaleString() }} chars + Promoted Laws auto-injected each turn.`}
                </Text>
                {loadedFile &&
                loadedFile.content.trim().length > PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS ? (
                  <View className="rounded-full bg-warning px-2 py-0.5">
                    <Text textRole="micro" className="font-t3-semibold text-warning-foreground">
                      {gt`${{ count: loadedFile.content.trim().length.toLocaleString() }} / ${{ limit: PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS.toLocaleString() }} chars`}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>

          {loadingFile ? (
            <View className="items-center justify-center py-8">
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : loadError ? (
            <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-danger-foreground">
                {loadError}
              </Text>
              <View className="flex-row justify-start">
                <Button
                  label={gt`Retry`}
                  icon="arrow.clockwise"
                  tone="secondary"
                  size="compact"
                  onPress={() => handleSelectFile(selectedPath)}
                />
              </View>
            </View>
          ) : loadedFile ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              {loadedFile.content.trim().length > 0 ? (
                <ProjectHubMarkdown
                  environmentId={environmentId}
                  markdown={loadedFile.content}
                  onOpenThreadLink={props.onOpenThread}
                  onOpenLocalLink={(href) => {
                    const target = resolveMemoryLinkPath(selectedPath, href);
                    if (target === null) return false;
                    handleSelectFile(target);
                    return true;
                  }}
                />
              ) : (
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>This memory file is currently empty.</T>
                </Text>
              )}
            </View>
          ) : null}
        </ScrollView>
      </View>
    );
  }

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-3 px-4 py-3 pb-10"
      keyboardShouldPersistTaps="handled"
      scrollsToTop={props.scrollsToTop ?? true}
    >
      <View className="flex-row items-center gap-2">
        <AppTextInput
          accessibilityLabel={gt`Search project memory`}
          value={searchQuery}
          onChangeText={(value) => {
            searchTrackerRef.current.invalidate();
            setSearchState(reduceMemorySearchClear());
            setSearchQuery(value);
            setSearchFolderOverrides({});
          }}
          onSubmitEditing={() => void handleSearch()}
          returnKeyType="search"
          placeholder={gt`Search memory files…`}
          className="min-h-11 min-w-0 flex-1 py-2"
        />
        <Button
          label={searchState.searching ? gt`…` : gt`Search`}
          icon="magnifyingglass"
          tone="secondary"
          size="compact"
          disabled={searchState.searching || searchQuery.trim().length === 0}
          loading={searchState.searching}
          onPress={() => void handleSearch()}
        />
      </View>

      {searchState.error !== null ? (
        <View className="gap-2.5 rounded-2xl border border-border-subtle bg-card p-4">
          <View className="flex-row items-center justify-between gap-2">
            <Text textRole="label" className="font-t3-semibold text-danger-foreground">
              <T>Memory search failed</T>
            </Text>
            <Chip label={gt`Clear`} icon="xmark" size="small" onPress={handleClearSearch} />
          </View>
          <Text textRole="footnote" className="text-foreground-muted">
            {searchState.error}
          </Text>
          <View className="flex-row justify-start">
            <Button
              label={gt`Retry`}
              icon="arrow.clockwise"
              tone="secondary"
              size="compact"
              onPress={() => void handleSearch()}
            />
          </View>
        </View>
      ) : searchState.hits !== null ? (
        <View className="gap-2">
          <View className="flex-row items-center justify-between">
            <Text textRole="label" className="font-t3-semibold text-foreground">
              <T>
                Search matches (<Var>{searchState.hits.length}</Var>)
              </T>
            </Text>
            <Chip label={gt`Clear`} icon="xmark" size="small" onPress={handleClearSearch} />
          </View>
          {searchState.hits.length === 0 ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No memory files matched that search.</T>
              </Text>
            </View>
          ) : (
            searchState.hits.map((hit) => (
              <Pressable
                key={`${hit.relPath}:${hit.revision}`}
                accessibilityRole="button"
                accessibilityLabel={gt`Open memory file ${{ path: hit.relPath }}`}
                onPress={() => handleSelectFile(hit.relPath)}
                className="gap-1.5 rounded-2xl border border-border-subtle bg-card p-3.5 active:opacity-75"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <Text textRole="footnote" className="font-t3-semibold text-foreground">
                    {hit.relPath}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt`r${{ revision: hit.revision }}`}
                  </Text>
                </View>
                <Text textRole="label" numberOfLines={3} className="text-foreground-muted">
                  {hit.snippet}
                </Text>
              </Pressable>
            ))
          )}
        </View>
      ) : null}

      {hasHabitSurface ? (
        <View className="gap-2.5 rounded-2xl border border-border-subtle bg-card p-3.5">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Toggle Suggested Rules`}
              onPress={() => setHabitsExpanded((prev) => !prev)}
              className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2 active:opacity-75"
            >
              <SymbolView
                name={habitsExpanded ? "chevron.down" : "chevron.right"}
                size={13}
                tintColorClassName="accent-foreground-muted"
              />
              <Text textRole="label" className="font-t3-semibold text-foreground">
                <T>Suggested Rules</T>
              </Text>
              {staleHabits.length > 0 ? (
                <View className="rounded-full bg-warning px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-warning-foreground">
                    {gt`${{ count: staleHabits.length }} stale`}
                  </Text>
                </View>
              ) : null}
              {activeHabits.length > 0 ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt`${{ count: activeHabits.length }} active`}
                  </Text>
                </View>
              ) : null}
              {openHabits.length === 0 && dismissedHabits.length > 0 ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt`${{ count: dismissedHabits.length }} dismissed`}
                  </Text>
                </View>
              ) : null}
            </Pressable>

            {staleHabits.length > 0 && canPruneStaleHabits ? (
              <Chip
                label={
                  pruningStaleHabits
                    ? gt`Pruning…`
                    : gt`Prune stale (${{ count: staleHabits.length }})`
                }
                icon="trash"
                size="small"
                disabled={habitsBusy}
                onPress={() => void handlePruneStaleHabits()}
              />
            ) : null}
          </View>

          {habitsExpanded ? (
            <View className="gap-2 border-t border-border-subtle pt-2.5">
              {dismissedHabits.length > 0 ? (
                <View className="flex-row justify-end">
                  <Chip
                    label={
                      showDismissedHabits
                        ? gt`Hide dismissed`
                        : gt`Show dismissed (${{ count: dismissedHabits.length }})`
                    }
                    size="small"
                    onPress={() => setShowDismissedHabits((prev) => !prev)}
                  />
                </View>
              ) : null}

              {visibleHabits.length === 0 ? (
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>
                    No active suggested rules. Show dismissed to review or restore dismissed rules.
                  </T>
                </Text>
              ) : (
                visibleHabits.map((habit) => {
                  const suggestedWhen = formatHubTimestampWithDate(habit.createdAt, resolveMessage);
                  const showConfirmed = isHabitReconfirmedAfterCreation(
                    habit.createdAt,
                    habit.lastConfirmedAt,
                  );
                  const suggestedTimestampLabel = suggestedWhen
                    ? showConfirmed
                      ? gt`Suggested ${{ when: suggestedWhen }} · Confirmed ${{ confirmed: formatHubTimestamp(habit.lastConfirmedAt, resolveMessage) }}`
                      : gt`Suggested ${{ when: suggestedWhen }}`
                    : null;
                  return (
                    <View
                      key={habit.id}
                      className="gap-2 rounded-xl border border-border-subtle bg-screen p-3"
                    >
                      <View className="flex-row flex-wrap items-center gap-1.5">
                        <Text textRole="footnote" className="font-t3-semibold text-foreground">
                          {habit.title}
                        </Text>
                        {habit.status === "stale" ? (
                          <View className="rounded-full bg-warning px-2 py-0.5">
                            <Text
                              textRole="micro"
                              className="font-t3-semibold text-warning-foreground"
                            >
                              {habit.staleReason === "model_changed" ? (
                                <T>Stale · model changed</T>
                              ) : (
                                <T>Stale · inactive</T>
                              )}
                            </Text>
                          </View>
                        ) : habit.status === "active" ? (
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text
                              textRole="micro"
                              className="font-t3-semibold text-foreground-muted"
                            >
                              <T>Suggested</T>
                            </Text>
                          </View>
                        ) : (
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text
                              textRole="micro"
                              className="font-t3-semibold text-foreground-muted"
                            >
                              <T>Dismissed</T>
                            </Text>
                          </View>
                        )}
                      </View>

                      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                        <Text textRole="caption" className="text-foreground-muted">
                          {habit.sourceModelKey
                            ? `${formatHabitSourceLabel(habit.source)} · ${habit.sourceModelKey}`
                            : formatHabitSourceLabel(habit.source)}
                        </Text>
                        {suggestedTimestampLabel ? (
                          <Text textRole="caption" className="text-foreground-muted">
                            {suggestedTimestampLabel}
                          </Text>
                        ) : null}
                      </View>

                      <Text textRole="footnote" className="text-foreground">
                        {habit.ruleText}
                      </Text>

                      {habit.rationale ? (
                        <Text textRole="caption" className="text-foreground-muted">
                          {habit.rationale}
                        </Text>
                      ) : null}

                      <View className="flex-row flex-wrap items-center gap-1.5">
                        {habit.status === "dismissed" ? (
                          canRestoreHabit ? (
                            <Chip
                              label={gt`Restore`}
                              icon="arrow.uturn.backward"
                              size="small"
                              disabled={habitsBusy}
                              onPress={() => void handleRestoreHabit(habit)}
                            />
                          ) : null
                        ) : (
                          <>
                            {canPromoteHabit ? (
                              <Chip
                                label={gt`Approve`}
                                icon="checkmark.circle"
                                size="small"
                                disabled={habitsBusy}
                                onPress={() => void handlePromoteHabit(habit)}
                              />
                            ) : null}
                            {habit.status === "stale" && canKeepHabit ? (
                              <Chip
                                label={gt`Keep`}
                                icon="checkmark"
                                size="small"
                                disabled={habitsBusy}
                                onPress={() => void handleKeepHabit(habit)}
                              />
                            ) : null}
                            {canDismissHabit ? (
                              <Chip
                                label={gt`Dismiss`}
                                icon="xmark"
                                size="small"
                                disabled={habitsBusy}
                                onPress={() => void handleDismissHabit(habit)}
                              />
                            ) : null}
                          </>
                        )}
                      </View>
                    </View>
                  );
                })
              )}
            </View>
          ) : null}
        </View>
      ) : null}

      <View className="gap-2">
        <Text textRole="label" className="font-t3-semibold text-foreground">
          {gt`Memory files (${{ count: visibleFiles.length }})`}
        </Text>
        {sortedFiles.length === 0 ? (
          <View className="rounded-2xl border border-border-subtle bg-card p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              <T>No memory files yet.</T>
            </Text>
          </View>
        ) : visibleTreeRows.length === 0 ? (
          <View className="rounded-2xl border border-border-subtle bg-card p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              <T>No matching file paths.</T>
            </Text>
          </View>
        ) : (
          visibleTreeRows.map((row) => {
            if (row.kind === "folder") {
              const folder = row.node;
              const clampedDepth = Math.min(folder.depth, 4);
              const indentStyle = clampedDepth > 0 ? { marginLeft: clampedDepth * 14 } : undefined;
              return (
                <Pressable
                  key={`folder:${folder.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: row.expanded }}
                  accessibilityLabel={gt`Toggle folder ${{ path: folder.path }}`}
                  onPress={() => handleToggleFolder(folder)}
                  style={indentStyle}
                  className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-subtle/60 px-3 py-2.5 active:opacity-75"
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-2">
                    <SymbolView
                      name={row.expanded ? "chevron.down" : "chevron.right"}
                      size={13}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <SymbolView
                      name={
                        row.expanded ? { ios: "folder.fill", android: "folder_open" } : "folder"
                      }
                      size={15}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <Text
                      textRole="footnote"
                      numberOfLines={1}
                      className="min-w-0 flex-1 font-t3-semibold text-foreground"
                    >
                      {folder.name}
                    </Text>
                  </View>
                  <View className="rounded-full bg-card px-2 py-0.5">
                    <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                      {folder.fileCount}
                    </Text>
                  </View>
                </Pressable>
              );
            }

            const { file, name, depth, tier } = row.node;
            const clampedDepth = Math.min(depth, 4);
            const indentStyle = clampedDepth > 0 ? { marginLeft: clampedDepth * 14 } : undefined;
            return (
              <Pressable
                key={file.relPath}
                accessibilityRole="button"
                accessibilityLabel={gt`Open memory file ${{ path: file.relPath }}`}
                onPress={() => handleSelectFile(file.relPath)}
                style={indentStyle}
                className="gap-1.5 rounded-2xl border border-border-subtle bg-card p-3.5 active:opacity-75"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <SymbolView
                      name={file.pinned ? "pin" : "doc.text"}
                      size={15}
                      tintColorClassName={
                        file.pinned ? "accent-primary-text" : "accent-foreground-muted"
                      }
                    />
                    <Text
                      textRole="footnote"
                      numberOfLines={1}
                      className="min-w-0 flex-1 font-t3-semibold text-foreground"
                    >
                      {name}
                    </Text>
                  </View>
                  <View className="flex-row items-center gap-1.5">
                    <Text textRole="caption" className="text-foreground-muted">
                      {gt`r${{ revision: file.revision }}`}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={13}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </View>
                </View>
                {tier === "laws" ? (
                  <View className="flex-row">
                    <View className="rounded-full bg-update px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                        <T>Project Rules</T>
                      </Text>
                    </View>
                  </View>
                ) : tier === "facts" ? (
                  <View className="flex-row">
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                        <T>Facts</T>
                      </Text>
                    </View>
                  </View>
                ) : null}
                {file.summary.trim().length > 0 ? (
                  <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
                    {file.summary}
                  </Text>
                ) : null}
                <Text textRole="caption" className="text-foreground-muted">
                  {`${file.updatedByActor} · ${gt`${{ size: formatByteSize(file.byteSize) }} · ${{ when: formatHubTimestamp(file.updatedAt, resolveMessage) }}`}`}
                </Text>
              </Pressable>
            );
          })
        )}
      </View>
    </ScrollView>
  );
}
