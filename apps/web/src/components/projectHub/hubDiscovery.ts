import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  resolveProjectHubShell,
  type HubDiscovery,
} from "@t3tools/client-runtime/project-hub-shell";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentShell, expectsPrimaryEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { projectHubSummaryKey } from "./projectHubUtils";

const HUB_FIRST_STORAGE_KEY = "t3code:project-hub:hub-first:v1";

function readSavedHubFirst(): boolean {
  try {
    return (
      typeof window !== "undefined" && window.localStorage.getItem(HUB_FIRST_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
}

function writeSavedHubFirst(value: boolean): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(HUB_FIRST_STORAGE_KEY, value ? "1" : "0");
    }
  } catch {
    // ignore storage errors in private/restricted browsers
  }
}

type HubRows = {
  hubs: { project: EnvironmentProject; summary: ProjectHubSummary }[];
  hubFirst: boolean;
};

export const hubDiscoveryAtom = Atom.make((get) => {
  const previous = Option.getOrNull(get.self<HubRows>());
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (
    !catalog.isReady ||
    (expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      ))
  ) {
    return {
      shell: { kind: "resolving" } as const,
      failed: [],
      hubs: previous?.hubs ?? [],
      hubFirst: previous?.hubFirst ?? readSavedHubFirst(),
    };
  }
  const summaries = new Map<string, ProjectHubSummary>();
  const known = new Set(previous?.hubs.map(({ project }) => project.environmentId));
  const discover = (id: EnvironmentId): HubDiscovery => {
    const env = get(environmentPresentations.presentationAtom(id));
    if (!env) return "pending";
    const { connection, serverConfig } = env;
    const capable = serverConfig?.environment.capabilities.projectHub;
    if (capable === false) return "ready";
    const failure = known.has(id) ? "hub-failed" : "failed";
    const state = AsyncResult.getOrElse(get(environmentCatalog.stateAtom(id)), () => null);
    if (
      state?.phase === "offline" ||
      state?.phase === "blocked" ||
      (state?.phase === "backoff" && state.attempt > 2)
    )
      return failure;
    if (
      serverConfig?.environment.alwaysOn === false &&
      !connection.awaitingApproval &&
      (connection.phase === "connecting" || connection.phase === "reconnecting")
    )
      return "intermittent";
    if (connection.phase !== "connected") return "pending";
    if (!serverConfig)
      return AsyncResult.isFailure(
        get(serverEnvironment.configProjection({ environmentId: id, input: {} })),
      )
        ? failure
        : "pending";
    if (!capable) return "ready";
    if (
      get(environmentShell.statusAtom(id)) !== "live" ||
      !get(environmentShell.hasSnapshotAtom(id))
    ) {
      return Option.isSome(get(environmentShell.stateValueAtom(id)).error)
        ? "hub-failed"
        : "pending";
    }
    const result = get(serverEnvironment.projectHubSummariesLive({ environmentId: id, input: {} }));
    if (!AsyncResult.isSuccess(result))
      return AsyncResult.isFailure(result) ? "hub-failed" : "pending";
    for (const summary of result.value.summaries) {
      summaries.set(projectHubSummaryKey(id, summary.projectId), summary);
    }
    return "ready";
  };
  const hosts = new Map<EnvironmentId, HubDiscovery>();
  for (const id of enabledEnvironmentIds(catalog)) hosts.set(id, discover(id));
  return resolveHubDiscovery(get(environmentProjects.projectsAtom), summaries, hosts, previous);
});

export function resolveHubDiscovery(
  projects: readonly EnvironmentProject[],
  summaries: ReadonlyMap<string, ProjectHubSummary>,
  hosts: ReadonlyMap<EnvironmentId, HubDiscovery>,
  previous?: HubRows | null,
) {
  const hubs = projects.flatMap((project) => {
    const summary = summaries.get(projectHubSummaryKey(project.environmentId, project.id));
    return project.archivedAt == null && summary?.enabled ? [{ project, summary }] : [];
  });
  // Cached rows keep their jump slots, but only live hosts can choose the landing destination.
  const shell = resolveProjectHubShell(
    [...hosts.values()],
    hubs.map(({ project }) => ({ environmentId: project.environmentId, projectId: project.id })),
  );
  for (const hub of previous?.hubs ?? []) {
    const host = hosts.get(hub.project.environmentId);
    if (host && host !== "ready") hubs.push(hub);
  }
  const hubFirst =
    hubs.length > 0 || (shell.kind !== "none" && (previous?.hubFirst ?? readSavedHubFirst()));
  if (hubs.length > 0) writeSavedHubFirst(true);
  else if (shell.kind === "none") writeSavedHubFirst(false);
  return {
    shell,
    hubs,
    hubFirst,
    failed: [...hosts].flatMap(([id, host]) =>
      host === "ready" || host === "pending" ? [] : [id],
    ),
  };
}

export function useHubDiscovery() {
  return useAtomValue(hubDiscoveryAtom);
}

export function useRetryHubDiscovery() {
  const registry = use(RegistryContext);
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  return () => {
    for (const environmentId of registry.get(hubDiscoveryAtom).failed) {
      registry.refresh(serverEnvironment.projectHubSummariesLive({ environmentId, input: {} }));
      void retry(environmentId);
    }
  };
}
