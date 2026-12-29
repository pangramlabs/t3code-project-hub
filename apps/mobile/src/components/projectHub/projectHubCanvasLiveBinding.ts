import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { getProjectHubCanvasRoomUrl } from "@t3tools/client-runtime/project-hub-canvas-live";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

export type MobileCanvasRoomUrlResolver = (
  prepared: PreparedConnection,
  params: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
    readonly label?: string | undefined;
  },
) => Promise<string>;

let registeredResolver: MobileCanvasRoomUrlResolver | null = null;

export function registerMobileCanvasRoomUrlResolver(resolver: MobileCanvasRoomUrlResolver): void {
  registeredResolver = resolver;
}

export function resolveMobileCanvasRoomUrl(
  prepared: PreparedConnection,
  params: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
    readonly label?: string | undefined;
  },
): Promise<string> {
  if (registeredResolver !== null) {
    return registeredResolver(prepared, params);
  }
  return Effect.runPromise(
    getProjectHubCanvasRoomUrl(prepared, params).pipe(Effect.provide(FetchHttpClient.layer)),
  );
}
