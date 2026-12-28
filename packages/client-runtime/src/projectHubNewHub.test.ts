import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNewProjectHubCandidates,
  canSubmitNewProjectHub,
  filterNewProjectHubCandidates,
  getNewProjectHubErrorMessage,
  getPendingCreatedProject,
  INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
  isNewProjectHubBusy,
  resolveEffectiveNewProjectHubMode,
  type NewProjectHubSubmissionState,
} from "./projectHubNewHub.ts";
import type { EnvironmentProject } from "./state/shell.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function makeProject(
  id: string,
  title: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId: envA,
    title,
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("projectHubNewHub", () => {
  it("filters out enabled Hubs, archived projects, scratch projects, and ineligible environments", () => {
    const candidates = buildNewProjectHubCandidates({
      projects: [
        makeProject("zeta", "Zeta"),
        makeProject("alpha", "Alpha", { environmentId: envB }),
        makeProject("enabled", "Already Hub"),
        makeProject("archived", "Archived", { archivedAt: "2026-02-01T00:00:00.000Z" }),
        makeProject("scratch", "Scratch", { workspaceRoot: "/work/scratch" }),
        makeProject("no-perm", "No Perm", { environmentId: EnvironmentId.make("env-denied") }),
      ],
      eligibleEnvironmentIds: new Set([envA, envB]),
      summaries: new Map([[`${envA}:enabled`, { enabled: true }]]),
      scratchWorkspaceRootByEnvironment: new Map([[envA, "/work/scratch"]]),
      environmentLabelById: new Map([
        [envA, "Devbox"],
        [envB, "MacBook"],
      ]),
    });

    expect(candidates.map((c) => `${c.project.title} (${c.environmentLabel})`)).toEqual([
      "Alpha (MacBook)",
      "Zeta (Devbox)",
    ]);
  });

  it("filters candidates by title, workspace path, or environment label", () => {
    const candidates = buildNewProjectHubCandidates({
      projects: [
        makeProject("api", "Backend API", { environmentId: envA, workspaceRoot: "/srv/api-core" }),
        makeProject("web", "Web App", { environmentId: envB, workspaceRoot: "/home/web" }),
      ],
      eligibleEnvironmentIds: new Set([envA, envB]),
      summaries: new Map(),
      environmentLabelById: new Map([
        [envA, "Devbox"],
        [envB, "Laptop"],
      ]),
    });

    expect(filterNewProjectHubCandidates(candidates, "api-core").map((c) => c.project.id)).toEqual([
      ProjectId.make("api"),
    ]);
    expect(filterNewProjectHubCandidates(candidates, "laptop").map((c) => c.project.id)).toEqual([
      ProjectId.make("web"),
    ]);
    expect(filterNewProjectHubCandidates(candidates, "   ").length).toBe(2);
  });

  it("defaults to existing mode when unconfigured projects exist, and new mode when none exist", () => {
    expect(
      resolveEffectiveNewProjectHubMode({
        requestedMode: null,
        hasExistingCandidates: true,
        canEnableExisting: true,
        canCreateNew: true,
        state: INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
      }),
    ).toBe("existing");

    expect(
      resolveEffectiveNewProjectHubMode({
        requestedMode: null,
        hasExistingCandidates: false,
        canEnableExisting: true,
        canCreateNew: true,
        state: INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
      }),
    ).toBe("new");

    // Retrying a created project's Hub enable stays pinned to "new".
    const pendingRetry: NewProjectHubSubmissionState = {
      _tag: "enable_created_failed",
      created: {
        environmentId: envA,
        projectId: ProjectId.make("created-1"),
        title: "Created",
        workspaceRoot: "/work/created",
      },
      message: "Hub enable failed",
    };
    expect(
      resolveEffectiveNewProjectHubMode({
        requestedMode: "existing",
        hasExistingCandidates: true,
        canEnableExisting: true,
        canCreateNew: true,
        state: pendingRetry,
      }),
    ).toBe("new");
    expect(getPendingCreatedProject(pendingRetry)?.projectId).toBe(ProjectId.make("created-1"));
    expect(getNewProjectHubErrorMessage(pendingRetry)).toBe("Hub enable failed");
    expect(isNewProjectHubBusy(pendingRetry)).toBe(false);
  });

  it("gates submission on busy state, permissions, and retry eligibility", () => {
    const candidate = buildNewProjectHubCandidates({
      projects: [makeProject("alpha", "Alpha")],
      eligibleEnvironmentIds: new Set([envA]),
      summaries: new Map(),
    })[0]!;

    expect(
      canSubmitNewProjectHub({
        mode: "existing",
        state: INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
        selectedCandidate: candidate,
        selectedEnvironmentId: envA,
        workspacePath: "",
        canEnableSelectedExisting: true,
        canCreateAndEnableSelectedEnv: false,
        canEnablePendingCreated: false,
      }),
    ).toBe(true);

    expect(
      canSubmitNewProjectHub({
        mode: "existing",
        state: { _tag: "enabling_existing", environmentId: envA, projectId: candidate.project.id },
        selectedCandidate: candidate,
        selectedEnvironmentId: envA,
        workspacePath: "",
        canEnableSelectedExisting: true,
        canCreateAndEnableSelectedEnv: true,
        canEnablePendingCreated: true,
      }),
    ).toBe(false);

    expect(
      canSubmitNewProjectHub({
        mode: "new",
        state: {
          _tag: "enable_created_failed",
          created: {
            environmentId: envA,
            projectId: ProjectId.make("p-1"),
            title: "P1",
            workspaceRoot: "/work/p1",
          },
          message: "timeout",
        },
        selectedCandidate: null,
        selectedEnvironmentId: envA,
        workspacePath: "",
        canEnableSelectedExisting: false,
        canCreateAndEnableSelectedEnv: false,
        canEnablePendingCreated: true,
      }),
    ).toBe(true);
  });
});
