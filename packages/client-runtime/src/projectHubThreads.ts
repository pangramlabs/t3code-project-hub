import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectHubRemoteThread } from "@t3tools/contracts/projectHub";

import { scopeThreadRef } from "./environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { isThreadWorking } from "./state/threadInbox.ts";

export type ProjectHubThreadBucket = "waiting" | "working" | "idle" | "reminder" | "settled";

export type ProjectHubRemoteThreadReachability =
  | "connected"
  | "via-link"
  | "offline"
  | "unavailable";

export type ProjectHubThreadEntry =
  | {
      readonly kind: "local";
      readonly shell: EnvironmentThreadShell;
    }
  | {
      readonly kind: "remote";
      readonly record: ProjectHubRemoteThread;
      readonly liveShell: EnvironmentThreadShell | null;
      readonly environmentLabel: string;
      readonly reachability: ProjectHubRemoteThreadReachability;
    };

export interface ProjectHubThreadBuckets {
  readonly waiting: ReadonlyArray<EnvironmentThreadShell>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  readonly idle: ReadonlyArray<EnvironmentThreadShell>;
  readonly reminder: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
  readonly visible: ReadonlyArray<EnvironmentThreadShell>;
}

export interface ProjectHubThreadEntryBuckets {
  readonly waiting: ReadonlyArray<ProjectHubThreadEntry>;
  readonly working: ReadonlyArray<ProjectHubThreadEntry>;
  readonly idle: ReadonlyArray<ProjectHubThreadEntry>;
  readonly reminder: ReadonlyArray<ProjectHubThreadEntry>;
  readonly settled: ReadonlyArray<ProjectHubThreadEntry>;
  readonly visible: ReadonlyArray<ProjectHubThreadEntry>;
}

export interface ProjectHubLaunchTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly environmentLabel: string;
  readonly projectTitle: string;
  readonly isLocal: boolean;
}

export function scopedHubThreadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

export function indexThreadShellsByScopedKey(
  shells: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, EnvironmentThreadShell> {
  const map = new Map<string, EnvironmentThreadShell>();
  for (const shell of shells) {
    map.set(scopedHubThreadKey(shell.environmentId, shell.id), shell);
  }
  return map;
}

function isHubThreadWaitingOnUser(thread: EnvironmentThreadShell): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.hasActionableProposedPlan ||
    (thread.pendingGuestMessageCount ?? 0) > 0
  );
}

function isHubThreadActiveWorking(thread: EnvironmentThreadShell): boolean {
  return isThreadWorking(thread) || thread.pendingBackgroundTasks.length > 0;
}

function isHubThreadSettled(thread: EnvironmentThreadShell): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

/**
 * Classifies a worker thread into its Project Hub bucket.
 * Precedence: settled > waiting > working > reminder > idle.
 */
export function classifyProjectHubThreadBucket(
  thread: EnvironmentThreadShell,
): ProjectHubThreadBucket {
  if (isHubThreadSettled(thread)) return "settled";
  if (isHubThreadWaitingOnUser(thread)) return "waiting";
  if (isHubThreadActiveWorking(thread)) return "working";
  if (thread.snoozedUntil !== null) return "reminder";
  return "idle";
}

/**
 * Explicit reachability state table: connected+shell -> "connected";
 * connected+loaded+missing -> "unavailable"; disconnected+link -> "via-link"; else "offline".
 */
function resolveRemoteThreadReachability(params: {
  readonly isEnvConnected: boolean;
  readonly isShellLoaded: boolean;
  readonly liveShell: EnvironmentThreadShell | null;
  readonly hasReachableLink: boolean;
}): ProjectHubRemoteThreadReachability {
  if (params.isEnvConnected && params.liveShell !== null) return "connected";
  if (params.isEnvConnected && params.isShellLoaded && params.liveShell === null) {
    return "unavailable";
  }
  if (!params.isEnvConnected && params.hasReachableLink) return "via-link";
  return "offline";
}

/**
 * Classifies a remote Hub thread from its reachability, live shell (when connected),
 * or cached snapshot status.
 */
function classifyProjectHubRemoteThreadBucket(
  record: ProjectHubRemoteThread,
  liveShell: EnvironmentThreadShell | null,
  reachability: ProjectHubRemoteThreadReachability,
): ProjectHubThreadBucket {
  if (reachability === "unavailable") return "settled";
  if (liveShell !== null) {
    return classifyProjectHubThreadBucket(liveShell);
  }
  if (record.settledAt !== null || record.lastStatus === "settled") return "settled";
  if (record.lastStatus === "waiting") return "waiting";
  if (record.lastStatus === "working") return "working";
  return "idle";
}

function classifyProjectHubThreadEntryBucket(entry: ProjectHubThreadEntry): ProjectHubThreadBucket {
  return entry.kind === "local"
    ? classifyProjectHubThreadBucket(entry.shell)
    : classifyProjectHubRemoteThreadBucket(entry.record, entry.liveShell, entry.reachability);
}

export function resolveProjectHubThreadEntryRef(entry: ProjectHubThreadEntry): ScopedThreadRef {
  return entry.kind === "local"
    ? scopeThreadRef(entry.shell.environmentId, entry.shell.id)
    : scopeThreadRef(entry.record.remoteEnvironmentId, entry.record.remoteThreadId);
}

export function resolveProjectHubThreadEntryKey(entry: ProjectHubThreadEntry): string {
  const ref = resolveProjectHubThreadEntryRef(entry);
  return scopedHubThreadKey(ref.environmentId, ref.threadId);
}

export function resolveProjectHubThreadEntryTitle(entry: ProjectHubThreadEntry): string {
  if (entry.kind === "local") return entry.shell.title;
  const liveTitle = entry.liveShell?.title?.trim();
  if (liveTitle) return liveTitle;
  const recordTitle = entry.record.title.trim();
  if (recordTitle) return recordTitle;
  return entry.record.remoteThreadId;
}

export function resolveProjectHubThreadEntryUpdatedAt(entry: ProjectHubThreadEntry): string {
  return entry.kind === "local"
    ? entry.shell.updatedAt
    : (entry.liveShell?.updatedAt ?? entry.record.updatedAt);
}

/**
 * O(1) join of local Hub worker shells with tracked `hub_remote_threads` records against the
 * client's existing connected thread shells and peer link reachability.
 * Gracefully degrades to local-only entries on older servers (`supportsRemoteThreads !== true`).
 */
export function joinProjectHubThreads(input: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly localShells: ReadonlyArray<EnvironmentThreadShell>;
  readonly remoteThreads?: ReadonlyArray<ProjectHubRemoteThread> | undefined;
  readonly supportsRemoteThreads?: boolean | undefined;
  readonly coordinatorThreadId?: ThreadId | null | undefined;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly loadedShellEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly connectedShellsByKey?: ReadonlyMap<string, EnvironmentThreadShell> | undefined;
  readonly reachableLinkedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
}): ReadonlyArray<ProjectHubThreadEntry> {
  const coordinatorThreadId = input.coordinatorThreadId ?? null;
  const entries: ProjectHubThreadEntry[] = [];
  const seenKeys = new Set<string>();

  for (const shell of input.localShells) {
    if (shell.deletedAt !== null || shell.archivedAt !== null) continue;
    if (coordinatorThreadId !== null && shell.id === coordinatorThreadId) continue;
    const key = scopedHubThreadKey(shell.environmentId, shell.id);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    entries.push({ kind: "local", shell });
  }

  if (input.supportsRemoteThreads !== true || !input.remoteThreads?.length) {
    return entries;
  }

  for (const record of input.remoteThreads) {
    if (record.remoteEnvironmentId === input.hubEnvironmentId) continue;
    const key = scopedHubThreadKey(record.remoteEnvironmentId, record.remoteThreadId);
    if (seenKeys.has(key)) continue;

    const rawShell = input.connectedShellsByKey?.get(key) ?? null;
    const isEnvConnected =
      input.connectedEnvironmentIds !== undefined
        ? input.connectedEnvironmentIds.has(record.remoteEnvironmentId)
        : rawShell !== null;
    if (
      isEnvConnected &&
      rawShell !== null &&
      (rawShell.deletedAt !== null || rawShell.archivedAt !== null)
    ) {
      continue;
    }

    const liveShell = isEnvConnected ? rawShell : null;
    const reachability = resolveRemoteThreadReachability({
      isEnvConnected,
      isShellLoaded: input.loadedShellEnvironmentIds?.has(record.remoteEnvironmentId) ?? false,
      liveShell,
      hasReachableLink:
        input.reachableLinkedEnvironmentIds?.has(record.remoteEnvironmentId) ?? false,
    });

    const environmentLabel =
      input.environmentLabels?.get(record.remoteEnvironmentId)?.trim() ||
      record.remoteEnvironmentLabel.trim() ||
      record.remoteEnvironmentId;

    seenKeys.add(key);
    entries.push({
      kind: "remote",
      record,
      liveShell,
      environmentLabel,
      reachability,
    });
  }

  return entries;
}

/**
 * Filters, sorts (most recently updated first), and buckets unified local + remote Hub thread entries.
 */
export function bucketProjectHubThreadEntries(
  entries: ReadonlyArray<ProjectHubThreadEntry>,
  options?: {
    readonly query?: string | null | undefined;
  },
): ProjectHubThreadEntryBuckets {
  const query = options?.query?.trim().toLowerCase() ?? "";

  const visible = entries
    .filter((entry) => {
      if (query.length === 0) return true;
      const title = resolveProjectHubThreadEntryTitle(entry).toLowerCase();
      if (title.includes(query)) return true;
      const branch =
        entry.kind === "local" ? entry.shell.branch : (entry.liveShell?.branch ?? null);
      if (branch && branch.toLowerCase().includes(query)) return true;
      if (entry.kind === "remote" && entry.environmentLabel.toLowerCase().includes(query)) {
        return true;
      }
      return false;
    })
    .sort((a, b) =>
      resolveProjectHubThreadEntryUpdatedAt(b).localeCompare(
        resolveProjectHubThreadEntryUpdatedAt(a),
      ),
    );

  const waiting: ProjectHubThreadEntry[] = [];
  const working: ProjectHubThreadEntry[] = [];
  const idle: ProjectHubThreadEntry[] = [];
  const reminder: ProjectHubThreadEntry[] = [];
  const settled: ProjectHubThreadEntry[] = [];

  for (const entry of visible) {
    switch (classifyProjectHubThreadEntryBucket(entry)) {
      case "settled":
        settled.push(entry);
        break;
      case "waiting":
        waiting.push(entry);
        break;
      case "working":
        working.push(entry);
        break;
      case "reminder":
        reminder.push(entry);
        break;
      case "idle":
        idle.push(entry);
        break;
    }
  }

  return { waiting, working, idle, reminder, settled, visible };
}

/** Counts unsettled local + remote worker entries in a Project Hub. */
export function countActiveHubThreadEntries(entries: ReadonlyArray<ProjectHubThreadEntry>): number {
  let count = 0;
  for (const entry of entries) {
    if (classifyProjectHubThreadEntryBucket(entry) === "settled") continue;
    count += 1;
  }
  return count;
}

function workspaceFolderBasename(workspaceRoot: string | null | undefined): string | null {
  if (!workspaceRoot) return null;
  const normalized = workspaceRoot.replace(/[\\/]+$/, "");
  if (!normalized) return null;
  const lastSlash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  return base.trim().toLowerCase() || null;
}

/**
 * Resolves connected remote machines that host a matching repository/project for a Project Hub,
 * powering the lightweight `+` -> "New thread on..." machine picker (Decision 2A).
 */
export function resolveProjectHubRemoteLaunchTargets(input: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly hubProject: EnvironmentProject | null | undefined;
  readonly allProjects: ReadonlyArray<EnvironmentProject>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly canOperateEnvironment?: ((environmentId: EnvironmentId) => boolean) | undefined;
}): ReadonlyArray<ProjectHubLaunchTarget> {
  const hubProject = input.hubProject;
  if (!hubProject) return [];

  const hubRepoKey = hubProject.repositoryIdentity
    ? repositoryGroupingKeyOf(hubProject.repositoryIdentity)
    : null;
  const hubBasename = workspaceFolderBasename(hubProject.workspaceRoot);

  const byEnvironment = new Map<EnvironmentId, ProjectHubLaunchTarget>();
  for (const candidate of input.allProjects) {
    if (candidate.environmentId === input.hubEnvironmentId) continue;
    if (candidate.archivedAt != null) continue;
    if (!input.connectedEnvironmentIds.has(candidate.environmentId)) continue;
    if (input.canOperateEnvironment && !input.canOperateEnvironment(candidate.environmentId)) {
      continue;
    }
    if (byEnvironment.has(candidate.environmentId)) continue;

    const candidateRepoKey = candidate.repositoryIdentity
      ? repositoryGroupingKeyOf(candidate.repositoryIdentity)
      : null;
    let matches = false;
    if (hubRepoKey !== null && candidateRepoKey !== null) {
      matches = hubRepoKey === candidateRepoKey;
    } else if (hubRepoKey === null || candidateRepoKey === null) {
      const candidateBasename = workspaceFolderBasename(candidate.workspaceRoot);
      matches =
        (hubBasename !== null && candidateBasename !== null && hubBasename === candidateBasename) ||
        (hubProject.title.trim().length > 0 && candidate.title === hubProject.title);
    }
    if (!matches) continue;

    const environmentLabel =
      input.environmentLabels?.get(candidate.environmentId)?.trim() || candidate.environmentId;
    byEnvironment.set(candidate.environmentId, {
      environmentId: candidate.environmentId,
      projectId: candidate.id,
      environmentLabel,
      projectTitle: candidate.title,
      isLocal: false,
    });
  }

  return [...byEnvironment.values()].sort((a, b) =>
    a.environmentLabel.localeCompare(b.environmentLabel),
  );
}

/**
 * Filters, sorts (most recently updated first), and buckets project worker threads for Project Hub.
 * Always excludes deleted, archived, and Coordinator threads.
 */
export function bucketProjectHubThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  options?: {
    readonly coordinatorThreadId?: ThreadId | null | undefined;
    readonly query?: string | null | undefined;
  },
): ProjectHubThreadBuckets {
  const coordinatorThreadId = options?.coordinatorThreadId ?? null;
  const query = options?.query?.trim().toLowerCase() ?? "";

  const visible = shells
    .filter((thread) => {
      if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
      if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) return false;
      if (query.length === 0) return true;
      return (
        thread.title.toLowerCase().includes(query) ||
        (thread.branch?.toLowerCase().includes(query) ?? false)
      );
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const waiting: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const idle: EnvironmentThreadShell[] = [];
  const reminder: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];

  for (const thread of visible) {
    switch (classifyProjectHubThreadBucket(thread)) {
      case "settled":
        settled.push(thread);
        break;
      case "waiting":
        waiting.push(thread);
        break;
      case "working":
        working.push(thread);
        break;
      case "reminder":
        reminder.push(thread);
        break;
      case "idle":
        idle.push(thread);
        break;
    }
  }

  return { waiting, working, idle, reminder, settled, visible };
}

/** Counts non-deleted, non-archived, unsettled worker threads (excluding the Coordinator). */
export function countActiveHubWorkers(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  options?: {
    readonly coordinatorThreadId?: ThreadId | null | undefined;
  },
): number {
  const coordinatorThreadId = options?.coordinatorThreadId ?? null;
  let count = 0;
  for (const thread of shells) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) continue;
    if (isHubThreadSettled(thread)) continue;
    count += 1;
  }
  return count;
}
