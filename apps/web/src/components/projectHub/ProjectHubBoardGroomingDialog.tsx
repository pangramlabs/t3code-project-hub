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
import { msg, type Msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ArrowRightIcon, CheckCircle2Icon, ListChecksIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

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

const TASK_STATUS_LABELS: Record<ProjectBoardTaskStatus, string | Msg> = {
  waiting: msg({ context: "board task status" })`Waiting`,
  ready: msg({ context: "board task status" })`Ready`,
  claimed: msg({ context: "board task status" })`Claimed`,
  blocked: msg({ context: "board task status" })`Blocked`,
  completed: msg({ context: "board task status" })`Completed`,
  failed: msg({ context: "board task status" })`Failed`,
  canceled: msg({ context: "board task status" })`Canceled`,
};

export function ProjectHubBoardGroomingDialog({
  environmentId,
  projectId,
  open,
  onOpenChange,
  report,
  loading,
  error,
  isStale = false,
  onRetryPreview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly report: ProjectBoardGroomingReport | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly isStale?: boolean | undefined;
  readonly onRetryPreview: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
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

  if (!open) {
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
      const { appliedCount, skippedCount } = result.value;
      if (appliedCount > 0 && skippedCount === 0) {
        toastManager.add({
          type: "success",
          title: gt`${plural(
            { count: appliedCount },
            {
              one: part`Applied ${{ count: appliedCount }} Board cleanup`,
              other: part`Applied ${{ count: appliedCount }} Board cleanups`,
            },
          )}`,
        });
      } else if (appliedCount > 0 && skippedCount > 0) {
        toastManager.add({
          type: "info",
          title: gt`Applied ${{ applied: appliedCount }}, skipped ${{ skipped: skippedCount }} that changed concurrently`,
        });
      } else {
        toastManager.add({
          type: "info",
          title: gt`${plural(
            { skipped: skippedCount },
            {
              one: part`Skipped ${{ skipped: skippedCount }} cleanup that changed concurrently`,
              other: part`Skipped ${{ skipped: skippedCount }} cleanups that changed concurrently`,
            },
          )}`,
        });
      }
      onOpenChange(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Board grooming failed`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const statusLabel = (status: ProjectBoardTaskStatus) =>
    resolveMessage(TASK_STATUS_LABELS[status]);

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

  const renderSuggestionDiff = (suggestion: ProjectBoardGroomingSuggestion) => {
    switch (suggestion.category) {
      case "close_stale_parent": {
        const childSeqs = suggestion.completedChildSeqs.map((seq) => `#${seq}`).join(", ");
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs text-muted-foreground">#{suggestion.taskSeq}</span>
              <span className="text-sm font-medium text-foreground">{suggestion.taskTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" size="sm">
                {statusLabel(suggestion.currentStatus)}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="success" size="sm">
                {statusLabel(suggestion.targetStatus)}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {gt`${plural(
                { count: suggestion.completedChildSeqs.length },
                {
                  one: part`All ${{ count: suggestion.completedChildSeqs.length }} child task (${{ seqs: childSeqs }}) is completed.`,
                  other: part`All ${{ count: suggestion.completedChildSeqs.length }} child tasks (${{ seqs: childSeqs }}) are completed.`,
                },
              )}`}
            </p>
          </div>
        );
      }

      case "merge_duplicate_label": {
        const taskSeqs = suggestion.tasks.map((task) => `#${task.seq}`).join(", ");
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" size="sm">
                {suggestion.fromLabel}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="info" size="sm">
                {suggestion.toLabel}
              </Badge>
              {suggestion.matchKind === "fuzzy" ? (
                <Badge variant="warning" size="sm">
                  {gt({ context: "board grooming label match badge" })`Fuzzy match`}
                </Badge>
              ) : null}
              <span className="text-muted-foreground">
                {gt`(${plural(
                  { count: suggestion.tasks.length },
                  {
                    one: part`${{ count: suggestion.tasks.length }} task`,
                    other: part`${{ count: suggestion.tasks.length }} tasks`,
                  },
                )})`}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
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
            </p>
          </div>
        );
      }

      case "archive_stale_waiting":
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs text-muted-foreground">#{suggestion.taskSeq}</span>
              <span className="text-sm font-medium text-foreground">{suggestion.taskTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" size="sm">
                {statusLabel(suggestion.currentStatus)}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="secondary" size="sm">
                {statusLabel(suggestion.targetStatus)}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {suggestion.isDreamProposed
                ? gt`Dream-proposed waiting task untouched for ${{ days: suggestion.staleDays }}d.`
                : gt`Waiting task with no active blockers untouched for ${{ days: suggestion.staleDays }}d.`}
            </p>
          </div>
        );

      case "reprioritize_stale":
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs text-muted-foreground">#{suggestion.taskSeq}</span>
              <span className="text-sm font-medium text-foreground">{suggestion.taskTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="warning" size="sm">
                P{suggestion.fromPriority}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="secondary" size="sm">
                P{suggestion.toPriority}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {gt`High-priority (P${{ from: suggestion.fromPriority }}) task untouched for ${{ days: suggestion.staleDays }}d; demote to normal priority (P${{ to: suggestion.toPriority }}).`}
            </p>
          </div>
        );
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <ListChecksIcon className="size-4 text-muted-foreground" />
              <T>Groom Board</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Review suggested cleanups before applying. Nothing changes until you confirm the
              selected items.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {isInitialLoading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Spinner />
              <T>Scanning Board for cleanup suggestions…</T>
            </div>
          ) : error !== null ? (
            <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-card p-4">
              <p className="text-sm text-destructive">{error}</p>
              <Button size="xs" variant="outline" onClick={onRetryPreview}>
                <RefreshCwIcon />
                <T>Retry</T>
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {isStale ? (
                <div
                  data-grooming-stale-banner
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
                >
                  <span>
                    <T>The Board changed since this preview was generated.</T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loading || applying}
                    onClick={onRetryPreview}
                  >
                    <RefreshCwIcon />
                    {loading ? <T>Refreshing…</T> : <T>Refresh preview</T>}
                  </Button>
                </div>
              ) : null}

              {suggestions.length === 0 ? (
                <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
                  <CheckCircle2Icon className="size-4 shrink-0 text-muted-foreground" />
                  <T>Board looks clean. No grooming suggestions right now.</T>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      <T>
                        <Var>{selectedCount}</Var> of <Var>{suggestions.length}</Var> selected
                      </T>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={allSelected || controlsDisabled}
                        onClick={() =>
                          setSelectedIds(selectAllBoardGroomingSuggestions(suggestions))
                        }
                      >
                        <T>Select all</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={selectedCount === 0 || controlsDisabled}
                        onClick={() => setSelectedIds([])}
                      >
                        <T>Select none</T>
                      </Button>
                    </div>
                  </div>

                  {groups.map((group) => (
                    <div key={group.category} className="flex flex-col gap-2">
                      <div className="flex items-center gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          {resolveMessage(CATEGORY_TITLES[group.category])}
                        </h3>
                        <Badge variant="secondary" size="sm">
                          {group.suggestions.length}
                        </Badge>
                      </div>
                      <div className="flex flex-col gap-2">
                        {group.suggestions.map((suggestion) => {
                          const isChecked = selectedSet.has(suggestion.id);
                          return (
                            <label
                              key={suggestion.id}
                              data-grooming-suggestion-id={suggestion.id}
                              className="flex cursor-pointer items-start gap-3 rounded-md border border-border/70 bg-card p-3 hover:bg-accent/40"
                            >
                              <div className="pt-0.5">
                                <Checkbox
                                  checked={isChecked}
                                  disabled={controlsDisabled}
                                  aria-label={suggestionAccessibleLabel(suggestion)}
                                  onCheckedChange={() => handleToggleSuggestion(suggestion.id)}
                                />
                              </div>
                              <div className="min-w-0 flex-1">
                                {renderSuggestionDiff(suggestion)}
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" disabled={applying} onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <DialogAction
            disabled={controlsDisabled || selectedCount === 0}
            onClick={() => void handleApplySelected()}
          >
            {applying ? gt`Applying…` : gt`Apply selected (${{ count: selectedCount }})`}
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
