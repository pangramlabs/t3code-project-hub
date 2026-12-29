import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

export interface ProjectHubCapabilityConfigLike {
  readonly environment?: {
    readonly capabilities?: {
      readonly projectHub?: boolean;
      readonly projectHubCanvas?: boolean;
      readonly projectHubCanvasLive?: boolean;
    };
  };
}

export function isProjectHubSupportedByConfig(
  config: ProjectHubCapabilityConfigLike | null | undefined,
): boolean {
  return config?.environment?.capabilities?.projectHub === true;
}

export function isProjectHubCanvasSupportedByConfig(
  config: ProjectHubCapabilityConfigLike | null | undefined,
): boolean {
  return config?.environment?.capabilities?.projectHubCanvas === true;
}

export function isProjectHubCanvasLiveSupportedByConfig(
  config: ProjectHubCapabilityConfigLike | null | undefined,
): boolean {
  return (
    config?.environment?.capabilities?.projectHubCanvas === true &&
    config?.environment?.capabilities?.projectHubCanvasLive === true
  );
}

export function filterProjectHubSupportedEnvironmentIds(
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
): ReadonlyArray<EnvironmentId> {
  const supported: EnvironmentId[] = [];
  for (const [environmentId, config] of configs) {
    if (isProjectHubSupportedByConfig(config)) {
      supported.push(environmentId);
    }
  }
  return supported.sort();
}

export function resolveProjectHubTargetForProjects(
  projects: ReadonlyArray<EnvironmentProject>,
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
): EnvironmentProject | null {
  const supported = projects.filter((project) =>
    isProjectHubSupportedByConfig(configs.get(project.environmentId)),
  );
  if (supported.length === 0) return null;
  return supported[0] ?? null;
}

export function projectHubSummaryKey(environmentId: EnvironmentId, projectId: string): string {
  return `${environmentId}:${projectId}`;
}
