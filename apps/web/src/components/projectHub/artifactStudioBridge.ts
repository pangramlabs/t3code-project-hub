import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSnapshot } from "@t3tools/contracts/projectHub";
import {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_CSP_VIOLATION_MESSAGE_TYPE,
  ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
  ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
  ARTIFACT_STUDIO_HOST_CSP,
  ARTIFACT_STUDIO_INTENT_ERRORS,
  ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE,
  ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
  ArtifactStudioCreateTaskPayload,
  ArtifactStudioHandshakeMessage,
  ArtifactStudioIntentMessage,
  ArtifactStudioJsonCache,
  ArtifactStudioOpenThreadPayload,
  ArtifactStudioSeverMessage,
  ArtifactStudioTriggerRefreshPayload,
  MAX_STUDIO_BOARD_BYTES,
  MAX_STUDIO_JSON_ARTIFACT_BYTES,
  MAX_STUDIO_JSON_SOURCES,
  MAX_STUDIO_TOTAL_JSON_BYTES,
  STUDIO_REFRESH_COOLDOWN_MS,
  artifactStudioJsonCacheKey,
  buildArtifactStudioHostSrcDoc,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  createArtifactStudioBridgeToken,
  createCumulativeBudgetExcludedStudioJsonEntry,
  createOverBudgetStudioJsonEntry,
  escapeJsonForInlineScript,
  parseArtifactStudioHandshake,
  parseArtifactStudioIntent,
  parseArtifactStudioSever,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  type ArtifactStudioBoardSummary,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioDataMessage,
  type ArtifactStudioDataPayload,
  type ArtifactStudioIntentResultMessage,
  type ArtifactStudioJsonDatasetEntry,
  type ArtifactStudioTaskSummary,
  type ArtifactStudioTheme,
  type ArtifactStudioThemeMessage,
} from "@t3tools/shared/artifactStudio";

export {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_CSP_VIOLATION_MESSAGE_TYPE,
  ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
  ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
  ARTIFACT_STUDIO_HOST_CSP,
  ARTIFACT_STUDIO_INTENT_ERRORS,
  ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE,
  ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
  ArtifactStudioCreateTaskPayload,
  ArtifactStudioHandshakeMessage,
  ArtifactStudioIntentMessage,
  ArtifactStudioJsonCache,
  ArtifactStudioOpenThreadPayload,
  ArtifactStudioSeverMessage,
  ArtifactStudioTriggerRefreshPayload,
  MAX_STUDIO_BOARD_BYTES,
  MAX_STUDIO_JSON_ARTIFACT_BYTES,
  MAX_STUDIO_JSON_SOURCES,
  MAX_STUDIO_TOTAL_JSON_BYTES,
  artifactStudioJsonCacheKey,
  buildArtifactStudioHostSrcDoc,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  createArtifactStudioBridgeToken,
  createCumulativeBudgetExcludedStudioJsonEntry,
  createOverBudgetStudioJsonEntry,
  escapeJsonForInlineScript,
  parseArtifactStudioHandshake,
  parseArtifactStudioIntent,
  parseArtifactStudioSever,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  type ArtifactStudioBoardSummary,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioDataMessage,
  type ArtifactStudioDataPayload,
  type ArtifactStudioIntentResultMessage,
  type ArtifactStudioJsonDatasetEntry,
  type ArtifactStudioTaskSummary,
  type ArtifactStudioTheme,
  type ArtifactStudioThemeMessage,
};

export const sharedArtifactStudioJsonCache = new ArtifactStudioJsonCache();

export function resetArtifactStudioJsonCacheForTests(): void {
  sharedArtifactStudioJsonCache.clear();
}

/**
 * Verifies a `postMessage` event came directly from our sandboxed `allow-scripts` iframe
 * (without `allow-same-origin`, the iframe's origin is always the opaque `"null"` string).
 */
export function isTrustedStudioMessageEvent(
  event: Pick<MessageEvent, "origin" | "source">,
  iframe: HTMLIFrameElement | null,
): boolean {
  if (iframe === null || iframe.contentWindow === null) return false;
  if (event.source !== iframe.contentWindow) return false;
  return event.origin === "null";
}

export interface StudioProjectThreadRecord {
  readonly id: ThreadId;
  readonly environmentId?: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly deletedAt?: string | null;
}

/**
 * Collects thread IDs strictly from the active environment's actual project thread records.
 * Never trusts thread IDs referenced only in Board posts, tasks, artifacts, or stale Hub config.
 */
export function collectAllowedProjectThreadIds(
  snapshot: ProjectHubSnapshot,
  projectThreads: ReadonlyArray<ThreadId | StudioProjectThreadRecord>,
  expected?: {
    readonly environmentId?: EnvironmentId;
    readonly projectId?: ProjectId;
  },
): ReadonlySet<ThreadId> {
  const allowed = new Set<ThreadId>();
  const targetProjectId = expected?.projectId ?? snapshot.projectId;
  for (const entry of projectThreads) {
    if (typeof entry === "string") {
      allowed.add(entry);
      continue;
    }
    if (entry.deletedAt !== undefined && entry.deletedAt !== null) continue;
    if (expected?.environmentId !== undefined && entry.environmentId !== expected.environmentId) {
      continue;
    }
    if (entry.projectId !== undefined && entry.projectId !== targetProjectId) {
      continue;
    }
    allowed.add(entry.id);
  }
  return allowed;
}

export interface StudioRefreshGate {
  readonly tryAcquire: (nowMs?: number) => {
    readonly allowed: boolean;
    readonly retryAfterMs: number;
  };
  readonly reset: () => void;
}

export function createStudioRefreshGate(
  cooldownMs: number = STUDIO_REFRESH_COOLDOWN_MS,
): StudioRefreshGate {
  let lastAcceptedAt: number | null = null;
  return {
    tryAcquire(nowMs: number = Date.now()) {
      if (lastAcceptedAt !== null) {
        const elapsed = nowMs - lastAcceptedAt;
        if (elapsed < cooldownMs) {
          return { allowed: false, retryAfterMs: Math.max(0, cooldownMs - elapsed) };
        }
      }
      lastAcceptedAt = nowMs;
      return { allowed: true, retryAfterMs: 0 };
    },
    reset() {
      lastAcceptedAt = null;
    },
  };
}
