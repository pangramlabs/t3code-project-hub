import {
  createProjectHubAlertTracker,
  type ProjectHubAlertEntry,
  type ProjectHubAlertLevel,
} from "@t3tools/client-runtime/project-hub-alerts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary, ProjectOutboxUrgentAlert } from "@t3tools/contracts/projectHub";

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

export interface ProjectHubUrgentDelivery {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly alert: ProjectOutboxUrgentAlert;
  readonly level: ProjectHubAlertLevel;
  readonly overflow: boolean;
}

export interface ProjectHubUrgentObservation {
  readonly delivered: ReadonlyArray<ProjectHubUrgentDelivery>;
  readonly retired: ReadonlyArray<ProjectHubUrgentDelivery>;
}

/** Windows drops toast notifications with tags longer than ~64 chars. */
export function projectHubOutboxNotificationTag(
  environmentId: EnvironmentId,
  messageId: string,
): string {
  const key = `project-hub:${environmentId}:${messageId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return `hub-${hash.toString(16).padStart(16, "0")}`;
}

export function createProjectHubUrgentNotificationGate() {
  const tracker = createProjectHubAlertTracker();
  const toDelivery = ({
    environmentId,
    projectId,
    alert,
    level,
    overflow,
  }: ProjectHubAlertEntry): ProjectHubUrgentDelivery => ({
    environmentId,
    projectId,
    alert,
    level,
    overflow,
  });

  return {
    observe(
      environmentId: EnvironmentId,
      summaries: ReadonlyArray<ProjectHubSummary>,
    ): ProjectHubUrgentObservation {
      const { fresh, retired } = tracker.observe(environmentId, summaries);
      return {
        delivered: fresh.map(toDelivery),
        retired: retired.map(toDelivery),
      };
    },
    disconnect(environmentId: EnvironmentId): void {
      tracker.disconnect(environmentId);
    },
    clear(): void {
      tracker.clear();
    },
  };
}
