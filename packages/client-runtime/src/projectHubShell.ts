import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

export type ProjectHubShell =
  | { kind: "resolving" }
  | { kind: "none" }
  | { kind: "one"; ref: ScopedProjectRef }
  | { kind: "many"; refs: readonly ScopedProjectRef[] }
  | { kind: "unavailable" };

export type HubDiscovery = "pending" | "ready" | "hub-failed" | "failed" | "intermittent";

export function resolveProjectHubShell(
  hosts: readonly HubDiscovery[],
  hubs: readonly ScopedProjectRef[],
): ProjectHubShell {
  if (hosts.includes("pending")) return { kind: "resolving" };
  const unique = new Map(
    hubs.map((ref) => [JSON.stringify([ref.environmentId, ref.projectId]), ref]),
  );
  const refs = [...unique.values()];
  if (refs.length > 1) return { kind: "many", refs };
  if (refs[0]) return { kind: "one", ref: refs[0] };
  if (hosts.includes("hub-failed") || (hosts.length > 0 && !hosts.includes("ready"))) {
    return { kind: "unavailable" };
  }
  return { kind: "none" };
}

export function directThreadFilter(
  hubs: readonly {
    projectRef: ScopedProjectRef;
    coordinatorThreadId: ThreadId | null;
  }[],
) {
  const projects = new Set<string>();
  const coordinators = new Set<string>();
  for (const { projectRef, coordinatorThreadId } of hubs) {
    projects.add(`${projectRef.environmentId}:${projectRef.projectId}`);
    if (coordinatorThreadId) coordinators.add(`${projectRef.environmentId}:${coordinatorThreadId}`);
  }
  return (thread: { environmentId: EnvironmentId; projectId: ProjectId; id: ThreadId }) =>
    !projects.has(`${thread.environmentId}:${thread.projectId}`) &&
    !coordinators.has(`${thread.environmentId}:${thread.id}`);
}
