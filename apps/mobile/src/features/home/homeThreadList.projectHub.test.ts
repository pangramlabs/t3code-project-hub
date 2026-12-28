import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { buildHomeProjectScopes } from "./homeThreadList";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListItems } from "@t3tools/client-runtime/state/thread-list";

function makeProject(
  input: Partial<EnvironmentProject> & Pick<EnvironmentProject, "environmentId" | "id" | "title">,
): EnvironmentProject {
  return {
    workspaceRoot: `/workspaces/${input.id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...input,
  };
}

function makeThread(
  input: Partial<EnvironmentThreadShell> &
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    archivedAt: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...input,
  });
}

describe("home project scopes", () => {
  it("keeps distinct projects on the same environment and folder as separate scopes with isolated threads", () => {
    const localEnvironmentId = EnvironmentId.make("environment-local");
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const repositoryIdentity = {
      canonicalKey: "github.com/pingdotgg/t3code",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "git@github.com:pingdotgg/t3code.git",
      },
    };
    const localProject = makeProject({
      environmentId: localEnvironmentId,
      id: ProjectId.make("project-local"),
      title: "t3code",
      repositoryIdentity,
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    const remotePrimary = makeProject({
      environmentId: remoteEnvironmentId,
      id: ProjectId.make("project-remote-primary"),
      title: "t3code",
      workspaceRoot: "/remote/t3code",
      repositoryIdentity,
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    const remoteSecondary = makeProject({
      environmentId: remoteEnvironmentId,
      id: ProjectId.make("project-remote-secondary"),
      title: "t3code QA",
      workspaceRoot: "/remote/t3code/",
      repositoryIdentity,
      createdAt: "2026-06-02T00:00:00.000Z",
    });
    const projects = [localProject, remotePrimary, remoteSecondary];
    const threads = projects.map((project) =>
      makeThread({
        environmentId: project.environmentId,
        projectId: project.id,
        id: ThreadId.make(`thread-${project.id}`),
        title: project.title,
      }),
    );

    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "repository",
    });

    // Primary remote registration stays grouped with the single-project local environment;
    // the additional registration stays isolated in its own scope.
    expect(scopes).toHaveLength(2);
    const repoScope = scopes.find((scope) => scope.representative.id === localProject.id)!;
    const secondaryScope = scopes.find((scope) => scope.representative.id === remoteSecondary.id)!;
    expect(repoScope.projectRefs).toEqual([
      { environmentId: localEnvironmentId, projectId: localProject.id },
      { environmentId: remoteEnvironmentId, projectId: remotePrimary.id },
    ]);
    expect(secondaryScope.title).toBe("t3code QA");
    expect(secondaryScope.projectRefs).toEqual([
      { environmentId: remoteEnvironmentId, projectId: remoteSecondary.id },
    ]);

    const secondaryThreads = buildThreadListItems({
      threads,
      environmentId: null,
      projectRefs: secondaryScope.projectRefs,
      searchQuery: "",
      now: "2026-06-02T00:00:00.000Z",
    });
    expect(secondaryThreads.items.map((item) => item.thread.id)).toEqual([
      ThreadId.make("thread-project-remote-secondary"),
    ]);
  });

  it("keeps repository identity from an older duplicate of the same project id when the freshness winner lacks it", () => {
    const localEnvironmentId = EnvironmentId.make("environment-local");
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const repositoryIdentity = {
      canonicalKey: "github.com/pingdotgg/t3code",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "git@github.com:pingdotgg/t3code.git",
      },
    };
    const remoteProjectId = ProjectId.make("project-remote");
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: ProjectId.make("project-local"),
        title: "t3code",
        repositoryIdentity,
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: remoteProjectId,
        title: "t3code",
        workspaceRoot: "/remote/t3code",
        repositoryIdentity,
        updatedAt: "2026-06-01T00:00:00.000Z",
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: remoteProjectId,
        title: "t3code",
        workspaceRoot: "/remote/t3code/",
        updatedAt: "2026-06-02T00:00:00.000Z",
      }),
    ];

    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "repository",
    });

    expect(scopes).toHaveLength(1);
    expect(scopes[0]?.representative.id).toBe(ProjectId.make("project-local"));
    expect(scopes[0]?.projects.map((project) => project.id)).toContain(remoteProjectId);
    expect(scopes[0]?.projectRefs).toHaveLength(2);
  });
});
