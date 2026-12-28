import { supportsProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import {
  resolveProjectHubShell,
  type HubDiscovery,
} from "@t3tools/client-runtime/project-hub-shell";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { workspaceConnections } from "../../state/workspace";
import { projectHubSummaryKey } from "./projectHubCapabilities";

const EMPTY_SUMMARIES_MAP: ReadonlyMap<string, ProjectHubSummary> = new Map();
const EMPTY_PROJECT_HUB_SUMMARIES_ATOM = Atom.make(EMPTY_SUMMARIES_MAP).pipe(
  Atom.withLabel("mobile-project-hub:summaries-empty"),
);

/**
 * Only subscribes to environments whose server config explicitly advertises
 * `capabilities.projectHub === true`, ensuring zero Hub RPCs on Nightly servers.
 */
export const projectHubSummariesAcrossAtom = Atom.family((environmentIdsKey: string) => {
  const environmentIds = JSON.parse(environmentIdsKey) as EnvironmentId[];
  if (environmentIds.length === 0) {
    return EMPTY_PROJECT_HUB_SUMMARIES_ATOM;
  }
  const sources = environmentIds.map((environmentId) => ({
    environmentId,
    atom: serverEnvironment.projectHubSummariesLive({ environmentId, input: {} }),
  }));
  return Atom.make((get): ReadonlyMap<string, ProjectHubSummary> => {
    const map = new Map<string, ProjectHubSummary>();
    for (const { environmentId, atom } of sources) {
      const value = AsyncResult.getOrElse(get(atom), () => null);
      if (value === null) continue;
      for (const summary of value.summaries) {
        map.set(projectHubSummaryKey(environmentId, summary.projectId), summary);
      }
    }
    return map;
  }).pipe(Atom.withLabel(`mobile-project-hub:summaries-across:${environmentIdsKey}`));
});

const EMPTY_ENV_ID_SET: ReadonlySet<EnvironmentId> = new Set();
const EMPTY_PROJECT_HUB_ENABLE_PERMITTED_ATOM = Atom.make(EMPTY_ENV_ID_SET).pipe(
  Atom.withLabel("mobile-project-hub:enable-permitted-empty"),
);

export const projectHubEnablePermittedEnvironmentsAtom = Atom.family(
  (environmentIdsKey: string) => {
    const environmentIds = JSON.parse(environmentIdsKey) as EnvironmentId[];
    if (environmentIds.length === 0) {
      return EMPTY_PROJECT_HUB_ENABLE_PERMITTED_ATOM;
    }
    const sources = environmentIds.map((environmentId) => ({
      environmentId,
      atom: serverEnvironment.projectHubEnable.permissionAtom(environmentId),
    }));
    return Atom.make((get): ReadonlySet<EnvironmentId> => {
      const permitted = new Set<EnvironmentId>();
      for (const { environmentId, atom } of sources) {
        if (get(atom)) {
          permitted.add(environmentId);
        }
      }
      return permitted;
    }).pipe(Atom.withLabel(`mobile-project-hub:enable-permitted:${environmentIdsKey}`));
  },
);

export type HubEntry = {
  project: EnvironmentProject;
  summary: ProjectHubSummary;
  projectRef: { environmentId: EnvironmentId; projectId: EnvironmentProject["id"] };
  label: string;
  key: string;
  supportsHome: boolean;
};

export const hubDirectoryAtom = Atom.make((get) => {
  const previous = Option.getOrNull(get.self<{ entries: HubEntry[] }>());
  const projects = get(environmentProjects.projectsAtom);
  const environments = get(workspaceConnections.environmentsAtom);
  const skipped = get(workspaceConnections.leftOutEnvironmentIdsAtom);
  const hosts = new Map<EnvironmentId, HubDiscovery>();
  const summaries = new Map<string, ProjectHubSummary>();
  const names = new Map<EnvironmentId, string>();
  const capable = new Set<EnvironmentId>();
  const discover = (env: (typeof environments)[number]): HubDiscovery => {
    const id = env.environmentId;
    const config = get(serverEnvironment.configValueAtom(id));
    if (config && !config.environment.capabilities.projectHub) return "ready";
    if (skipped.has(id)) return "intermittent";
    if (env.connectionState === "available" || env.connectionState === "connecting")
      return "pending";
    if (env.connectionState === "reconnecting") {
      const status = AsyncResult.getOrElse(get(environmentCatalog.stateAtom(id)), () => null);
      return status?.phase === "backoff" && status.attempt > 2 ? "failed" : "pending";
    }
    if (env.connectionState !== "connected") return "failed";
    if (!config)
      return AsyncResult.isFailure(
        get(serverEnvironment.configProjection({ environmentId: id, input: {} })),
      )
        ? "failed"
        : "pending";
    if (
      get(environmentShell.statusAtom(id)) !== "live" ||
      !get(environmentShell.hasSnapshotAtom(id))
    )
      return Option.isSome(get(environmentShell.stateValueAtom(id)).error)
        ? "hub-failed"
        : "pending";
    const result = get(serverEnvironment.projectHubSummariesLive({ environmentId: id, input: {} }));
    if (!AsyncResult.isSuccess(result))
      return AsyncResult.isFailure(result) ? "hub-failed" : "pending";
    if (supportsProjectHubHome(config.environment.capabilities)) capable.add(id);
    for (const summary of result.value.summaries)
      summaries.set(projectHubSummaryKey(id, summary.projectId), summary);
    return "ready";
  };
  for (const env of environments) {
    if (!env.isEnabled) continue;
    names.set(env.environmentId, env.environmentLabel);
    hosts.set(env.environmentId, discover(env));
  }
  const entries: HubEntry[] = [];
  for (const project of projects) {
    const { environmentId, id: projectId, title } = project;
    const key = projectHubSummaryKey(environmentId, projectId);
    const summary = summaries.get(key);
    if (project.archivedAt != null || !summary?.enabled) continue;
    entries.push({
      project,
      summary,
      key,
      label: title,
      projectRef: { environmentId, projectId },
      supportsHome: capable.has(environmentId),
    });
  }
  const shell = resolveProjectHubShell(
    get(workspaceConnections.isReadyAtom) ? [...hosts.values()] : ["pending"],
    entries.map((e) => e.projectRef),
  );
  // Retain known rows across transient disconnections without using them to choose a destination.
  for (const entry of previous?.entries ?? []) {
    const host = hosts.get(entry.project.environmentId);
    if (host && host !== "ready" && host !== "hub-failed") entries.push(entry);
  }
  const titles = new Set<string>();
  const duplicates = new Set<string>();
  for (const { project } of entries) {
    if (titles.has(project.title)) duplicates.add(project.title);
    titles.add(project.title);
  }
  const failed = [...hosts].flatMap(([id, status]) =>
    status === "failed" || status === "hub-failed" ? [id] : [],
  );
  return {
    shell,
    environmentNames: names,
    projects,
    summaries,
    failed,
    entries: entries
      .map((entry) => {
        const { title, environmentId } = entry.project;
        const label = duplicates.has(title) ? title + " · " + names.get(environmentId) : title;
        return label === entry.label ? entry : { ...entry, label };
      })
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
});
