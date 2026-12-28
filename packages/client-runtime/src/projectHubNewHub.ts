import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";

import { isAbsolutePath } from "@t3tools/shared/path";
import {
  inferProjectTitleFromPath,
  isScratchProject,
  isUnsupportedWindowsProjectPath,
  normalizeProjectPathForComparison,
  resolveProjectPathForDispatch,
} from "./state/projects.ts";
import type { EnvironmentProject } from "./state/shell.ts";

export type NewProjectHubMode = "existing" | "new";

export const NEW_PROJECT_HUB_FILTER_THRESHOLD = 5;

export interface NewProjectHubCandidate {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly project: EnvironmentProject;
}

// Send just the additions via trackFolders so an edit from another client isn't overwritten.
export function newHubFolderAdditions(
  primary: Pick<EnvironmentProject, "workspaceRoot" | "trackedFolders">,
  folders: ReadonlyArray<ProjectTrackedFolder>,
) {
  const tracked = primary.trackedFolders ?? [];
  const seen = new Set([normalizeProjectPathForComparison(primary.workspaceRoot)]);
  for (const folder of tracked) seen.add(normalizeProjectPathForComparison(folder.path));
  const additions: ProjectTrackedFolder[] = [];
  const remaining =
    PROJECT_TRACKED_FOLDERS_MAX - tracked.filter((folder) => !folder.discovered).length;
  for (const { path, name } of folders) {
    const key = normalizeProjectPathForComparison(path);
    if (seen.has(key)) continue;
    if (additions.length >= remaining) return null;
    seen.add(key);
    additions.push({ path, name });
  }
  return additions;
}

function candidateFolders({ project }: NewProjectHubCandidate) {
  return [
    { path: project.workspaceRoot, name: project.title.slice(0, 128).trim() },
    ...(project.trackedFolders ?? []),
  ];
}

export function resolveNewHubSelection(
  candidates: ReadonlyArray<NewProjectHubCandidate>,
  keys: readonly string[] | null,
  operatePermittedIds: ReadonlySet<EnvironmentId>,
) {
  const byKey = new Map(candidates.map((candidate) => [candidate.key, candidate]));
  const requested = keys ?? (candidates.length === 1 ? [candidates[0]!.key] : []);
  const primary = requested.length ? (byKey.get(requested[0]!) ?? null) : null;
  const selected = requested.flatMap((key) => {
    const candidate = byKey.get(key);
    return candidate && candidate.environmentId === primary?.environmentId ? [candidate] : [];
  });
  const selectedKeys = selected.map((candidate) => candidate.key);
  const additions =
    primary && selected.length > 1
      ? newHubFolderAdditions(primary.project, selected.slice(1).flatMap(candidateFolders))
      : [];
  const canSubmit =
    primary !== null &&
    selected.length === requested.length &&
    additions !== null &&
    (selected.length === 1 || operatePermittedIds.has(primary.environmentId));

  function toggle(candidate: NewProjectHubCandidate) {
    if (
      candidate.environmentId !== primary?.environmentId ||
      !operatePermittedIds.has(candidate.environmentId)
    ) {
      return [candidate.key];
    }
    if (selectedKeys.includes(candidate.key)) {
      return selectedKeys.filter((key) => key !== candidate.key);
    }
    if (!additions) return null;
    // Only normalize every path for a row when its folders could push us over the limit.
    const upperBound =
      (primary.project.trackedFolders?.length ?? 0) +
      additions.length +
      1 +
      (candidate.project.trackedFolders?.length ?? 0);
    if (
      upperBound > PROJECT_TRACKED_FOLDERS_MAX &&
      !newHubFolderAdditions(primary.project, [...additions, ...candidateFolders(candidate)])
    ) {
      return null;
    }
    return [...selectedKeys, candidate.key];
  }

  return { primary, selectedKeys, additions, canSubmit, toggle };
}

export interface NewHubFolders {
  readonly environmentId: EnvironmentId;
  readonly workspacePath: string | null;
  readonly paths: ReadonlyArray<{ readonly id: number; readonly path: string }>;
}

export function editNewHubFolder(
  draft: NewHubFolders,
  index: number | null,
  value: string | null,
): NewHubFolders {
  if (index === null) return { ...draft, workspacePath: value };
  const paths = [...draft.paths];
  if (value === null) paths.splice(index, 1);
  else paths[index] = { id: paths[index]?.id ?? (paths.at(-1)?.id ?? 0) + 1, path: value };
  return { ...draft, paths };
}

export function newHubFolderSummary(
  project: Pick<EnvironmentProject, "workspaceRoot" | "trackedFolders">,
) {
  const folders = project.trackedFolders ?? [];
  if (!folders.length) return project.workspaceRoot;
  return [
    project.workspaceRoot,
    ...folders.slice(0, 3).map((folder) => folder.name),
    ...(folders.length > 3 ? [`+${folders.length - 3}`] : []),
  ].join(" · ");
}

export function newHubTrackedFolders(
  workspaceRoot: string,
  paths: ReadonlyArray<string>,
  platform: string,
) {
  const seen = new Set([normalizeProjectPathForComparison(workspaceRoot)]);
  const folders: ProjectTrackedFolder[] = [];
  for (const raw of paths) {
    if (!raw.trim()) continue;
    if (!isAbsolutePath(raw.trim()) || isUnsupportedWindowsProjectPath(raw.trim(), platform))
      return null;
    const path = resolveProjectPathForDispatch(raw, null, platform);
    const key = normalizeProjectPathForComparison(path);
    if (seen.has(key)) continue;
    seen.add(key);
    folders.push({ path, name: inferProjectTitleFromPath(path).slice(0, 128).trim() });
  }
  return folders;
}

export interface CreatedProjectPendingHubEnable {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export type NewProjectHubSubmissionState =
  | { readonly _tag: "idle" }
  | {
      readonly _tag: "enabling_existing";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }
  | {
      readonly _tag: "creating_project";
      readonly environmentId: EnvironmentId;
      readonly workspaceRoot: string;
    }
  | {
      readonly _tag: "enabling_created";
      readonly created: CreatedProjectPendingHubEnable;
    }
  | {
      readonly _tag: "enable_existing_failed";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly message: string;
    }
  | {
      readonly _tag: "create_project_failed" | "update_project_failed";
      readonly message: string;
    }
  | {
      readonly _tag: "enable_created_failed";
      readonly created: CreatedProjectPendingHubEnable;
      readonly message: string;
    };

export const INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE: NewProjectHubSubmissionState = {
  _tag: "idle",
};

export function isNewProjectHubBusy(state: NewProjectHubSubmissionState): boolean {
  return (
    state._tag === "enabling_existing" ||
    state._tag === "creating_project" ||
    state._tag === "enabling_created"
  );
}

export function getNewProjectHubErrorMessage(state: NewProjectHubSubmissionState): string | null {
  switch (state._tag) {
    case "enable_existing_failed":
    case "create_project_failed":
    case "update_project_failed":
    case "enable_created_failed":
      return state.message;
    default:
      return null;
  }
}

export function getPendingCreatedProject(
  state: NewProjectHubSubmissionState,
): CreatedProjectPendingHubEnable | null {
  switch (state._tag) {
    case "enabling_created":
    case "enable_created_failed":
      return state.created;
    default:
      return null;
  }
}

function newProjectHubCandidateKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return `${environmentId}:${projectId}`;
}

export function buildNewProjectHubCandidates(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly eligibleEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly summaries: ReadonlyMap<string, Pick<ProjectHubSummary, "enabled">>;
  readonly scratchWorkspaceRootByEnvironment?: ReadonlyMap<EnvironmentId, string | null>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
}): ReadonlyArray<NewProjectHubCandidate> {
  const seen = new Set<string>();
  const candidates: NewProjectHubCandidate[] = [];

  for (const project of input.projects) {
    if (!input.eligibleEnvironmentIds.has(project.environmentId)) continue;
    if (project.archivedAt != null) continue;
    const scratchRoot = input.scratchWorkspaceRootByEnvironment?.get(project.environmentId);
    if (isScratchProject(project, scratchRoot)) continue;

    const key = newProjectHubCandidateKey(project.environmentId, project.id);
    if (seen.has(key)) continue;
    if (input.summaries.get(key)?.enabled === true) continue;

    seen.add(key);
    candidates.push({
      key,
      environmentId: project.environmentId,
      environmentLabel: input.environmentLabelById?.get(project.environmentId) ?? null,
      project,
    });
  }

  return [...candidates].sort(
    (a, b) =>
      a.project.title.localeCompare(b.project.title, undefined, { sensitivity: "base" }) ||
      (a.environmentLabel ?? "").localeCompare(b.environmentLabel ?? "", undefined, {
        sensitivity: "base",
      }) ||
      a.project.workspaceRoot.localeCompare(b.project.workspaceRoot),
  );
}

export function filterNewProjectHubCandidates(
  candidates: ReadonlyArray<NewProjectHubCandidate>,
  rawQuery: string,
): ReadonlyArray<NewProjectHubCandidate> {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) return candidates;
  return candidates.filter((candidate) => {
    if (candidate.project.title.toLowerCase().includes(query)) return true;
    if (candidate.project.workspaceRoot.toLowerCase().includes(query)) return true;
    if (
      candidate.project.trackedFolders?.some(
        (folder) =>
          folder.name.toLowerCase().includes(query) || folder.path.toLowerCase().includes(query),
      )
    )
      return true;
    if (candidate.environmentLabel && candidate.environmentLabel.toLowerCase().includes(query)) {
      return true;
    }
    return false;
  });
}

export function resolveEffectiveNewProjectHubMode(input: {
  readonly requestedMode: NewProjectHubMode | null;
  readonly hasExistingCandidates: boolean;
  readonly canEnableExisting: boolean;
  readonly canCreateNew: boolean;
  readonly state: NewProjectHubSubmissionState;
}): NewProjectHubMode {
  // While retrying an already-created project's Hub enable, keep the flow pinned to "new".
  if (getPendingCreatedProject(input.state) !== null) {
    return "new";
  }
  if (input.requestedMode === "new" && input.canCreateNew) {
    return "new";
  }
  if (input.requestedMode === "existing" && (input.canEnableExisting || !input.canCreateNew)) {
    return "existing";
  }
  if (input.canEnableExisting && input.hasExistingCandidates) {
    return "existing";
  }
  if (input.canCreateNew) {
    return "new";
  }
  return "existing";
}

export function canSubmitNewProjectHub(input: {
  readonly mode: NewProjectHubMode;
  readonly state: NewProjectHubSubmissionState;
  readonly selectedCandidate: NewProjectHubCandidate | null;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly workspacePath: string;
  readonly canEnableSelectedExisting: boolean;
  readonly canCreateAndEnableSelectedEnv: boolean;
  readonly canEnablePendingCreated: boolean;
}): boolean {
  if (isNewProjectHubBusy(input.state)) return false;
  if (input.state._tag === "enable_created_failed") {
    return input.canEnablePendingCreated;
  }
  if (input.mode === "existing") {
    return input.selectedCandidate !== null && input.canEnableSelectedExisting;
  }
  return (
    input.selectedEnvironmentId !== null &&
    input.canCreateAndEnableSelectedEnv &&
    input.workspacePath.trim().length > 0
  );
}
