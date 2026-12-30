import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectHubRemoteThread,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { describe, expect, it } from "vite-plus/test";

import { resolveAllowedProjectThreadRef } from "./artifactStudioBridge";

const HUB_ENV = EnvironmentId.make("env-devbox");
const MAC_ENV = EnvironmentId.make("env-macbook");
const OTHER_ENV = EnvironmentId.make("env-other");
const PROJECT_ID = ProjectId.make("proj-hub");
const OTHER_PROJECT_ID = ProjectId.make("proj-foreign");

function makeSnapshot(remoteThreads?: ReadonlyArray<ProjectHubRemoteThread>): ProjectHubSnapshot {
  const now = "2026-12-30T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Test Hub",
      coordinatorThreadId: ThreadId.make("t-coord"),
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 60 },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 1000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
    ...(remoteThreads !== undefined
      ? { supportsRemoteThreads: true, remoteThreads: [...remoteThreads] }
      : {}),
  };
}

function makeRemote(
  overrides: Partial<ProjectHubRemoteThread> & {
    readonly remoteEnvironmentId: EnvironmentId;
    readonly remoteThreadId: ThreadId;
  },
): ProjectHubRemoteThread {
  const now = "2026-12-30T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    remoteProjectId: null,
    remoteEnvironmentLabel: "MacBook",
    title: "Remote Worker",
    sourceKind: "delegate_task",
    sourceThreadId: null,
    delegatedTaskId: null,
    boardTaskId: null,
    lastStatus: "working",
    lastError: null,
    createdAt: now,
    updatedAt: now,
    settledAt: null,
    ...overrides,
  };
}

describe("artifactStudioBridge remote thread tuple authorization", () => {
  it("authorizes verified (remoteEnvironmentId, remoteThreadId) tuples and rejects mismatched environments", () => {
    const localThreadId = ThreadId.make("t-local");
    const remoteThreadId = ThreadId.make("t-mac-worker");
    const foreignProjectRemoteId = ThreadId.make("t-foreign-proj");
    const snapshot = makeSnapshot([
      makeRemote({ remoteEnvironmentId: MAC_ENV, remoteThreadId }),
      makeRemote({
        projectId: OTHER_PROJECT_ID,
        remoteEnvironmentId: MAC_ENV,
        remoteThreadId: foreignProjectRemoteId,
      }),
    ]);

    const localRecords = [{ id: localThreadId, environmentId: HUB_ENV, projectId: PROJECT_ID }];

    // Exact verified tuple succeeds.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        localRecords,
        { environmentId: MAC_ENV, threadId: remoteThreadId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toEqual({ environmentId: MAC_ENV, threadId: remoteThreadId });

    // Spoofed wrong environmentId with a valid remote threadId fails closed.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        localRecords,
        { environmentId: OTHER_ENV, threadId: remoteThreadId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toBeNull();
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        localRecords,
        { environmentId: HUB_ENV, threadId: remoteThreadId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toBeNull();

    // Foreign-project remote records are excluded.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        localRecords,
        { environmentId: MAC_ENV, threadId: foreignProjectRemoteId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toBeNull();

    // Unambiguous omitted-environment lookup resolves to the verified remote tuple.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        localRecords,
        { threadId: remoteThreadId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toEqual({ environmentId: MAC_ENV, threadId: remoteThreadId });
  });

  it("fails closed on ambiguous remote threadIds when environmentId is omitted", () => {
    const sharedId = ThreadId.make("t-shared");
    const snapshot = makeSnapshot([
      makeRemote({ remoteEnvironmentId: MAC_ENV, remoteThreadId: sharedId }),
      makeRemote({ remoteEnvironmentId: OTHER_ENV, remoteThreadId: sharedId }),
    ]);

    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        [],
        { threadId: sharedId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toBeNull();

    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        [],
        { environmentId: OTHER_ENV, threadId: sharedId },
        { environmentId: HUB_ENV, projectId: PROJECT_ID },
      ),
    ).toEqual({ environmentId: OTHER_ENV, threadId: sharedId });
  });
});
