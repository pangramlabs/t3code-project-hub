import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  buildRelayCanvasRoomSubprotocols,
  canEditLiveCanvasState,
  createCanvasLiveRoomController,
  extractShareTokenFromUrl,
  fetchRelayCanvasRoomTicket,
  getProjectHubCanvasRoomUrl,
  type CanvasLiveAuthority,
  type CanvasLiveConnectionDescriptor,
  type CanvasLiveRoomController,
  type CanvasLiveSyncMachineState,
  type CanvasRoomWebSocketLike,
} from "@t3tools/client-runtime/project-hub-canvas-live";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ResolvedArtifactCommentAnchor } from "@t3tools/contracts/artifactCommentAnchors";
import {
  shareHasEditorAccess,
  type ArtifactShareSummary,
  type ShareCommentModerationAction,
} from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactVersion,
} from "@t3tools/contracts/projectHub";
import {
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
  type B3CanvasDocumentV1,
  type B3CanvasElement,
  type B3CanvasProposalAction,
  type B3CanvasProposalDecision,
  type B3CanvasProposalMeta,
  type B3CanvasStickyElement,
  type CanvasLayoutAlgorithm,
} from "@t3tools/contracts/projectHubCanvas";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import * as Effect from "effect/Effect";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CopyIcon,
  GitBranchIcon,
  GitCompareIcon,
  GlobeIcon,
  LayoutGridIcon,
  PanelRightIcon,
  PencilIcon,
  Redo2Icon,
  RefreshCwIcon,
  SaveIcon,
  SendIcon,
  StickyNoteIcon,
  Undo2Icon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { lazy, type RefObject, Suspense, useContext, useEffect, useRef, useState } from "react";

import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useTheme } from "../../hooks/useTheme";
import { randomUUID } from "../../lib/utils";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ResizablePane } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import type { ArtifactDraftSelector } from "./artifactElementComments";
import { ArtifactCanvasDiffBar } from "./ArtifactCanvasDiffBar";
import { ArtifactCanvasInspector } from "./ArtifactCanvasInspector";
import {
  areB3CanvasDocumentsEqual,
  createQuickStickyInDocument,
  parseCanvasAnchorSelector,
  prepareRestoredCanvasDocument,
} from "./canvasExcalidrawAdapter";
import { CanvasPresenceToolbarStrip } from "./CanvasPresenceOverlay";
import type { ExcalidrawCanvasSurfaceProps } from "./ExcalidrawCanvasSurface";

const LazyExcalidrawCanvasSurface = lazy(() => import("./ExcalidrawCanvasSurface"));

const CANVAS_IDLE_AUTOSAVE_MS = 120_000;

const EXTERNAL_PROPOSAL_ACTION_LABELS: Readonly<Record<B3CanvasProposalAction, string | Msg>> = {
  add: msg({ context: "canvas proposal action" })`Add`,
  modify: msg({ context: "canvas proposal action" })`Edit`,
  delete: msg({ context: "canvas proposal action" })`Delete`,
  rewire: msg({ context: "canvas proposal action" })`Rewire`,
};

export type CanvasEditorMode = "edit" | "propose" | "diff";

type CanvasViewTarget =
  | { readonly kind: "latest" }
  | { readonly kind: "historical"; readonly version: number };

interface ExternalSurfaceSyncState {
  readonly key: number;
  readonly source: "remote" | "explicit";
}

type CanvasSavePhase =
  | { readonly kind: "idle" }
  | { readonly kind: "saving"; readonly savingRevision: number }
  | {
      readonly kind: "conflict";
      readonly remoteVersion: number | null;
      readonly remoteDoc: B3CanvasDocumentV1 | null;
      readonly message: string;
    }
  | { readonly kind: "error"; readonly message: string };

interface CanvasDocState {
  readonly baseVersion: number;
  readonly baseDoc: B3CanvasDocumentV1;
  readonly draftDoc: B3CanvasDocumentV1;
  readonly editRevision: number;
  readonly dirty: boolean;
  readonly savePhase: CanvasSavePhase;
}

interface DraftProposalEntry {
  readonly elementId: string;
  readonly proposal: B3CanvasProposalMeta;
  readonly label: string;
}

function collectDraftFeedback(doc: B3CanvasDocumentV1): {
  readonly trustedStickies: ReadonlyArray<B3CanvasStickyElement>;
  readonly externalStickies: ReadonlyArray<B3CanvasStickyElement>;
  readonly trustedProposals: ReadonlyArray<DraftProposalEntry>;
  readonly externalProposals: ReadonlyArray<DraftProposalEntry>;
} {
  const trustedStickies: Array<B3CanvasStickyElement> = [];
  const externalStickies: Array<B3CanvasStickyElement> = [];
  const trustedProposals: Array<DraftProposalEntry> = [];
  const externalProposals: Array<DraftProposalEntry> = [];

  for (const id of doc.zOrder) {
    const el = doc.elements[id];
    if (!el) continue;
    if (el.type === "sticky" && el.status === "draft") {
      if (el.authorKind === "external") {
        externalStickies.push(el);
      } else {
        trustedStickies.push(el);
      }
      continue;
    }
    if ((el.type === "node" || el.type === "edge") && el.proposal?.state === "draft") {
      const label =
        el.type === "node" ? el.title || el.id : el.label || `${el.fromId} → ${el.toId}`;
      const entry: DraftProposalEntry = {
        elementId: el.id,
        proposal: el.proposal,
        label,
      };
      if (el.proposal.authorKind === "external") {
        externalProposals.push(entry);
      } else {
        trustedProposals.push(entry);
      }
    }
  }

  return {
    trustedStickies,
    externalStickies,
    trustedProposals,
    externalProposals,
  };
}

function isVersionConflictError(message: string): boolean {
  return /conflict|expected version|version mismatch|409/i.test(message);
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  ) {
    return true;
  }
  return target.closest(".excalidraw-wysiwyg, [contenteditable='true']") !== null;
}

export interface ArtifactCanvasEditorProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string | undefined;
  readonly loaded: ProjectArtifactContent;
  readonly isFollowingLatest?: boolean | undefined;
  readonly versions: ReadonlyArray<ProjectArtifactVersion>;
  readonly supportsCanvas: boolean;
  readonly supportsCanvasLive?: boolean | undefined;
  readonly activeShare?: ArtifactShareSummary | null | undefined;
  readonly commentThreads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly resolvedAnchors: ReadonlyMap<string, ResolvedArtifactCommentAnchor>;
  readonly loadingComments: boolean;
  readonly showResolvedComments: boolean;
  readonly onToggleShowResolvedComments: () => void;
  readonly activeCommentId: string | null;
  readonly onSelectCommentThread: (anchorId: string | null) => void;
  readonly pendingDraftAnchor: ArtifactDraftSelector | null;
  readonly submittingDraft: boolean;
  readonly onStartElementComment: (selector: ArtifactDraftSelector) => void;
  readonly onCancelDraft: () => void;
  readonly onSubmitDraft: (body: string) => Promise<boolean>;
  readonly onSubmitDocumentComment: (body: string) => Promise<boolean>;
  readonly submittingReplyAnchorId: string | null;
  readonly resolvingAnchorId: string | null;
  readonly canCreateComment: boolean;
  readonly canReplyComment: boolean;
  readonly canResolveComment: boolean;
  readonly onSubmitReply: (anchorId: string, body: string) => Promise<boolean>;
  readonly onToggleResolveComment: (anchorId: string, resolved: boolean) => Promise<void>;
  readonly moderatingCommentId?: string | null | undefined;
  readonly onModerateComment?:
    | ((cloudCommentId: string, action: ShareCommentModerationAction) => Promise<void>)
    | undefined;
  readonly canSyncShareComments?: boolean | undefined;
  readonly syncingShareComments?: boolean | undefined;
  readonly onSyncShareComments?: (() => Promise<void>) | undefined;
  readonly onArtifactUpdated: (nextLoaded: ProjectArtifactContent) => void;
  readonly onRequestReload: () => void;
  readonly flushRef?: RefObject<(() => void) | null> | undefined;
  readonly idleAutoSaveMs?: number | undefined;
  readonly SurfaceComponent?: React.ComponentType<ExcalidrawCanvasSurfaceProps> | undefined;
  readonly resolveLiveRoomConnection?: (() => Promise<CanvasLiveConnectionDescriptor>) | undefined;
  readonly createLiveWebSocket?:
    | ((url: string, protocols?: ReadonlyArray<string>) => CanvasRoomWebSocketLike)
    | undefined;
}

function StaticFallbackSvg({
  canvasDocument,
  theme,
}: {
  readonly canvasDocument: B3CanvasDocumentV1;
  readonly theme: "dark" | "light";
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgMarkup = renderCanvasToSvg(canvasDocument, { theme, maxWidthPx: 1400 });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Safely mounts read-only static SVG fallback on servers lacking capabilities.projectHubCanvas.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const parsed = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
    const svgEl = parsed.documentElement;
    if (svgEl && svgEl.nodeName.toLowerCase() === "svg") {
      container.replaceChildren(window.document.importNode(svgEl, true));
    }
  }, [svgMarkup]);

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      <div ref={containerRef} className="inline-block" />
    </div>
  );
}

// Key strictly by artifactId so version updates never remount the editor, drop unsaved edits, or reset Propose Mode / Inspector.
export function ArtifactCanvasEditor(props: ArtifactCanvasEditorProps) {
  return <ArtifactCanvasEditorInner key={props.loaded.artifact.id} {...props} />;
}

function ArtifactCanvasEditorInner({
  environmentId,
  projectId,
  workspaceRoot,
  loaded,
  isFollowingLatest,
  versions,
  supportsCanvas,
  supportsCanvasLive = false,
  activeShare = null,
  commentThreads,
  resolvedAnchors,
  loadingComments,
  showResolvedComments,
  onToggleShowResolvedComments,
  activeCommentId,
  onSelectCommentThread,
  pendingDraftAnchor,
  submittingDraft,
  onStartElementComment,
  onCancelDraft,
  onSubmitDraft,
  onSubmitDocumentComment,
  submittingReplyAnchorId,
  resolvingAnchorId,
  canCreateComment,
  canReplyComment,
  canResolveComment,
  onSubmitReply,
  onToggleResolveComment,
  moderatingCommentId,
  onModerateComment,
  canSyncShareComments,
  syncingShareComments,
  onSyncShareComments,
  onArtifactUpdated,
  onRequestReload,
  flushRef,
  idleAutoSaveMs = CANVAS_IDLE_AUTOSAVE_MS,
  SurfaceComponent,
  resolveLiveRoomConnection,
  createLiveWebSocket,
}: ArtifactCanvasEditorProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "light" ? "light" : "dark";
  const { copyToClipboard: copyCanvasJson } = useCopyToClipboard({
    target: {
      target: "canvas-json",
      unavailableMessage: msg("Clipboard API is unavailable while copying canvas JSON."),
      failureMessage: msg("Failed to copy canvas JSON to the clipboard."),
    },
  });

  const canPublish = useAtomValue(
    serverEnvironment.projectHubArtifactPublish.permissionAtom(environmentId),
  );
  const canLayout = useAtomValue(
    serverEnvironment.projectHubCanvasLayout.permissionAtom(environmentId),
  );
  const canSubmitProposals = useAtomValue(
    serverEnvironment.projectHubCanvasSubmitProposals.permissionAtom(environmentId),
  );
  const canResolveProposal = useAtomValue(
    serverEnvironment.projectHubCanvasResolveProposal.permissionAtom(environmentId),
  );

  const publishArtifactCmd = useAtomCommand(serverEnvironment.projectHubArtifactPublish, {
    reportFailure: false,
  });
  const canvasLayoutCmd = useAtomCommand(serverEnvironment.projectHubCanvasLayout, {
    reportFailure: false,
  });
  const submitProposalsCmd = useAtomCommand(serverEnvironment.projectHubCanvasSubmitProposals, {
    reportFailure: false,
  });
  const resolveProposalCmd = useAtomCommand(serverEnvironment.projectHubCanvasResolveProposal, {
    reportFailure: false,
  });

  const validatedRemote = validateCanvasDocument(loaded.content);
  const remoteDoc = validatedRemote.ok ? validatedRemote.document : null;

  const [docState, setDocState] = useState<CanvasDocState | null>(() =>
    remoteDoc
      ? {
          baseVersion: loaded.version.version,
          baseDoc: remoteDoc,
          draftDoc: remoteDoc,
          editRevision: 0,
          dirty: false,
          savePhase: { kind: "idle" },
        }
      : null,
  );
  const [observedRemoteVersion, setObservedRemoteVersion] = useState<number>(
    loaded.version.version,
  );
  const [inferredViewTarget, setInferredViewTarget] = useState<CanvasViewTarget>(() =>
    loaded.version.version >= loaded.artifact.currentVersion
      ? { kind: "latest" }
      : { kind: "historical", version: loaded.version.version },
  );
  const [externalSync, setExternalSync] = useState<ExternalSurfaceSyncState>({
    key: 0,
    source: "explicit",
  });
  const bumpExternalSync = (source: "remote" | "explicit") => {
    setExternalSync((prev) => ({ key: prev.key + 1, source }));
  };
  const [mode, setMode] = useState<CanvasEditorMode>("edit");

  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"properties" | "comments">("properties");
  const [focusElementRequest, setFocusElementRequest] = useState<{
    readonly elementId: string;
    readonly nonce: number;
  } | null>(null);

  const [savePopoverOpen, setSavePopoverOpen] = useState(false);
  const [checkpointNote, setCheckpointNote] = useState("");
  const [layingOut, setLayingOut] = useState(false);
  const [submittingFeedback, setSubmittingFeedback] = useState(false);
  const [submitPopoverOpen, setSubmitPopoverOpen] = useState(false);
  const [submitNote, setSubmitNote] = useState("");
  const [selectedExternalStickyIds, setSelectedExternalStickyIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedExternalProposalIds, setSelectedExternalProposalIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null);
  const [restoringVersion, setRestoringVersion] = useState(false);

  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const lastFlushedRevisionRef = useRef<number>(-1);
  const liveControllerRef = useRef<CanvasLiveRoomController | null>(null);
  const [localActorId] = useState(() => `web-${randomUUID().slice(0, 8)}`);
  const [liveReconnectNonce, setLiveReconnectNonce] = useState(0);
  const [rejectedEditNotice, setRejectedEditNotice] = useState<string | null>(null);

  const viewTarget: CanvasViewTarget =
    isFollowingLatest !== undefined
      ? isFollowingLatest
        ? { kind: "latest" }
        : { kind: "historical", version: loaded.version.version }
      : inferredViewTarget;
  const isViewingLatest = viewTarget.kind === "latest";
  const isRelaySharedEditor =
    activeShare !== null &&
    shareHasEditorAccess({
      kind: "canvas",
      accessMode: activeShare.accessMode,
      defaultRole: activeShare.defaultRole,
      grants: activeShare.grants,
    });
  const desiredLiveAuthority: CanvasLiveAuthority = isRelaySharedEditor ? "relay" : "local";
  const shouldConnectLive =
    supportsCanvas &&
    supportsCanvasLive &&
    isViewingLatest &&
    mode !== "diff" &&
    remoteDoc !== null;
  const liveSessionKey = shouldConnectLive
    ? `${loaded.artifact.id}:${desiredLiveAuthority}:${activeShare?.shareId ?? ""}:${activeShare?.shareUrl ?? ""}:${liveReconnectNonce}`
    : null;
  const [liveSyncEntry, setLiveSyncEntry] = useState<{
    readonly sessionKey: string;
    readonly state: CanvasLiveSyncMachineState;
  } | null>(null);
  const liveSyncState: CanvasLiveSyncMachineState =
    liveSessionKey !== null && liveSyncEntry !== null && liveSyncEntry.sessionKey === liveSessionKey
      ? liveSyncEntry.state
      : {
          kind: "snapshot_only",
          reason: !supportsCanvasLive
            ? "unsupported"
            : !isViewingLatest
              ? "historical"
              : "inactive",
        };
  const isLiveRoomHydrated =
    liveSyncState.kind === "synced_live" ||
    ((liveSyncState.kind === "connecting" || liveSyncState.kind === "reconnecting") &&
      liveSyncState.hydrated);
  const isLiveHistoryActive = canEditLiveCanvasState(liveSyncState);

  // Explicit transition when a different remote version arrives for the same artifactId.
  if (remoteDoc !== null && loaded.version.version !== observedRemoteVersion) {
    setObservedRemoteVersion(loaded.version.version);
    const nextInferredTarget: CanvasViewTarget =
      loaded.version.version >= loaded.artifact.currentVersion
        ? { kind: "latest" }
        : { kind: "historical", version: loaded.version.version };
    if (isFollowingLatest === undefined) {
      setInferredViewTarget(nextInferredTarget);
    }
    const nextIsViewingLatest =
      isFollowingLatest !== undefined ? isFollowingLatest : nextInferredTarget.kind === "latest";
    if (docState === null) {
      setDocState({
        baseVersion: loaded.version.version,
        baseDoc: remoteDoc,
        draftDoc: remoteDoc,
        editRevision: 0,
        dirty: false,
        savePhase: { kind: "idle" },
      });
      bumpExternalSync("explicit");
    } else if (loaded.version.version !== docState.baseVersion) {
      if (
        isLiveRoomHydrated &&
        nextIsViewingLatest &&
        loaded.version.version > docState.baseVersion
      ) {
        // Room's own periodic checkpoint advanced currentVersion: update base silently without flagging a conflict or resetting Excalidraw.
        setDocState({
          ...docState,
          baseVersion: loaded.version.version,
          baseDoc: remoteDoc,
          dirty: !areB3CanvasDocumentsEqual(remoteDoc, docState.draftDoc),
          savePhase: docState.savePhase.kind === "conflict" ? { kind: "idle" } : docState.savePhase,
        });
      } else if (!docState.dirty && docState.savePhase.kind !== "saving") {
        // Clean local state: smoothly adopt remote version without losing mode or Inspector state.
        setDocState({
          baseVersion: loaded.version.version,
          baseDoc: remoteDoc,
          draftDoc: remoteDoc,
          editRevision: docState.editRevision,
          dirty: false,
          savePhase: { kind: "idle" },
        });
        bumpExternalSync("explicit");
      } else if (nextIsViewingLatest && loaded.version.version > docState.baseVersion) {
        // Unsaved local edits present: keep draftDoc intact and surface explicit conflict state.
        setDocState({
          ...docState,
          savePhase: {
            kind: "conflict",
            remoteVersion: loaded.version.version,
            remoteDoc,
            message: gt`Updated to v${{ version: loaded.version.version }} while you had unsaved edits.`,
          },
        });
      } else {
        // User explicitly switched to an older historical version after flushing: display that snapshot read-only.
        setDocState({
          baseVersion: loaded.version.version,
          baseDoc: remoteDoc,
          draftDoc: remoteDoc,
          editRevision: docState.editRevision,
          dirty: false,
          savePhase: { kind: "idle" },
        });
        bumpExternalSync("explicit");
      }
    }
  }

  const isLiveConflictReadOnly =
    liveSyncState.kind === "conflict_fallback" && liveSyncState.downgradedToReadOnly;
  const isLiveUnhydrated =
    (liveSyncState.kind === "connecting" || liveSyncState.kind === "reconnecting") &&
    !liveSyncState.hydrated;
  const isLiveReadOnly =
    (liveSyncState.kind === "synced_live" && !liveSyncState.canWrite) ||
    isLiveConflictReadOnly ||
    isLiveUnhydrated;
  const canEdit = supportsCanvas && canPublish && isViewingLatest && !isLiveReadOnly;
  const livePeers = liveSyncState.kind === "synced_live" ? liveSyncState.peers : [];
  const ownerDisplayLabel = gt`Owner`;
  const undoConflictNotice = gt`Undo could not be applied cleanly because another collaborator linked to that element. Resynced with the room.`;
  const editRejectedNotice = gt`That edit could not be applied and the canvas was resynced with the room.`;

  const docStateRef = useRef(docState);
  const remoteDocRef = useRef(remoteDoc);
  const liveSyncStateRef = useRef(liveSyncState);
  const flushContextRef = useRef({
    registry,
    environmentId,
    projectId,
    artifact: loaded.artifact,
    canEdit,
    docState,
    liveSyncState,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps current state snapshot readable from timers, keyboard shortcuts, and unmount flush without re-arming unmount listeners.
  useEffect(() => {
    docStateRef.current = docState;
    remoteDocRef.current = remoteDoc;
    liveSyncStateRef.current = liveSyncState;
    flushContextRef.current = {
      registry,
      environmentId,
      projectId,
      artifact: loaded.artifact,
      canEdit,
      docState,
      liveSyncState,
    };
  }, [
    canEdit,
    docState,
    environmentId,
    liveSyncState,
    loaded.artifact,
    projectId,
    registry,
    remoteDoc,
  ]);

  const handleRequestReload = useStableCallback(onRequestReload);

  const resolveDefaultLiveConnection = useStableCallback(
    async (): Promise<CanvasLiveConnectionDescriptor> => {
      if (resolveLiveRoomConnection) {
        return resolveLiveRoomConnection();
      }
      if (desiredLiveAuthority === "relay" && activeShare !== null) {
        const shareToken = extractShareTokenFromUrl(activeShare.shareUrl);
        const relayUrl = resolveCloudPublicConfig().relayUrl;
        const relaySession = registry.get(managedRelaySessionAtom);
        if (!shareToken || !relayUrl || !relaySession) {
          return {
            ok: false,
            terminal: true,
            reason: "room_closed",
            message: gt`Sign in to B3 Connect to co-edit this externally shared canvas live.`,
            downgradedToReadOnly: false,
          };
        }
        const bearerToken = await Effect.runPromise(
          relaySession.readClerkToken().pipe(Effect.orElseSucceed(() => null)),
        );
        const ticketRes = await fetchRelayCanvasRoomTicket({
          relayUrl,
          shareToken,
          bearerToken,
        });
        if (!ticketRes.ok) {
          return {
            ok: false,
            terminal: ticketRes.terminal,
            reason: ticketRes.reason,
            message: ticketRes.message,
            downgradedToReadOnly:
              ticketRes.reason === "revoked" || ticketRes.reason === "role_downgraded",
          };
        }
        return {
          ok: true,
          authority: "relay",
          url: ticketRes.ticket.wsUrl,
          protocols: buildRelayCanvasRoomSubprotocols(ticketRes.ticket.ticket),
          canWrite:
            canPublish && (ticketRes.ticket.role === "owner" || ticketRes.ticket.role === "editor"),
          role: ticketRes.ticket.role,
          localActorId: relaySession.accountId,
        };
      }

      const prepared = readPreparedConnection(environmentId);
      if (prepared === null) {
        return {
          ok: false,
          terminal: false,
          reason: "room_closed",
          message: gt`Host connection is not ready yet.`,
        };
      }
      const wsUrl = await runEnvironmentSpeech(
        getProjectHubCanvasRoomUrl(prepared, {
          projectId,
          artifactId: loaded.artifact.id,
          label: ownerDisplayLabel,
        }),
      );
      return {
        ok: true,
        authority: "local",
        url: wsUrl,
        canWrite: canPublish,
        role: canPublish ? "local_owner" : "viewer",
      };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Manages the external live Yjs WebSocket lifecycle and per-actor Y.UndoManager when projectHubCanvasLive is supported.
  useEffect(() => {
    if (liveSessionKey === null) {
      liveControllerRef.current?.stop("inactive");
      liveControllerRef.current = null;
      return;
    }

    const seedDoc = docStateRef.current?.draftDoc ?? remoteDocRef.current;
    if (!seedDoc) return;

    const controller = createCanvasLiveRoomController({
      authority: desiredLiveAuthority,
      initialDocument: seedDoc,
      localActorId,
      localLabel: ownerDisplayLabel,
      localColor: "#3b82f6",
      localTrustLevel: "trusted_owner",
      resolveConnection: resolveDefaultLiveConnection,
      createWebSocket: createLiveWebSocket,
      onStateChange: (next) => {
        setLiveSyncEntry({ sessionKey: liveSessionKey, state: next });
      },
      onDocumentSync: (syncedDoc, source) => {
        const currentDraft = docStateRef.current?.draftDoc;
        if (currentDraft && areB3CanvasDocumentsEqual(currentDraft, syncedDoc)) {
          return;
        }
        setDocState((prev) => {
          if (!prev) return prev;
          if (areB3CanvasDocumentsEqual(prev.draftDoc, syncedDoc)) {
            return prev;
          }
          const nextDirty = !areB3CanvasDocumentsEqual(prev.baseDoc, syncedDoc);
          return {
            ...prev,
            draftDoc: syncedDoc,
            editRevision: prev.editRevision + 1,
            dirty: nextDirty,
          };
        });
        setExternalSync((prev) => ({
          key: prev.key + 1,
          source: source === "remote" ? "remote" : "explicit",
        }));
      },
      onEditRejected: ({ code }) => {
        setRejectedEditNotice(
          code === "undo_conflict" || code === "redo_conflict"
            ? undoConflictNotice
            : editRejectedNotice,
        );
      },
      onAuthorityChanged: () => {
        handleRequestReload();
      },
    });
    liveControllerRef.current = controller;
    controller.start();

    return () => {
      if (liveControllerRef.current === controller) {
        liveControllerRef.current = null;
      }
      controller.stop("inactive");
    };
  }, [
    createLiveWebSocket,
    desiredLiveAuthority,
    editRejectedNotice,
    handleRequestReload,
    liveSessionKey,
    localActorId,
    ownerDisplayLabel,
    resolveDefaultLiveConnection,
    undoConflictNotice,
  ]);

  const flushDirtyOnLeave = useStableCallback(() => {
    const ctx = flushContextRef.current;
    const state = ctx.docState;
    // In SyncedLive mode the server/DO room owns debounced persistence & last-peer-leave checkpoints.
    if (ctx.liveSyncState.kind === "synced_live") {
      return;
    }
    if (
      !ctx.canEdit ||
      !state ||
      !state.dirty ||
      state.savePhase.kind === "saving" ||
      state.savePhase.kind === "conflict" ||
      lastFlushedRevisionRef.current === state.editRevision
    ) {
      return;
    }
    lastFlushedRevisionRef.current = state.editRevision;
    void runAtomCommand(
      ctx.registry,
      serverEnvironment.projectHubArtifactPublish,
      {
        environmentId: ctx.environmentId,
        input: {
          projectId: ctx.projectId,
          slug: ctx.artifact.slug,
          title: ctx.artifact.title,
          kind: "canvas",
          mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
          summary: ctx.artifact.summary,
          tags: [...ctx.artifact.tags],
          pinned: ctx.artifact.pinned,
          content: JSON.stringify(state.draftDoc),
          changeNote: "Auto-checkpoint on leave",
          expectedVersion: state.baseVersion,
        },
      },
      { reportFailure: false },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Exposes leave-flush handle to parent tab and guarantees dirty edits flush on unmount without writing to a different artifact.
  useEffect(() => {
    if (flushRef) {
      flushRef.current = flushDirtyOnLeave;
    }
    return () => {
      if (flushRef && flushRef.current === flushDirtyOnLeave) {
        flushRef.current = null;
      }
      flushDirtyOnLeave();
    };
  }, [flushDirtyOnLeave, flushRef]);

  const applyLocalMutation = (
    nextDoc: B3CanvasDocumentV1,
    syncToSurface: boolean,
    baseDoc?: B3CanvasDocumentV1,
  ) => {
    setRejectedEditNotice(null);
    const controller = liveControllerRef.current;
    const liveWritable = canEditLiveCanvasState(liveSyncStateRef.current);
    let resolvedDoc = nextDoc;
    let needsResyncFromMerge = false;
    if (controller && liveWritable) {
      const effectiveBase = baseDoc ?? docStateRef.current?.draftDoc;
      if (controller.applyLocalDocument(nextDoc, effectiveBase)) {
        resolvedDoc = controller.getDocument();
        needsResyncFromMerge = !areB3CanvasDocumentsEqual(resolvedDoc, nextDoc);
      }
    }
    setDocState((prev) => {
      if (!prev) return prev;
      const nextDirty = !areB3CanvasDocumentsEqual(prev.baseDoc, resolvedDoc);
      return {
        ...prev,
        draftDoc: resolvedDoc,
        editRevision: prev.editRevision + 1,
        dirty: nextDirty,
        savePhase: prev.savePhase.kind === "error" ? { kind: "idle" } : prev.savePhase,
      };
    });
    if (syncToSurface || needsResyncFromMerge) {
      bumpExternalSync(syncToSurface ? "explicit" : "remote");
    }
  };

  const handleLiveUndo = useStableCallback((): boolean => {
    const controller = liveControllerRef.current;
    if (!controller || !canEditLiveCanvasState(liveSyncStateRef.current)) {
      return false;
    }
    return controller.undo();
  });

  const handleLiveRedo = useStableCallback((): boolean => {
    const controller = liveControllerRef.current;
    if (!controller || !canEditLiveCanvasState(liveSyncStateRef.current)) {
      return false;
    }
    return controller.redo();
  });

  const persistDocument = useStableCallback(
    async (
      targetDoc: B3CanvasDocumentV1,
      changeNote: string,
      opts?: { readonly silentSuccess?: boolean; readonly expectedVersion?: number },
    ): Promise<ProjectArtifactContent | null> => {
      const snapshotBefore = docStateRef.current;
      if (!snapshotBefore) return null;
      liveControllerRef.current?.flushPendingUpdates();
      const savingRevision = snapshotBefore.editRevision;
      const expectedVersion = opts?.expectedVersion ?? snapshotBefore.baseVersion;

      setDocState((prev) =>
        prev ? { ...prev, savePhase: { kind: "saving", savingRevision } } : prev,
      );

      const result = await publishArtifactCmd({
        environmentId,
        input: {
          projectId,
          slug: loaded.artifact.slug,
          title: loaded.artifact.title,
          kind: "canvas",
          mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
          summary: loaded.artifact.summary,
          tags: [...loaded.artifact.tags],
          pinned: loaded.artifact.pinned,
          content: JSON.stringify(targetDoc),
          changeNote,
          expectedVersion,
        },
      });

      if (result._tag === "Success") {
        const saved = result.value;
        const parsedSaved = validateCanvasDocument(saved.content);
        const savedDoc = parsedSaved.ok ? parsedSaved.document : targetDoc;
        lastFlushedRevisionRef.current = savingRevision;
        setDocState((prev) => {
          if (!prev) return prev;
          const editedWhileSaving =
            prev.editRevision !== savingRevision &&
            !areB3CanvasDocumentsEqual(savedDoc, prev.draftDoc);
          return {
            baseVersion: saved.version.version,
            baseDoc: savedDoc,
            draftDoc: editedWhileSaving ? prev.draftDoc : savedDoc,
            editRevision: prev.editRevision,
            dirty: editedWhileSaving,
            savePhase: { kind: "idle" },
          };
        });
        onArtifactUpdated(saved);
        if (!opts?.silentSuccess) {
          toastManager.add({
            type: "success",
            title: gt`Saved canvas version v${{ version: saved.version.version }}`,
          });
        }
        return saved;
      }

      const message = formatEnvironmentQueryError(result.cause, resolveMessage);
      if (isVersionConflictError(message)) {
        setDocState((prev) =>
          prev
            ? {
                ...prev,
                savePhase: {
                  kind: "conflict",
                  remoteVersion:
                    prev.savePhase.kind === "conflict" ? prev.savePhase.remoteVersion : null,
                  remoteDoc: prev.savePhase.kind === "conflict" ? prev.savePhase.remoteDoc : null,
                  message,
                },
              }
            : prev,
        );
      } else {
        setDocState((prev) => (prev ? { ...prev, savePhase: { kind: "error", message } } : prev));
        toastManager.add({
          type: "error",
          title: gt`Failed to save canvas`,
          description: message,
        });
      }
      return null;
    },
  );

  // Decision 4A: 2-minute idle auto-checkpoint when dirty in snapshot_only mode (live rooms auto-checkpoint server-side).
  const isDirtyIdle =
    canEdit &&
    liveSyncState.kind === "snapshot_only" &&
    docState !== null &&
    docState.dirty &&
    docState.savePhase.kind === "idle";
  const currentEditRevision = docState?.editRevision ?? 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Schedules and cancels the 2-minute idle auto-checkpoint timer whenever local canvas edits occur.
  useEffect(() => {
    if (!isDirtyIdle || currentEditRevision === 0) return;
    const timer = window.setTimeout(() => {
      const current = docStateRef.current;
      if (!current || !current.dirty || current.savePhase.kind !== "idle") return;
      void persistDocument(current.draftDoc, "Auto-checkpoint", { silentSuccess: true });
    }, idleAutoSaveMs);
    return () => window.clearTimeout(timer);
  }, [currentEditRevision, idleAutoSaveMs, isDirtyIdle, persistDocument]);

  const handleQuickAddSticky = useStableCallback(() => {
    const current = docStateRef.current;
    if (!canEdit || !current) return;
    const { document: nextDoc, stickyId } = createQuickStickyInDocument(current.draftDoc, {
      attachedToId: selectedElementId,
    });
    applyLocalMutation(nextDoc, true);
    setSelectedElementId(stickyId);
    setInspectorTab("properties");
    setInspectorOpen(true);
    setFocusElementRequest((prev) => ({ elementId: stickyId, nonce: (prev?.nonce ?? 0) + 1 }));
  });

  // P2-3: Capture-phase keydown listener on window so P/N and live per-actor Cmd/Ctrl+Z work reliably even when Excalidraw's canvas has focus.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers capture-phase keyboard shortcuts (P for Propose Mode, N for Quick Sticky, Cmd/Ctrl+Z for per-actor Y.UndoManager) before Excalidraw's own bubbling handlers consume keys.
  useEffect(() => {
    if (!canEdit || mode === "diff") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (isEditableKeyboardTarget(event.target)) return;
      const container = editorContainerRef.current;
      if (!container) return;
      if (
        event.target instanceof Node &&
        event.target !== document.body &&
        event.target !== document.documentElement &&
        !container.contains(event.target)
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
      const key = event.key.toLowerCase();
      if (event.metaKey || event.ctrlKey) {
        if (canEditLiveCanvasState(liveSyncStateRef.current)) {
          if (key === "z" && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            handleLiveUndo();
          } else if ((key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey)) {
            event.preventDefault();
            event.stopPropagation();
            handleLiveRedo();
          }
        }
        return;
      }
      if (key === "p") {
        event.preventDefault();
        event.stopPropagation();
        setMode((prev) => (prev === "propose" ? "edit" : "propose"));
      } else if (key === "n") {
        event.preventDefault();
        event.stopPropagation();
        handleQuickAddSticky();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canEdit, handleLiveRedo, handleLiveUndo, handleQuickAddSticky, mode]);

  if (!validatedRemote.ok || docState === null) {
    return (
      <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive-foreground">
        <T>
          This canvas artifact could not be parsed (
          <Var>{validatedRemote.ok ? "" : validatedRemote.message}</Var>).
        </T>
      </div>
    );
  }

  const doc = docState.draftDoc;

  if (!supportsCanvas) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b border-border bg-warning/10 px-4 py-2 text-xs text-foreground"
        >
          <AlertTriangleIcon className="size-4 shrink-0 text-warning" />
          <span>
            <T>
              This host is running an older server version without interactive Canvas support.
              Upgrade the host to edit, auto-layout, diff, or submit proposals.
            </T>
          </span>
        </div>
        <StaticFallbackSvg canvasDocument={doc} theme={theme} />
      </div>
    );
  }

  const flushDirtyBeforeRpc = async (changeNote: string): Promise<number | null> => {
    const current = docStateRef.current;
    if (!current) return null;
    if (!current.dirty) return current.baseVersion;
    const saved = await persistDocument(current.draftDoc, changeNote, {
      silentSuccess: true,
    });
    return saved ? saved.version.version : null;
  };

  const handleManualCheckpoint = async () => {
    const note = checkpointNote.trim() || "Manual checkpoint";
    setSavePopoverOpen(false);
    const saved = await persistDocument(doc, note);
    if (saved) {
      setCheckpointNote("");
    }
  };

  const handleReloadFromConflict = () => {
    if (docState.savePhase.kind === "conflict" && docState.savePhase.remoteDoc !== null) {
      const nextVersion = docState.savePhase.remoteVersion ?? loaded.version.version;
      const nextDoc = docState.savePhase.remoteDoc;
      setDocState({
        baseVersion: nextVersion,
        baseDoc: nextDoc,
        draftDoc: nextDoc,
        editRevision: docState.editRevision + 1,
        dirty: false,
        savePhase: { kind: "idle" },
      });
      bumpExternalSync("explicit");
      return;
    }
    setDocState((prev) => (prev ? { ...prev, dirty: false, savePhase: { kind: "idle" } } : prev));
    onRequestReload();
  };

  const handleOverwriteFromConflict = async () => {
    const conflictRemoteVersion =
      docState.savePhase.kind === "conflict" && docState.savePhase.remoteVersion !== null
        ? docState.savePhase.remoteVersion
        : loaded.artifact.currentVersion;
    await persistDocument(doc, "Overwrite after conflict", {
      expectedVersion: conflictRemoteVersion,
    });
  };

  const handleAutoLayout = async (algorithm: CanvasLayoutAlgorithm) => {
    if (!canLayout || layingOut) return;
    setLayingOut(true);
    const expectedVersion = await flushDirtyBeforeRpc("Checkpoint before auto-layout");
    if (expectedVersion === null) {
      setLayingOut(false);
      return;
    }

    const result = await canvasLayoutCmd({
      environmentId,
      input: {
        projectId,
        artifactId: loaded.artifact.id,
        scope: "all",
        algorithm,
        expectedVersion,
      },
    });
    setLayingOut(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Applied canvas layout`,
      });
      onRequestReload();
    } else {
      const message = formatEnvironmentQueryError(result.cause, resolveMessage);
      toastManager.add({
        type: "error",
        title: gt`Failed to auto-layout canvas`,
        description: message,
      });
    }
  };

  const drafts = collectDraftFeedback(doc);
  const activeSelectedExternalStickies = drafts.externalStickies.filter((s) =>
    selectedExternalStickyIds.has(s.id),
  );
  const activeSelectedExternalProposals = drafts.externalProposals.filter((p) =>
    selectedExternalProposalIds.has(p.proposal.proposalId),
  );

  const totalDraftStickies = drafts.trustedStickies.length + drafts.externalStickies.length;
  const totalDraftProposals = drafts.trustedProposals.length + drafts.externalProposals.length;
  const submittableStickyIds = [
    ...drafts.trustedStickies.map((s) => s.id),
    ...activeSelectedExternalStickies.map((s) => s.id),
  ];
  const submittableProposalIds = [
    ...drafts.trustedProposals.map((p) => p.proposal.proposalId),
    ...activeSelectedExternalProposals.map((p) => p.proposal.proposalId),
  ];
  const hasDraftFeedback = totalDraftStickies > 0 || totalDraftProposals > 0;
  const hasExternalDrafts =
    drafts.externalStickies.length > 0 || drafts.externalProposals.length > 0;

  const handleSubmitToCoordinator = async () => {
    if (!canSubmitProposals || submittingFeedback) return;
    if (submittableStickyIds.length === 0 && submittableProposalIds.length === 0) {
      toastManager.add({
        type: "info",
        title: gt`Select at least one draft sticky or proposal to send`,
      });
      return;
    }

    setSubmittingFeedback(true);
    const expectedVersion = await flushDirtyBeforeRpc("Save draft canvas feedback before submit");
    if (expectedVersion === null) {
      setSubmittingFeedback(false);
      return;
    }

    const result = await submitProposalsCmd({
      environmentId,
      input: {
        projectId,
        artifactId: loaded.artifact.id,
        ...(submittableStickyIds.length > 0 ? { stickyIds: submittableStickyIds } : {}),
        ...(submittableProposalIds.length > 0 ? { proposalIds: submittableProposalIds } : {}),
        ...(submitNote.trim() ? { note: submitNote.trim() } : {}),
        expectedVersion,
      },
    });
    setSubmittingFeedback(false);
    if (result._tag === "Success") {
      setSubmitNote("");
      setSubmitPopoverOpen(false);
      setSelectedExternalStickyIds(new Set());
      setSelectedExternalProposalIds(new Set());
      toastManager.add({
        type: "success",
        title: gt`Sent feedback to Coordinator`,
      });
      onRequestReload();
    } else {
      const message = formatEnvironmentQueryError(result.cause, resolveMessage);
      toastManager.add({
        type: "error",
        title: gt`Failed to send feedback to Coordinator`,
        description: message,
      });
    }
  };

  const handleResolveProposal = async (
    proposalId: string,
    decision: B3CanvasProposalDecision,
    replyBody?: string,
  ) => {
    if (!canResolveProposal || resolvingProposalId !== null) return;
    setResolvingProposalId(proposalId);
    const expectedVersion = await flushDirtyBeforeRpc("Save draft edits before resolving proposal");
    if (expectedVersion === null) {
      setResolvingProposalId(null);
      return;
    }

    const result = await resolveProposalCmd({
      environmentId,
      input: {
        projectId,
        artifactId: loaded.artifact.id,
        proposalId,
        decision,
        ...(replyBody?.trim() ? { replyBody: replyBody.trim() } : {}),
        expectedVersion,
      },
    });
    setResolvingProposalId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: decision === "accept" ? gt`Proposal accepted` : gt`Proposal rejected`,
      });
      onRequestReload();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to resolve proposal`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  // P2-2: Restore fetches/uses the latest live server document (never the currently viewed old version) for provenance checks.
  const handleRestoreVersion = async (versionNumber: number, historicalDoc: B3CanvasDocumentV1) => {
    if (!canPublish || restoringVersion) return;
    setRestoringVersion(true);

    let liveDoc: B3CanvasDocumentV1 = docState.baseDoc;
    let expectedVersion: number = docState.baseVersion;

    if (isViewingLatest && docState.dirty) {
      const saved = await persistDocument(docState.draftDoc, "Checkpoint before restore", {
        silentSuccess: true,
      });
      if (!saved) {
        setRestoringVersion(false);
        return;
      }
      const parsedSaved = validateCanvasDocument(saved.content);
      liveDoc = parsedSaved.ok ? parsedSaved.document : docState.draftDoc;
      expectedVersion = saved.version.version;
    } else if (!isViewingLatest) {
      const latestRes = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactRead,
        {
          environmentId,
          input: {
            projectId,
            artifactIdOrSlug: loaded.artifact.id,
          },
        },
        { reportFailure: false },
      );
      if (latestRes._tag !== "Success") {
        setRestoringVersion(false);
        toastManager.add({
          type: "error",
          title: gt`Failed to load latest canvas version before restore`,
          description: formatEnvironmentQueryError(latestRes.cause, resolveMessage),
        });
        return;
      }
      const parsedLatest = validateCanvasDocument(latestRes.value.content);
      if (!parsedLatest.ok) {
        setRestoringVersion(false);
        return;
      }
      liveDoc = parsedLatest.document;
      expectedVersion = latestRes.value.version.version;
    }

    const prepared = prepareRestoredCanvasDocument(historicalDoc, liveDoc);
    const saved = await persistDocument(prepared, `Restored from v${versionNumber}`, {
      expectedVersion,
    });
    setRestoringVersion(false);
    if (saved) {
      bumpExternalSync("explicit");
      setMode("edit");
    }
  };

  const handleUpdateElement = (
    elementId: string,
    updater: (el: B3CanvasElement) => B3CanvasElement,
  ) => {
    if (!canEdit || !Object.hasOwn(doc.elements, elementId)) return;
    const prevEl = doc.elements[elementId]!;
    const nextEl = updater(prevEl);
    if (nextEl === prevEl) return;
    applyLocalMutation(
      {
        ...doc,
        elements: {
          ...doc.elements,
          [elementId]: nextEl,
        },
      },
      true,
    );
  };

  const handleDeleteElement = (elementId: string) => {
    if (!canEdit || !Object.hasOwn(doc.elements, elementId)) return;
    const target = doc.elements[elementId]!;
    // P1-4: In Propose Mode, deleting a canonical node/edge keeps it intact with a draft delete proposal.
    if (
      mode === "propose" &&
      (target.type === "node" || target.type === "edge") &&
      target.proposal?.action !== "add"
    ) {
      const existingDraft = target.proposal?.state === "draft" ? target.proposal : undefined;
      const deleteProposal: B3CanvasProposalMeta = {
        proposalId: existingDraft?.proposalId ?? `prop-${randomUUID()}`,
        state: "draft",
        action: "delete",
        targetElementId: target.id,
        rationale: existingDraft?.rationale ?? "",
        linkedAnchorId: existingDraft?.linkedAnchorId ?? null,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical authorLabel stored in b3.canvas.v1 proposal JSON.
        authorLabel: existingDraft?.authorLabel ?? "You",
        authorKind: existingDraft?.authorKind === "external" ? "external" : "user",
        createdAt: existingDraft?.createdAt ?? new Date().toISOString(),
      };
      applyLocalMutation(
        {
          ...doc,
          elements: {
            ...doc.elements,
            [elementId]: { ...target, proposal: deleteProposal },
          },
        },
        true,
      );
      return;
    }

    const nextElements: Record<string, B3CanvasElement> = {};
    for (const [key, el] of Object.entries(doc.elements)) {
      if (key === elementId) continue;
      if (el.type === "edge" && (el.fromId === elementId || el.toId === elementId)) continue;
      if (
        (el.type === "node" || el.type === "sticky" || el.type === "annotation") &&
        el.frameId === elementId
      ) {
        nextElements[key] = { ...el, frameId: null };
        continue;
      }
      if (el.type === "sticky" && el.attachedToId === elementId) {
        nextElements[key] = { ...el, attachedToId: null };
        continue;
      }
      nextElements[key] = el;
    }
    const nextZOrder = doc.zOrder.filter((id) => Object.hasOwn(nextElements, id));
    applyLocalMutation(
      {
        ...doc,
        elements: nextElements,
        zOrder: nextZOrder,
      },
      true,
    );
    if (selectedElementId === elementId) {
      setSelectedElementId(null);
    }
  };

  const handleFocusCommentThread = (anchorId: string) => {
    onSelectCommentThread(anchorId);
    const thread = commentThreads.find((t) => t.anchor.id === anchorId);
    const parsed = parseCanvasAnchorSelector(thread?.anchor.elementSelector);
    if (!parsed) return;
    const targetElementId = parsed.kind === "element" ? parsed.elementId : parsed.carrierId;
    if (Object.hasOwn(doc.elements, targetElementId)) {
      setSelectedElementId(targetElementId);
      setFocusElementRequest((prev) => ({
        elementId: targetElementId,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    }
  };

  const openCommentCount = commentThreads.filter((t) => t.anchor.resolvedAt === null).length;
  const CanvasSurface = SurfaceComponent ?? LazyExcalidrawCanvasSurface;

  return (
    <div ref={editorContainerRef} className="flex min-h-0 flex-1 flex-col">
      {/* Compact single-row canvas toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-0.5" role="group" aria-label={gt`Canvas mode`}>
            <Button
              size="xs"
              variant={mode === "edit" ? "secondary" : "ghost"}
              aria-pressed={mode === "edit"}
              onClick={() => setMode("edit")}
            >
              <PencilIcon />
              <T>Edit</T>
            </Button>
            {canEdit ? (
              <Button
                size="xs"
                variant={mode === "propose" ? "secondary" : "ghost"}
                aria-pressed={mode === "propose"}
                title={gt`Propose changes without overwriting canonical nodes (P)`}
                onClick={() => setMode("propose")}
              >
                <GitBranchIcon />
                <T>Propose</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant={mode === "diff" ? "secondary" : "ghost"}
              aria-pressed={mode === "diff"}
              onClick={() => setMode("diff")}
            >
              <GitCompareIcon />
              <T>Diff</T>
            </Button>
          </div>

          {canEdit && mode !== "diff" ? (
            <Button
              size="xs"
              variant="ghost"
              title={gt`Drop a sticky note (N)`}
              onClick={handleQuickAddSticky}
            >
              <StickyNoteIcon />
              <T>Sticky</T>
            </Button>
          ) : null}

          {canEdit && mode !== "diff" && isLiveHistoryActive ? (
            <div className="flex items-center gap-0.5" role="group" aria-label={gt`History`}>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Undo`}
                data-testid="canvas-live-undo-button"
                onClick={() => handleLiveUndo()}
              >
                <Undo2Icon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Redo`}
                data-testid="canvas-live-redo-button"
                onClick={() => handleLiveRedo()}
              >
                <Redo2Icon />
              </Button>
            </div>
          ) : null}

          {/* Omit normal-state telemetry pills; show only abnormal states or active peers/agent */}
          {docState.savePhase.kind === "saving" ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Spinner size="sm" />
              <T>Saving...</T>
            </span>
          ) : docState.savePhase.kind === "conflict" ? (
            <Badge variant="destructive" size="sm">
              <T>Version conflict</T>
            </Badge>
          ) : docState.savePhase.kind === "error" ? (
            <Badge variant="destructive" size="sm">
              <T>Save failed</T>
            </Badge>
          ) : liveSyncState.kind === "reconnecting" ? (
            <Badge variant="warning" size="sm" data-testid="canvas-reconnecting-badge">
              <WifiOffIcon className="size-3" />
              <T>Reconnecting...</T>
            </Badge>
          ) : liveSyncState.kind === "conflict_fallback" ? (
            <Badge variant="destructive" size="sm" data-testid="canvas-conflict-fallback-badge">
              <AlertTriangleIcon className="size-3" />
              <T>Live sync paused</T>
            </Badge>
          ) : docState.dirty && liveSyncState.kind !== "synced_live" ? (
            <Badge variant="warning" size="sm">
              <T>Unsaved changes</T>
            </Badge>
          ) : null}

          <CanvasPresenceToolbarStrip peers={livePeers} />

          {!isViewingLatest && mode !== "diff" ? (
            <Badge variant="outline" size="sm">
              <T>
                Read-only · v<Var>{loaded.version.version}</Var>
              </T>
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {canEdit && mode !== "diff" ? (
            <Popover open={savePopoverOpen} onOpenChange={setSavePopoverOpen}>
              <PopoverTrigger
                render={
                  <Button
                    size="xs"
                    variant={docState.dirty ? "default" : "outline"}
                    disabled={docState.savePhase.kind === "saving"}
                  />
                }
              >
                <SaveIcon />
                <T>Save Version</T>
              </PopoverTrigger>
              <PopoverPopup width="sm" align="end" side="bottom">
                <div className="flex flex-col gap-2.5">
                  <PopoverTitle>
                    <T>Save named checkpoint</T>
                  </PopoverTitle>
                  <Input
                    size="sm"
                    value={checkpointNote}
                    placeholder={gt`Change note (e.g. Q2 milestones)`}
                    aria-label={gt`Checkpoint change note`}
                    onChange={(event) => setCheckpointNote(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleManualCheckpoint();
                      }
                    }}
                  />
                  <div className="flex justify-end gap-1.5">
                    <Button size="xs" variant="ghost" onClick={() => setSavePopoverOpen(false)}>
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="xs"
                      disabled={docState.savePhase.kind === "saving"}
                      onClick={() => void handleManualCheckpoint()}
                    >
                      <T>Save</T>
                    </Button>
                  </div>
                </div>
              </PopoverPopup>
            </Popover>
          ) : null}

          {canEdit && canLayout && mode !== "diff" ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" disabled={layingOut} />}>
                <LayoutGridIcon />
                {layingOut ? <T>Laying out...</T> : <T>Auto-Layout</T>}
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => void handleAutoLayout("dag_lr")}>
                  <T>DAG Left → Right</T>
                </MenuItem>
                <MenuItem onClick={() => void handleAutoLayout("dag_tb")}>
                  <T>DAG Top → Bottom</T>
                </MenuItem>
                <MenuItem onClick={() => void handleAutoLayout("grid")}>
                  <T>Grid</T>
                </MenuItem>
                <MenuItem onClick={() => void handleAutoLayout("swimlane")}>
                  <T>Swimlane</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}

          {mode !== "diff" ? (
            <Button
              size="xs"
              variant={inspectorOpen ? "secondary" : "ghost"}
              aria-pressed={inspectorOpen}
              onClick={() => setInspectorOpen((prev) => !prev)}
            >
              <PanelRightIcon />
              <T>Inspector</T>
              {openCommentCount > 0 ? (
                <Badge variant="secondary" size="sm">
                  {openCommentCount}
                </Badge>
              ) : null}
            </Button>
          ) : null}
        </div>
      </div>

      {rejectedEditNotice !== null ? (
        <div
          role="status"
          data-testid="canvas-edit-rejected-notice"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-warning/15 px-3 py-1.5 text-xs text-foreground"
        >
          <span>{rejectedEditNotice}</span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss`}
            onClick={() => setRejectedEditNotice(null)}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}

      {liveSyncState.kind === "conflict_fallback" ? (
        <div
          role="alert"
          data-testid="canvas-conflict-fallback-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
        >
          <span>
            <T>
              Live canvas sync stopped (<Var>{liveSyncState.message}</Var>). Reload to refresh or
              copy a backup of your canvas JSON.
            </T>
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void copyCanvasJson(JSON.stringify(liveSyncState.frozenDoc ?? doc, null, 2));
              }}
            >
              <CopyIcon />
              <T>Copy JSON</T>
            </Button>
            <Button
              size="xs"
              variant="default"
              onClick={() => {
                onRequestReload();
                setLiveReconnectNonce((prev) => prev + 1);
              }}
            >
              <RefreshCwIcon />
              <T>Reload latest</T>
            </Button>
          </div>
        </div>
      ) : null}

      {docState.savePhase.kind === "conflict" ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
        >
          <span>
            <T>
              This canvas was updated elsewhere (<Var>{docState.savePhase.message}</Var>). Reload to
              adopt remote changes or keep your local edits.
            </T>
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={handleReloadFromConflict}>
              <RefreshCwIcon />
              <T>Reload latest</T>
            </Button>
            {canEdit ? (
              <Button
                size="xs"
                variant="default"
                onClick={() => void handleOverwriteFromConflict()}
              >
                <SaveIcon />
                <T>Keep mine &amp; save</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {mode === "diff" ? (
        <ArtifactCanvasDiffBar
          environmentId={environmentId}
          projectId={projectId}
          loaded={loaded}
          currentDocument={doc}
          versions={versions}
          theme={theme}
          canRestore={canPublish}
          restoring={restoringVersion}
          onRestoreVersion={handleRestoreVersion}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Spinner size="sm" />
                  <T>Loading canvas editor...</T>
                </div>
              }
            >
              <CanvasSurface
                document={doc}
                externalSyncKey={externalSync.key}
                externalSyncSource={externalSync.source}
                theme={theme}
                mode={mode === "propose" ? "propose" : "edit"}
                readOnly={!canEdit}
                peers={livePeers}
                focusElementRequest={focusElementRequest}
                onDocumentChange={(nextDoc, baseDoc) => {
                  applyLocalMutation(nextDoc, false, baseDoc);
                }}
                onSelectElement={(elementId) => {
                  setSelectedElementId(elementId);
                  liveControllerRef.current?.publishPresence({ selectedElementId: elementId });
                }}
                onPointerMoveCanvas={
                  liveSyncState.kind === "synced_live"
                    ? (cursor) => {
                        liveControllerRef.current?.publishPresence({ cursor });
                      }
                    : undefined
                }
                onUndoRequest={isLiveHistoryActive ? handleLiveUndo : undefined}
                onRedoRequest={isLiveHistoryActive ? handleLiveRedo : undefined}
              />
            </Suspense>

            {canEdit && canSubmitProposals && hasDraftFeedback ? (
              <div
                role="region"
                aria-label={gt`Draft canvas feedback`}
                className="pointer-events-auto absolute bottom-3 left-1/2 z-20 flex max-w-[calc(100%-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl border border-border bg-card/95 px-3 py-1.5 text-xs shadow-md backdrop-blur-xs"
              >
                <span className="min-w-0 truncate text-foreground">
                  <T>
                    <Var>{totalDraftStickies}</Var> draft stickies ·{" "}
                    <Var>{totalDraftProposals}</Var> proposed edits
                  </T>
                </span>

                {hasExternalDrafts ? (
                  <Popover open={submitPopoverOpen} onOpenChange={setSubmitPopoverOpen}>
                    <PopoverTrigger render={<Button size="xs" variant="outline" />}>
                      <GlobeIcon />
                      <T>Review external</T>
                    </PopoverTrigger>
                    <PopoverPopup width="md" align="center" side="top">
                      <div className="flex flex-col gap-2.5">
                        <PopoverTitle>
                          <T>Select external items to include</T>
                        </PopoverTitle>
                        <p className="text-xs text-muted-foreground">
                          <T>
                            External stickies and proposals never auto-wake the Coordinator. Check
                            specific items below to promote them into this submission.
                          </T>
                        </p>
                        <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
                          {drafts.externalStickies.map((sticky) => (
                            <label
                              key={sticky.id}
                              className="flex cursor-pointer items-start gap-2 rounded border border-border px-2 py-1.5 text-xs"
                            >
                              <Checkbox
                                checked={selectedExternalStickyIds.has(sticky.id)}
                                onCheckedChange={(checked) => {
                                  setSelectedExternalStickyIds((prev) => {
                                    const next = new Set(prev);
                                    if (checked === true) next.add(sticky.id);
                                    else next.delete(sticky.id);
                                    return next;
                                  });
                                }}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="font-medium text-foreground">
                                  {sticky.authorLabel}:{" "}
                                </span>
                                <span className="text-muted-foreground">{sticky.text}</span>
                              </span>
                            </label>
                          ))}
                          {drafts.externalProposals.map((entry) => (
                            <label
                              key={entry.proposal.proposalId}
                              className="flex cursor-pointer items-start gap-2 rounded border border-border px-2 py-1.5 text-xs"
                            >
                              <Checkbox
                                checked={selectedExternalProposalIds.has(entry.proposal.proposalId)}
                                onCheckedChange={(checked) => {
                                  setSelectedExternalProposalIds((prev) => {
                                    const next = new Set(prev);
                                    if (checked === true) next.add(entry.proposal.proposalId);
                                    else next.delete(entry.proposal.proposalId);
                                    return next;
                                  });
                                }}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="font-medium text-foreground">
                                  {entry.proposal.authorLabel} (
                                  {resolveMessage(
                                    EXTERNAL_PROPOSAL_ACTION_LABELS[entry.proposal.action],
                                  )}
                                  ):{" "}
                                </span>
                                <span className="text-muted-foreground">{entry.label}</span>
                              </span>
                            </label>
                          ))}
                        </div>
                        <Input
                          size="sm"
                          value={submitNote}
                          placeholder={gt`Optional note for Coordinator...`}
                          aria-label={gt`Submission note`}
                          onChange={(event) => setSubmitNote(event.target.value)}
                        />
                      </div>
                    </PopoverPopup>
                  </Popover>
                ) : null}

                <Button
                  size="xs"
                  variant="default"
                  disabled={
                    submittingFeedback ||
                    (submittableStickyIds.length === 0 && submittableProposalIds.length === 0)
                  }
                  onClick={() => void handleSubmitToCoordinator()}
                >
                  <SendIcon />
                  {submittingFeedback ? <T>Sending...</T> : <T>Send to Coordinator</T>}
                </Button>
              </div>
            ) : null}
          </div>

          {inspectorOpen ? (
            <ResizablePane
              resizable={true}
              storageKey="t3code.projectHub.canvasInspectorWidth"
              edge="left"
              defaultWidth={320}
              minWidth={260}
              maxWidth={520}
              contentMinWidth={320}
              resizeLabel={gt`Resize canvas inspector`}
              className="flex flex-col border-l border-border"
            >
              <ArtifactCanvasInspector
                environmentId={environmentId}
                workspaceRoot={workspaceRoot}
                viewingVersion={loaded.version.version}
                document={doc}
                selectedElementId={selectedElementId}
                editorMode={mode === "propose" ? "propose" : "edit"}
                readOnly={!canEdit}
                activeTab={inspectorTab}
                onActiveTabChange={setInspectorTab}
                onUpdateElement={handleUpdateElement}
                onDeleteElement={handleDeleteElement}
                canResolveProposal={canResolveProposal}
                resolvingProposalId={resolvingProposalId}
                onResolveProposal={handleResolveProposal}
                commentThreads={commentThreads}
                resolvedAnchors={resolvedAnchors}
                loadingComments={loadingComments}
                showResolvedComments={showResolvedComments}
                onToggleShowResolvedComments={onToggleShowResolvedComments}
                activeCommentId={activeCommentId}
                onFocusCommentThread={handleFocusCommentThread}
                pendingDraftAnchor={pendingDraftAnchor}
                submittingDraft={submittingDraft}
                onStartElementComment={onStartElementComment}
                onCancelDraft={onCancelDraft}
                onSubmitDraft={onSubmitDraft}
                onSubmitDocumentComment={onSubmitDocumentComment}
                submittingReplyAnchorId={submittingReplyAnchorId}
                resolvingAnchorId={resolvingAnchorId}
                canCreateComment={canCreateComment}
                canReplyComment={canReplyComment}
                canResolveComment={canResolveComment}
                onSubmitReply={onSubmitReply}
                onToggleResolveComment={onToggleResolveComment}
                moderatingCommentId={moderatingCommentId}
                onModerateComment={onModerateComment}
                canSyncShareComments={canSyncShareComments}
                syncingShareComments={syncingShareComments}
                onSyncShareComments={onSyncShareComments}
              />
            </ResizablePane>
          ) : null}
        </div>
      )}
    </div>
  );
}
