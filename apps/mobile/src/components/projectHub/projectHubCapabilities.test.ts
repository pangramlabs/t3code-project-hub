import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  filterProjectHubSupportedEnvironmentIds,
  isProjectHubSupportedByConfig,
  projectHubSummaryKey,
  resolveProjectHubTargetForProjects,
} from "./projectHubCapabilities";

function makeServerConfig(projectHub?: boolean): ServerConfig {
  return {
    environment: {
      capabilities: projectHub !== undefined ? { projectHub } : {},
    },
  } as unknown as ServerConfig;
}

function makeProject(environmentId: EnvironmentId, id: ProjectId): EnvironmentProject {
  return {
    environmentId,
    id,
    title: `Project ${id}`,
    workspaceRoot: `/repo/${id}`,
  } as unknown as EnvironmentProject;
}

describe("Project Hub capability gating", () => {
  const envNightly = EnvironmentId.make("env-nightly");
  const envHubA = EnvironmentId.make("env-hub-a");
  const envHubB = EnvironmentId.make("env-hub-b");

  it("gates strictly on environment.capabilities.projectHub === true", () => {
    expect(isProjectHubSupportedByConfig(null)).toBe(false);
    expect(isProjectHubSupportedByConfig(undefined)).toBe(false);
    expect(isProjectHubSupportedByConfig(makeServerConfig())).toBe(false);
    expect(isProjectHubSupportedByConfig(makeServerConfig(false))).toBe(false);
    expect(isProjectHubSupportedByConfig(makeServerConfig(true))).toBe(true);
  });

  it("filters only environments advertising Project Hub support", () => {
    const configs = new Map<EnvironmentId, ServerConfig>([
      [envNightly, makeServerConfig(false)],
      [envHubB, makeServerConfig(true)],
      [envHubA, makeServerConfig(true)],
    ]);
    expect(filterProjectHubSupportedEnvironmentIds(configs)).toEqual([envHubA, envHubB]);

    const nightlyOnly = new Map<EnvironmentId, ServerConfig>([[envNightly, makeServerConfig()]]);
    expect(filterProjectHubSupportedEnvironmentIds(nightlyOnly)).toEqual([]);
  });

  it("picks a Project Hub-capable member in mixed-version project groups", () => {
    const configs = new Map<EnvironmentId, ServerConfig>([
      [envNightly, makeServerConfig(false)],
      [envHubA, makeServerConfig(true)],
    ]);
    const nightlyProj = makeProject(envNightly, ProjectId.make("proj-1"));
    const hubProj = makeProject(envHubA, ProjectId.make("proj-2"));

    expect(resolveProjectHubTargetForProjects([nightlyProj, hubProj], configs)).toBe(hubProj);
    expect(resolveProjectHubTargetForProjects([nightlyProj], configs)).toBeNull();
  });

  it("produces stable scoped summary keys", () => {
    expect(projectHubSummaryKey(envHubA, "proj-42")).toBe("env-hub-a:proj-42");
  });
});
