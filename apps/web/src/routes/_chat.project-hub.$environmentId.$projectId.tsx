import { createFileRoute } from "@tanstack/react-router";

import { ProjectHubPage } from "../components/projectHub/ProjectHubPage";
import { parseProjectHubTab, type ProjectHubTab } from "../components/projectHub/projectHubUtils";

export interface ProjectHubRouteSearch {
  tab?: ProjectHubTab | undefined;
  artifact?: string | undefined;
}

function parseProjectHubArtifactParam(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const Route = createFileRoute("/_chat/project-hub/$environmentId/$projectId")({
  validateSearch: (raw: Record<string, unknown>): ProjectHubRouteSearch => {
    const artifact = parseProjectHubArtifactParam(raw.artifact);
    return {
      tab: parseProjectHubTab(raw.tab),
      ...(artifact !== undefined ? { artifact } : {}),
    };
  },
  component: ProjectHubPage,
});
