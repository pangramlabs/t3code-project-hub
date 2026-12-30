import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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

function scopedThreadTupleKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

/**
 * Collects verified `(environmentId, threadId)` tuples from the active environment's local project
 * thread records plus verified `snapshot.remoteThreads` entries for the same Hub project.
 * Never trusts thread IDs referenced only in Board posts, tasks, artifacts, or stale Hub config.
 */
function collectAllowedProjectThreadTuples(
  snapshot: ProjectHubSnapshot,
  projectThreads: ReadonlyArray<ThreadId | StudioProjectThreadRecord>,
  expected?: {
    readonly environmentId?: EnvironmentId;
    readonly projectId?: ProjectId;
  },
): {
  readonly localIds: ReadonlySet<ThreadId>;
  readonly remoteRefsByTupleKey: ReadonlyMap<string, ScopedThreadRef>;
  readonly remoteRefsByThreadId: ReadonlyMap<ThreadId, ReadonlyArray<ScopedThreadRef>>;
} {
  const localIds = new Set<ThreadId>();
  const remoteRefsByTupleKey = new Map<string, ScopedThreadRef>();
  const remoteRefsByThreadId = new Map<ThreadId, ScopedThreadRef[]>();
  const targetProjectId = expected?.projectId ?? snapshot.projectId;
  for (const entry of projectThreads) {
    if (typeof entry === "string") {
      localIds.add(entry);
      continue;
    }
    if (entry.deletedAt !== undefined && entry.deletedAt !== null) continue;
    if (expected?.environmentId !== undefined && entry.environmentId !== expected.environmentId) {
      continue;
    }
    if (entry.projectId !== undefined && entry.projectId !== targetProjectId) {
      continue;
    }
    localIds.add(entry.id);
  }
  if (snapshot.supportsRemoteThreads === true && snapshot.remoteThreads !== undefined) {
    for (const remote of snapshot.remoteThreads) {
      if (remote.projectId !== targetProjectId) continue;
      if (
        expected?.environmentId !== undefined &&
        remote.remoteEnvironmentId === expected.environmentId
      ) {
        continue;
      }
      const ref = scopeThreadRef(remote.remoteEnvironmentId, remote.remoteThreadId);
      const tupleKey = scopedThreadTupleKey(ref.environmentId, ref.threadId);
      if (remoteRefsByTupleKey.has(tupleKey)) continue;
      remoteRefsByTupleKey.set(tupleKey, ref);
      const existing = remoteRefsByThreadId.get(ref.threadId) ?? [];
      existing.push(ref);
      remoteRefsByThreadId.set(ref.threadId, existing);
    }
  }
  return { localIds, remoteRefsByTupleKey, remoteRefsByThreadId };
}

/**
 * Authorizes a thread open request against strict `(environmentId, threadId)` tuples.
 * Fails closed on mismatched environments or ambiguous omitted-environment remote IDs.
 */
export function resolveAllowedProjectThreadRef(
  snapshot: ProjectHubSnapshot,
  projectThreads: ReadonlyArray<ThreadId | StudioProjectThreadRecord>,
  target: {
    readonly threadId: ThreadId;
    readonly environmentId?: EnvironmentId | undefined;
  },
  expected: {
    readonly environmentId: EnvironmentId;
    readonly projectId?: ProjectId;
  },
): ScopedThreadRef | null {
  const { localIds, remoteRefsByTupleKey, remoteRefsByThreadId } =
    collectAllowedProjectThreadTuples(snapshot, projectThreads, expected);
  if (target.environmentId !== undefined) {
    if (target.environmentId === expected.environmentId) {
      return localIds.has(target.threadId)
        ? scopeThreadRef(expected.environmentId, target.threadId)
        : null;
    }
    return (
      remoteRefsByTupleKey.get(scopedThreadTupleKey(target.environmentId, target.threadId)) ?? null
    );
  }
  if (localIds.has(target.threadId)) {
    return scopeThreadRef(expected.environmentId, target.threadId);
  }
  const remoteMatches = remoteRefsByThreadId.get(target.threadId);
  if (remoteMatches && remoteMatches.length === 1) {
    return remoteMatches[0]!;
  }
  return null;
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
