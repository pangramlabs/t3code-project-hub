import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import type { EnvironmentThreadShell } from "./state/models.ts";
import { isThreadWorking } from "./state/threadInbox.ts";

export type ProjectHubThreadBucket = "waiting" | "working" | "idle" | "reminder" | "settled";

export interface ProjectHubThreadBuckets {
  readonly waiting: ReadonlyArray<EnvironmentThreadShell>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  readonly idle: ReadonlyArray<EnvironmentThreadShell>;
  readonly reminder: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
  readonly visible: ReadonlyArray<EnvironmentThreadShell>;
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
