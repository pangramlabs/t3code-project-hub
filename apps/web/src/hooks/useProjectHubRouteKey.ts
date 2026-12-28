import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useLocation, useParams } from "@tanstack/react-router";

const decodeRouteSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

function parseProjectHubRoutePathname(pathname: string): ScopedProjectRef | null {
  const match = /^\/project-hub\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1] || !match[2]) return null;
  const environmentId = decodeRouteSegment(match[1]);
  const projectId = decodeRouteSegment(match[2]);
  return environmentId && projectId
    ? scopeProjectRef(EnvironmentId.make(environmentId), ProjectId.make(projectId))
    : null;
}

/** Active Project Hub route target (`/project-hub/$environmentId/$projectId`), if currently viewing one. */
export function useProjectHubRouteRef(): ScopedProjectRef | null {
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const projectId = useParams({ strict: false, select: (params) => params.projectId });
  const pathname = useLocation({ select: (location) => location.pathname });
  if (environmentId && projectId) {
    return scopeProjectRef(EnvironmentId.make(environmentId), ProjectId.make(projectId));
  }
  return parseProjectHubRoutePathname(pathname);
}

/** `environmentId:projectId` while a Project Hub page is open; only that route has a projectId. */
export function useProjectHubRouteKey(): string | null {
  const ref = useProjectHubRouteRef();
  return ref ? `${ref.environmentId}:${ref.projectId}` : null;
}
