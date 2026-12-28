import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  resolveProjectHubEnvironmentOptions,
  resolveSidebarProjectHubTarget,
} from "./sidebarProjectGrouping";
import type { Project } from "./types";

const primaryEnvironmentId = EnvironmentId.make("env-primary");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared-repo.git",
  },
};
const defaultGroupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.make("project-1"),
    environmentId: primaryEnvironmentId,
    title: "shared-repo",
    workspaceRoot: "/tmp/shared-repo",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("environment grouping", () => {
  it("keeps distinct projects sharing an environment and workspace path as separate groups", () => {
    const duplicate = makeProject({
      id: ProjectId.make("project-duplicate"),
      workspaceRoot: "/tmp/shared-repo/",
      repositoryIdentity,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const primary = makeProject({
      id: ProjectId.make("project-primary"),
      repositoryIdentity,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/tmp/shared-repo",
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [primary, duplicate, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(2);
    expect(
      snapshots.map((snapshot) => snapshot.memberProjects.map((project) => project.id)),
    ).toEqual([[primary.id, remote.id], [duplicate.id]]);
  });

  it("keeps sibling projects on one workspace root separate even when only one has repository identity", () => {
    const withoutRepositoryIdentity = makeProject({
      id: ProjectId.make("project-secondary"),
      repositoryIdentity: null,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const canonical = makeProject({
      id: ProjectId.make("project-canonical"),
      repositoryIdentity,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [withoutRepositoryIdentity, canonical, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(2);
    const repoGroup = snapshots.find(
      (snapshot) => snapshot.projectKey === repositoryIdentity.canonicalKey,
    );
    expect(repoGroup?.memberProjects.map((project) => project.id)).toEqual([
      canonical.id,
      remote.id,
    ]);
    expect(repoGroup?.memberProjectRefs).toEqual([
      { environmentId: primaryEnvironmentId, projectId: canonical.id },
      { environmentId: remoteEnvironmentId, projectId: remote.id },
    ]);

    const entries = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: withoutRepositoryIdentity.id,
      },
    });
    expect(entries[0]?.isPreferred).toBe(true);
    expect(entries[0]?.targetProject.id).toBe(withoutRepositoryIdentity.id);
  });

  it("picks the canonical hub-capable member in mixed-version groups while keeping sibling workspace registrations separate", () => {
    const primaryUnsupported = makeProject({
      id: ProjectId.make("project-primary-unsupported"),
      environmentId: primaryEnvironmentId,
      workspaceRoot: "/local/shared-repo",
      repositoryIdentity,
    });
    const remoteSiblingWithoutIdentity = makeProject({
      id: ProjectId.make("project-remote-stale"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo",
      repositoryIdentity: null,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const canonicalRemote = makeProject({
      id: ProjectId.make("project-remote-canonical"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo",
      repositoryIdentity: {
        ...repositoryIdentity,
        rootPath: "/remote/shared-repo",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-02-01T00:00:00.000Z",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [primaryUnsupported, remoteSiblingWithoutIdentity, canonicalRemote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "devbox" : "mac",
    });
    const group = snapshots.find(
      (snapshot) => snapshot.projectKey === repositoryIdentity.canonicalKey,
    );
    expect(group).toBeDefined();
    expect(group?.memberProjectRefs).toEqual([
      { environmentId: primaryEnvironmentId, projectId: primaryUnsupported.id },
      { environmentId: remoteEnvironmentId, projectId: canonicalRemote.id },
    ]);

    expect(
      resolveSidebarProjectHubTarget({
        group: group!,
        preferredProjectRef: {
          environmentId: primaryEnvironmentId,
          projectId: primaryUnsupported.id,
        },
        hasProjectHubCapability: (environmentId) => environmentId === remoteEnvironmentId,
      }),
    ).toEqual({
      environmentId: remoteEnvironmentId,
      projectId: canonicalRemote.id,
    });
  });

  it("prefers the repository root on hub-capable environments and excludes archived hub members", () => {
    const primaryUnsupported = makeProject({
      id: ProjectId.make("project-primary"),
      environmentId: primaryEnvironmentId,
      workspaceRoot: "/local/shared-repo",
      repositoryIdentity,
    });
    const remoteIdentity = {
      ...repositoryIdentity,
      rootPath: "/remote/shared-repo",
    };
    const remoteSubfolder = makeProject({
      id: ProjectId.make("project-remote-sub"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo/apps/web",
      repositoryIdentity: remoteIdentity,
    });
    const remoteRoot = makeProject({
      id: ProjectId.make("project-remote-root"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo",
      repositoryIdentity: remoteIdentity,
    });
    const [group] = buildSidebarProjectSnapshots({
      projects: [primaryUnsupported, remoteSubfolder, remoteRoot],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    expect(
      resolveSidebarProjectHubTarget({
        group: group!,
        preferredProjectRef: null,
        hasProjectHubCapability: (environmentId) => environmentId === remoteEnvironmentId,
      }),
    ).toEqual({
      environmentId: remoteEnvironmentId,
      projectId: remoteRoot.id,
    });

    const archivedRemote = makeProject({
      ...remoteRoot,
      archivedAt: "2026-03-01T00:00:00.000Z",
    });
    const [archivedGroup] = buildSidebarProjectSnapshots({
      projects: [primaryUnsupported, archivedRemote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
    expect(
      resolveSidebarProjectHubTarget({
        group: archivedGroup!,
        preferredProjectRef: null,
        hasProjectHubCapability: (environmentId) => environmentId === remoteEnvironmentId,
      }),
    ).toBeNull();
  });

  it("prefers an already-enabled Project Hub over an uninitialized local copy while honoring an enabled preferredProjectRef", () => {
    const localProject = makeProject({
      id: ProjectId.make("project-local"),
      environmentId: primaryEnvironmentId,
      workspaceRoot: "/local/shared-repo",
      repositoryIdentity,
    });
    const remoteProject = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo",
      repositoryIdentity,
    });
    const [group] = buildSidebarProjectSnapshots({
      projects: [localProject, remoteProject],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "Devbox" : "MacBook",
    });

    // Local is uninitialized and remote has an enabled Hub -> route to remote even if preferredProjectRef is local.
    expect(
      resolveSidebarProjectHubTarget({
        group: group!,
        preferredProjectRef: {
          environmentId: primaryEnvironmentId,
          projectId: localProject.id,
        },
        hasProjectHubCapability: () => true,
        hasEnabledProjectHub: (ref) =>
          ref.environmentId === remoteEnvironmentId && ref.projectId === remoteProject.id,
      }),
    ).toEqual({
      environmentId: remoteEnvironmentId,
      projectId: remoteProject.id,
    });

    // Both environments have enabled Hubs -> honor explicit preferredProjectRef (local).
    expect(
      resolveSidebarProjectHubTarget({
        group: group!,
        preferredProjectRef: {
          environmentId: primaryEnvironmentId,
          projectId: localProject.id,
        },
        hasProjectHubCapability: () => true,
        hasEnabledProjectHub: () => true,
      }),
    ).toEqual({
      environmentId: primaryEnvironmentId,
      projectId: localProject.id,
    });

    // Neither environment has an enabled Hub yet -> honor explicit preferredProjectRef (local).
    expect(
      resolveSidebarProjectHubTarget({
        group: group!,
        preferredProjectRef: {
          environmentId: primaryEnvironmentId,
          projectId: localProject.id,
        },
        hasProjectHubCapability: () => true,
        hasEnabledProjectHub: () => false,
      }),
    ).toEqual({
      environmentId: primaryEnvironmentId,
      projectId: localProject.id,
    });
  });

  it("builds multi-environment Project Hub switcher options only when multiple hub-capable environments exist", () => {
    const localProject = makeProject({
      id: ProjectId.make("project-local"),
      environmentId: primaryEnvironmentId,
      workspaceRoot: "/local/shared-repo",
      repositoryIdentity,
    });
    const remoteRoot = makeProject({
      id: ProjectId.make("project-remote-root"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo",
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/remote/shared-repo" },
    });
    const remoteSub = makeProject({
      id: ProjectId.make("project-remote-sub"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/shared-repo/apps/web",
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/remote/shared-repo" },
    });
    const [group] = buildSidebarProjectSnapshots({
      projects: [localProject, remoteSub, remoteRoot],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "Devbox" : "ip-10-80-13-80",
    });

    // Only one environment supports Project Hub -> switcher stays hidden (empty).
    expect(
      resolveProjectHubEnvironmentOptions({
        group: group!,
        currentEnvironmentId: primaryEnvironmentId,
        currentProjectId: localProject.id,
        hasProjectHubCapability: (envId) => envId === primaryEnvironmentId,
        hasEnabledProjectHub: () => false,
        resolveEnvironmentLabel: (envId) =>
          envId === remoteEnvironmentId ? "ip-10-80-13-81" : primaryEnvironmentId,
      }),
    ).toEqual([]);

    // Both environments support Project Hub -> returns one option per environment, preferring enabled/root copy.
    expect(
      resolveProjectHubEnvironmentOptions({
        group: group!,
        currentEnvironmentId: primaryEnvironmentId,
        currentProjectId: localProject.id,
        hasProjectHubCapability: () => true,
        hasEnabledProjectHub: (ref) =>
          ref.environmentId === remoteEnvironmentId && ref.projectId === remoteRoot.id,
        resolveEnvironmentLabel: (envId) =>
          envId === remoteEnvironmentId ? "ip-10-80-13-81" : primaryEnvironmentId,
      }),
    ).toEqual([
      {
        environmentId: primaryEnvironmentId,
        projectId: localProject.id,
        environmentLabel: "ip-10-80-13-80",
        hubEnabled: false,
      },
      {
        environmentId: remoteEnvironmentId,
        projectId: remoteRoot.id,
        environmentLabel: "ip-10-80-13-81",
        hubEnabled: true,
      },
    ]);
  });
});
