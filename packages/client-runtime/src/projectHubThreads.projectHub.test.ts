import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubRemoteThread } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  bucketProjectHubThreadEntries,
  countActiveHubThreadEntries,
  indexThreadShellsByScopedKey,
  joinProjectHubThreads,
  resolveProjectHubRemoteLaunchTargets,
} from "./projectHubThreads.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";

const HUB_ENV = EnvironmentId.make("env-devbox");
const MAC_ENV = EnvironmentId.make("env-macbook");
const LINK_ENV = EnvironmentId.make("env-link-only");
const OFFLINE_ENV = EnvironmentId.make("env-laptop-asleep");
const HUB_PROJECT = ProjectId.make("proj-hub");
const MAC_PROJECT = ProjectId.make("proj-mac");

function makeShell(
  overrides: Partial<EnvironmentThreadShell> & {
    readonly id: ThreadId;
    readonly title: string;
    readonly environmentId?: EnvironmentId;
    readonly projectId?: ProjectId;
  },
): EnvironmentThreadShell {
  return {
    environmentId: overrides.environmentId ?? HUB_ENV,
    projectId: overrides.projectId ?? HUB_PROJECT,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
      options: [],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      rootThreadId: overrides.id,
      relationshipToParent: null,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    pullRequests: [],
    ...overrides,
  } as EnvironmentThreadShell;
}

function makeRemoteRecord(
  overrides: Partial<ProjectHubRemoteThread> & {
    readonly remoteEnvironmentId: EnvironmentId;
    readonly remoteThreadId: ThreadId;
  },
): ProjectHubRemoteThread {
  return {
    projectId: HUB_PROJECT,
    remoteProjectId: MAC_PROJECT,
    remoteEnvironmentLabel: "Remote Machine",
    title: "Remote Task",
    sourceKind: "delegate_task",
    sourceThreadId: null,
    delegatedTaskId: null,
    boardTaskId: null,
    lastStatus: "working",
    lastError: null,
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    settledAt: null,
    ...overrides,
  };
}

function makeProject(
  overrides: Partial<EnvironmentProject> & {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  },
): EnvironmentProject {
  return {
    scripts: [],
    archivedAt: null,
    ...overrides,
  } as EnvironmentProject;
}

describe("projectHubThreads remote join & launch targets", () => {
  it("joins connected, via-link, and offline remote threads O(1), sorts by updatedAt, and counts active workers", () => {
    const coordId = ThreadId.make("t-coord");
    const localIdle = makeShell({
      id: ThreadId.make("t-local"),
      title: "Local audit",
      updatedAt: "2026-12-30T10:05:00.000Z",
    });
    const coordinator = makeShell({
      id: coordId,
      title: "Coordinator",
      updatedAt: "2026-12-30T11:00:00.000Z",
    });
    const liveMacShell = makeShell({
      environmentId: MAC_ENV,
      projectId: MAC_PROJECT,
      id: ThreadId.make("t-mac-live"),
      title: "Run iOS Simulator check",
      hasPendingUserInput: true,
      updatedAt: "2026-12-30T10:30:00.000Z",
    });

    const remoteThreads: ProjectHubRemoteThread[] = [
      makeRemoteRecord({
        remoteEnvironmentId: MAC_ENV,
        remoteThreadId: liveMacShell.id,
        remoteEnvironmentLabel: "MacBook Pro",
        title: "Stale cached title",
        lastStatus: "working",
        updatedAt: "2026-12-30T10:01:00.000Z",
      }),
      makeRemoteRecord({
        remoteEnvironmentId: LINK_ENV,
        remoteThreadId: ThreadId.make("t-link"),
        remoteEnvironmentLabel: "Mac Mini",
        title: "Build TestFlight IPA",
        lastStatus: "working",
        updatedAt: "2026-12-30T10:20:00.000Z",
      }),
      makeRemoteRecord({
        remoteEnvironmentId: OFFLINE_ENV,
        remoteThreadId: ThreadId.make("t-offline"),
        remoteEnvironmentLabel: "MacBook Air",
        title: "Chrome visual capture",
        lastStatus: "completed",
        updatedAt: "2026-12-30T10:15:00.000Z",
      }),
      makeRemoteRecord({
        remoteEnvironmentId: OFFLINE_ENV,
        remoteThreadId: ThreadId.make("t-settled"),
        remoteEnvironmentLabel: "MacBook Air",
        title: "Old finished spike",
        lastStatus: "settled",
        settledAt: "2026-12-30T09:00:00.000Z",
        updatedAt: "2026-12-30T09:00:00.000Z",
      }),
    ];

    const entries = joinProjectHubThreads({
      hubEnvironmentId: HUB_ENV,
      localShells: [coordinator, localIdle],
      remoteThreads,
      supportsRemoteThreads: true,
      coordinatorThreadId: coordId,
      connectedShellsByKey: indexThreadShellsByScopedKey([coordinator, localIdle, liveMacShell]),
      reachableLinkedEnvironmentIds: new Set([LINK_ENV]),
      environmentLabels: new Map([[MAC_ENV, "Ben's MacBook"]]),
    });

    expect(entries).toHaveLength(5);
    const macEntry = entries.find(
      (e) => e.kind === "remote" && e.record.remoteThreadId === liveMacShell.id,
    );
    expect(macEntry).toMatchObject({
      kind: "remote",
      reachability: "connected",
      environmentLabel: "Ben's MacBook",
    });

    const linkEntry = entries.find(
      (e) => e.kind === "remote" && e.record.remoteEnvironmentId === LINK_ENV,
    );
    expect(linkEntry).toMatchObject({
      kind: "remote",
      reachability: "via-link",
      liveShell: null,
      environmentLabel: "Mac Mini",
    });

    const offlineEntry = entries.find(
      (e) => e.kind === "remote" && e.record.remoteThreadId === ThreadId.make("t-offline"),
    );
    expect(offlineEntry).toMatchObject({
      kind: "remote",
      reachability: "offline",
      liveShell: null,
    });

    const buckets = bucketProjectHubThreadEntries(entries);
    // Live shell upgrades Mac thread from cached "working" to live "waiting".
    expect(buckets.waiting).toHaveLength(1);
    expect(buckets.working).toHaveLength(1);
    expect(buckets.idle).toHaveLength(2);
    expect(buckets.settled).toHaveLength(1);
    expect(countActiveHubThreadEntries(entries)).toBe(4);

    // Search matches remote machine label as well as title.
    const byMachine = bucketProjectHubThreadEntries(entries, { query: "mac mini" });
    expect(byMachine.visible).toHaveLength(1);
  });

  it("degrades gracefully to local threads on older servers without supportsRemoteThreads", () => {
    const localIdle = makeShell({
      id: ThreadId.make("t-local"),
      title: "Local worker",
    });
    const entries = joinProjectHubThreads({
      hubEnvironmentId: HUB_ENV,
      localShells: [localIdle],
      remoteThreads: [
        makeRemoteRecord({
          remoteEnvironmentId: MAC_ENV,
          remoteThreadId: ThreadId.make("t-remote"),
        }),
      ],
      supportsRemoteThreads: false,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("local");
  });

  it("treats a cached shell on a disconnected environment as offline instead of connected", () => {
    const staleCachedMacShell = makeShell({
      environmentId: MAC_ENV,
      projectId: MAC_PROJECT,
      id: ThreadId.make("t-mac-stale"),
      title: "Cached sleeping Mac thread",
    });
    const record = makeRemoteRecord({
      remoteEnvironmentId: MAC_ENV,
      remoteThreadId: staleCachedMacShell.id,
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Cached sleeping Mac thread",
      lastStatus: "working",
    });

    const entries = joinProjectHubThreads({
      hubEnvironmentId: HUB_ENV,
      localShells: [],
      remoteThreads: [record],
      supportsRemoteThreads: true,
      connectedEnvironmentIds: new Set([HUB_ENV]),
      connectedShellsByKey: indexThreadShellsByScopedKey([staleCachedMacShell]),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "remote",
      reachability: "offline",
      liveShell: null,
    });
  });

  it("marks a missing thread on a connected environment with loaded shells as unavailable in settled", () => {
    const record = makeRemoteRecord({
      remoteEnvironmentId: MAC_ENV,
      remoteThreadId: ThreadId.make("t-mac-deleted"),
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Deleted Mac worker",
      lastStatus: "working",
    });

    const entries = joinProjectHubThreads({
      hubEnvironmentId: HUB_ENV,
      localShells: [],
      remoteThreads: [record],
      supportsRemoteThreads: true,
      connectedEnvironmentIds: new Set([HUB_ENV, MAC_ENV]),
      loadedShellEnvironmentIds: new Set([HUB_ENV, MAC_ENV]),
      connectedShellsByKey: new Map(),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "remote",
      reachability: "unavailable",
      liveShell: null,
    });

    const buckets = bucketProjectHubThreadEntries(entries);
    expect(buckets.working).toHaveLength(0);
    expect(buckets.settled).toHaveLength(1);
    expect(countActiveHubThreadEntries(entries)).toBe(0);
  });

  it("resolves matching connected remote launch targets by repository identity or folder name", () => {
    const hubProject = makeProject({
      environmentId: HUB_ENV,
      id: HUB_PROJECT,
      title: "t3code",
      workspaceRoot: "/home/ben/t3code",
      repositoryIdentity: {
        canonicalKey: "github.com/pangramlabs/t3code",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/pangramlabs/t3code.git",
        },
        displayName: "pangramlabs/t3code",
      },
    });
    const matchingMac = makeProject({
      environmentId: MAC_ENV,
      id: MAC_PROJECT,
      title: "t3code",
      workspaceRoot: "/Users/ben/code/t3code",
      repositoryIdentity: {
        canonicalKey: "github.com/pangramlabs/t3code",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/pangramlabs/t3code.git",
        },
        displayName: "pangramlabs/t3code",
      },
    });
    const unrelatedRepo = makeProject({
      environmentId: LINK_ENV,
      id: ProjectId.make("proj-other"),
      title: "other",
      workspaceRoot: "/Users/ben/code/other",
      repositoryIdentity: {
        canonicalKey: "github.com/other/repo",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/other/repo.git",
        },
        displayName: "other/repo",
      },
    });
    const disconnectedMatch = makeProject({
      environmentId: OFFLINE_ENV,
      id: ProjectId.make("proj-offline"),
      title: "t3code",
      workspaceRoot: "/Users/ben/t3code",
      repositoryIdentity: hubProject.repositoryIdentity,
    });

    const targets = resolveProjectHubRemoteLaunchTargets({
      hubEnvironmentId: HUB_ENV,
      hubProject,
      allProjects: [hubProject, matchingMac, unrelatedRepo, disconnectedMatch],
      connectedEnvironmentIds: new Set([HUB_ENV, MAC_ENV, LINK_ENV]),
      environmentLabels: new Map([[MAC_ENV, "MacBook Air"]]),
    });

    expect(targets).toEqual([
      {
        environmentId: MAC_ENV,
        projectId: MAC_PROJECT,
        environmentLabel: "MacBook Air",
        projectTitle: "t3code",
        isLocal: false,
      },
    ]);
  });
});
