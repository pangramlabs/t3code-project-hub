import {
  buildSelectedBoardGroomingActions,
  createInitialGroomingSelection,
  groupBoardGroomingSuggestions,
  reconcileGroomingSelectionOnRefresh,
  selectAllBoardGroomingSuggestions,
  toggleBoardGroomingSelection,
} from "@t3tools/client-runtime/project-hub-board-grooming";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectBoardGroomingCategory,
  ProjectBoardGroomingReport,
  ProjectBoardGroomingSuggestion,
  ProjectBoardTaskStatus,
} from "@t3tools/contracts/projectHub";
import { msg, type Msg, part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { taskStatusTone } from "./projectHubUtils";

const CATEGORY_TITLES: Record<ProjectBoardGroomingCategory, string | Msg> = {
  close_stale_parent: msg({ context: "board grooming category heading" })`Stale parent tasks`,
  merge_duplicate_label: msg({
    context: "board grooming category heading",
  })`Duplicate or typo labels`,
  archive_stale_waiting: msg({ context: "board grooming category heading" })`Stale waiting tasks`,
  reprioritize_stale: msg({
    context: "board grooming category heading",
  })`Stale high-priority tasks`,
};

export function ProjectHubBoardGroomingSheet({
  environmentId,
  projectId,
  visible,
  onClose,
  report,
  loading,
  error,
  isStale = false,
  onRetryPreview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly report: ProjectBoardGroomingReport | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly isStale?: boolean | undefined;
  readonly onRetryPreview: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const insets = useSafeAreaInsets();
  const applyGrooming = useAtomCommand(serverEnvironment.projectHubBoardGroomApply, {
    reportFailure: false,
  });

  const [selectedIds, setSelectedIds] = useState<ReadonlyArray<string>>([]);
  const [trackedReportKey, setTrackedReportKey] = useState<string | null>(null);
  const [trackedSuggestionIds, setTrackedSuggestionIds] = useState<ReadonlyArray<string> | null>(
    null,
  );
  const [applying, setApplying] = useState(false);
  const applySeqRef = useRef(0);

  if (!visible) {
    if (trackedReportKey !== null || trackedSuggestionIds !== null) {
      setTrackedReportKey(null);
      setTrackedSuggestionIds(null);
      setSelectedIds([]);
    }
  } else {
    const reportKey =
      report === null
        ? null
        : `${report.detectedAt}:${report.suggestions.map((item) => item.id).join(",")}`;
    if (trackedReportKey !== reportKey) {
      setTrackedReportKey(reportKey);
      if (report === null) {
        if (trackedSuggestionIds === null) {
          setSelectedIds([]);
        }
      } else {
        setSelectedIds(
          trackedSuggestionIds === null
            ? createInitialGroomingSelection(report.suggestions)
            : reconcileGroomingSelectionOnRefresh({
                previousSelectedIds: selectedIds,
                previousSuggestionIds: trackedSuggestionIds,
                nextSuggestions: report.suggestions,
              }),
        );
        setTrackedSuggestionIds(report.suggestions.map((item) => item.id));
      }
    }
  }

  const suggestions = report?.suggestions ?? [];
  const groups = groupBoardGroomingSuggestions(suggestions);
  const selectedSet = new Set(selectedIds);
  const selectedCount = suggestions.filter((item) => selectedSet.has(item.id)).length;
  const allSelected = suggestions.length > 0 && selectedCount === suggestions.length;
  const isInitialLoading = loading && report === null;
  const controlsDisabled = applying || loading;

  const handleToggleSuggestion = (suggestionId: string) => {
    setSelectedIds((prev) => toggleBoardGroomingSelection(prev, suggestionId));
  };

  const handleApplySelected = async () => {
    if (controlsDisabled || selectedCount === 0) return;
    const actions = buildSelectedBoardGroomingActions(suggestions, selectedIds);
    if (actions.length === 0) return;

    const seq = ++applySeqRef.current;
    setApplying(true);
    const result = await applyGrooming({
      environmentId,
      input: { projectId, actions },
    });
    if (applySeqRef.current !== seq) return;
    setApplying(false);

    if (result._tag === "Success") {
      if (result.value.skippedCount > 0) {
        Dialog.alert(
          gt`Board grooming completed`,
          gt`Applied ${{ applied: result.value.appliedCount }}, skipped ${{ skipped: result.value.skippedCount }} that changed concurrently.`,
        );
      }
      onClose();
    } else {
      Dialog.alert(
        gt`Board grooming failed`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const statusLabel = (status: ProjectBoardTaskStatus) =>
    taskStatusTone(status, resolveMessage).label;

  const suggestionAccessibleLabel = (suggestion: ProjectBoardGroomingSuggestion): string => {
    switch (suggestion.category) {
      case "close_stale_parent":
        return gt`Select #${{ seq: suggestion.taskSeq }}: Close stale parent`;
      case "merge_duplicate_label":
        return gt`Select: Merge label ${{ from: suggestion.fromLabel }} to ${{ to: suggestion.toLabel }}`;
      case "archive_stale_waiting":
        return gt`Select #${{ seq: suggestion.taskSeq }}: Cancel stale waiting task`;
      case "reprioritize_stale":
        return gt`Select #${{ seq: suggestion.taskSeq }}: Demote priority from P${{ from: suggestion.fromPriority }} to P${{ to: suggestion.toPriority }}`;
    }
  };

  const renderSuggestionSummary = (suggestion: ProjectBoardGroomingSuggestion) => {
    switch (suggestion.category) {
      case "close_stale_parent": {
        const childSeqs = suggestion.completedChildSeqs.map((seq) => `#${seq}`).join(", ");
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              #{suggestion.taskSeq} {suggestion.taskTitle}
            </Text>
            <Text textRole="caption" className="font-t3-medium text-primary">
              {statusLabel(suggestion.currentStatus)} → {statusLabel(suggestion.targetStatus)}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {gt`${plural(
                { count: suggestion.completedChildSeqs.length },
                {
                  one: part`All ${{ count: suggestion.completedChildSeqs.length }} child task (${{ seqs: childSeqs }}) is completed.`,
                  other: part`All ${{ count: suggestion.completedChildSeqs.length }} child tasks (${{ seqs: childSeqs }}) are completed.`,
                },
              )}`}
            </Text>
          </View>
        );
      }
      case "merge_duplicate_label": {
        const taskSeqs = suggestion.tasks.map((task) => `#${task.seq}`).join(", ");
        return (
          <View className="min-w-0 flex-1 gap-1">
            <View className="flex-row flex-wrap items-center gap-1.5">
              <Text textRole="footnote" className="font-t3-semibold text-foreground">
                {gt`"${{ from: suggestion.fromLabel }}" → "${{ to: suggestion.toLabel }}" (${plural(
                  { count: suggestion.tasks.length },
                  {
                    one: part`${{ count: suggestion.tasks.length }} task`,
                    other: part`${{ count: suggestion.tasks.length }} tasks`,
                  },
                )})`}
              </Text>
              {suggestion.matchKind === "fuzzy" ? (
                <Text textRole="micro" className="font-t3-semibold text-warning">
                  {gt({ context: "board grooming label match badge" })`Fuzzy match`}
                </Text>
              ) : null}
            </View>
            <Text textRole="caption" className="text-foreground-muted">
              {suggestion.matchKind === "exact"
                ? gt`${{ seqs: taskSeqs }}: Case or separator variant of "${{ canonical: suggestion.toLabel }}" (${plural(
                    { count: suggestion.canonicalUsageCount },
                    {
                      one: part`${{ count: suggestion.canonicalUsageCount }} open task`,
                      other: part`${{ count: suggestion.canonicalUsageCount }} open tasks`,
                    },
                  )}).`
                : gt`${{ seqs: taskSeqs }}: Possible typo of "${{ canonical: suggestion.toLabel }}" (${plural(
                    { count: suggestion.canonicalUsageCount },
                    {
                      one: part`${{ count: suggestion.canonicalUsageCount }} open task`,
                      other: part`${{ count: suggestion.canonicalUsageCount }} open tasks`,
                    },
                  )}). Review before applying.`}
            </Text>
          </View>
        );
      }
      case "archive_stale_waiting":
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              #{suggestion.taskSeq} {suggestion.taskTitle}
            </Text>
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              {statusLabel(suggestion.currentStatus)} → {statusLabel(suggestion.targetStatus)}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {suggestion.isDreamProposed
                ? gt`Dream-proposed waiting task untouched for ${{ days: suggestion.staleDays }}d.`
                : gt`Waiting task with no active blockers untouched for ${{ days: suggestion.staleDays }}d.`}
            </Text>
          </View>
        );
      case "reprioritize_stale":
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              #{suggestion.taskSeq} {suggestion.taskTitle}
            </Text>
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              P{suggestion.fromPriority} → P{suggestion.toPriority}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {gt`High-priority (P${{ from: suggestion.fromPriority }}) task untouched for ${{ days: suggestion.staleDays }}d; demote to normal priority (P${{ to: suggestion.toPriority }}).`}
            </Text>
          </View>
        );
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={() => {
        if (!applying) onClose();
      }}
    >
      <View
        className="flex-1 bg-screen"
        style={{
          paddingTop: Math.max(16, insets.top),
          paddingBottom: Math.max(16, insets.bottom),
        }}
      >
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 pb-3">
          <View className="min-w-0 flex-1">
            <Text textRole="headline" className="font-t3-semibold text-foreground">
              <T>Groom Board</T>
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              <T>Review suggested cleanups before applying.</T>
            </Text>
          </View>
          <Button
            label={gt({ context: "close board grooming sheet" })`Close`}
            size="compact"
            disabled={applying}
            onPress={onClose}
          />
        </View>

        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-4 px-4 py-4"
        >
          {isInitialLoading ? (
            <View className="flex-row items-center justify-center gap-2 py-8">
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Scanning Board for cleanup suggestions…</T>
              </Text>
            </View>
          ) : error !== null ? (
            <View className="items-start gap-3 rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-destructive">
                {error}
              </Text>
              <Chip
                label={gt`Retry`}
                icon="arrow.clockwise"
                size="small"
                onPress={onRetryPreview}
              />
            </View>
          ) : (
            <>
              {isStale ? (
                <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card px-3.5 py-2.5">
                  <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
                    <T>The Board changed since this preview was generated.</T>
                  </Text>
                  <Chip
                    label={loading ? gt`Refreshing…` : gt`Refresh preview`}
                    icon="arrow.clockwise"
                    size="small"
                    disabled={controlsDisabled}
                    onPress={onRetryPreview}
                  />
                </View>
              ) : null}

              {suggestions.length === 0 ? (
                <View className="flex-row items-center gap-2 rounded-2xl border border-border-subtle bg-card p-4">
                  <SymbolView
                    name="checkmark.circle"
                    size={16}
                    tintColorClassName="accent-primary"
                  />
                  <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
                    <T>Board looks clean. No grooming suggestions right now.</T>
                  </Text>
                </View>
              ) : (
                <>
                  <View className="flex-row flex-wrap items-center justify-between gap-2">
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>
                        <Var>{selectedCount}</Var> of <Var>{suggestions.length}</Var> selected
                      </T>
                    </Text>
                    <View className="flex-row items-center gap-1.5">
                      <Chip
                        label={gt`Select all`}
                        size="small"
                        disabled={allSelected || controlsDisabled}
                        onPress={() =>
                          setSelectedIds(selectAllBoardGroomingSuggestions(suggestions))
                        }
                      />
                      <Chip
                        label={gt`Select none`}
                        size="small"
                        disabled={selectedCount === 0 || controlsDisabled}
                        onPress={() => setSelectedIds([])}
                      />
                    </View>
                  </View>

                  {groups.map((group) => (
                    <View key={group.category} className="gap-2">
                      <Text
                        textRole="caption"
                        className="font-t3-semibold uppercase tracking-wide text-foreground-muted"
                      >
                        {resolveMessage(CATEGORY_TITLES[group.category])} (
                        {group.suggestions.length})
                      </Text>
                      {group.suggestions.map((suggestion) => {
                        const isChecked = selectedSet.has(suggestion.id);
                        return (
                          <Pressable
                            key={suggestion.id}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: isChecked, disabled: controlsDisabled }}
                            accessibilityLabel={suggestionAccessibleLabel(suggestion)}
                            disabled={controlsDisabled}
                            onPress={() => handleToggleSuggestion(suggestion.id)}
                            className={
                              isChecked
                                ? "flex-row items-start gap-3 rounded-2xl border border-primary bg-card p-3.5"
                                : "flex-row items-start gap-3 rounded-2xl border border-border-subtle bg-card p-3.5"
                            }
                          >
                            <View className="pt-0.5">
                              <SymbolView
                                name={isChecked ? "checkmark.circle.fill" : "circle"}
                                size={18}
                                tintColorClassName={
                                  isChecked ? "accent-primary" : "accent-foreground-muted"
                                }
                              />
                            </View>
                            {renderSuggestionSummary(suggestion)}
                          </Pressable>
                        );
                      })}
                    </View>
                  ))}
                </>
              )}
            </>
          )}
        </ScrollView>

        <View className="flex-row items-center justify-end gap-2 border-t border-border-subtle px-4 pt-3">
          <Button label={gt`Cancel`} size="compact" disabled={applying} onPress={onClose} />
          <Button
            label={applying ? gt`Applying…` : gt`Apply selected (${{ count: selectedCount }})`}
            tone="primary"
            size="compact"
            loading={applying}
            disabled={controlsDisabled || selectedCount === 0}
            onPress={() => void handleApplySelected()}
          />
        </View>
      </View>
    </Modal>
  );
}
