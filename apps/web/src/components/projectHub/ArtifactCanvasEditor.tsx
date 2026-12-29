import { useAtomValue } from "@effect/atom-react";
import type { ResolvedArtifactCommentAnchor } from "@t3tools/contracts/artifactCommentAnchors";
import type { ShareCommentModerationAction } from "@t3tools/contracts/artifactShares";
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
  type B3CanvasProposalDecision,
  type B3CanvasProposalMeta,
  type B3CanvasStickyElement,
  type CanvasLayoutAlgorithm,
} from "@t3tools/contracts/projectHubCanvas";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  GitBranchIcon,
  GitCompareIcon,
  GlobeIcon,
  LayoutGridIcon,
  PanelRightIcon,
  PencilIcon,
  RefreshCwIcon,
  SaveIcon,
  SendIcon,
  StickyNoteIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useTheme } from "../../hooks/useTheme";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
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
  createQuickStickyInDocument,
  parseCanvasAnchorSelector,
  prepareRestoredCanvasDocument,
} from "./canvasExcalidrawAdapter";
import type { ExcalidrawCanvasSurfaceProps } from "./ExcalidrawCanvasSurface";

const LazyExcalidrawCanvasSurface = lazy(() => import("./ExcalidrawCanvasSurface"));

const CANVAS_IDLE_AUTOSAVE_MS = 120_000;

export type CanvasEditorMode = "edit" | "propose" | "diff";

export type CanvasSaveState =
  | { readonly kind: "clean" }
  | { readonly kind: "dirty" }
  | { readonly kind: "saving" }
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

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

export interface ArtifactCanvasEditorProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string | undefined;
  readonly loaded: ProjectArtifactContent;
  readonly versions: ReadonlyArray<ProjectArtifactVersion>;
  readonly supportsCanvas: boolean;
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
  readonly idleAutoSaveMs?: number | undefined;
  readonly SurfaceComponent?: React.ComponentType<ExcalidrawCanvasSurfaceProps> | undefined;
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

export function ArtifactCanvasEditor(props: ArtifactCanvasEditorProps) {
  return (
    <ArtifactCanvasEditorInner
      key={`${props.loaded.artifact.id}:${props.loaded.version.version}`}
      {...props}
    />
  );
}

function ArtifactCanvasEditorInner({
  environmentId,
  projectId,
  workspaceRoot,
  loaded,
  versions,
  supportsCanvas,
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
  idleAutoSaveMs = CANVAS_IDLE_AUTOSAVE_MS,
  SurfaceComponent,
}: ArtifactCanvasEditorProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "light" ? "light" : "dark";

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

  const validatedInitial = validateCanvasDocument(loaded.content);
  const [doc, setDoc] = useState<B3CanvasDocumentV1 | null>(
    validatedInitial.ok ? validatedInitial.document : null,
  );
  const [externalSyncKey, setExternalSyncKey] = useState(0);
  const [mode, setMode] = useState<CanvasEditorMode>("edit");
  const [saveState, setSaveState] = useState<CanvasSaveState>({ kind: "clean" });
  const [dirtyRevision, setDirtyRevision] = useState(0);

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

  const isViewingLatest = loaded.version.version === loaded.artifact.currentVersion;
  const canEdit = supportsCanvas && canPublish && isViewingLatest;

  const docRef = useRef(doc);
  const saveStateRef = useRef(saveState);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps current draft document and save state readable from timers and keyboard shortcuts.
  useEffect(() => {
    docRef.current = doc;
    saveStateRef.current = saveState;
  }, [doc, saveState]);

  const applyLocalMutation = (nextDoc: B3CanvasDocumentV1, syncToSurface: boolean) => {
    setDoc(nextDoc);
    if (syncToSurface) {
      setExternalSyncKey((prev) => prev + 1);
    }
    setSaveState({ kind: "dirty" });
    setDirtyRevision((prev) => prev + 1);
  };

  const persistDocument = useStableCallback(
    async (
      targetDoc: B3CanvasDocumentV1,
      changeNote: string,
      opts?: { readonly silentSuccess?: boolean; readonly expectedVersion?: number },
    ): Promise<ProjectArtifactContent | null> => {
      setSaveState({ kind: "saving" });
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
          expectedVersion: opts?.expectedVersion ?? loaded.version.version,
        },
      });
      if (result._tag === "Success") {
        setSaveState({ kind: "clean" });
        onArtifactUpdated(result.value);
        if (!opts?.silentSuccess) {
          toastManager.add({
            type: "success",
            title: gt`Saved canvas version v${{ version: result.value.version.version }}`,
          });
        }
        return result.value;
      }
      const message = formatEnvironmentQueryError(result.cause, resolveMessage);
      if (isVersionConflictError(message)) {
        setSaveState({ kind: "conflict", message });
      } else {
        setSaveState({ kind: "error", message });
        toastManager.add({
          type: "error",
          title: gt`Failed to save canvas`,
          description: message,
        });
      }
      return null;
    },
  );

  // Decision 4A: 2-minute idle auto-checkpoint when dirty.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Schedules and cancels the 2-minute idle auto-checkpoint timer whenever local canvas edits occur.
  useEffect(() => {
    if (!canEdit || saveState.kind !== "dirty" || dirtyRevision === 0) return;
    const timer = window.setTimeout(() => {
      const current = docRef.current;
      if (!current || saveStateRef.current.kind !== "dirty") return;
      void persistDocument(current, "Auto-checkpoint", { silentSuccess: true });
    }, idleAutoSaveMs);
    return () => window.clearTimeout(timer);
  }, [canEdit, dirtyRevision, idleAutoSaveMs, persistDocument, saveState.kind]);

  const handleQuickAddSticky = useStableCallback(() => {
    if (!canEdit || !docRef.current) return;
    const { document: nextDoc, stickyId } = createQuickStickyInDocument(docRef.current, {
      attachedToId: selectedElementId,
    });
    applyLocalMutation(nextDoc, true);
    setSelectedElementId(stickyId);
    setInspectorTab("properties");
    setInspectorOpen(true);
    setFocusElementRequest((prev) => ({ elementId: stickyId, nonce: (prev?.nonce ?? 0) + 1 }));
  });

  // Keyboard shortcuts: P (toggle Propose mode), N (drop quick sticky).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers canvas keyboard shortcuts (P for Propose Mode, N for Quick Sticky) when focus is outside editable text inputs.
  useEffect(() => {
    if (!canEdit || mode === "diff") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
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
      if (key === "p") {
        event.preventDefault();
        setMode((prev) => (prev === "propose" ? "edit" : "propose"));
      } else if (key === "n") {
        event.preventDefault();
        handleQuickAddSticky();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canEdit, handleQuickAddSticky, mode]);

  if (!validatedInitial.ok || doc === null) {
    return (
      <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive-foreground">
        <T>
          This canvas artifact could not be parsed (
          <Var>{validatedInitial.ok ? "" : validatedInitial.message}</Var>).
        </T>
      </div>
    );
  }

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

  const handleManualCheckpoint = async () => {
    const note = checkpointNote.trim() || "Manual checkpoint";
    const saved = await persistDocument(doc, note);
    if (saved) {
      setCheckpointNote("");
      setSavePopoverOpen(false);
    }
  };

  const handleAutoLayout = async (algorithm: CanvasLayoutAlgorithm) => {
    if (!canLayout || layingOut) return;
    setLayingOut(true);
    let expectedVersion = loaded.version.version;
    if (saveState.kind === "dirty") {
      const saved = await persistDocument(doc, "Checkpoint before auto-layout", {
        silentSuccess: true,
      });
      if (!saved) {
        setLayingOut(false);
        return;
      }
      expectedVersion = saved.version.version;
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
    let expectedVersion = loaded.version.version;
    if (saveState.kind === "dirty") {
      const saved = await persistDocument(doc, "Save draft canvas feedback before submit", {
        silentSuccess: true,
      });
      if (!saved) {
        setSubmittingFeedback(false);
        return;
      }
      expectedVersion = saved.version.version;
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
    let expectedVersion = loaded.version.version;
    if (saveState.kind === "dirty") {
      const saved = await persistDocument(doc, "Save draft edits before resolving proposal", {
        silentSuccess: true,
      });
      if (!saved) {
        setResolvingProposalId(null);
        return;
      }
      expectedVersion = saved.version.version;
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

  const handleRestoreVersion = async (versionNumber: number, historicalDoc: B3CanvasDocumentV1) => {
    if (!canPublish || restoringVersion) return;
    setRestoringVersion(true);
    const prepared = prepareRestoredCanvasDocument(historicalDoc, doc);
    const saved = await persistDocument(prepared, `Restored from v${versionNumber}`, {
      expectedVersion: loaded.artifact.currentVersion,
    });
    setRestoringVersion(false);
    if (saved) {
      setMode("edit");
      onRequestReload();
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
    <div className="flex min-h-0 flex-1 flex-col">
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

          {/* Omit normal-state telemetry pill when clean; show only dirty/saving/conflict/error */}
          {saveState.kind === "dirty" ? (
            <Badge variant="warning" size="sm">
              <T>Unsaved changes</T>
            </Badge>
          ) : saveState.kind === "saving" ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Spinner size="sm" />
              <T>Saving...</T>
            </span>
          ) : saveState.kind === "conflict" ? (
            <Badge variant="destructive" size="sm">
              <T>Version conflict</T>
            </Badge>
          ) : saveState.kind === "error" ? (
            <Badge variant="destructive" size="sm">
              <T>Save failed</T>
            </Badge>
          ) : null}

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
                    variant={saveState.kind === "dirty" ? "default" : "outline"}
                    disabled={saveState.kind === "saving"}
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
                      disabled={saveState.kind === "saving"}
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

      {saveState.kind === "conflict" ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
        >
          <span>
            <T>
              This canvas was updated elsewhere (<Var>{saveState.message}</Var>). Reload to see the
              latest version.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={onRequestReload}>
            <RefreshCwIcon />
            <T>Reload latest</T>
          </Button>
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
                externalSyncKey={externalSyncKey}
                theme={theme}
                mode={mode === "propose" ? "propose" : "edit"}
                readOnly={!canEdit}
                focusElementRequest={focusElementRequest}
                onDocumentChange={(nextDoc) => {
                  setDoc(nextDoc);
                  setSaveState({ kind: "dirty" });
                  setDirtyRevision((prev) => prev + 1);
                }}
                onSelectElement={(elementId) => {
                  setSelectedElementId(elementId);
                }}
              />
            </Suspense>

            {canEdit && canSubmitProposals && hasDraftFeedback ? (
              <div
                role="region"
                aria-label={gt`Draft canvas feedback`}
                className="pointer-events-auto absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-card/95 px-3 py-1.5 text-xs shadow-md backdrop-blur-xs"
              >
                <span className="whitespace-nowrap text-foreground">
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
                                  {entry.proposal.authorLabel} ({entry.proposal.action}):{" "}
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
