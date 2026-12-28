import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  bucketProjectHubThreads,
  classifyProjectHubThreadBucket,
  countActiveHubWorkers,
} from "./projectHubThreads.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const ENV_ID = EnvironmentId.make("env-hub-threads");
const PROJECT_ID = ProjectId.make("proj-hub-threads");

function makeThread(
  overrides: Partial<EnvironmentThreadShell> & { readonly id: ThreadId; readonly title: string },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    modelSelection: { provider: "codex", model: "gpt-5.3-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null,
    remoteWorking: false,
    pendingSubagentRequest: null,
    error: null,
    createdAt: "2026-12-01T02:00:00.000Z",
    updatedAt: "2026-12-01T03:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    pendingToolCallCount: 0,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("projectHubThreads", () => {
  it("enforces bucket precedence settled > waiting > working > reminder > idle", () => {
    const settledEvenWhenWaiting = makeThread({
      id: ThreadId.make("t-settled"),
      title: "Settled thread",
      settledAt: "2026-12-01T03:00:00.000Z",
      hasPendingApprovals: true,
      remoteWorking: true,
      snoozedUntil: "2026-12-02T00:00:00.000Z",
    });
    expect(classifyProjectHubThreadBucket(settledEvenWhenWaiting)).toBe("settled");

    const activeOverrideBeatsSettledAt = makeThread({
      id: ThreadId.make("t-active-override"),
      title: "Un-settled thread",
      settledAt: "2026-12-01T03:00:00.000Z",
      settledOverride: "active",
      hasPendingUserInput: true,
    });
    expect(classifyProjectHubThreadBucket(activeOverrideBeatsSettledAt)).toBe("waiting");

    const waitingBeatsWorking = makeThread({
      id: ThreadId.make("t-waiting"),
      title: "Waiting thread",
      hasActionableProposedPlan: true,
      remoteWorking: true,
      snoozedUntil: "2026-12-02T00:00:00.000Z",
    });
    expect(classifyProjectHubThreadBucket(waitingBeatsWorking)).toBe("waiting");

    const workingBeatsReminder = makeThread({
      id: ThreadId.make("t-working"),
      title: "Working thread",
      remoteWorking: true,
      snoozedUntil: "2026-12-02T00:00:00.000Z",
    });
    expect(classifyProjectHubThreadBucket(workingBeatsReminder)).toBe("working");

    const reminderThread = makeThread({
      id: ThreadId.make("t-reminder"),
      title: "Snoozed thread",
      snoozedUntil: "2026-12-02T00:00:00.000Z",
    });
    expect(classifyProjectHubThreadBucket(reminderThread)).toBe("reminder");

    const idleThread = makeThread({
      id: ThreadId.make("t-idle"),
      title: "Idle thread",
    });
    expect(classifyProjectHubThreadBucket(idleThread)).toBe("idle");
  });

  it("excludes Coordinator, archived, and deleted threads, filters by title/branch, and counts active workers", () => {
    const coordId = ThreadId.make("t-coord");
    const threads = [
      makeThread({ id: coordId, title: "Coordinator", remoteWorking: true }),
      makeThread({
        id: ThreadId.make("t-deleted"),
        title: "Deleted",
        deletedAt: "2026-12-01T03:01:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("t-archived"),
        title: "Archived",
        archivedAt: "2026-12-01T03:01:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("t-wait-1"),
        title: "Approve migration",
        branch: "feat/duo-split",
        hasPendingApprovals: true,
        updatedAt: "2026-12-01T03:05:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("t-work-1"),
        title: "Build iOS binary",
        branch: "feat/duo-ci",
        remoteWorking: true,
        updatedAt: "2026-12-01T03:10:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("t-idle-1"),
        title: "Investigate flaky test",
        updatedAt: "2026-12-01T03:02:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("t-settled-1"),
        title: "Old finished task",
        settledOverride: "settled",
        updatedAt: "2026-12-01T03:01:00.000Z",
      }),
    ];

    const buckets = bucketProjectHubThreads(threads, { coordinatorThreadId: coordId });
    expect(buckets.waiting.map((t) => t.id)).toEqual([ThreadId.make("t-wait-1")]);
    expect(buckets.working.map((t) => t.id)).toEqual([ThreadId.make("t-work-1")]);
    expect(buckets.idle.map((t) => t.id)).toEqual([ThreadId.make("t-idle-1")]);
    expect(buckets.reminder).toEqual([]);
    expect(buckets.settled.map((t) => t.id)).toEqual([ThreadId.make("t-settled-1")]);
    expect(buckets.visible.map((t) => t.id)).toEqual([
      ThreadId.make("t-work-1"),
      ThreadId.make("t-wait-1"),
      ThreadId.make("t-idle-1"),
      ThreadId.make("t-settled-1"),
    ]);

    expect(countActiveHubWorkers(threads, { coordinatorThreadId: coordId })).toBe(3);

    const byBranch = bucketProjectHubThreads(threads, {
      coordinatorThreadId: coordId,
      query: "DUO-SPLIT",
    });
    expect(byBranch.visible.map((t) => t.id)).toEqual([ThreadId.make("t-wait-1")]);
  });
});
