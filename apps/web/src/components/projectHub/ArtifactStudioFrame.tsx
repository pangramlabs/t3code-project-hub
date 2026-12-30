import { m as resolveHubMessage } from "../../i18n/messages";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ProjectArtifactContent,
  ProjectArtifactMeta,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import {
  ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE,
  ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
  ARTIFACT_FRAME_PATH,
  ARTIFACT_FRAME_READY_MESSAGE_TYPE,
} from "@t3tools/shared/artifactFrame";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, DatabaseIcon, LayoutDashboardIcon, RefreshCwIcon } from "lucide-react";
import {
  type ContextType,
  type SyntheticEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useHtmlRenderTheme } from "../../hooks/useHtmlRenderTheme";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { useThreadShellsForProjectRefs } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_ERRORS,
  ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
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
  createStudioRefreshGate,
  isTrustedStudioMessageEvent,
  parseArtifactStudioHandshake,
  parseArtifactStudioIntent,
  resolveAllowedProjectThreadRef,
  parseArtifactStudioSever,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  sharedArtifactStudioJsonCache,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioCreateTaskPayload,
  type ArtifactStudioDataMessage,
  type ArtifactStudioDataPayload,
  type ArtifactStudioIntentResultMessage,
  type ArtifactStudioTheme,
  type ArtifactStudioThemeMessage,
} from "./artifactStudioBridge";
import { artifactLiveDataEnabledAtom } from "./artifactStudioLiveData";
import commentBootstrap from "./artifactElementPicker.js?raw";
import { useElementComments, type ElementComments } from "./artifactElementComments";

interface PendingCreateTaskIntent {
  readonly requestId?: string | undefined;
  readonly payload: ArtifactStudioCreateTaskPayload;
}

interface FrameMount {
  readonly frame: HTMLIFrameElement;
  loads: number;
  ready: boolean;
  mounted: boolean;
}

function frameMountFor(ref: { current: FrameMount | null }, frame: HTMLIFrameElement): FrameMount {
  if (ref.current?.frame !== frame) ref.current = { frame, loads: 0, ready: false, mounted: false };
  return ref.current;
}

interface ActiveStudioBridge {
  readonly bridgeToken: string;
  port: MessagePort | null;
  handshakeCompleted: boolean;
  severed: boolean;
}

interface PendingRefreshRequest {
  requested: boolean;
  /** `null` means invalidate all selected slugs; an empty/non-empty set targets specific slugs; `undefined` means re-check uncached only. */
  slugs: Set<string> | null | undefined;
}

function severStudioBridge(bridge: ActiveStudioBridge): void {
  bridge.severed = true;
  if (bridge.port !== null) {
    bridge.port.onmessage = null;
    bridge.port.close();
    bridge.port = null;
  }
}

function parseMaxBytesExceededCause(cause: unknown): { readonly byteSize: number | null } | null {
  const squashed = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  if (typeof squashed !== "object" || squashed === null) return null;
  const record = squashed as {
    readonly _tag?: unknown;
    readonly code?: unknown;
    readonly field?: unknown;
    readonly message?: unknown;
  };
  const message = typeof record.message === "string" ? record.message : "";
  const isMaxBytesError =
    (record._tag === "ProjectHubValidationError" && record.field === "maxBytes") ||
    (record._tag === "ProjectHubRequestError" &&
      record.code === "invalid_request" &&
      /maxBytes/i.test(message));
  if (!isMaxBytesError) return null;
  const bytesMatch = /\((\d+)\s+bytes\)\s+exceeds\s+maxBytes\s+limit/i.exec(message);
  const parsed = bytesMatch?.[1] ? Number(bytesMatch[1]) : null;
  return {
    byteSize: parsed !== null && Number.isFinite(parsed) ? parsed : null,
  };
}

async function fetchUncachedStudioJsonArtifacts(input: {
  readonly registry: ContextType<typeof RegistryContext>;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly selection: ReadonlyArray<ProjectArtifactMeta>;
  readonly signal: AbortSignal;
}): Promise<ReadonlyMap<string, ArtifactStudioCachedJsonEntry> | null> {
  const { registry, environmentId, projectId, selection, signal } = input;
  const batchExclusions = new Map<string, ArtifactStudioCachedJsonEntry>();
  let cumulativeBytes = 0;

  for (const artifact of selection) {
    if (signal.aborted) return null;
    const key = artifactStudioJsonCacheKey(
      environmentId,
      projectId,
      artifact.id,
      artifact.currentVersion,
    );
    const cached = sharedArtifactStudioJsonCache.get(key);
    if (cached !== undefined) {
      if (
        !cached.truncated &&
        cached.parseError === null &&
        cumulativeBytes + cached.byteSize <= MAX_STUDIO_TOTAL_JSON_BYTES
      ) {
        cumulativeBytes += cached.byteSize;
      }
      continue;
    }

    const remainingBudget = MAX_STUDIO_TOTAL_JSON_BYTES - cumulativeBytes;
    if (remainingBudget <= 0) {
      // Keep cumulative batch-budget exclusions scoped to this dashboard selection only.
      batchExclusions.set(
        key,
        createCumulativeBudgetExcludedStudioJsonEntry(0, MAX_STUDIO_TOTAL_JSON_BYTES),
      );
      continue;
    }

    const requestMaxBytes = Math.min(MAX_STUDIO_JSON_ARTIFACT_BYTES, remainingBudget);
    const result = await runAtomCommand(
      registry,
      serverEnvironment.projectHubArtifactRead,
      {
        environmentId,
        input: {
          projectId,
          artifactIdOrSlug: artifact.id,
          version: artifact.currentVersion,
          maxBytes: requestMaxBytes,
        },
      },
      { reportFailure: false, signal },
    );
    if (signal.aborted || isAtomCommandInterrupted(result)) return null;

    if (result._tag === "Success") {
      const parsed = parseBoundedStudioJsonContent(
        result.value.content,
        MAX_STUDIO_JSON_ARTIFACT_BYTES,
      );
      sharedArtifactStudioJsonCache.set(key, parsed);
      if (
        !parsed.truncated &&
        parsed.parseError === null &&
        cumulativeBytes + parsed.byteSize <= MAX_STUDIO_TOTAL_JSON_BYTES
      ) {
        cumulativeBytes += parsed.byteSize;
      }
    } else {
      const maxBytesError = parseMaxBytesExceededCause(result.cause);
      if (maxBytesError !== null) {
        const exceedsSingleArtifactLimit =
          (maxBytesError.byteSize !== null &&
            maxBytesError.byteSize > MAX_STUDIO_JSON_ARTIFACT_BYTES) ||
          (maxBytesError.byteSize === null && requestMaxBytes === MAX_STUDIO_JSON_ARTIFACT_BYTES);
        if (exceedsSingleArtifactLimit) {
          sharedArtifactStudioJsonCache.set(
            key,
            createOverBudgetStudioJsonEntry(
              maxBytesError.byteSize ?? MAX_STUDIO_JSON_ARTIFACT_BYTES + 1,
              MAX_STUDIO_JSON_ARTIFACT_BYTES,
            ),
          );
        } else {
          batchExclusions.set(
            key,
            createCumulativeBudgetExcludedStudioJsonEntry(
              maxBytesError.byteSize ?? 0,
              MAX_STUDIO_TOTAL_JSON_BYTES,
            ),
          );
        }
      } else {
        sharedArtifactStudioJsonCache.set(key, {
          byteSize: 0,
          data: null,
          parseError: formatEnvironmentQueryError(result.cause, resolveHubMessage),
          truncated: false,
        });
      }
    }
  }

  return batchExclusions;
}

function readCachedEntriesForSelection(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  selected: ReadonlyArray<ProjectArtifactMeta>,
  options?: {
    readonly peekOnly?: boolean;
    readonly batchExclusions?: ReadonlyMap<string, ArtifactStudioCachedJsonEntry> | undefined;
  },
): ReadonlyMap<string, ArtifactStudioCachedJsonEntry> {
  const entries = new Map<string, ArtifactStudioCachedJsonEntry>();
  for (const artifact of selected) {
    const key = artifactStudioJsonCacheKey(
      environmentId,
      projectId,
      artifact.id,
      artifact.currentVersion,
    );
    const cached = options?.peekOnly
      ? sharedArtifactStudioJsonCache.peek(key)
      : sharedArtifactStudioJsonCache.get(key);
    if (cached !== undefined) {
      entries.set(key, cached);
    } else {
      const excluded = options?.batchExclusions?.get(key);
      if (excluded !== undefined) {
        entries.set(key, excluded);
      }
    }
  }
  return entries;
}

export function ArtifactStudioFrame({
  environmentId,
  projectId,
  snapshot,
  loaded,
  expanded = false,
  comments,
  onRequestCollapse,
  onOpenThread,
  onOpenThreadRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly loaded: ProjectArtifactContent;
  readonly expanded?: boolean | undefined;
  readonly comments?: ElementComments | undefined;
  readonly onRequestCollapse?: (() => void) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
  readonly onOpenThreadRef?: ((ref: ScopedThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const theme = useHtmlRenderTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameMountRef = useRef<FrameMount | null>(null);
  const bridgeRef = useRef<ActiveStudioBridge | null>(null);
  const refreshGateRef = useRef(createStudioRefreshGate());
  const inFlightBatchRef = useRef<{
    readonly scopeKey: string;
    readonly controller: AbortController;
  } | null>(null);
  const pendingRefreshRef = useRef<PendingRefreshRequest>({
    requested: false,
    slugs: undefined,
  });

  const liveDataEnabled = useAtomValue(artifactLiveDataEnabledAtom(environmentId));
  const projectThreads = useThreadShellsForProjectRefs([scopeProjectRef(environmentId, projectId)]);
  const canCreateTask = useAtomValue(
    serverEnvironment.projectHubBoardCreateTask.permissionAtom(environmentId),
  );
  const createTask = useAtomCommand(serverEnvironment.projectHubBoardCreateTask, {
    reportFailure: false,
  });

  const declaredSlugs = parseDeclaredStudioJsonSources(loaded.content);
  const { selected: selectedJsonArtifacts, missing: missingSlugs } = selectStudioJsonArtifacts(
    snapshot.artifacts,
    declaredSlugs,
  );
  const jsonSelectionSignature = selectedJsonArtifacts
    .map((artifact) =>
      artifactStudioJsonCacheKey(environmentId, projectId, artifact.id, artifact.currentVersion),
    )
    .join("|");
  const fetchScopeKey = `${environmentId}:${projectId}:${loaded.artifact.id}`;
  const activeSelectionScope = `${fetchScopeKey}::${jsonSelectionSignature}`;

  const [refreshNonce, setRefreshNonce] = useState(0);
  const [refreshingJson, setRefreshingJson] = useState(false);
  const [jsonEntriesState, setJsonEntriesState] = useState<{
    readonly scope: string;
    readonly entries: ReadonlyMap<string, ArtifactStudioCachedJsonEntry>;
  }>(() => ({
    scope: activeSelectionScope,
    entries: readCachedEntriesForSelection(environmentId, projectId, selectedJsonArtifacts, {
      peekOnly: true,
    }),
  }));

  const [pendingCreateTask, setPendingCreateTask] = useState<PendingCreateTaskIntent | null>(null);
  const pendingCreateTaskRef = useRef<PendingCreateTaskIntent | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);
  const creatingTaskRef = useRef(false);

  const getSelectedJsonArtifacts = useStableCallback(() => selectedJsonArtifacts);
  const getActiveSelectionScope = useStableCallback(() => activeSelectionScope);

  const invalidateSelectionInCache = useStableCallback(
    (targetSlugs: ReadonlySet<string> | null) => {
      for (const artifact of getSelectedJsonArtifacts()) {
        if (targetSlugs === null || targetSlugs.has(artifact.slug.toLowerCase())) {
          sharedArtifactStudioJsonCache.invalidateArtifact(environmentId, projectId, artifact.id);
        }
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts any in-flight JSON artifact fetch batch when the component unmounts or switches environment/project/artifact.
  useEffect(() => {
    const activeScopeKey = fetchScopeKey;
    return () => {
      if (
        inFlightBatchRef.current !== null &&
        inFlightBatchRef.current.scopeKey === activeScopeKey
      ) {
        inFlightBatchRef.current.controller.abort();
        inFlightBatchRef.current = null;
      }
      pendingRefreshRef.current = { requested: false, slugs: undefined };
    };
  }, [fetchScopeKey]);

  const startOrCoalesceJsonFetch = useStableCallback(
    (activeScopeKey: string, selectionSignature: string, nonce: number) => {
      if (inFlightBatchRef.current !== null) {
        if (inFlightBatchRef.current.scopeKey === activeScopeKey) {
          pendingRefreshRef.current.requested = true;
          return;
        }
        inFlightBatchRef.current.controller.abort();
        inFlightBatchRef.current = null;
      }

      const requestedKeys = new Set(
        selectionSignature.length > 0 ? selectionSignature.split("|") : [],
      );
      const selection = getSelectedJsonArtifacts()
        .filter((artifact) =>
          requestedKeys.has(
            artifactStudioJsonCacheKey(
              environmentId,
              projectId,
              artifact.id,
              artifact.currentVersion,
            ),
          ),
        )
        .slice(0, MAX_STUDIO_JSON_SOURCES);
      const uncached = selection.filter((artifact) => {
        const key = artifactStudioJsonCacheKey(
          environmentId,
          projectId,
          artifact.id,
          artifact.currentVersion,
        );
        return nonce < 0 || sharedArtifactStudioJsonCache.get(key) === undefined;
      });

      const batchSelectionScope = `${activeScopeKey}::${selectionSignature}`;
      if (uncached.length === 0) {
        setJsonEntriesState({
          scope: batchSelectionScope,
          entries: readCachedEntriesForSelection(environmentId, projectId, selection),
        });
        setRefreshingJson(false);
        return;
      }

      const controller = new AbortController();
      const batch = { scopeKey: activeScopeKey, controller };
      inFlightBatchRef.current = batch;
      let batchExclusions: ReadonlyMap<string, ArtifactStudioCachedJsonEntry> | undefined;

      const finishBatch = () => {
        if (inFlightBatchRef.current === batch) {
          inFlightBatchRef.current = null;
        }
        if (controller.signal.aborted) return;

        const latestSelection = getSelectedJsonArtifacts();
        const latestScope = getActiveSelectionScope();
        setJsonEntriesState({
          scope: latestScope,
          entries: readCachedEntriesForSelection(environmentId, projectId, latestSelection, {
            batchExclusions: latestScope === batchSelectionScope ? batchExclusions : undefined,
          }),
        });

        const queued = pendingRefreshRef.current;
        pendingRefreshRef.current = { requested: false, slugs: undefined };
        if (queued.requested) {
          if (queued.slugs !== undefined) {
            invalidateSelectionInCache(queued.slugs);
          }
          const hasUncached = latestSelection.some(
            (artifact) =>
              sharedArtifactStudioJsonCache.get(
                artifactStudioJsonCacheKey(
                  environmentId,
                  projectId,
                  artifact.id,
                  artifact.currentVersion,
                ),
              ) === undefined,
          );
          if (hasUncached) {
            setRefreshNonce((prev) => prev + 1);
          } else {
            setRefreshingJson(false);
          }
        } else {
          setRefreshingJson(false);
        }
      };

      void Promise.resolve()
        .then(async () => {
          if (controller.signal.aborted) return;
          setRefreshingJson(true);
          const exclusions = await fetchUncachedStudioJsonArtifacts({
            registry,
            environmentId,
            projectId,
            selection,
            signal: controller.signal,
          });
          if (exclusions !== null) {
            batchExclusions = exclusions;
          }
        })
        .then(finishBatch, finishBatch);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches uncached bound JSON artifacts via RPC with in-flight batch coalescing and AbortController cleanup.
  useEffect(() => {
    if (!liveDataEnabled) return;
    startOrCoalesceJsonFetch(fetchScopeKey, jsonSelectionSignature, refreshNonce);
  }, [
    liveDataEnabled,
    fetchScopeKey,
    jsonSelectionSignature,
    refreshNonce,
    startOrCoalesceJsonFetch,
  ]);

  const jsonEntries =
    jsonEntriesState.scope === activeSelectionScope
      ? jsonEntriesState.entries
      : readCachedEntriesForSelection(environmentId, projectId, selectedJsonArtifacts, {
          peekOnly: true,
        });

  const payload = buildArtifactStudioPayload({
    environmentId,
    snapshot,
    artifact: {
      id: loaded.artifact.id,
      slug: loaded.artifact.slug,
      title: loaded.artifact.title,
      version: loaded.version.version,
    },
    declaredSlugs,
    selectedJsonArtifacts,
    missingSlugs,
    jsonEntriesByKey: jsonEntries,
    nowIso: loaded.version.createdAt,
  });

  // Toggling live data remounts the frame so a frame that already received data cannot keep it.
  const docKey = `${environmentId}:${projectId}:${loaded.artifact.id}:v${loaded.version.version}:${loaded.version.sha256}:${liveDataEnabled ? "live" : "static"}`;
  const [compiledDoc, setCompiledDoc] = useState<{
    readonly key: string;
    readonly bridgeToken: string;
    readonly hostSrcDoc: string;
  }>(() => {
    const bridgeToken = createArtifactStudioBridgeToken();
    const innerSrcDoc = buildArtifactStudioSrcDoc({
      html: loaded.content,
      commentBootstrap,
      theme,
      bridgeToken,
    });
    return {
      key: docKey,
      bridgeToken,
      hostSrcDoc: buildArtifactStudioHostSrcDoc({
        innerSrcDoc,
        bridgeToken,
        title: loaded.artifact.title,
      }),
    };
  });

  if (compiledDoc.key !== docKey) {
    const bridgeToken = createArtifactStudioBridgeToken();
    const innerSrcDoc = buildArtifactStudioSrcDoc({
      html: loaded.content,
      commentBootstrap,
      theme,
      bridgeToken,
    });
    setPendingCreateTask(null);
    setCompiledDoc({
      key: docKey,
      bridgeToken,
      hostSrcDoc: buildArtifactStudioHostSrcDoc({
        innerSrcDoc,
        bridgeToken,
        title: loaded.artifact.title,
      }),
    });
  }

  useElementComments(iframeRef, compiledDoc.bridgeToken, comments);
  const getLatestPayload = useStableCallback(() => payload);
  const getLatestTheme = useStableCallback(() => theme);

  const postToBridge = useStableCallback(
    (
      bridge: ActiveStudioBridge | null,
      nextPayload: ArtifactStudioDataPayload,
      nextTheme: ArtifactStudioTheme,
    ) => {
      if (bridge === null || bridge.severed || bridge.port === null) return;
      const dataMessage: ArtifactStudioDataMessage = {
        type: ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
        bridgeToken: bridge.bridgeToken,
        revision: nextPayload.revision,
        data: nextPayload,
      };
      const themeMessage: ArtifactStudioThemeMessage = {
        type: ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
        bridgeToken: bridge.bridgeToken,
        theme: nextTheme,
      };
      bridge.port.postMessage(dataMessage, []);
      bridge.port.postMessage(themeMessage, []);
    },
  );

  const postIntentResult = useStableCallback((message: ArtifactStudioIntentResultMessage) => {
    const bridge = bridgeRef.current;
    if (bridge === null || bridge.severed || bridge.port === null) return;
    bridge.port.postMessage(
      {
        ...message,
        bridgeToken: bridge.bridgeToken,
      },
      [],
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes live Hub snapshot revisions, bound JSON datasets, and host theme variables over the bound MessagePort.
  useEffect(() => {
    postToBridge(bridgeRef.current, payload, theme);
  }, [payload, theme, postToBridge]);

  const invalidateAndRefreshSources = useStableCallback((targetSlugs?: ReadonlyArray<string>) => {
    const normalizedTargets =
      targetSlugs && targetSlugs.length > 0
        ? new Set(targetSlugs.map((slug) => slug.trim().toLowerCase()))
        : null;

    if (inFlightBatchRef.current !== null && inFlightBatchRef.current.scopeKey === fetchScopeKey) {
      pendingRefreshRef.current.requested = true;
      if (normalizedTargets === null || pendingRefreshRef.current.slugs === null) {
        pendingRefreshRef.current.slugs = null;
      } else {
        const merged = new Set(pendingRefreshRef.current.slugs ?? []);
        for (const slug of normalizedTargets) merged.add(slug);
        pendingRefreshRef.current.slugs = merged;
      }
      return;
    }

    invalidateSelectionInCache(normalizedTargets);
    setRefreshNonce((prev) => prev + 1);
  });

  const handleManualRefresh = () => {
    refreshGateRef.current.reset();
    invalidateAndRefreshSources();
  };

  const handleBridgePortMessage = useStableCallback(
    (event: MessageEvent, bridge: ActiveStudioBridge) => {
      if (bridge !== bridgeRef.current || bridge.severed) return;
      const intent = parseArtifactStudioIntent(event.data);
      if (intent === null || intent.bridgeToken !== bridge.bridgeToken) return;

      if (intent.action === "open_thread") {
        const resolvedRef = resolveAllowedProjectThreadRef(
          snapshot,
          projectThreads,
          {
            threadId: intent.payload.threadId,
            environmentId: intent.payload.environmentId,
          },
          {
            environmentId,
            projectId,
          },
        );
        if (resolvedRef === null) {
          toastManager.add({
            type: "error",
            title: gt`Cannot open thread outside this project`,
          });
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.threadOutsideProject,
          });
          return;
        }
        if (onOpenThreadRef) {
          onOpenThreadRef(resolvedRef);
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: true,
          });
        } else if (onOpenThread && resolvedRef.environmentId === environmentId) {
          onOpenThread(resolvedRef.threadId);
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: true,
          });
        } else {
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.navigationUnavailable,
          });
        }
        return;
      }

      if (intent.action === "create_task") {
        if (!canCreateTask) {
          toastManager.add({
            type: "error",
            title: gt`You do not have permission to create Board tasks`,
          });
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "create_task",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.permissionDenied,
          });
          return;
        }
        // Freeze the reviewed payload while a confirmation dialog is open so the iframe cannot swap it mid-approval.
        if (pendingCreateTaskRef.current !== null || creatingTaskRef.current) {
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "create_task",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.createTaskPending,
          });
          return;
        }
        const nextPending: PendingCreateTaskIntent = {
          requestId: intent.requestId,
          payload: intent.payload,
        };
        pendingCreateTaskRef.current = nextPending;
        setPendingCreateTask(nextPending);
        return;
      }

      const gateResult = refreshGateRef.current.tryAcquire();
      if (!gateResult.allowed) {
        postIntentResult({
          type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
          ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
          action: "trigger_refresh",
          ok: false,
          error: ARTIFACT_STUDIO_INTENT_ERRORS.refreshRateLimited,
        });
        return;
      }
      invalidateAndRefreshSources(intent.payload?.slugs);
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
        action: "trigger_refresh",
        ok: true,
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Binds a one-time MessageChannel handshake keyed by the per-render bridgeToken before the mounted wrapper executes.
  useLayoutEffect(() => {
    // Off: no handshake listener, so no port, data, theme updates or intents ever reach the frame.
    if (!liveDataEnabled) {
      bridgeRef.current = null;
      return;
    }
    const bridge: ActiveStudioBridge = {
      bridgeToken: compiledDoc.bridgeToken,
      port: null,
      handshakeCompleted: false,
      severed: false,
    };
    bridgeRef.current = bridge;

    const handleHostWindowMessage = (event: MessageEvent) => {
      if (bridgeRef.current !== bridge || bridge.severed) return;
      if (!isTrustedStudioMessageEvent(event, iframeRef.current)) return;
      const sever = parseArtifactStudioSever(event.data);
      if (sever !== null && sever.bridgeToken === bridge.bridgeToken) {
        severStudioBridge(bridge);
        return;
      }
      if (bridge.handshakeCompleted) return;
      const handshake = parseArtifactStudioHandshake(event.data);
      if (handshake === null || handshake.bridgeToken !== bridge.bridgeToken) return;
      const transferredPort = event.ports[0];
      if (transferredPort === undefined) return;

      bridge.handshakeCompleted = true;
      bridge.port = transferredPort;
      transferredPort.onmessage = (portEvent) => handleBridgePortMessage(portEvent, bridge);
      if (typeof transferredPort.start === "function") {
        transferredPort.start();
      }
      postToBridge(bridge, getLatestPayload(), getLatestTheme());
    };

    window.addEventListener("message", handleHostWindowMessage);
    return () => {
      window.removeEventListener("message", handleHostWindowMessage);
      severStudioBridge(bridge);
      if (bridgeRef.current === bridge) {
        bridgeRef.current = null;
      }
      pendingCreateTaskRef.current = null;
    };
  }, [
    liveDataEnabled,
    compiledDoc.bridgeToken,
    getLatestPayload,
    getLatestTheme,
    handleBridgePortMessage,
    postToBridge,
  ]);

  // The artifact goes to a `*` target, so only to the shell that said ready from this frame and
  // has finished loading. A frame that never says ready stays empty.
  const mountIfReady = useStableCallback((mount: FrameMount) => {
    if (mount.mounted || !mount.ready || mount.loads !== 1) return;
    mount.mounted = true;
    mount.frame.contentWindow?.postMessage(
      { type: ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE, html: compiledDoc.hostSrcDoc },
      "*",
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The shell says ready while it parses, which can be before its load event, so the listener must exist before the iframe's document runs.
  useLayoutEffect(() => {
    const handleFrameReady = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (frame === null || !isTrustedStudioMessageEvent(event, frame)) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) return;
      if (!("type" in data) || data.type !== ARTIFACT_FRAME_READY_MESSAGE_TYPE) return;
      const mount = frameMountFor(frameMountRef, frame);
      mount.ready = true;
      mountIfReady(mount);
    };
    window.addEventListener("message", handleFrameReady);
    return () => window.removeEventListener("message", handleFrameReady);
  }, [mountIfReady]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Relays trusted Escape key events from the sandboxed artifact frame to exit expanded view.
  useEffect(() => {
    if (!onRequestCollapse) return;
    const handleFrameEscape = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (frame === null || !isTrustedStudioMessageEvent(event, frame)) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) return;
      const record = data as { readonly type?: unknown; readonly token?: unknown };
      if (
        record.type !== ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE ||
        record.token !== compiledDoc.bridgeToken
      ) {
        return;
      }
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
        ) !== null
      ) {
        return;
      }
      onRequestCollapse();
    };
    window.addEventListener("message", handleFrameEscape);
    return () => window.removeEventListener("message", handleFrameEscape);
  }, [compiledDoc.bridgeToken, onRequestCollapse]);

  // Load 1 is the frame shell, which then replaces itself with the wrapper (load 2). Any other
  // load means the frame navigated or reloaded, so the bridge is severed.
  const handleIframeLoad = (event: SyntheticEvent<HTMLIFrameElement>) => {
    const mount = frameMountFor(frameMountRef, event.currentTarget);
    mount.loads += 1;
    if (mount.loads === 1) {
      mountIfReady(mount);
      return;
    }
    const bridge = bridgeRef.current;
    if (bridge === null) return;
    if (mount.loads > 2 || !mount.mounted) {
      severStudioBridge(bridge);
      return;
    }
    postToBridge(bridge, payload, theme);
  };

  const handleDismissCreateTask = () => {
    if (creatingTaskRef.current) return;
    const activePending = pendingCreateTaskRef.current;
    if (activePending !== null) {
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(activePending.requestId !== undefined ? { requestId: activePending.requestId } : {}),
        action: "create_task",
        ok: false,
        error: ARTIFACT_STUDIO_INTENT_ERRORS.canceledByUser,
      });
    }
    pendingCreateTaskRef.current = null;
    setPendingCreateTask(null);
  };

  const handleConfirmCreateTask = async () => {
    const activePending = pendingCreateTaskRef.current;
    if (activePending === null || creatingTaskRef.current || !canCreateTask) return;
    const { payload: taskPayload, requestId } = activePending;
    creatingTaskRef.current = true;
    setCreatingTask(true);
    const result = await createTask({
      environmentId,
      input: {
        projectId,
        title: taskPayload.title,
        ...(taskPayload.description !== undefined ? { description: taskPayload.description } : {}),
        ...(taskPayload.labels !== undefined && taskPayload.labels.length > 0
          ? { labels: taskPayload.labels }
          : {}),
        ...(taskPayload.priority !== undefined ? { priority: taskPayload.priority } : {}),
        ...(taskPayload.channelName !== undefined ? { channelName: taskPayload.channelName } : {}),
      },
    });
    creatingTaskRef.current = false;
    setCreatingTask(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Created task #${{ seq: result.value.seq }}: ${{ title: result.value.title }}`,
      });
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(requestId !== undefined ? { requestId } : {}),
        action: "create_task",
        ok: true,
        task: {
          id: result.value.id,
          seq: result.value.seq,
          title: result.value.title,
        },
      });
      pendingCreateTaskRef.current = null;
      setPendingCreateTask(null);
    } else {
      const errorMessage = formatEnvironmentQueryError(result.cause, resolveMessage);
      toastManager.add({
        type: "error",
        title: gt`Failed to create task`,
        description: errorMessage,
      });
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(requestId !== undefined ? { requestId } : {}),
        action: "create_task",
        ok: false,
        error: errorMessage,
      });
    }
  };

  const jsonErrorCount = payload.sources.bound.filter(
    (entry) => entry.parseError !== null || entry.truncated,
  ).length;
  const showStudioBar =
    !expanded ||
    liveDataEnabled ||
    declaredSlugs.length > 0 ||
    missingSlugs.length > 0 ||
    jsonErrorCount > 0;

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", expanded ? "gap-0" : "gap-2")}>
      {showStudioBar ? (
        <div
          className={cn(
            "flex shrink-0 flex-wrap items-center justify-between gap-2 border-border bg-card/70 px-3 text-xs",
            expanded ? "border-b py-1" : "rounded-md border py-1.5",
          )}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="info" size="sm">
              <LayoutDashboardIcon className="size-3" />
              <T>Artifact Studio</T>
            </Badge>
            {liveDataEnabled ? (
              <>
                <Badge variant="outline" size="sm">
                  {`r${snapshot.revision}`}
                </Badge>
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <DatabaseIcon className="size-3" />
                  {selectedJsonArtifacts.length > 0 ? (
                    gt`${plural(
                      { count: selectedJsonArtifacts.length },
                      {
                        one: part`${{ count: selectedJsonArtifacts.length }} JSON source`,
                        other: part`${{ count: selectedJsonArtifacts.length }} JSON sources`,
                      },
                    )} · ${{ tasks: snapshot.tasks.length }} tasks`
                  ) : (
                    <T>
                      Live Board (<Var>{snapshot.tasks.length}</Var> tasks)
                    </T>
                  )}
                </span>
                {missingSlugs.length > 0 ? (
                  <Badge variant="warning" size="sm">
                    <AlertTriangleIcon className="size-3" />
                    {gt`Missing: ${{ slugs: missingSlugs.join(", ") }}`}
                  </Badge>
                ) : null}
                {jsonErrorCount > 0 ? (
                  <Badge variant="warning" size="sm">
                    <AlertTriangleIcon className="size-3" />
                    {gt`${plural(
                      { count: jsonErrorCount },
                      {
                        one: part`${{ count: jsonErrorCount }} dataset warning`,
                        other: part`${{ count: jsonErrorCount }} dataset warnings`,
                      },
                    )}`}
                  </Badge>
                ) : null}
              </>
            ) : declaredSlugs.length > 0 ? (
              <Tooltip>
                <TooltipTrigger
                  render={<span className="inline-flex items-center gap-1 text-muted-foreground" />}
                >
                  <DatabaseIcon className="size-3" />
                  <T>Live data is off</T>
                </TooltipTrigger>
                <TooltipPopup>{gt`Turn on Live data in artifacts in Settings > Labs.`}</TooltipPopup>
              </Tooltip>
            ) : null}
          </div>

          {liveDataEnabled ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={refreshingJson}
              onClick={handleManualRefresh}
              aria-label={gt`Refresh dashboard data`}
            >
              <RefreshCwIcon />
              {refreshingJson ? <T>Refreshing...</T> : <T>Refresh Data</T>}
            </Button>
          ) : null}
        </div>
      ) : null}

      <iframe
        key={compiledDoc.bridgeToken}
        ref={iframeRef}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={ARTIFACT_FRAME_PATH}
        title={loaded.artifact.title}
        onLoad={handleIframeLoad}
        className={cn(
          "w-full bg-background",
          expanded
            ? "h-full min-h-0 flex-1 rounded-none border-0"
            : "min-h-[240px] flex-1 rounded-md border border-border",
        )}
      />

      <AlertDialog
        open={pendingCreateTask !== null}
        onOpenChange={(open) => {
          if (!open) handleDismissCreateTask();
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Create Board task from dashboard?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The interactive artifact <Var>{loaded.artifact.title}</Var> requested creating a new
                task on this Project Hub Board. Review the details below before confirming.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>

          {pendingCreateTask !== null ? (
            <div className="flex flex-col gap-2 px-6 pb-4 text-xs">
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <div className="font-medium text-foreground">{pendingCreateTask.payload.title}</div>
                {pendingCreateTask.payload.description ? (
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    {pendingCreateTask.payload.description}
                  </p>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {pendingCreateTask.payload.channelName ? (
                    <Badge variant="secondary" size="sm">
                      {`#${pendingCreateTask.payload.channelName}`}
                    </Badge>
                  ) : null}
                  {pendingCreateTask.payload.priority !== undefined ? (
                    <Badge variant="outline" size="sm">
                      {gt`Priority ${{ priority: pendingCreateTask.payload.priority }}`}
                    </Badge>
                  ) : null}
                  {pendingCreateTask.payload.labels?.map((label) => (
                    <Badge key={label} variant="outline" size="sm">
                      {label}
                    </Badge>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={creatingTask} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <AlertDialogAction
              disabled={creatingTask || !canCreateTask}
              onClick={() => void handleConfirmCreateTask()}
            >
              {creatingTask ? <T>Creating...</T> : <T>Create Task</T>}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
