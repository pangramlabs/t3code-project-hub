import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  buildMemoryFileTree,
  expandMemoryAncestorFolders,
  filterMemoryFiles,
  flattenVisibleMemoryTree,
  setMemoryFolderExpanded,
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
  type ProjectMemoryRevision,
  type ProjectMemorySearchHit,
  type ProjectProvisionalHabit,
} from "@t3tools/contracts";
import {
  memoryPathKey,
  normalizeMemoryPath,
  resolveMemoryLinkPath,
} from "@t3tools/shared/memoryLinks";
import * as Cause from "effect/Cause";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  HistoryIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  SearchIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState, type MouseEvent } from "react";

import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { readLocalApi } from "../../localApi";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  formatByteSize,
  formatHubExactTimestamp,
  formatHubTimestamp,
  formatHubTimestampWithDate,
  HUB_DETAIL_MIN_WIDTH,
  HUB_LIST_DEFAULT_FRACTION,
  HUB_LIST_DEFAULT_WIDTH,
  HUB_LIST_MAX_WIDTH,
  HUB_LIST_MIN_WIDTH,
  isHabitReconfirmedAfterCreation,
} from "./projectHubUtils";

function isProjectHubConflictCause(cause: Cause.Cause<unknown>): boolean {
  const error = Cause.squash(cause);
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "ProjectHubRequestError" &&
    "code" in error &&
    error.code === "conflict"
  );
}

export function ProjectHubMemoryTab({
  environmentId,
  projectId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
}) {
  const gt = useGT();
  const { fits: splitFits, observeRow: observeSplitRow } = useSplitFits(
    HUB_LIST_MIN_WIDTH + HUB_DETAIL_MIN_WIDTH,
  );
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);

  const sortedFiles = sortMemoryFiles(snapshot.memoryFiles);

  const [selectedPath, setSelectedPath] = useState<string | null>(
    () => sortedFiles[0]?.relPath ?? null,
  );
  const [folderOverrides, setFolderOverrides] = useState<MemoryFolderExpandedOverrides>(() =>
    expandMemoryAncestorFolders({}, sortedFiles[0]?.relPath ?? null),
  );
  const [searchFolderOverrides, setSearchFolderOverrides] = useState<MemoryFolderExpandedOverrides>(
    {},
  );
  // Every async response is applied only if it is the latest request of its kind and its file is
  // still selected, so a slow response can never overwrite newer state.
  const selectedPathRef = useRef(selectedPath);
  const draftEpochRef = useRef(0);
  const isNewFileModeRef = useRef(false);
  const requestSeq = useRef({ read: 0, history: 0, write: 0, revert: 0, search: 0 });
  const startRequest = (kind: keyof typeof requestSeq.current) => ++requestSeq.current[kind];
  const isLatest = (kind: keyof typeof requestSeq.current, id: number, relPath: string) =>
    requestSeq.current[kind] === id && selectedPathRef.current === relPath;
  const selectPath = (relPath: string | null) => {
    selectedPathRef.current = relPath;
    setSelectedPath(relPath);
    if (relPath !== null) {
      setFolderOverrides((prev) => expandMemoryAncestorFolders(prev, relPath));
      setSearchFolderOverrides((prev) => expandMemoryAncestorFolders(prev, relPath));
    }
  };
  const [reloadToken, setReloadToken] = useState(0);
  const [isNewFileMode, setIsNewFileMode] = useState(false);
  const setNewFileMode = (next: boolean) => {
    isNewFileModeRef.current = next;
    setIsNewFileMode(next);
  };
  const touchDraft = () => {
    draftEpochRef.current += 1;
  };
  const [isEditing, setIsEditing] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [showNewFileInput, setShowNewFileInput] = useState(false);

  const [loadedFile, setLoadedFile] = useState<ProjectMemoryFile | null>(null);
  const [promotedConflictFile, setPromotedConflictFile] = useState<ProjectMemoryFile | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contentDraft, setContentDraft] = useState("");
  const [summaryDraft, setSummaryDraft] = useState("");
  const [reasonDraft, setReasonDraft] = useState("");
  const [pinnedDraft, setPinnedDraft] = useState(false);
  const [saving, setSaving] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<ReadonlyArray<ProjectMemorySearchHit> | null>(null);

  const [showHistory, setShowHistory] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [history, setHistory] = useState<{
    readonly relPath: string;
    readonly revisions: ReadonlyArray<ProjectMemoryRevision>;
  } | null>(null);
  const [revertingRev, setRevertingRev] = useState<number | null>(null);

  const editing = isEditing || isNewFileMode;
  const isDirty =
    isNewFileMode ||
    (loadedFile !== null &&
      (contentDraft !== loadedFile.content ||
        summaryDraft !== loadedFile.summary ||
        pinnedDraft !== loadedFile.pinned));
  // Writes and reverts lock the editor until they land, so their response never replaces a newer draft.
  const busy = saving || revertingRev !== null;
  // The selection changes before its read returns; writes must target the file whose content is loaded.
  const visibleHistory = history !== null && history.relPath === selectedPath ? history : null;
  const writableFile =
    loadedFile !== null && loadedFile.relPath === selectedPath && !loadingFile ? loadedFile : null;

  const writeMemory = useAtomCommand(serverEnvironment.projectHubMemoryWrite, {
    reportFailure: false,
  });
  const loadHistoryCmd = useAtomCommand(serverEnvironment.projectHubMemoryHistory, {
    reportFailure: false,
  });
  const revertMemory = useAtomCommand(serverEnvironment.projectHubMemoryRevert, {
    reportFailure: false,
  });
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

  const canWriteMemory = useAtomValue(
    serverEnvironment.projectHubMemoryWrite.permissionAtom(environmentId),
  );
  const canRevertMemory = useAtomValue(
    serverEnvironment.projectHubMemoryRevert.permissionAtom(environmentId),
  );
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
  const hasUnsavedInstructionsDraft =
    selectedPath !== null && classifyMemoryFileTier(selectedPath) === "laws" && isDirty;

  // A committed write is newer than any read still in flight, and it clears that file's read error.
  const applyCommittedFile = (file: ProjectMemoryFile) => {
    startRequest("read");
    setLoadingFile(false);
    setLoadError(null);
    setPromotedConflictFile(null);
    setLoadedFile(file);
    setContentDraft(file.content);
    setSummaryDraft(file.summary);
    setPinnedDraft(file.pinned);
  };

  const fetchHistory = async (relPath: string) => {
    const id = startRequest("history");
    setLoadingHistory(true);
    const result = await loadHistoryCmd({
      environmentId,
      input: { projectId, relPath, limit: 25 },
    });
    if (!isLatest("history", id, relPath)) return;
    setLoadingHistory(false);
    if (result._tag === "Success") {
      setHistory({ relPath, revisions: result.value.revisions });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to load history`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches the selected memory file content from the server RPC.
  useEffect(() => {
    // Every selection change re-runs this effect, so the read id alone marks the latest file.
    const id = ++requestSeq.current.read;
    if (selectedPath === null || isNewFileMode) return;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubMemoryRead,
        { environmentId, input: { projectId, relPath: selectedPath } },
        { reportFailure: false },
      );
      if (requestSeq.current.read !== id) return;
      if (result._tag === "Success") {
        setPromotedConflictFile(null);
        setLoadedFile(result.value);
        setContentDraft(result.value.content);
        setSummaryDraft(result.value.summary);
        setPinnedDraft(result.value.pinned);
        setReasonDraft("");
        setLoadError(null);
      } else {
        setPromotedConflictFile(null);
        setLoadedFile(null);
        setLoadError(formatEnvironmentQueryError(result.cause, resolveMessage));
      }
      setLoadingFile(false);
    })();
  }, [
    resolveMessage,
    registry,
    environmentId,
    projectId,
    selectedPath,
    isNewFileMode,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A reloadToken bump re-reads the selected file.
    reloadToken,
  ]);

  const confirmDiscardDraft = async () =>
    !editing ||
    !isDirty ||
    (await readLocalApi()?.dialogs.confirm(
      gt`Discard unsaved changes to ${{ path: selectedPath ?? "" }}?`,
    )) === true;

  const handleSelectFile = async (relPath: string) => {
    if (!(await confirmDiscardDraft())) return;
    setNewFileMode(false);
    setIsEditing(false);
    setPromotedConflictFile(null);
    setShowHistory(false);
    setHistory(null);
    startRequest("history");
    setLoadingFile(true);
    setLoadError(null);
    setFolderOverrides((prev) => expandMemoryAncestorFolders(prev, relPath));
    setSearchFolderOverrides((prev) => expandMemoryAncestorFolders(prev, relPath));
    if (relPath === selectedPath) {
      setReloadToken((token) => token + 1);
      return;
    }
    selectPath(relPath);
  };

  const handleStartNewFile = async () => {
    const trimmed = newFilePath.trim();
    if (!trimmed) {
      toastManager.add({
        type: "error",
        title: gt`Enter a file path (e.g. topics/architecture.md)`,
      });
      return;
    }
    const relPath = normalizeMemoryPath(trimmed);
    const key = memoryPathKey(relPath);
    const existing = sortedFiles.find((file) => memoryPathKey(file.relPath) === key);
    if (existing !== undefined) {
      toastManager.add({
        type: "error",
        title: gt`${{ path: existing.relPath }} already exists. Open it to edit.`,
      });
      return;
    }
    if (!(await confirmDiscardDraft())) return;
    startRequest("history");
    setNewFileMode(true);
    setIsEditing(false);
    setPromotedConflictFile(null);
    touchDraft();
    setLoadingFile(false);
    selectPath(relPath);
    setLoadedFile(null);
    setLoadError(null);
    setContentDraft("");
    setSummaryDraft("");
    setPinnedDraft(false);
    setReasonDraft("Initial creation");
    setShowHistory(false);
    setHistory(null);
    setShowNewFileInput(false);
    setNewFilePath("");
  };

  const writeFile = async (input: {
    readonly content: string;
    readonly summary: string;
    readonly pinned: boolean;
    readonly reason: string;
  }) => {
    const creating = isNewFileMode;
    const target = creating
      ? selectedPath === null
        ? null
        : { relPath: selectedPath, expectedRevision: 0 }
      : writableFile !== null
        ? { relPath: writableFile.relPath, expectedRevision: writableFile.revision }
        : null;
    if (target === null) return;
    const id = startRequest("write");
    setSaving(true);
    const result = await writeMemory({
      environmentId,
      input: {
        projectId,
        ...target,
        content: input.content,
        summary: input.summary,
        pinned: input.pinned,
        ...(input.reason.trim() ? { reason: input.reason.trim() } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Saved ${{ path: result.value.relPath }} (r${{ revision: result.value.revision }})`,
      });
      if (!isLatest("write", id, target.relPath)) return;
      setNewFileMode(false);
      setIsEditing(false);
      // The server canonicalizes new paths, so adopt the one it stored.
      if (result.value.relPath !== target.relPath) selectPath(result.value.relPath);
      applyCommittedFile(result.value);
      setReasonDraft("");
      if (showHistory) {
        void fetchHistory(result.value.relPath);
      }
    } else if (creating && isProjectHubConflictCause(result.cause)) {
      toastManager.add({
        type: "error",
        title: gt`${{ path: target.relPath }} already exists on the server.`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save memory file`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSave = () =>
    writeFile({
      content: contentDraft,
      summary: summaryDraft,
      pinned: pinnedDraft,
      reason: reasonDraft,
    });

  const handleTogglePinned = () => {
    if (isEditing || isNewFileMode) {
      touchDraft();
      setPinnedDraft((prev) => !prev);
      return;
    }
    if (writableFile === null) return;
    void writeFile({
      content: writableFile.content,
      summary: writableFile.summary,
      pinned: !writableFile.pinned,
      reason: writableFile.pinned ? "Unpinned" : "Pinned",
    });
  };

  const handleCancelEdit = () => {
    if (isNewFileMode) {
      setPromotedConflictFile(null);
      setNewFileMode(false);
      setIsEditing(false);
      setLoadingFile(sortedFiles.length > 0);
      selectPath(sortedFiles[0]?.relPath ?? null);
      return;
    }
    if (promotedConflictFile !== null) {
      setIsEditing(false);
      applyCommittedFile(promotedConflictFile);
      setReasonDraft("");
      return;
    }
    setPromotedConflictFile(null);
    setIsEditing(false);
    if (loadedFile !== null) {
      setContentDraft(loadedFile.content);
      setSummaryDraft(loadedFile.summary);
      setPinnedDraft(loadedFile.pinned);
    }
    setReasonDraft("");
  };

  const handleRenderedClick = (event: MouseEvent<HTMLDivElement>) => {
    if (selectedPath === null || !(event.target instanceof Element)) return;
    const href = event.target.closest("a[href]")?.getAttribute("href");
    const target = href ? resolveMemoryLinkPath(selectedPath, href) : null;
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    void handleSelectFile(target);
  };

  const closeHistory = () => {
    setShowHistory(false);
    startRequest("history");
    setLoadingHistory(false);
  };

  const handleToggleHistory = () => {
    if (!selectedPath || isNewFileMode) return;
    if (showHistory) {
      closeHistory();
      return;
    }
    setShowHistory(true);
    void fetchHistory(selectedPath);
  };

  const handleRevert = async (relPath: string, targetRevision: number) => {
    const id = startRequest("revert");
    setRevertingRev(targetRevision);
    const result = await revertMemory({
      environmentId,
      input: {
        projectId,
        relPath,
        targetRevision,
        reason: `Reverted to r${targetRevision} from Project Hub UI`,
      },
    });
    setRevertingRev(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Reverted ${{ path: relPath }} to r${{ revision: targetRevision }}`,
      });
      if (!isLatest("revert", id, relPath)) return;
      applyCommittedFile(result.value);
      void fetchHistory(relPath);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Revert failed`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSearch = async () => {
    const trimmed = searchQuery.trim();
    const id = startRequest("search");
    if (!trimmed) {
      setSearchHits(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const result = await searchMemory({
      environmentId,
      input: { projectId, query: trimmed, limit: 20 },
    });
    if (requestSeq.current.search !== id) return;
    setSearching(false);
    if (result._tag === "Success") {
      setSearchHits(result.value.hits);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Memory search failed`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handlePromoteHabit = async (habit: ProjectProvisionalHabit) => {
    if (!canPromoteHabit || habitsBusy || hasUnsavedInstructionsDraft) return;
    const draftEpochAtStart = draftEpochRef.current;
    setBusyHabitId(habit.id);
    const result = await promoteHabit({
      environmentId,
      input: { projectId, habitId: habit.id },
    });
    setBusyHabitId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Added to Project Rules`,
        description: habit.title,
      });
      if (
        selectedPathRef.current !== null &&
        classifyMemoryFileTier(selectedPathRef.current) === "laws" &&
        !isNewFileModeRef.current
      ) {
        if (draftEpochRef.current !== draftEpochAtStart) {
          setPromotedConflictFile(result.value.instructionsFile);
        } else {
          applyCommittedFile(result.value.instructionsFile);
        }
        if (showHistory) {
          void fetchHistory(result.value.instructionsFile.relPath);
        }
      }
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to promote habit`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Habit reconfirmed`,
        description: habit.title,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to reconfirm habit`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Habit dismissed`,
        description: habit.title,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to dismiss habit`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Habit restored`,
        description: habit.title,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to restore habit`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`${plural(
          { count: result.value.dismissedCount },
          {
            one: part`Pruned ${{ count: result.value.dismissedCount }} stale habit`,
            other: part`Pruned ${{ count: result.value.dismissedCount }} stale habits`,
          },
        )}`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to prune stale habits`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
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

  const selectedTier = selectedPath !== null ? classifyMemoryFileTier(selectedPath) : null;
  const hasFilterQuery = searchQuery.trim().length > 0;
  const filteredFiles = hasFilterQuery
    ? filterMemoryFiles(snapshot.memoryFiles, searchQuery)
    : snapshot.memoryFiles;
  const memoryTree = buildMemoryFileTree(filteredFiles);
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

  const handleSetFolderExpanded = (folderId: string, expanded: boolean) => {
    if (hasFilterQuery) {
      setSearchFolderOverrides((prev) => setMemoryFolderExpanded(prev, folderId, expanded));
      return;
    }
    setFolderOverrides((prev) => setMemoryFolderExpanded(prev, folderId, expanded));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {hasHabitSurface ? (
        <section
          aria-label={gt`Suggested Rules`}
          className="shrink-0 border-b border-border bg-card/40"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <button
              type="button"
              onClick={() => setHabitsExpanded((prev) => !prev)}
              aria-expanded={habitsExpanded}
              className="flex min-w-0 cursor-pointer items-center gap-2 text-left text-xs font-medium text-foreground transition-colors hover:text-foreground/80"
            >
              {habitsExpanded ? (
                <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span>
                <T>Suggested Rules</T>
              </span>
              {staleHabits.length > 0 ? (
                <Badge variant="warning" size="sm">
                  {gt`${{ count: staleHabits.length }} stale`}
                </Badge>
              ) : null}
              {activeHabits.length > 0 ? (
                <Badge variant="outline" size="sm">
                  {gt`${{ count: activeHabits.length }} active`}
                </Badge>
              ) : null}
              {openHabits.length === 0 && dismissedHabits.length > 0 ? (
                <Badge variant="outline" size="sm">
                  {gt`${{ count: dismissedHabits.length }} dismissed`}
                </Badge>
              ) : null}
            </button>

            <div className="flex items-center gap-1.5">
              {dismissedHabits.length > 0 && habitsExpanded ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setShowDismissedHabits((prev) => !prev)}
                >
                  {showDismissedHabits ? (
                    <T>Hide dismissed</T>
                  ) : (
                    <T>
                      Show dismissed (<Var>{dismissedHabits.length}</Var>)
                    </T>
                  )}
                </Button>
              ) : null}
              {staleHabits.length > 0 && canPruneStaleHabits ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={habitsBusy}
                  onClick={() => void handlePruneStaleHabits()}
                >
                  <Trash2Icon />
                  {pruningStaleHabits ? (
                    <T>Pruning...</T>
                  ) : (
                    <T>
                      Prune stale (<Var>{staleHabits.length}</Var>)
                    </T>
                  )}
                </Button>
              ) : null}
            </div>
          </div>

          {habitsExpanded ? (
            <div className="max-h-64 overflow-y-auto border-t border-border/70 px-3 py-2">
              {hasUnsavedInstructionsDraft ? (
                <p className="mb-2 text-2xs text-muted-foreground">
                  <T>
                    Save or discard unsaved INSTRUCTIONS.md edits before approving a suggested rule.
                  </T>
                </p>
              ) : null}
              {visibleHabits.length === 0 ? (
                <p className="py-1 text-xs text-muted-foreground">
                  <T>
                    No active suggested rules. Use Show dismissed to review or restore dismissed
                    rules.
                  </T>
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {visibleHabits.map((habit) => {
                    const isHabitBusy = habitsBusy;
                    const suggestedWhen = formatHubTimestampWithDate(
                      habit.createdAt,
                      resolveMessage,
                    );
                    const showConfirmed = isHabitReconfirmedAfterCreation(
                      habit.createdAt,
                      habit.lastConfirmedAt,
                    );
                    const suggestedTimestampLabel = suggestedWhen
                      ? showConfirmed
                        ? gt`Suggested ${{ when: suggestedWhen }} · Confirmed ${{ confirmed: formatHubTimestamp(habit.lastConfirmedAt, resolveMessage) }}`
                        : gt`Suggested ${{ when: suggestedWhen }}`
                      : null;
                    const createdExact = formatHubExactTimestamp(habit.createdAt);
                    const confirmedExact = showConfirmed
                      ? formatHubExactTimestamp(habit.lastConfirmedAt)
                      : "";
                    const suggestedTimestampTitle = createdExact
                      ? confirmedExact
                        ? gt`Suggested ${{ when: createdExact }} · Confirmed ${{ confirmed: confirmedExact }}`
                        : gt`Suggested ${{ when: createdExact }}`
                      : undefined;
                    return (
                      <div
                        key={habit.id}
                        className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2.5"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-xs font-medium text-foreground">
                              {habit.title}
                            </span>
                            {habit.status === "stale" ? (
                              <Badge variant="warning" size="sm">
                                {habit.staleReason === "model_changed" ? (
                                  <T>Stale · model changed</T>
                                ) : (
                                  <T>Stale · inactive</T>
                                )}
                              </Badge>
                            ) : habit.status === "active" ? (
                              <Badge variant="outline" size="sm">
                                <T>Suggested</T>
                              </Badge>
                            ) : (
                              <Badge variant="outline" size="sm">
                                <T>Dismissed</T>
                              </Badge>
                            )}
                            <span className="text-2xs text-muted-foreground">
                              {habit.sourceModelKey
                                ? `${formatHabitSourceLabel(habit.source)} · ${habit.sourceModelKey}`
                                : formatHabitSourceLabel(habit.source)}
                            </span>
                            {suggestedTimestampLabel ? (
                              <>
                                <span
                                  aria-hidden="true"
                                  className="text-2xs text-muted-foreground/60"
                                >
                                  ·
                                </span>
                                {suggestedTimestampTitle ? (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={<span className="text-2xs text-muted-foreground" />}
                                    >
                                      {suggestedTimestampLabel}
                                    </TooltipTrigger>
                                    <TooltipPopup>{suggestedTimestampTitle}</TooltipPopup>
                                  </Tooltip>
                                ) : (
                                  <span className="text-2xs text-muted-foreground">
                                    {suggestedTimestampLabel}
                                  </span>
                                )}
                              </>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-1">
                            {habit.status === "dismissed" ? (
                              canRestoreHabit ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={isHabitBusy}
                                  onClick={() => void handleRestoreHabit(habit)}
                                >
                                  <RotateCcwIcon />
                                  <T>Restore</T>
                                </Button>
                              ) : null
                            ) : (
                              <>
                                {canPromoteHabit ? (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={isHabitBusy || hasUnsavedInstructionsDraft}
                                    title={
                                      hasUnsavedInstructionsDraft
                                        ? gt`Save or discard unsaved INSTRUCTIONS.md edits before approving`
                                        : undefined
                                    }
                                    onClick={() => void handlePromoteHabit(habit)}
                                  >
                                    <ShieldCheckIcon />
                                    <T>Approve</T>
                                  </Button>
                                ) : null}
                                {habit.status === "stale" && canKeepHabit ? (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={isHabitBusy}
                                    onClick={() => void handleKeepHabit(habit)}
                                  >
                                    <CheckIcon />
                                    <T>Keep</T>
                                  </Button>
                                ) : null}
                                {canDismissHabit ? (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={isHabitBusy}
                                    onClick={() => void handleDismissHabit(habit)}
                                  >
                                    <T>Dismiss</T>
                                  </Button>
                                ) : null}
                              </>
                            )}
                          </div>
                        </div>

                        <p className="rounded bg-muted/40 px-2 py-1 font-mono text-xs text-foreground">
                          {habit.ruleText}
                        </p>
                        {habit.rationale ? (
                          <p className="text-xs text-muted-foreground">{habit.rationale}</p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
        </section>
      ) : null}

      <div
        ref={observeSplitRow}
        className={cn(
          "flex min-h-0 flex-1 divide-border",
          splitFits ? "flex-row divide-x" : "flex-col divide-y",
        )}
      >
        <ResizablePane
          as="aside"
          aria-label={gt`Memory files`}
          resizable={splitFits}
          storageKey="t3code.projectHub.memoryListWidth"
          edge="right"
          defaultWidth={HUB_LIST_DEFAULT_WIDTH}
          defaultWidthFraction={HUB_LIST_DEFAULT_FRACTION}
          minWidth={HUB_LIST_MIN_WIDTH}
          maxWidth={HUB_LIST_MAX_WIDTH}
          contentMinWidth={HUB_DETAIL_MIN_WIDTH}
          resizeLabel={gt`Resize memory file list`}
          className="flex flex-col"
        >
          <div className="flex flex-col gap-2 border-b border-border p-3">
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <Input
                  size="sm"
                  type="search"
                  value={searchQuery}
                  onChange={(event) => {
                    const val = event.target.value;
                    startRequest("search");
                    setSearching(false);
                    setSearchHits(null);
                    setSearchQuery(val);
                    setSearchFolderOverrides({});
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleSearch();
                  }}
                  placeholder={gt`Search memory...`}
                  aria-label={gt`Search memory files`}
                />
              </div>
              <Button
                size="icon-sm"
                variant="outline"
                aria-label={gt`Run memory search`}
                disabled={searching}
                onClick={() => void handleSearch()}
              >
                <SearchIcon />
              </Button>
              {searchHits !== null || searchQuery.length > 0 ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Clear search`}
                  onClick={() => {
                    startRequest("search");
                    setSearching(false);
                    setSearchQuery("");
                    setSearchHits(null);
                    setSearchFolderOverrides({});
                  }}
                >
                  <XIcon />
                </Button>
              ) : null}
            </div>

            {canWriteMemory ? (
              showNewFileInput ? (
                <div className="flex items-center gap-1.5">
                  <div className="min-w-0 flex-1">
                    <Input
                      size="compact"
                      font="mono"
                      value={newFilePath}
                      onChange={(event) => setNewFilePath(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleStartNewFile();
                        if (event.key === "Escape") setShowNewFileInput(false);
                      }}
                      placeholder="topics/notes.md"
                      aria-label={gt`New memory file path`}
                    />
                  </div>
                  <Button size="xs" onClick={() => void handleStartNewFile()}>
                    <T>Create</T>
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setShowNewFileInput(false)}>
                    <T>Cancel</T>
                  </Button>
                </div>
              ) : (
                <Button size="xs" variant="outline" onClick={() => setShowNewFileInput(true)}>
                  <PlusIcon />
                  <T>New Memory File</T>
                </Button>
              )
            ) : null}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-1 p-2">
              {searchHits !== null ? (
                <>
                  <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                    <T>
                      Search results (<Var>{searchHits.length}</Var>)
                    </T>
                  </div>
                  {searchHits.length === 0 ? (
                    <p className="px-2 py-4 text-xs text-muted-foreground">
                      <T>No matches found.</T>
                    </p>
                  ) : (
                    searchHits.map((hit) => (
                      <button
                        key={`${hit.relPath}:${hit.revision}`}
                        type="button"
                        onClick={() => void handleSelectFile(hit.relPath)}
                        className="flex w-full cursor-pointer flex-col gap-1 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-xs font-medium text-foreground">
                            {hit.relPath}
                          </span>
                          <Badge variant="outline" size="sm">
                            {`r${hit.revision}`}
                          </Badge>
                        </div>
                        <p className="line-clamp-2 text-xs text-muted-foreground">{hit.snippet}</p>
                      </button>
                    ))
                  )}
                </>
              ) : sortedFiles.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  <T>No memory files yet. Create INSTRUCTIONS.md or MEMORY.md.</T>
                </p>
              ) : visibleTreeRows.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  <T>No matching file paths. Press Enter to search file contents.</T>
                </p>
              ) : (
                visibleTreeRows.map((row, index) => {
                  if (row.kind === "folder") {
                    const folder = row.node;
                    const clampedDepth = Math.min(folder.depth, 5);
                    const indentPx = clampedDepth > 0 ? clampedDepth * 14 + 8 : undefined;
                    const prevRow = index > 0 ? visibleTreeRows[index - 1] : undefined;
                    const isFirstTopFolderAfterRootFiles =
                      folder.depth === 0 &&
                      prevRow !== undefined &&
                      prevRow.kind === "file" &&
                      prevRow.node.depth === 0;
                    return (
                      <button
                        key={`folder:${folder.id}`}
                        type="button"
                        aria-expanded={row.expanded}
                        style={
                          indentPx !== undefined ? { paddingLeft: `${indentPx}px` } : undefined
                        }
                        onClick={() => handleToggleFolder(folder)}
                        onKeyDown={(event) => {
                          if (event.key === "ArrowRight" && !row.expanded) {
                            event.preventDefault();
                            handleSetFolderExpanded(folder.id, true);
                          } else if (event.key === "ArrowLeft" && row.expanded) {
                            event.preventDefault();
                            handleSetFolderExpanded(folder.id, false);
                          }
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/60",
                          isFirstTopFolderAfterRootFiles && "mt-1.5",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs font-medium text-foreground">
                          {row.expanded ? (
                            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          {row.expanded ? (
                            <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="truncate">{folder.name}</span>
                        </span>
                        <Badge variant="secondary" size="sm">
                          {folder.fileCount}
                        </Badge>
                      </button>
                    );
                  }

                  const { file, name, depth, tier } = row.node;
                  const isSelected = selectedPath === file.relPath && !isNewFileMode;
                  const clampedDepth = Math.min(depth, 5);
                  const indentPx = clampedDepth > 0 ? clampedDepth * 14 + 14 : undefined;
                  return (
                    <button
                      key={file.relPath}
                      type="button"
                      aria-current={isSelected ? "page" : undefined}
                      style={indentPx !== undefined ? { paddingLeft: `${indentPx}px` } : undefined}
                      onClick={() => void handleSelectFile(file.relPath)}
                      className={
                        isSelected
                          ? "flex w-full cursor-pointer flex-col gap-1 rounded-md bg-accent px-2.5 py-2 text-left"
                          : "flex w-full cursor-pointer flex-col gap-1 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent/60"
                      }
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs font-medium text-foreground">
                          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{name}</span>
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {file.pinned ? (
                            <PinIcon className="size-3 text-muted-foreground" />
                          ) : null}
                          <Badge variant="outline" size="sm">
                            {`r${file.revision}`}
                          </Badge>
                        </div>
                      </div>
                      {tier === "laws" ? (
                        <div className="flex items-center gap-1">
                          <Badge variant="info" size="sm">
                            <T>Project Rules</T>
                          </Badge>
                        </div>
                      ) : tier === "facts" ? (
                        <div className="flex items-center gap-1">
                          <Badge variant="secondary" size="sm">
                            <T>Facts</T>
                          </Badge>
                        </div>
                      ) : null}
                      {file.summary ? (
                        <p className="line-clamp-1 text-xs text-muted-foreground">{file.summary}</p>
                      ) : null}
                      <div className="flex items-center justify-between text-2xs text-muted-foreground">
                        <span>
                          {file.updatedByActor} / {formatByteSize(file.byteSize)}
                        </span>
                        <span>{formatHubTimestamp(file.updatedAt, resolveMessage)}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </ResizablePane>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {selectedPath === null ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
              <T>Select a memory file or create a new one.</T>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate font-mono text-sm font-medium text-foreground">
                    {selectedPath}
                  </span>
                  {selectedTier === "laws" ? (
                    <Badge variant="info" size="sm">
                      <T>Project Rules</T>
                    </Badge>
                  ) : selectedTier === "facts" ? (
                    <Badge variant="secondary" size="sm">
                      <T>Facts</T>
                    </Badge>
                  ) : null}
                  {isNewFileMode ? (
                    <Badge variant="info" size="sm">
                      <T>new file</T>
                    </Badge>
                  ) : loadedFile ? (
                    <Badge variant="secondary" size="sm">
                      {`r${loadedFile.revision}`}
                    </Badge>
                  ) : null}
                  {isDirty ? (
                    <Badge variant="warning" size="sm">
                      <T>unsaved</T>
                    </Badge>
                  ) : null}
                </div>

                <div className="flex items-center gap-1.5">
                  {canWriteMemory ? (
                    <Button
                      size="xs"
                      variant={pinnedDraft ? "secondary" : "ghost"}
                      disabled={busy || (!isNewFileMode && writableFile === null)}
                      onClick={handleTogglePinned}
                    >
                      <PinIcon />
                      {pinnedDraft ? <T>Pinned</T> : <T>Pin</T>}
                    </Button>
                  ) : null}
                  {!isNewFileMode ? (
                    <Button
                      size="xs"
                      variant={showHistory ? "secondary" : "outline"}
                      onClick={handleToggleHistory}
                    >
                      <HistoryIcon />
                      <T>History</T>
                    </Button>
                  ) : null}
                  {canWriteMemory ? (
                    editing ? (
                      <>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={handleCancelEdit}
                        >
                          <T>Cancel</T>
                        </Button>
                        <Button
                          size="xs"
                          disabled={busy || !isDirty}
                          onClick={() => void handleSave()}
                        >
                          <SaveIcon />
                          {saving ? <T>Saving...</T> : <T>Save</T>}
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || writableFile === null}
                        onClick={() => setIsEditing(true)}
                      >
                        <PencilIcon />
                        <T>Edit</T>
                      </Button>
                    )
                  ) : null}
                </div>
              </div>

              {selectedTier === "laws" && !loadingFile && !loadError
                ? (() => {
                    const instructionsCharCount = (
                      editing ? contentDraft : (loadedFile?.content ?? "")
                    ).trim().length;
                    return (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground">
                        <span>
                          {gt`First ${{ limit: PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS.toLocaleString() }} chars + Promoted Laws auto-injected each turn.`}
                        </span>
                        {instructionsCharCount > PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS ? (
                          <Badge variant="warning" size="sm">
                            {gt`${{ count: instructionsCharCount.toLocaleString() }} / ${{ limit: PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS.toLocaleString() }} chars`}
                          </Badge>
                        ) : null}
                      </div>
                    );
                  })()
                : null}

              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  {loadingFile ? (
                    <div className="flex items-center gap-2 p-4 py-8 text-xs text-muted-foreground">
                      <Spinner size="sm" />
                      <T>
                        Loading <Var>{selectedPath}</Var>...
                      </T>
                    </div>
                  ) : loadError ? (
                    <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                      {loadError}
                    </div>
                  ) : editing ? (
                    <>
                      {promotedConflictFile !== null ? (
                        <div
                          role="status"
                          className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                        >
                          <span>
                            <T>
                              INSTRUCTIONS.md updated to r<Var>{promotedConflictFile.revision}</Var>{" "}
                              while you were editing. Your draft was kept intact.
                            </T>
                          </span>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              applyCommittedFile(promotedConflictFile);
                              setIsEditing(false);
                            }}
                          >
                            <T>Load latest</T>
                          </Button>
                        </div>
                      ) : null}
                      <div className="grid grid-cols-1 gap-2 border-b border-border p-3 sm:grid-cols-2">
                        <Input
                          size="sm"
                          value={summaryDraft}
                          readOnly={busy}
                          onChange={(event) => {
                            touchDraft();
                            setSummaryDraft(event.target.value);
                          }}
                          placeholder={gt`Short summary for coordinator index...`}
                          aria-label={gt`Memory file summary`}
                        />
                        <Input
                          size="sm"
                          value={reasonDraft}
                          readOnly={busy}
                          onChange={(event) => setReasonDraft(event.target.value)}
                          placeholder={gt`Optional change note (for revision history)`}
                          aria-label={gt`Revision reason`}
                        />
                      </div>
                      {/* A full-pane editor surface; the Textarea primitive caps its height. */}
                      <textarea
                        value={contentDraft}
                        readOnly={busy}
                        onChange={(event) => {
                          touchDraft();
                          setContentDraft(event.target.value);
                        }}
                        placeholder={gt`Write shared project instructions, architecture decisions, or domain notes in Markdown...`}
                        aria-label={gt`Memory file content`}
                        spellCheck={false}
                        className="min-h-0 flex-1 resize-none bg-transparent px-4 py-3 font-mono text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/72"
                      />
                    </>
                  ) : (
                    <>
                      {loadedFile?.summary ? (
                        <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
                          {loadedFile.summary}
                        </p>
                      ) : null}
                      <ScrollArea className="min-h-0 flex-1">
                        {loadedFile?.content.trim() ? (
                          <div onClickCapture={handleRenderedClick}>
                            <ChatMarkdown
                              text={loadedFile.content}
                              cwd={undefined}
                              environmentId={environmentId}
                              className="mx-auto max-w-4xl px-6 py-5"
                            />
                          </div>
                        ) : (
                          <p className="p-6 text-sm text-muted-foreground">
                            <T>This memory file is currently empty.</T>
                          </p>
                        )}
                      </ScrollArea>
                    </>
                  )}
                </div>

                {showHistory ? (
                  <aside className="flex w-72 shrink-0 flex-col border-l border-border bg-card/50">
                    <div className="flex items-center justify-between border-b border-border px-3 py-2">
                      <span className="text-xs font-semibold text-foreground">
                        <T>Revision History</T>
                      </span>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Close history`}
                        onClick={closeHistory}
                      >
                        <XIcon />
                      </Button>
                    </div>
                    <ScrollArea className="min-h-0 flex-1">
                      <div className="flex flex-col gap-2 p-3">
                        {loadingHistory ? (
                          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                            <Spinner size="xs" />
                            <T>Loading revisions...</T>
                          </div>
                        ) : visibleHistory === null || visibleHistory.revisions.length === 0 ? (
                          <p className="py-4 text-xs text-muted-foreground">
                            <T>No revisions recorded.</T>
                          </p>
                        ) : (
                          visibleHistory.revisions.map((rev) => {
                            const isCurrent = loadedFile?.revision === rev.revision;
                            return (
                              <div
                                key={rev.id}
                                className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2.5"
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <div className="flex items-center gap-1.5">
                                    <Badge variant={isCurrent ? "info" : "outline"} size="sm">
                                      {`r${rev.revision}`}
                                    </Badge>
                                    <span className="text-xs text-muted-foreground">
                                      {rev.actorKind}
                                    </span>
                                  </div>
                                  <span className="text-2xs text-muted-foreground">
                                    {formatHubTimestamp(rev.createdAt, resolveMessage)}
                                  </span>
                                </div>
                                {rev.reason ? (
                                  <p className="text-xs text-foreground">{rev.reason}</p>
                                ) : null}
                                <pre className="max-h-20 overflow-hidden whitespace-pre-wrap rounded bg-muted/50 p-1.5 font-mono text-2xs text-muted-foreground">
                                  {rev.content.slice(0, 220)}
                                </pre>
                                {!isCurrent && canRevertMemory ? (
                                  <div className="flex justify-end">
                                    <Button
                                      size="micro"
                                      variant="outline"
                                      disabled={busy || editing}
                                      onClick={() =>
                                        void handleRevert(visibleHistory.relPath, rev.revision)
                                      }
                                    >
                                      <RotateCcwIcon />
                                      {revertingRev === rev.revision ? (
                                        <T>Reverting...</T>
                                      ) : (
                                        <T>Revert</T>
                                      )}
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                      </div>
                    </ScrollArea>
                  </aside>
                ) : null}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
