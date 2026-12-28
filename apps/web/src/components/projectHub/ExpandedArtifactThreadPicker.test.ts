import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  orderExpandedArtifactThreads,
  resolveSelectableExpandedWorkerThreads,
} from "./ExpandedArtifactThreadPicker";

const ENV_ID = EnvironmentId.make("env-picker-unit");
const PROJECT_ID = ProjectId.make("proj-picker-unit");
const COORD_ID = ThreadId.make("thread-coord");

function makeThread(
  overrides: Partial<EnvironmentThreadShell> & { readonly id: ThreadId; readonly title: string },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null,
    remoteWorking: false,
    pendingSubagentRequest: null,
    error: null,
    createdAt: "2026-12-09T01:00:00.000Z",
    updatedAt: "2026-12-09T02:00:00.000Z",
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

describe("ExpandedArtifactThreadPicker ordering", () => {
  it("elevates the artifact author thread even when settled, orders active threads ahead of settled, and excludes coordinator/deleted/archived threads", () => {
    const coordinator = makeThread({
      id: COORD_ID,
      title: "Project Coordinator",
      updatedAt: "2026-12-09T10:00:00.000Z",
    });
    const authorSettled = makeThread({
      id: ThreadId.make("thread-author"),
      title: "Build dashboard artifact",
      settledAt: "2026-12-09T09:00:00.000Z",
      updatedAt: "2026-12-09T09:00:00.000Z",
    });
    const waitingWorker = makeThread({
      id: ThreadId.make("thread-waiting"),
      title: "Approve migration",
      hasPendingApprovals: true,
      updatedAt: "2026-12-09T05:00:00.000Z",
    });
    const workingWorker = makeThread({
      id: ThreadId.make("thread-working"),
      title: "Run benchmarks",
      remoteWorking: true,
      updatedAt: "2026-12-09T08:00:00.000Z",
    });
    const idleNewer = makeThread({
      id: ThreadId.make("thread-idle-new"),
      title: "Refactor filters",
      updatedAt: "2026-12-09T07:00:00.000Z",
    });
    const idleOlder = makeThread({
      id: ThreadId.make("thread-idle-old"),
      title: "Clean up styles",
      updatedAt: "2026-12-09T04:00:00.000Z",
    });
    const settledOther = makeThread({
      id: ThreadId.make("thread-settled-other"),
      title: "Shipped release notes",
      settledAt: "2026-12-09T06:00:00.000Z",
      updatedAt: "2026-12-09T06:00:00.000Z",
    });
    const deletedWorker = makeThread({
      id: ThreadId.make("thread-deleted"),
      title: "Deleted thread",
      deletedAt: "2026-12-09T09:30:00.000Z",
      updatedAt: "2026-12-09T09:30:00.000Z",
    });
    const archivedWorker = makeThread({
      id: ThreadId.make("thread-archived"),
      title: "Archived thread",
      archivedAt: "2026-12-09T09:15:00.000Z",
      updatedAt: "2026-12-09T09:15:00.000Z",
    });

    const all = [
      coordinator,
      idleOlder,
      settledOther,
      workingWorker,
      deletedWorker,
      authorSettled,
      archivedWorker,
      waitingWorker,
      idleNewer,
    ];

    const selectable = resolveSelectableExpandedWorkerThreads(all, COORD_ID);
    expect([...selectable.keys()].toSorted()).toEqual([
      "thread-author",
      "thread-idle-new",
      "thread-idle-old",
      "thread-settled-other",
      "thread-waiting",
      "thread-working",
    ]);

    const groups = orderExpandedArtifactThreads(all, {
      coordinatorThreadId: COORD_ID,
      artifactAuthorThreadId: authorSettled.id,
    });

    expect(groups.selectableWorkerCount).toBe(6);
    expect(groups.artifactAuthor?.thread.id).toBe(authorSettled.id);
    expect(groups.artifactAuthor?.bucket).toBe("settled");
    expect(groups.activeThreads.map((entry) => entry.thread.id)).toEqual([
      waitingWorker.id,
      workingWorker.id,
      idleNewer.id,
      idleOlder.id,
    ]);
    expect(groups.settledThreads.map((entry) => entry.thread.id)).toEqual([settledOther.id]);
  });

  it("does not duplicate Coordinator as artifactAuthor when Coordinator produced the artifact", () => {
    const worker = makeThread({
      id: ThreadId.make("thread-worker"),
      title: "Feature worker",
      branch: "feat/thread-picker",
    });
    const groups = orderExpandedArtifactThreads([worker], {
      coordinatorThreadId: COORD_ID,
      artifactAuthorThreadId: COORD_ID,
    });

    expect(groups.artifactAuthor).toBeNull();
    expect(groups.activeThreads.map((entry) => entry.thread.id)).toEqual([worker.id]);
  });

  it("filters displayed threads by title or branch while preserving total selectableWorkerCount", () => {
    const workerA = makeThread({
      id: ThreadId.make("thread-a"),
      title: "API client",
      branch: "feat/api-v2",
    });
    const workerB = makeThread({
      id: ThreadId.make("thread-b"),
      title: "Chart polish",
      branch: "fix/chart-axis",
    });

    const groups = orderExpandedArtifactThreads([workerA, workerB], {
      coordinatorThreadId: COORD_ID,
      artifactAuthorThreadId: workerA.id,
      query: "chart-axis",
    });

    expect(groups.selectableWorkerCount).toBe(2);
    expect(groups.artifactAuthor).toBeNull();
    expect(groups.activeThreads.map((entry) => entry.thread.id)).toEqual([workerB.id]);
  });
});
