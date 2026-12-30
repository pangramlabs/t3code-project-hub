import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectHubRemoteThreadRef } from "@t3tools/contracts/projectHub";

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

export interface DirectThreadFilterHub {
  readonly projectRef: ScopedProjectRef;
  readonly coordinatorThreadId: ThreadId | null;
  readonly remoteThreads?: ReadonlyArray<ProjectHubRemoteThreadRef> | undefined;
}

export function directThreadFilter(hubs: readonly DirectThreadFilterHub[]) {
  const projects = new Set<string>();
  const coordinators = new Set<string>();
  const remoteThreads = new Set<string>();
  for (const { projectRef, coordinatorThreadId, remoteThreads: ownedRemoteThreads } of hubs) {
    projects.add(`${projectRef.environmentId}:${projectRef.projectId}`);
    if (coordinatorThreadId) coordinators.add(`${projectRef.environmentId}:${coordinatorThreadId}`);
    if (ownedRemoteThreads) {
      for (const ref of ownedRemoteThreads) {
        remoteThreads.add(`${ref.remoteEnvironmentId}:${ref.remoteThreadId}`);
      }
    }
  }
  return (thread: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    id: ThreadId;
    delegatedFrom?:
      | {
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
        }
      | null
      | undefined;
  }) => {
    const threadKey = `${thread.environmentId}:${thread.id}`;
    if (projects.has(`${thread.environmentId}:${thread.projectId}`)) return false;
    if (coordinators.has(threadKey)) return false;
    if (remoteThreads.has(threadKey)) return false;
    if (
      thread.delegatedFrom != null &&
      coordinators.has(`${thread.delegatedFrom.environmentId}:${thread.delegatedFrom.threadId}`)
    ) {
      return false;
    }
    return true;
  };
}
