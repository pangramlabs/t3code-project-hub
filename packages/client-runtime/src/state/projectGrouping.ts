import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  repositoryGroupingDisplayNameOf,
  repositoryGroupingKeyOf,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { SidebarProjectGroupingMode, ClientSettings } from "@t3tools/contracts/settings";
import { isUncPath } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { normalizeProjectPathForComparison, preferredPathSeparator } from "./projects.ts";
import { scratchProjectDefaultLabel } from "./scratchProjectTitle.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const SCRATCH_PROJECT_SCOPE_KEY = "\0no-project";

export interface ProjectGroupingSettings {
  readonly sidebarProjectGroupingMode: SidebarProjectGroupingMode;
  readonly sidebarProjectGroupingOverrides: Record<string, SidebarProjectGroupingMode>;
}

export type ProjectGroupingMode = SidebarProjectGroupingMode;

export function selectProjectGroupingSettings(settings: ClientSettings): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
  };
}

function uniqueNonEmptyValues(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function deriveRepositoryRelativeProjectPath(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
): string | null {
  const rootPath = project.repositoryIdentity?.rootPath?.trim();
  if (!rootPath) {
    return null;
  }

  const normalizedProjectPath = normalizeProjectPathForComparison(project.workspaceRoot);
  // Git for Windows reports UNC roots as `//server/share`; fold that to the backslash form only
  // for a UNC project path, so POSIX `//` roots and incomplete `//host` roots stay as-is.
  const normalizedRootPath = normalizeProjectPathForComparison(
    isUncPath(normalizedProjectPath) && /^\/\/[^/\\]+\/[^/\\]+/.test(rootPath)
      ? `\\\\${rootPath.slice(2)}`
      : rootPath,
  );
  if (normalizedProjectPath.length === 0 || normalizedRootPath.length === 0) {
    return null;
  }

  if (normalizedProjectPath === normalizedRootPath) {
    return "";
  }

  const separator = preferredPathSeparator(normalizedRootPath);
  // A volume root such as `/` or `d:\` already ends with its separator.
  const rootPrefix = normalizedRootPath.endsWith(separator)
    ? normalizedRootPath
    : `${normalizedRootPath}${separator}`;
  if (!normalizedProjectPath.startsWith(rootPrefix)) {
    return null;
  }

  const relativePath = normalizedProjectPath.slice(rootPrefix.length);
  return separator === "\\" ? relativePath.replaceAll("\\", "/") : relativePath;
}

/** The project's workspace root is its repository's git top-level, not a sub-folder. */
export function isRepositoryRootProject(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
): boolean {
  return deriveRepositoryRelativeProjectPath(project) === "";
}

/** A group's default checkout for new threads: its repository root, else its first member. */
export function selectGroupDefaultProject<
  TProject extends Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
>(projects: ReadonlyArray<TProject>): TProject | undefined {
  if (projects.length < 2) return projects[0];
  return projects.find(isRepositoryRootProject) ?? projects[0];
}

/**
 * The members a group's icon falls back to, in order, when its representative has no icon.
 * A repository root often has none while a project nested in it does.
 */
export function groupIconFallbacks<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id">,
>(members: ReadonlyArray<TProject>, representative: Pick<TProject, "environmentId" | "id">) {
  return members.filter(
    (member) =>
      member.environmentId !== representative.environmentId || member.id !== representative.id,
  );
}

/**
 * The members whose icons a checkout's rows fall back to, in the order its group's own row tries
 * them: the representative first, then the rest, never the checkout itself.
 */
/** Whether two fallback lists name the same projects in order, so a rebuilt list need not re-render. */
export function sameProjects<TProject>(
  left: ReadonlyArray<TProject> | undefined,
  right: ReadonlyArray<TProject> | undefined,
) {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((project, index) => project === right[index]);
}

export function memberIconFallbacks<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id">,
>(
  members: ReadonlyArray<TProject>,
  representative: Pick<TProject, "environmentId" | "id">,
  member: Pick<TProject, "environmentId" | "id">,
) {
  const others = groupIconFallbacks(members, member);
  const first = others.find(
    (candidate) =>
      candidate.environmentId === representative.environmentId &&
      candidate.id === representative.id,
  );
  return first ? [first, ...others.filter((candidate) => candidate !== first)] : others;
}

export function derivePhysicalProjectKeyFromPath(environmentId: string, cwd: string): string {
  return `${environmentId}:${normalizeProjectPathForComparison(cwd)}`;
}

export function derivePhysicalProjectKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKeyFromPath(project.environmentId, project.workspaceRoot);
}

export function deriveQualifiedPhysicalProjectKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
    readonly id: EnvironmentProject["id"];
  },
): string {
  return `${derivePhysicalProjectKey(project)}::${project.id}`;
}

type SharedWorkspaceProjectCandidate = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "workspaceRoot"
> & {
  readonly createdAt?: string | undefined;
  readonly isScratch?: boolean | undefined;
};

/**
 * Maps shared `${environmentId}:${normalizedPath}` base keys to the oldest project's ID
 * (`createdAt ASC, id ASC`). Only non-primary siblings get project-id-qualified keys so the
 * primary registration's persisted history, drafts, order, and overrides never churn.
 */
export type SharedWorkspacePrimaryProjects = ReadonlyMap<string, string>;

function projectCreatedTime(project: { readonly createdAt?: string | undefined }): number {
  if (!project.createdAt) {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Date.parse(project.createdAt);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function isOlderProject(
  candidate: Pick<SharedWorkspaceProjectCandidate, "id" | "createdAt">,
  current: Pick<SharedWorkspaceProjectCandidate, "id" | "createdAt">,
): boolean {
  const candidateTime = projectCreatedTime(candidate);
  const currentTime = projectCreatedTime(current);
  if (candidateTime !== currentTime) {
    return candidateTime < currentTime;
  }
  return candidate.id < current.id;
}

function isSecondarySharedWorkspaceProject(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
    readonly id?: EnvironmentProject["id"];
    readonly isScratch?: boolean | undefined;
  },
  sharedPrimaryProjects: SharedWorkspacePrimaryProjects | undefined,
): boolean {
  if (project.isScratch || !sharedPrimaryProjects || project.id === undefined) {
    return false;
  }
  const primaryProjectId = sharedPrimaryProjects.get(derivePhysicalProjectKey(project));
  return primaryProjectId !== undefined && primaryProjectId !== project.id;
}

export function buildSharedWorkspacePhysicalKeys(
  projects: ReadonlyArray<SharedWorkspaceProjectCandidate>,
): SharedWorkspacePrimaryProjects {
  const byBaseKey = new Map<
    string,
    {
      readonly ids: Set<string>;
      primary: Pick<SharedWorkspaceProjectCandidate, "id" | "createdAt">;
    }
  >();
  for (const project of projects) {
    if (project.isScratch) continue;
    const baseKey = derivePhysicalProjectKey(project);
    const existing = byBaseKey.get(baseKey);
    if (!existing) {
      byBaseKey.set(baseKey, {
        ids: new Set([project.id]),
        primary: project,
      });
      continue;
    }
    existing.ids.add(project.id);
    if (isOlderProject(project, existing.primary)) {
      existing.primary = project;
    }
  }
  const sharedPrimaryProjects = new Map<string, string>();
  for (const [baseKey, entry] of byBaseKey) {
    if (entry.ids.size > 1) {
      sharedPrimaryProjects.set(baseKey, entry.primary.id);
    }
  }
  return sharedPrimaryProjects;
}

export function resolvePhysicalProjectKey(
  project: SharedWorkspaceProjectCandidate,
  sharedWorkspaceKeysOrProjects?:
    | SharedWorkspacePrimaryProjects
    | ReadonlyArray<SharedWorkspaceProjectCandidate>,
): string {
  const baseKey = derivePhysicalProjectKey(project);
  if (project.isScratch || !sharedWorkspaceKeysOrProjects) return baseKey;
  const sharedPrimaryProjects = Array.isArray(sharedWorkspaceKeysOrProjects)
    ? buildSharedWorkspacePhysicalKeys(sharedWorkspaceKeysOrProjects)
    : (sharedWorkspaceKeysOrProjects as SharedWorkspacePrimaryProjects);
  return isSecondarySharedWorkspaceProject(project, sharedPrimaryProjects)
    ? `${baseKey}::${project.id}`
    : baseKey;
}

function deriveProjectGroupingOverrideKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKey(project);
}

export function getProjectOrderKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
    readonly id?: EnvironmentProject["id"];
    readonly isScratch?: boolean | undefined;
  },
  sharedWorkspaceKeys?: SharedWorkspacePrimaryProjects,
): string {
  const baseKey = derivePhysicalProjectKey(project);
  if (isSecondarySharedWorkspaceProject(project, sharedWorkspaceKeys)) {
    return `${baseKey}::${project.id}`;
  }
  return baseKey;
}

/**
 * Preference IDs for manual project ordering. If the project already has a saved
 * entry under its project-qualified key (e.g. a surviving secondary after the
 * primary was deleted), prefer that key exclusively so it keeps its own slot.
 */
export function getProjectOrderPreferenceIds(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
    readonly id?: EnvironmentProject["id"];
    readonly isScratch?: boolean | undefined;
  },
  sharedWorkspaceKeys: SharedWorkspacePrimaryProjects | undefined,
  preferredIds: ReadonlyArray<string>,
  legacyKey?: string,
): ReadonlyArray<string> {
  const baseKey = derivePhysicalProjectKey(project);
  if (!project.isScratch && project.id !== undefined) {
    const qualifiedKey = `${baseKey}::${project.id}`;
    if (preferredIds.includes(qualifiedKey)) {
      return [qualifiedKey];
    }
  }
  const orderKey = getProjectOrderKey(project, sharedWorkspaceKeys);
  return legacyKey === undefined ? [orderKey, baseKey] : [orderKey, baseKey, legacyKey];
}

export function resolveProjectGroupingOverride(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
    readonly id?: EnvironmentProject["id"];
    readonly isScratch?: boolean | undefined;
  },
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  physicalProjectKey = deriveProjectGroupingOverrideKey(project),
): SidebarProjectGroupingMode | undefined {
  const qualifiedKey =
    !project.isScratch && project.id !== undefined
      ? `${deriveProjectGroupingOverrideKey(project)}::${project.id}`
      : undefined;
  return (qualifiedKey ? overrides?.[qualifiedKey] : undefined) ?? overrides?.[physicalProjectKey];
}

function resolveProjectGroupingMode(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
    readonly id?: EnvironmentProject["id"];
    readonly isScratch?: boolean | undefined;
  },
  settings: ProjectGroupingSettings,
  physicalProjectKey = deriveProjectGroupingOverrideKey(project),
): SidebarProjectGroupingMode {
  return (
    resolveProjectGroupingOverride(
      project,
      settings.sidebarProjectGroupingOverrides,
      physicalProjectKey,
    ) ?? settings.sidebarProjectGroupingMode
  );
}

function deriveRepositoryScopedKey(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
  groupingMode: SidebarProjectGroupingMode,
): string | null {
  const canonicalKey = project.repositoryIdentity
    ? repositoryGroupingKeyOf(project.repositoryIdentity)
    : null;
  // A NUL reserves the scratch key namespace outside valid repository identities.
  if (!canonicalKey || canonicalKey.includes("\0")) {
    return null;
  }

  if (groupingMode === "repository") {
    return canonicalKey;
  }

  const relativeProjectPath = deriveRepositoryRelativeProjectPath(project);
  if (relativeProjectPath === null) {
    return canonicalKey;
  }

  return relativeProjectPath.length === 0
    ? canonicalKey
    : `${canonicalKey}::${relativeProjectPath}`;
}

function deriveLogicalProjectKey(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
  options?: {
    readonly groupingMode?: SidebarProjectGroupingMode;
    readonly groupScratchProjects?: boolean;
    readonly physicalProjectKey?: string;
    readonly isSharedWorkspace?: boolean;
  },
): string {
  if (options?.groupScratchProjects && project.isScratch) return SCRATCH_PROJECT_SCOPE_KEY;
  const physicalProjectKey = options?.physicalProjectKey ?? derivePhysicalProjectKey(project);
  if (options?.isSharedWorkspace) {
    return physicalProjectKey;
  }
  const groupingMode = options?.groupingMode ?? "repository";
  if (groupingMode === "separate") {
    return physicalProjectKey;
  }

  return (
    deriveRepositoryScopedKey(project, groupingMode) ??
    physicalProjectKey ??
    scopedProjectKey(scopeProjectRef(project.environmentId, project.id))
  );
}

export function deriveLogicalProjectKeyFromSettings(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  > & { readonly createdAt?: string | undefined },
  settings: ProjectGroupingSettings,
  options?: {
    readonly groupScratchProjects?: boolean;
    readonly projects?: ReadonlyArray<SharedWorkspaceProjectCandidate>;
    readonly sharedWorkspaceKeys?: SharedWorkspacePrimaryProjects;
  },
): string {
  const baseKey = derivePhysicalProjectKey(project);
  const sharedWorkspaceKeys =
    options?.sharedWorkspaceKeys ??
    (options?.projects ? buildSharedWorkspacePhysicalKeys(options.projects) : undefined);
  const isSecondarySharedWorkspace = isSecondarySharedWorkspaceProject(
    project,
    sharedWorkspaceKeys,
  );
  const physicalProjectKey = isSecondarySharedWorkspace ? `${baseKey}::${project.id}` : baseKey;
  return deriveLogicalProjectKey(project, {
    groupingMode: resolveProjectGroupingMode(project, settings, physicalProjectKey),
    groupScratchProjects: options?.groupScratchProjects ?? false,
    physicalProjectKey,
    isSharedWorkspace: isSecondarySharedWorkspace,
  });
}

/** The checkout a new thread in `project`'s group starts in on its environment: the group's root. */
export function resolveGroupDefaultProject<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
): TProject {
  const sharedWorkspaceKeys = buildSharedWorkspacePhysicalKeys(projects);
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings, { sharedWorkspaceKeys });
  return (
    projects.find(
      (candidate) =>
        candidate.environmentId === project.environmentId &&
        isRepositoryRootProject(candidate) &&
        deriveLogicalProjectKeyFromSettings(candidate, settings, { sharedWorkspaceKeys }) ===
          groupKey,
    ) ?? project
  );
}

export function resolveScratchProjectScopeKey(
  key: string | null,
  projects: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
    > & { readonly createdAt?: string | undefined }
  >,
  settings: ProjectGroupingSettings = {
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  },
): string | null {
  if (key === null || key === SCRATCH_PROJECT_SCOPE_KEY) return key;
  const sharedWorkspaceKeys = buildSharedWorkspacePhysicalKeys(projects);
  if (
    projects.some(
      (project) =>
        deriveLogicalProjectKeyFromSettings(project, settings, {
          groupScratchProjects: true,
          sharedWorkspaceKeys,
        }) === key,
    )
  ) {
    return key;
  }
  return projects.some((project) => {
    if (!project.isScratch) return false;
    const physicalProjectKey = resolvePhysicalProjectKey(project, sharedWorkspaceKeys);
    const mode = resolveProjectGroupingMode(project, settings, physicalProjectKey);
    return (
      physicalProjectKey === key ||
      derivePhysicalProjectKey(project) === key ||
      (mode !== "separate" && deriveRepositoryScopedKey(project, mode) === key)
    );
  })
    ? SCRATCH_PROJECT_SCOPE_KEY
    : key;
}

export function isSubfolderOfRepositoryGroup(
  groupKey: string,
  member: Pick<EnvironmentProject, "repositoryIdentity" | "workspaceRoot">,
): boolean {
  return (
    member.repositoryIdentity != null &&
    groupKey === repositoryGroupingKeyOf(member.repositoryIdentity) &&
    Boolean(deriveRepositoryRelativeProjectPath(member))
  );
}

/** Each checkout's name in a thread row: its group's, except a subfolder, which keeps its own title. */
export function projectDisplayNamesByKey(
  projects: ReadonlyArray<EnvironmentProject>,
  groups: ReadonlyArray<Pick<ProjectGroup, "key" | "label" | "memberProjectRefs">>,
): ReadonlyMap<string, string> {
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  return new Map(
    groups.flatMap((group) =>
      group.memberProjectRefs.map((ref) => {
        const key = `${ref.environmentId}:${ref.projectId}` as const;
        const project = projectByKey.get(key);
        return [
          key,
          project && isSubfolderOfRepositoryGroup(group.key, project) ? project.title : group.label,
        ] as const;
      }),
    ),
  );
}

function singleGroupRenameTitle(
  groupKey: string,
  members: ReadonlyArray<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  >,
): string | null {
  // A rename reaches only the checkouts that exist at that moment; one added later, on any
  // environment, still has its folder title. A renamed subfolder doesn't name the repository.
  const renamedTitles = uniqueNonEmptyValues(
    members
      .filter(
        (member) =>
          member.hasCustomTitle === true && !isSubfolderOfRepositoryGroup(groupKey, member),
      )
      .map((member) => member.title),
  );
  return renamedTitles.length === 1 ? renamedTitles[0]! : null;
}

export function deriveProjectGroupLabel(input: {
  readonly groupKey: string;
  readonly representative: Pick<EnvironmentProject, "title" | "repositoryIdentity">;
  readonly members: ReadonlyArray<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  >;
}): string {
  const renamedTitle = singleGroupRenameTitle(input.groupKey, input.members);
  if (renamedTitle !== null) {
    return renamedTitle;
  }
  // A subfolder group is named for its folder, never for the repository around it.
  if (
    input.members.some(
      ({ repositoryIdentity }) =>
        repositoryIdentity != null &&
        input.groupKey.startsWith(`${repositoryGroupingKeyOf(repositoryIdentity)}::`),
    )
  ) {
    return input.representative.title;
  }
  const sharedTitles = uniqueNonEmptyValues(input.members.map((member) => member.title));
  const sharedDisplayNames = uniqueNonEmptyValues(
    input.members.map((member) =>
      member.repositoryIdentity ? repositoryGroupingDisplayNameOf(member.repositoryIdentity) : null,
    ),
  );
  const sharedRepositoryNames = uniqueNonEmptyValues(
    input.members.map((member) => member.repositoryIdentity?.name),
  );
  const sharedTitle = sharedTitles[0];
  if (
    sharedTitles.length === 1 &&
    sharedTitle !== undefined &&
    (input.members.some((member) => member.hasCustomTitle === true) ||
      (!sharedDisplayNames.includes(sharedTitle) && !sharedRepositoryNames.includes(sharedTitle)))
  ) {
    return sharedTitle;
  }
  if (sharedDisplayNames.length === 1) {
    return sharedDisplayNames[0]!;
  }

  if (sharedRepositoryNames.length === 1) {
    return sharedRepositoryNames[0]!;
  }

  // A whole-repository group is named for the repository, not one member's folder:
  // clones can disagree on its casing.
  const representativeIdentity = input.representative.repositoryIdentity;
  if (
    representativeIdentity &&
    input.groupKey === repositoryGroupingKeyOf(representativeIdentity)
  ) {
    return (
      repositoryGroupingDisplayNameOf(representativeIdentity) ??
      representativeIdentity.name ??
      input.representative.title
    );
  }
  return input.representative.title;
}

export interface ProjectGroupMember<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly project: TProject;
}

export interface ProjectGroup<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly key: string;
  readonly label: string;
  readonly representative: TProject;
  readonly members: ReadonlyArray<ProjectGroupMember<TProject>>;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  /** Clients write every member together. When members still disagree, the project stays visible. */
  readonly pinned: boolean;
  readonly archived: boolean;
}

/** The groups a project picker offers: archived groups left out, pinned ones first. */
export function pickableProjectGroups<
  TGroup extends { readonly pinned: boolean; readonly archived: boolean },
>(groups: ReadonlyArray<TGroup>): TGroup[] {
  const open = groups.filter((group) => !group.archived);
  return [...open.filter((group) => group.pinned), ...open.filter((group) => !group.pinned)];
}

export function isPickableProjectMember(member: Pick<EnvironmentProject, "archivedAt">): boolean {
  return member.archivedAt == null;
}

/** Whether a thread can move to this project. Its own project counts only from a worktree. */
export function isMoveThreadTarget(
  project: Pick<EnvironmentProject, "id" | "environmentId" | "archivedAt">,
  environmentId: EnvironmentId,
  thread: Pick<EnvironmentThreadShell, "projectId" | "worktreePath"> | null | undefined,
): boolean {
  return (
    project.environmentId === environmentId &&
    isPickableProjectMember(project) &&
    (project.id !== thread?.projectId || thread.worktreePath !== null)
  );
}

function projectFreshnessTime(project: EnvironmentProject): number {
  const updatedAtTime = Date.parse(project.updatedAt);
  if (Number.isFinite(updatedAtTime)) {
    return updatedAtTime;
  }
  const createdAtTime = Date.parse(project.createdAt);
  return Number.isFinite(createdAtTime) ? createdAtTime : 0;
}

function shouldReplacePhysicalProjectWinner<TProject extends EnvironmentProject>(
  existing: TProject,
  candidate: TProject,
): boolean {
  const freshnessDelta = projectFreshnessTime(candidate) - projectFreshnessTime(existing);
  return freshnessDelta > 0 || (freshnessDelta === 0 && candidate.id > existing.id);
}

function selectProjectIdentitySource<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  winner: TProject,
): TProject {
  if (winner.repositoryIdentity !== null) {
    return winner;
  }

  let freshestIdentifiedProject: TProject | null = null;
  for (const project of projects) {
    if (project.repositoryIdentity === null) {
      continue;
    }
    if (
      freshestIdentifiedProject === null ||
      shouldReplacePhysicalProjectWinner(freshestIdentifiedProject, project)
    ) {
      freshestIdentifiedProject = project;
    }
  }
  return freshestIdentifiedProject ?? winner;
}

interface ResolvedPhysicalProject<TProject extends EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly winner: TProject;
  readonly identitySource: TProject;
  readonly logicalKey: string;
}

function resolvePhysicalProjects<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
  groupScratchProjects = false,
  sharedWorkspaceKeys = buildSharedWorkspacePhysicalKeys(projects),
): Map<string, ResolvedPhysicalProject<TProject>> {
  const projectsByPhysicalKey = new Map<string, TProject[]>();
  for (const project of projects) {
    const physicalProjectKey = resolvePhysicalProjectKey(project, sharedWorkspaceKeys);
    const existing = projectsByPhysicalKey.get(physicalProjectKey);
    if (existing) {
      existing.push(project);
    } else {
      projectsByPhysicalKey.set(physicalProjectKey, [project]);
    }
  }

  const resolved = new Map<string, ResolvedPhysicalProject<TProject>>();
  for (const [physicalProjectKey, physicalProjects] of projectsByPhysicalKey) {
    const winner = physicalProjects.reduce((current, candidate) =>
      shouldReplacePhysicalProjectWinner(current, candidate) ? candidate : current,
    );
    const identitySource = selectProjectIdentitySource(physicalProjects, winner);
    const isSharedWorkspace = isSecondarySharedWorkspaceProject(winner, sharedWorkspaceKeys);
    const logicalKey = deriveLogicalProjectKey(identitySource, {
      groupingMode: resolveProjectGroupingMode(winner, settings, physicalProjectKey),
      groupScratchProjects,
      physicalProjectKey,
      isSharedWorkspace,
    });
    resolved.set(physicalProjectKey, { physicalProjectKey, winner, identitySource, logicalKey });
  }
  return resolved;
}

function memberWithResolvedIdentity<TProject extends EnvironmentProject>(
  entry: ResolvedPhysicalProject<TProject>,
): Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot"> {
  return {
    title: entry.winner.title,
    hasCustomTitle: entry.winner.hasCustomTitle,
    repositoryIdentity: entry.identitySource.repositoryIdentity,
    workspaceRoot: entry.winner.workspaceRoot,
  };
}

export function buildProjectGroups<TProject extends EnvironmentProject>(
  input: {
    readonly projects: ReadonlyArray<TProject>;
    readonly settings: ProjectGroupingSettings;
    readonly preferredEnvironmentId?: EnvironmentId | null;
    readonly groupScratchProjects?: boolean;
  },
  resolve: M = mSource,
): ReadonlyArray<ProjectGroup<TProject>> {
  const sharedWorkspaceKeys = buildSharedWorkspacePhysicalKeys(input.projects);
  const resolvedPhysicalProjects = resolvePhysicalProjects(
    input.projects,
    input.settings,
    input.groupScratchProjects ?? false,
    sharedWorkspaceKeys,
  );
  const groupedMembers = new Map<string, ResolvedPhysicalProject<TProject>[]>();
  for (const entry of resolvedPhysicalProjects.values()) {
    const existing = groupedMembers.get(entry.logicalKey);
    if (existing) {
      existing.push(entry);
    } else {
      groupedMembers.set(entry.logicalKey, [entry]);
    }
  }

  const projectRefsByLogicalKey = new Map<string, ScopedProjectRef[]>();
  const seenProjectRefs = new Set<string>();
  for (const project of input.projects) {
    const physicalProjectKey = resolvePhysicalProjectKey(project, sharedWorkspaceKeys);
    const logicalKey =
      resolvedPhysicalProjects.get(physicalProjectKey)?.logicalKey ??
      deriveLogicalProjectKeyFromSettings(project, input.settings, {
        groupScratchProjects: input.groupScratchProjects ?? false,
        sharedWorkspaceKeys,
      });
    const projectRefKey = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
    if (seenProjectRefs.has(projectRefKey)) continue;
    seenProjectRefs.add(projectRefKey);
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const existing = projectRefsByLogicalKey.get(logicalKey);
    if (existing) {
      existing.push(projectRef);
    } else {
      projectRefsByLogicalKey.set(logicalKey, [projectRef]);
    }
  }

  const preferredEnvironmentId = input.preferredEnvironmentId ?? null;
  return Array.from(groupedMembers, ([key, entries]) => {
    const members: ProjectGroupMember<TProject>[] = entries.map(
      ({ physicalProjectKey, winner }) => ({
        physicalProjectKey,
        project: winner,
      }),
    );
    const projects = entries.map((entry) => entry.winner);
    const pickableProjects = projects.filter(isPickableProjectMember);
    const candidates = pickableProjects.length > 0 ? pickableProjects : projects;
    const representative =
      (preferredEnvironmentId
        ? selectGroupDefaultProject(
            candidates.filter((project) => project.environmentId === preferredEnvironmentId),
          )
        : undefined) ?? selectGroupDefaultProject(candidates)!;
    return {
      key,
      label:
        (input.groupScratchProjects && representative.isScratch
          ? resolve(msg("No project"))
          : scratchProjectDefaultLabel(representative, resolve)) ??
        (members.length > 1
          ? deriveProjectGroupLabel({
              groupKey: key,
              representative,
              members: entries.map(memberWithResolvedIdentity),
            })
          : representative.title),
      representative,
      members,
      memberProjectRefs: projectRefsByLogicalKey.get(key) ?? [],
      pinned: members.some((member) => member.project.pinnedAt != null),
      archived: pickableProjects.length === 0,
    };
  });
}

type ProjectGroupOrder = ReadonlyArray<{
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly pinned: boolean;
  readonly archived: boolean;
}>;

/** Whether two group orders rank every project the same, for atoms that recompute on each shell update. */
export function sameProjectGroupOrder(previous: ProjectGroupOrder, next: ProjectGroupOrder) {
  return (
    previous.length === next.length &&
    previous.every((group, index) => {
      const other = next[index]!;
      return (
        group.pinned === other.pinned &&
        group.archived === other.archived &&
        group.memberProjectRefs.length === other.memberProjectRefs.length &&
        group.memberProjectRefs.every(
          (ref, member) =>
            ref.environmentId === other.memberProjectRefs[member]!.environmentId &&
            ref.projectId === other.memberProjectRefs[member]!.projectId,
        )
      );
    })
  );
}

export function sortProjectsByGroupOrder<
  TProject extends { readonly id: string; readonly environmentId: string },
>(
  projects: ReadonlyArray<TProject>,
  groups: ReadonlyArray<{
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    readonly pinned: boolean;
    readonly archived: boolean;
  }>,
): TProject[] {
  const rankByProject = new Map<string, number>();
  pickableProjectGroups(groups).forEach((group, rank) => {
    for (const ref of group.memberProjectRefs) {
      const key = `${ref.environmentId}\0${ref.projectId}`;
      if (!rankByProject.has(key)) rankByProject.set(key, rank);
    }
  });
  const rankOf = (project: TProject) =>
    rankByProject.get(`${project.environmentId}\0${project.id}`) ?? groups.length;
  return projects
    .map((project) => ({ project, rank: rankOf(project) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ project }) => project);
}

export function resolveProjectDisplayTitle(
  project: EnvironmentProject,
  projects: ReadonlyArray<EnvironmentProject>,
  settings: ProjectGroupingSettings,
): string {
  if (project.hasCustomTitle === true || project.isScratch || projects.length <= 1) {
    return project.title;
  }
  const sharedWorkspaceKeys = buildSharedWorkspacePhysicalKeys(projects);
  const resolved = resolvePhysicalProjects(projects, settings, false, sharedWorkspaceKeys);
  const target = resolved.get(resolvePhysicalProjectKey(project, sharedWorkspaceKeys));
  if (!target || isSubfolderOfRepositoryGroup(target.logicalKey, target.identitySource)) {
    return project.title;
  }
  const groupMembers: Array<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  > = [];
  for (const entry of resolved.values()) {
    if (entry.logicalKey !== target.logicalKey) continue;
    groupMembers.push(memberWithResolvedIdentity(entry));
  }
  if (groupMembers.length <= 1) {
    return project.title;
  }
  return singleGroupRenameTitle(target.logicalKey, groupMembers) ?? project.title;
}
