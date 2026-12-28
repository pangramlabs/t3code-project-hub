import {
  boardGroomingSuggestionToAction,
  type ProjectBoardGroomingAction,
  type ProjectBoardGroomingCategory,
  type ProjectBoardGroomingSuggestion,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";

const PROJECT_BOARD_GROOMING_CATEGORY_ORDER: ReadonlyArray<ProjectBoardGroomingCategory> = [
  "close_stale_parent",
  "merge_duplicate_label",
  "archive_stale_waiting",
  "reprioritize_stale",
];

export interface ProjectBoardGroomingGroup {
  readonly category: ProjectBoardGroomingCategory;
  readonly suggestions: ReadonlyArray<ProjectBoardGroomingSuggestion>;
}

export function resolveBoardGroomingBadgeCount(
  snapshot: Pick<ProjectHubSnapshot, "boardGroomingSummary">,
): number {
  return snapshot.boardGroomingSummary?.suggestionCount ?? 0;
}

export function groupBoardGroomingSuggestions(
  suggestions: ReadonlyArray<ProjectBoardGroomingSuggestion>,
): ReadonlyArray<ProjectBoardGroomingGroup> {
  const byCategory = new Map<ProjectBoardGroomingCategory, Array<ProjectBoardGroomingSuggestion>>();
  for (const suggestion of suggestions) {
    const existing = byCategory.get(suggestion.category);
    if (existing !== undefined) {
      existing.push(suggestion);
    } else {
      byCategory.set(suggestion.category, [suggestion]);
    }
  }
  const groups: Array<ProjectBoardGroomingGroup> = [];
  for (const category of PROJECT_BOARD_GROOMING_CATEGORY_ORDER) {
    const list = byCategory.get(category);
    if (list !== undefined && list.length > 0) {
      groups.push({ category, suggestions: list });
    }
  }
  return groups;
}

function isBoardGroomingSuggestionDefaultSelected(
  suggestion: ProjectBoardGroomingSuggestion,
): boolean {
  return suggestion.category !== "merge_duplicate_label" || suggestion.matchKind === "exact";
}

export function createInitialGroomingSelection(
  suggestions: ReadonlyArray<ProjectBoardGroomingSuggestion>,
): ReadonlyArray<string> {
  return suggestions
    .filter(isBoardGroomingSuggestionDefaultSelected)
    .map((suggestion) => suggestion.id);
}

export function reconcileGroomingSelectionOnRefresh(input: {
  readonly previousSelectedIds: ReadonlyArray<string>;
  readonly previousSuggestionIds: ReadonlyArray<string>;
  readonly nextSuggestions: ReadonlyArray<ProjectBoardGroomingSuggestion>;
}): ReadonlyArray<string> {
  const prevSelectedSet = new Set(input.previousSelectedIds);
  const prevSeenSet = new Set(input.previousSuggestionIds);
  return input.nextSuggestions
    .filter((suggestion) =>
      prevSeenSet.has(suggestion.id)
        ? prevSelectedSet.has(suggestion.id)
        : isBoardGroomingSuggestionDefaultSelected(suggestion),
    )
    .map((suggestion) => suggestion.id);
}

export function computeBoardGroomingTasksFingerprint(
  tasks: ReadonlyArray<
    Pick<
      ProjectBoardTask,
      | "id"
      | "status"
      | "priority"
      | "updatedAt"
      | "review"
      | "linkedBranch"
      | "dependsOn"
      | "labels"
    >
  >,
): string {
  return tasks
    .map(
      (task) =>
        `${task.id}\x1f${task.status}\x1f${task.priority}\x1f${task.updatedAt}\x1f${task.review?.deliveryId ?? ""}\x1f${task.linkedBranch ?? ""}\x1f${[...task.dependsOn].sort().join(",")}\x1f${[...task.labels].sort().join(",")}`,
    )
    .sort()
    .join("\x1e");
}

export function selectAllBoardGroomingSuggestions(
  suggestions: ReadonlyArray<ProjectBoardGroomingSuggestion>,
): ReadonlyArray<string> {
  return suggestions.map((suggestion) => suggestion.id);
}

export function toggleBoardGroomingSelection(
  selectedIds: ReadonlyArray<string>,
  suggestionId: string,
): ReadonlyArray<string> {
  return selectedIds.includes(suggestionId)
    ? selectedIds.filter((id) => id !== suggestionId)
    : [...selectedIds, suggestionId];
}

export function buildSelectedBoardGroomingActions(
  suggestions: ReadonlyArray<ProjectBoardGroomingSuggestion>,
  selectedIds: ReadonlyArray<string>,
): ReadonlyArray<ProjectBoardGroomingAction> {
  const selectedSet = new Set(selectedIds);
  const actions: Array<ProjectBoardGroomingAction> = [];
  for (const suggestion of suggestions) {
    if (selectedSet.has(suggestion.id)) {
      actions.push(boardGroomingSuggestionToAction(suggestion));
    }
  }
  return actions;
}
