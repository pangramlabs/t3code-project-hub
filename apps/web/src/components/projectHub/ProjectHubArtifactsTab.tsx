import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isArtifactStudioHtml,
  parseDeclaredStudioJsonSources,
  resolveArtifactBrowserPreviewUrl,
} from "@t3tools/shared/artifactStudio";
import type { ResolvedArtifactCommentAnchor } from "@t3tools/contracts/artifactCommentAnchors";
import type {
  ArtifactShareSummary,
  ShareCommentModerationAction,
} from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactKind,
  ProjectArtifactMeta,
  ProjectArtifactVersion,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileCodeIcon,
  Maximize2Icon,
  MessageSquareIcon,
  Minimize2Icon,
  MoreHorizontalIcon,
  MousePointerClickIcon,
  PanelRightIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { isElectron } from "../../env";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { elementPins, type ArtifactDraftSelector } from "./artifactElementComments";
import { ArtifactCanvasEditor } from "./ArtifactCanvasEditor";
import { ArtifactCanvasTemplateDialog } from "./ArtifactCanvasTemplateDialog";
import { ArtifactCommentRail } from "./ArtifactCommentRail";
import { ArtifactMarkdownAnnotator } from "./ArtifactMarkdownAnnotator";
import { ArtifactSharePopover } from "./ArtifactSharePopover";
import { ArtifactStudioFrame } from "./ArtifactStudioFrame";
import { ArtifactStudioTemplatePicker } from "./ArtifactStudioTemplatePicker";
import {
  artifactKindLabel,
  formatByteSize,
  formatHubTimestamp,
  formatJsonContent,
  HUB_DETAIL_MIN_WIDTH,
  HUB_LIST_DEFAULT_FRACTION,
  HUB_LIST_DEFAULT_WIDTH,
  HUB_LIST_MAX_WIDTH,
  HUB_LIST_MIN_WIDTH,
  parseCsvTokens,
  slugifyTitle,
  type ProjectHubArtifactCollectionFilter,
} from "./projectHubUtils";

type ArtifactKindFilter = "all" | ProjectArtifactKind;
type ArtifactCollectionFilter = ProjectHubArtifactCollectionFilter;

const ARTIFACT_COLLECTIONS: ReadonlyArray<{
  readonly value: ArtifactCollectionFilter;
  readonly label: string | Msg;
}> = [
  { value: "active", label: msg({ context: "artifact collection filter" })`Active` },
  { value: "shared", label: msg({ context: "artifact collection filter" })`Shared` },
  { value: "archived", label: msg({ context: "artifact collection filter" })`Archived` },
];

function sortArtifacts(
  artifacts: ReadonlyArray<ProjectArtifactMeta>,
): ReadonlyArray<ProjectArtifactMeta> {
  return [...artifacts].toSorted((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

type CommentState =
  | { readonly mode: "interact" }
  | { readonly mode: "commenting"; readonly artifactId: string; readonly artifactVersion: number }
  | {
      readonly mode: "draft";
      readonly artifactId: string;
      readonly artifactVersion: number;
      readonly selector: ArtifactDraftSelector;
    };

interface ArtifactCommentsState {
  readonly artifactId: string | null;
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly activeAnchorId: string | null;
}

const NO_COMMENT_THREADS: ReadonlyArray<ProjectArtifactCommentThread> = [];
const COMMENTS_RAIL_DEFAULT_WIDTH = 340;
const COMMENTS_RAIL_MIN_WIDTH = 260;
const COMMENTS_RAIL_MAX_WIDTH = 560;

function upsertArtifactCommentThread(
  threads: ReadonlyArray<ProjectArtifactCommentThread>,
  thread: ProjectArtifactCommentThread,
): ReadonlyArray<ProjectArtifactCommentThread> {
  const index = threads.findIndex((existing) => existing.anchor.id === thread.anchor.id);
  if (index === -1) return [...threads, thread];
  return threads.map((existing, i) => (i === index ? thread : existing));
}

const ARTIFACT_KINDS: ReadonlyArray<{
  readonly value: ProjectArtifactKind;
  readonly label: string;
}> = [
  { value: "markdown", label: msg("Markdown") },
  { value: "html", label: msg("HTML") },
  { value: "json", label: msg("JSON") },
  { value: "canvas", label: msg("Canvas") },
  { value: "code_ref", label: msg("Code Ref") },
  { value: "file_ref", label: msg("File Ref") },
  { value: "image", label: msg("Image") },
];

const MANUAL_PUBLISH_ARTIFACT_KINDS = ARTIFACT_KINDS.filter((kind) => kind.value !== "canvas");

export interface ActiveArtifactContext {
  readonly artifactId: string;
  readonly version: number | null;
  readonly authorThreadId: ThreadId | null;
}

export function ProjectHubArtifactsTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
  requestedArtifactId,
  requestedCollection,
  requestedCollectionNonce = 0,
  openShareRequest = false,
  onConsumeOpenShareRequest,
  openNewCanvasRequest = false,
  onConsumeOpenNewCanvasRequest,
  expanded,
  onExpandedChange,
  showCoordinatorInExpanded = false,
  onToggleCoordinatorInExpanded,
  canToggleCoordinatorInExpanded = false,
  expandedChatIsWorkerThread = false,
  onActiveArtifactContextChange,
  onOpenThread,
  onOpenThreadRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly requestedArtifactId?: string | null;
  readonly requestedCollection?: ArtifactCollectionFilter | undefined;
  readonly requestedCollectionNonce?: number | undefined;
  readonly openShareRequest?: boolean | undefined;
  readonly onConsumeOpenShareRequest?: (() => void) | undefined;
  readonly openNewCanvasRequest?: boolean | undefined;
  readonly onConsumeOpenNewCanvasRequest?: (() => void) | undefined;
  readonly expanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
  readonly showCoordinatorInExpanded?: boolean | undefined;
  readonly onToggleCoordinatorInExpanded?: (() => void) | undefined;
  readonly canToggleCoordinatorInExpanded?: boolean | undefined;
  readonly expandedChatIsWorkerThread?: boolean | undefined;
  readonly onActiveArtifactContextChange?:
    | ((context: ActiveArtifactContext | null) => void)
    | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
  readonly onOpenThreadRef?: ((ref: ScopedThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const serverConfigs = useServerConfigs();
  const supportsCanvas =
    serverConfigs.get(environmentId)?.environment.capabilities.projectHubCanvas === true;
  const supportsCanvasLive =
    supportsCanvas &&
    serverConfigs.get(environmentId)?.environment.capabilities.projectHubCanvasLive === true;
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const notifyActiveArtifactContext = useStableCallback((context: ActiveArtifactContext | null) => {
    onActiveArtifactContextChange?.(context);
  });
  const { fits: splitFits, observeRow: observeSplitRow } = useSplitFits(
    HUB_LIST_MIN_WIDTH + HUB_DETAIL_MIN_WIDTH,
  );
  const [localExpanded, setLocalExpanded] = useState(false);
  const expandButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusOnCollapseRef = useRef(false);
  const isExpanded = expanded ?? localExpanded;
  const setExpanded = (next: boolean) => {
    if (onExpandedChange) {
      onExpandedChange(next);
    } else {
      setLocalExpanded(next);
    }
  };
  const exitExpanded = useStableCallback(() => {
    restoreFocusOnCollapseRef.current = true;
    setExpanded(false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restores keyboard focus to the Expand button after exiting expanded view via Escape or Collapse.
  useEffect(() => {
    if (isExpanded || !restoreFocusOnCollapseRef.current) return;
    restoreFocusOnCollapseRef.current = false;
    expandButtonRef.current?.focus();
  }, [isExpanded]);

  const activeArtifacts = sortArtifacts(snapshot.artifacts.filter((a) => a.archivedAt === null));
  const snapshotArchivedArtifacts = sortArtifacts(
    snapshot.artifacts.filter((a) => a.archivedAt !== null),
  );

  const [collection, setCollection] = useState<ArtifactCollectionFilter>(
    requestedCollection ?? "active",
  );
  const [sharesRefreshNonce, setSharesRefreshNonce] = useState(0);
  const [pendingShareArtifactId, setPendingShareArtifactId] = useState<string | null>(null);
  const consumePendingShare = useStableCallback(() => setPendingShareArtifactId(null));
  const [syncedCollectionNonce, setSyncedCollectionNonce] = useState(requestedCollectionNonce);
  if (syncedCollectionNonce !== requestedCollectionNonce) {
    setSyncedCollectionNonce(requestedCollectionNonce);
    if (requestedCollection !== undefined) {
      setCollection(requestedCollection);
      if (requestedCollection === "shared") {
        setSharesRefreshNonce((prev) => prev + 1);
      }
    }
  }
  const [copyingShareArtifactId, setCopyingShareArtifactId] = useState<string | null>(null);
  const [revokingShareArtifactId, setRevokingShareArtifactId] = useState<string | null>(null);
  const [archivedArtifacts, setArchivedArtifacts] =
    useState<ReadonlyArray<ProjectArtifactMeta> | null>(null);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const [archivedError, setArchivedError] = useState<string | null>(null);
  const [archivedRefreshNonce, setArchivedRefreshNonce] = useState(0);
  const [archivingArtifactId, setArchivingArtifactId] = useState<string | null>(null);

  const [filterText, setFilterText] = useState("");
  const [kindFilter, setKindFilter] = useState<ArtifactKindFilter>("all");
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(
    () => requestedArtifactId ?? activeArtifacts[0]?.id ?? null,
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [rawView, setRawView] = useState(false);

  const [loaded, setLoaded] = useState<ProjectArtifactContent | null>(null);
  const [versions, setVersions] = useState<ReadonlyArray<ProjectArtifactVersion>>([]);
  const [loadingContent, setLoadingContent] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contentReloadNonce, setContentReloadNonce] = useState(0);
  const canvasFlushRef = useRef<(() => void) | null>(null);
  const [pinningArtifactId, setPinningArtifactId] = useState<string | null>(null);
  const [openingInBrowser, setOpeningInBrowser] = useState(false);
  const [blockedPreviewState, setBlockedPreviewState] = useState<{
    readonly url: string;
    readonly reason: "popup_blocked" | "open_failed";
  } | null>(null);

  const [showPublishForm, setShowPublishForm] = useState(false);
  const [pubTitle, setPubTitle] = useState("");
  const [pubSlug, setPubSlug] = useState("");
  const [pubKind, setPubKind] = useState<ProjectArtifactKind>("markdown");
  const [pubTags, setPubTags] = useState("");
  const [pubSummary, setPubSummary] = useState("");
  const [pubChangeNote, setPubChangeNote] = useState("");
  const [pubContent, setPubContent] = useState("");
  const [publishing, setPublishing] = useState(false);

  // Keyed by the selection that loaded them so late responses for another artifact are dropped.
  const [comments, setComments] = useState<ArtifactCommentsState>(() => ({
    artifactId: selectedArtifactId,
    threads: NO_COMMENT_THREADS,
    activeAnchorId: null,
  }));
  const [loadingComments, setLoadingComments] = useState(false);
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  // Without a choice for the selected artifact, the rail opens only when it has comment threads.
  const [commentsPaneChoice, setCommentsPaneChoice] = useState<{
    readonly artifactId: string | null;
    readonly open: boolean;
  } | null>(null);
  const { fits: commentsRailFits, observeRow: observeCommentsRailRow } = useSplitFits(
    COMMENTS_RAIL_MIN_WIDTH + HUB_DETAIL_MIN_WIDTH,
  );
  const commentsRailRef = useRef<HTMLDivElement | null>(null);
  const [narrowPaneView, setNarrowPaneView] = useState<"document" | "comments">("document");
  const [scrollTarget, setScrollTarget] = useState<{
    readonly threadId: string;
    readonly nonce: number;
  } | null>(null);
  const [commentState, setCommentState] = useState<CommentState>({ mode: "interact" });
  const activeComment =
    commentState.mode !== "interact" &&
    commentState.artifactId === loaded?.artifact.id &&
    commentState.artifactVersion === loaded.version.version &&
    !rawView
      ? commentState
      : null;
  const pendingDraft = activeComment?.mode === "draft" ? activeComment : null;
  const [missingElements, setMissingElements] = useState<ReadonlySet<string>>(() => new Set());
  const [resolvedAnchors, setResolvedAnchors] = useState<
    ReadonlyMap<string, ResolvedArtifactCommentAnchor>
  >(() => new Map());
  const [submittingDraft, setSubmittingDraft] = useState(false);
  const [submittingReplyAnchorId, setSubmittingReplyAnchorId] = useState<string | null>(null);
  const [resolvingAnchorId, setResolvingAnchorId] = useState<string | null>(null);
  const [moderatingCommentId, setModeratingCommentId] = useState<string | null>(null);
  const [syncingShareComments, setSyncingShareComments] = useState(false);
  const [commentsRefreshNonce, setCommentsRefreshNonce] = useState(0);
  const [sharesByArtifactId, setSharesByArtifactId] = useState<
    ReadonlyMap<string, ArtifactShareSummary>
  >(() => new Map());
  const sharesByArtifactIdRef = useRef<ReadonlyMap<string, ArtifactShareSummary>>(new Map());
  const [shareRelayConnected, setShareRelayConnected] = useState(false);

  const canCreateComment = useAtomValue(
    serverEnvironment.projectHubArtifactCreateComment.permissionAtom(environmentId),
  );
  const canReplyComment = useAtomValue(
    serverEnvironment.projectHubArtifactReplyComment.permissionAtom(environmentId),
  );
  const canResolveComment = useAtomValue(
    serverEnvironment.projectHubArtifactResolveComment.permissionAtom(environmentId),
  );
  const canSyncShareComments = useAtomValue(
    serverEnvironment.projectHubArtifactShareSyncComments.permissionAtom(environmentId),
  );
  const canModerateShareComment = useAtomValue(
    serverEnvironment.projectHubArtifactShareModerateComment.permissionAtom(environmentId),
  );

  const canPublish = useAtomValue(
    serverEnvironment.projectHubArtifactPublish.permissionAtom(environmentId),
  );
  const canPin = useAtomValue(
    serverEnvironment.projectHubArtifactPin.permissionAtom(environmentId),
  );
  const canArchive = useAtomValue(
    serverEnvironment.projectHubArtifactArchive.permissionAtom(environmentId),
  );
  const canOpenInBrowser = useAtomValue(
    serverEnvironment.projectHubArtifactBrowserPreviewUrl.permissionAtom(environmentId),
  );
  const canListShares = useAtomValue(
    serverEnvironment.projectHubArtifactShareList.permissionAtom(environmentId),
  );
  const canReadShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareGet.permissionAtom(environmentId),
  );
  const canRevokeShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareRevoke.permissionAtom(environmentId),
  );
  const getShareCommand = useAtomCommand(serverEnvironment.projectHubArtifactShareGet, {
    reportFailure: false,
  });
  const revokeShareCommand = useAtomCommand(serverEnvironment.projectHubArtifactShareRevoke, {
    reportFailure: false,
  });
  const publishArtifact = useAtomCommand(serverEnvironment.projectHubArtifactPublish, {
    reportFailure: false,
  });
  const pinArtifact = useAtomCommand(serverEnvironment.projectHubArtifactPin, {
    reportFailure: false,
  });
  const archiveArtifact = useAtomCommand(serverEnvironment.projectHubArtifactArchive, {
    reportFailure: false,
  });
  const createBrowserPreviewUrl = useAtomCommand(
    serverEnvironment.projectHubArtifactBrowserPreviewUrl,
    {
      reportFailure: false,
    },
  );
  const createArtifactComment = useAtomCommand(serverEnvironment.projectHubArtifactCreateComment, {
    reportFailure: false,
  });
  const replyArtifactComment = useAtomCommand(serverEnvironment.projectHubArtifactReplyComment, {
    reportFailure: false,
  });
  const resolveArtifactComment = useAtomCommand(
    serverEnvironment.projectHubArtifactResolveComment,
    {
      reportFailure: false,
    },
  );
  const syncShareCommentsCommand = useAtomCommand(
    serverEnvironment.projectHubArtifactShareSyncComments,
    {
      reportFailure: false,
    },
  );
  const moderateShareCommentCommand = useAtomCommand(
    serverEnvironment.projectHubArtifactShareModerateComment,
    {
      reportFailure: false,
    },
  );

  const selectedInSnapshot =
    selectedArtifactId !== null &&
    snapshot.artifacts.some((artifact) => artifact.id === selectedArtifactId);
  const shouldSyncArchivedMetadata =
    collection === "archived" ||
    collection === "shared" ||
    (selectedArtifactId !== null && !selectedInSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps archived artifact metadata fresh when viewing Archived or inspecting an artifact absent from the active snapshot.
  useEffect(() => {
    if (!shouldSyncArchivedMetadata || snapshot.revision < 0 || archivedRefreshNonce < 0) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactList,
        {
          environmentId,
          input: { projectId, archivedOnly: true },
        },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        setArchivedArtifacts(sortArtifacts(result.value.artifacts));
        setArchivedError(null);
      } else {
        setArchivedError(formatEnvironmentQueryError(result.cause, resolveMessage));
      }
      setLoadingArchived(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    resolveMessage,
    registry,
    environmentId,
    projectId,
    shouldSyncArchivedMetadata,
    snapshot.revision,
    archivedRefreshNonce,
  ]);

  const handleShareChanged = useStableCallback(
    (artifactId: string, nextShare: ArtifactShareSummary | null) => {
      const prevShare = sharesByArtifactIdRef.current.get(artifactId) ?? null;
      const shareIdentityChanged = (prevShare?.shareId ?? null) !== (nextShare?.shareId ?? null);
      const next = new Map(sharesByArtifactIdRef.current);
      if (nextShare === null) {
        next.delete(artifactId);
      } else {
        next.set(artifactId, nextShare);
      }
      sharesByArtifactIdRef.current = next;
      setSharesByArtifactId(next);
      if (shareIdentityChanged && artifactId === selectedArtifactId) {
        setCommentsRefreshNonce((prev) => prev + 1);
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches active artifact shares on mount and whenever the Shared filter is selected so badges, popovers, and quick actions stay fresh
  useEffect(() => {
    if (!canListShares || sharesRefreshNonce < 0) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactShareList,
        {
          environmentId,
          input: { projectId },
        },
        { reportFailure: false },
      );
      if (cancelled || result._tag !== "Success") return;
      setShareRelayConnected(result.value.relayConnected);
      const nextMap = new Map(
        result.value.shares.map((share) => [share.artifactId, share] as const),
      );
      sharesByArtifactIdRef.current = nextMap;
      setSharesByArtifactId(nextMap);
    })();
    return () => {
      cancelled = true;
    };
  }, [canListShares, environmentId, projectId, registry, sharesRefreshNonce]);

  const effectiveArchivedArtifacts = archivedArtifacts ?? snapshotArchivedArtifacts;
  const sharedArtifacts = (() => {
    const byId = new Map<string, ProjectArtifactMeta>();
    for (const artifact of activeArtifacts) {
      if (sharesByArtifactId.has(artifact.id)) byId.set(artifact.id, artifact);
    }
    for (const artifact of effectiveArchivedArtifacts) {
      if (sharesByArtifactId.has(artifact.id) && !byId.has(artifact.id)) {
        byId.set(artifact.id, artifact);
      }
    }
    return [...byId.values()].toSorted((a, b) => {
      const shareA = sharesByArtifactId.get(a.id);
      const shareB = sharesByArtifactId.get(b.id);
      return (shareB?.updatedAt ?? b.updatedAt).localeCompare(shareA?.updatedAt ?? a.updatedAt);
    });
  })();
  const collectionArtifacts =
    collection === "archived"
      ? effectiveArchivedArtifacts
      : collection === "shared"
        ? sharedArtifacts
        : activeArtifacts;

  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredArtifacts = collectionArtifacts.filter((artifact) => {
    if (kindFilter !== "all" && artifact.kind !== kindFilter) return false;
    if (!normalizedFilter) return true;
    return (
      artifact.title.toLowerCase().includes(normalizedFilter) ||
      artifact.slug.toLowerCase().includes(normalizedFilter) ||
      artifact.summary.toLowerCase().includes(normalizedFilter) ||
      artifact.tags.some((tag) => tag.toLowerCase().includes(normalizedFilter))
    );
  });

  const selectedMeta =
    selectedArtifactId === null
      ? null
      : (collectionArtifacts.find((a) => a.id === selectedArtifactId) ??
        activeArtifacts.find((a) => a.id === selectedArtifactId) ??
        effectiveArchivedArtifacts.find((a) => a.id === selectedArtifactId) ??
        null);
  const commentThreads =
    comments.artifactId === selectedArtifactId ? comments.threads : NO_COMMENT_THREADS;
  const activeCommentId = comments.activeAnchorId;
  const setActiveCommentId = (anchorId: string | null) => {
    setComments((prev) =>
      prev.activeAnchorId === anchorId ? prev : { ...prev, activeAnchorId: anchorId },
    );
  };
  const mergeCommentThread = (
    scopeArtifactId: string | null,
    thread: ProjectArtifactCommentThread,
    options?: { readonly activate?: boolean },
  ) => {
    setComments((prev) => {
      if (scopeArtifactId === null || prev.artifactId !== scopeArtifactId) return prev;
      return {
        ...prev,
        threads: upsertArtifactCommentThread(prev.threads, thread),
        activeAnchorId: options?.activate ? thread.anchor.id : prev.activeAnchorId,
      };
    });
  };
  const latestKnownVersion = Math.max(
    selectedMeta?.currentVersion ?? 0,
    loaded?.artifact.id === selectedArtifactId ? loaded.artifact.currentVersion : 0,
  );
  const effectiveVersion =
    selectedVersion === null
      ? latestKnownVersion > 0
        ? latestKnownVersion
        : null
      : selectedVersion;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected artifact content and version history from server RPCs.
  useEffect(() => {
    if (selectedArtifactId === null || contentReloadNonce < 0) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const [contentRes, historyRes] = await Promise.all([
        runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactRead,
          {
            environmentId,
            input: {
              projectId,
              artifactIdOrSlug: selectedArtifactId,
              ...(effectiveVersion !== null ? { version: effectiveVersion } : {}),
            },
          },
          { reportFailure: false },
        ),
        runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactHistory,
          {
            environmentId,
            input: { projectId, artifactId: selectedArtifactId },
          },
          { reportFailure: false },
        ),
      ]);
      if (cancelled) return;
      if (contentRes._tag === "Success") {
        setLoaded(contentRes.value);
        setLoadError(null);
        notifyActiveArtifactContext({
          artifactId: contentRes.value.artifact.id,
          version: contentRes.value.version.version,
          authorThreadId:
            contentRes.value.version.createdByThreadId ?? contentRes.value.artifact.sourceThreadId,
        });
      } else {
        setLoaded(null);
        setLoadError(formatEnvironmentQueryError(contentRes.cause, resolveMessage));
      }
      if (historyRes._tag === "Success") {
        setVersions(historyRes.value.versions);
      }
      setLoadingContent(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    resolveMessage,
    registry,
    environmentId,
    projectId,
    selectedArtifactId,
    effectiveVersion,
    contentReloadNonce,
    notifyActiveArtifactContext,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads and live-refreshes inline and document artifact comment threads (including owner-visible hidden external comments) when selection or hub revision updates.
  useEffect(() => {
    if (selectedArtifactId === null || snapshot.revision < 0 || commentsRefreshNonce < 0) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactListComments,
        {
          environmentId,
          input: {
            projectId,
            artifactId: selectedArtifactId,
            includeResolved: true,
            includeHidden: true,
          },
        },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        const loadedThreads = result.value.comments;
        setComments((prev) => ({
          artifactId: selectedArtifactId,
          threads: loadedThreads,
          activeAnchorId: prev.artifactId === selectedArtifactId ? prev.activeAnchorId : null,
        }));
      }
      setLoadingComments(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    registry,
    environmentId,
    projectId,
    selectedArtifactId,
    snapshot.revision,
    commentsRefreshNonce,
  ]);

  const handleSelectArtifact = (artifactId: string) => {
    if (artifactId !== selectedArtifactId) {
      canvasFlushRef.current?.();
    }
    const nextMeta =
      collectionArtifacts.find((a) => a.id === artifactId) ??
      activeArtifacts.find((a) => a.id === artifactId) ??
      effectiveArchivedArtifacts.find((a) => a.id === artifactId) ??
      null;
    notifyActiveArtifactContext({
      artifactId,
      version: null,
      authorThreadId: nextMeta?.sourceThreadId ?? null,
    });
    setLoadingContent(true);
    setLoadingComments(true);
    setSelectedArtifactId(artifactId);
    setSelectedVersion(null);
    setRawView(false);
    setBlockedPreviewState(null);
    setComments({ artifactId, threads: NO_COMMENT_THREADS, activeAnchorId: null });
    setCommentState({ mode: "interact" });
    setResolvedAnchors(new Map());
    setNarrowPaneView("document");
  };

  const handleAnchorsResolved = (resolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor>) => {
    setResolvedAnchors((prev) => {
      if (prev.size === resolved.size) {
        let identical = true;
        for (const [id, nextVal] of resolved) {
          const prevVal = prev.get(id);
          if (
            prevVal === undefined ||
            prevVal.status !== nextVal.status ||
            prevVal.startOffset !== nextVal.startOffset ||
            prevVal.endOffset !== nextVal.endOffset ||
            prevVal.matchKind !== nextVal.matchKind
          ) {
            identical = false;
            break;
          }
        }
        if (identical) return prev;
      }
      return resolved;
    });
  };

  const handleStartComment = (selector: ArtifactDraftSelector) => {
    if (loaded === null || !canCreateComment) return;
    setCommentState({
      mode: "draft",
      artifactId: loaded.artifact.id,
      artifactVersion: loaded.version.version,
      selector,
    });
    setActiveCommentId(null);
    setCommentsPaneChoice({ artifactId: selectedArtifactId, open: true });
    setNarrowPaneView("comments");
  };

  const handleSelectHighlight = (anchorId: string) => {
    const selectThread = () => {
      setActiveCommentId(anchorId);
      setCommentsPaneChoice({ artifactId: selectedArtifactId, open: true });
      setNarrowPaneView("comments");
    };
    if (commentsRailFits && loaded?.artifact.kind !== "html") {
      selectThread();
      return;
    }
    // A tight pane hides the document, and the focused highlight with it, so focus follows the thread.
    flushSync(selectThread);
    const rail = commentsRailRef.current;
    const card = rail?.querySelector<HTMLElement>(
      `[data-artifact-comment-card="${CSS.escape(anchorId)}"] button`,
    );
    (card ?? rail)?.focus();
  };

  const handleFocusThreadCard = (anchorId: string) => {
    setActiveCommentId(anchorId);
    if (missingElements.has(anchorId)) return;
    setScrollTarget((prev) => ({ threadId: anchorId, nonce: (prev?.nonce ?? 0) + 1 }));
    setNarrowPaneView("document");
  };

  const handleSubmitDraft = async (body: string): Promise<boolean> => {
    if (loaded === null || !canCreateComment || pendingDraft === null) {
      return false;
    }
    const draft = pendingDraft;
    setSubmittingDraft(true);
    const result = await createArtifactComment({
      environmentId,
      input: {
        projectId,
        artifactId: draft.artifactId,
        artifactVersion: draft.artifactVersion,
        ...(draft.selector.elementSelector
          ? { anchorKind: "element" as const, elementSelector: draft.selector.elementSelector }
          : {}),
        quote: draft.selector.quote,
        prefixContext: draft.selector.prefixContext,
        suffixContext: draft.selector.suffixContext,
        startOffset: draft.selector.startOffset,
        endOffset: draft.selector.endOffset,
        body,
      },
    });
    setSubmittingDraft(false);
    if (result._tag === "Success") {
      mergeCommentThread(draft.artifactId, result.value, { activate: true });
      setCommentState((prev) => (prev === draft ? { mode: "interact" } : prev));
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt`Failed to add inline comment`,
      description: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
    return false;
  };

  const handleSubmitDocumentComment = async (body: string): Promise<boolean> => {
    if (loaded === null || !canCreateComment) {
      return false;
    }
    const targetArtifactId = loaded.artifact.id;
    setSubmittingDraft(true);
    const result = await createArtifactComment({
      environmentId,
      input: {
        projectId,
        artifactId: targetArtifactId,
        artifactVersion: loaded.version.version,
        anchorKind: "document",
        quote: "",
        startOffset: 0,
        endOffset: 0,
        body,
      },
    });
    setSubmittingDraft(false);
    if (result._tag === "Success") {
      mergeCommentThread(targetArtifactId, result.value, { activate: true });
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt`Failed to add comment`,
      description: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
    return false;
  };

  const handleSubmitReply = async (anchorId: string, body: string): Promise<boolean> => {
    const scopeArtifactId = selectedArtifactId;
    const targetThread = commentThreads.find((t) => t.anchor.id === anchorId);
    const publishToShare = targetThread?.sharedThread?.shareActive === true;
    setSubmittingReplyAnchorId(anchorId);
    const result = await replyArtifactComment({
      environmentId,
      input: {
        projectId,
        anchorId,
        body,
        ...(publishToShare ? { publishToShare: true } : {}),
      },
    });
    setSubmittingReplyAnchorId(null);
    if (result._tag === "Success") {
      mergeCommentThread(scopeArtifactId, result.value);
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt`Failed to reply to comment`,
      description: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
    return false;
  };

  const handleSyncShareComments = async (): Promise<void> => {
    if (selectedArtifactId === null || syncingShareComments) return;
    setSyncingShareComments(true);
    const result = await syncShareCommentsCommand({
      environmentId,
      input: {
        projectId,
        artifactId: selectedArtifactId,
      },
    });
    setSyncingShareComments(false);
    if (result._tag === "Success") {
      setCommentsRefreshNonce((prev) => prev + 1);
      if (result.value.syncedCount > 0) {
        toastManager.add({
          type: "success",
          title: gt`Synced ${{ count: result.value.syncedCount }} external comments`,
        });
      }
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to sync shared comments`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleModerateShareComment = async (
    cloudCommentId: string,
    action: ShareCommentModerationAction,
  ): Promise<void> => {
    if (selectedArtifactId === null || moderatingCommentId !== null) return;
    setModeratingCommentId(cloudCommentId);
    const result = await moderateShareCommentCommand({
      environmentId,
      input: {
        projectId,
        artifactId: selectedArtifactId,
        cloudCommentId,
        action,
      },
    });
    setModeratingCommentId(null);
    if (result._tag === "Success") {
      setCommentsRefreshNonce((prev) => prev + 1);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to moderate shared comment`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleToggleResolve = async (anchorId: string, resolved: boolean): Promise<void> => {
    const scopeArtifactId = selectedArtifactId;
    setResolvingAnchorId(anchorId);
    const result = await resolveArtifactComment({
      environmentId,
      input: {
        projectId,
        anchorId,
        resolved,
      },
    });
    setResolvingAnchorId(null);
    if (result._tag === "Success") {
      mergeCommentThread(scopeArtifactId, result.value);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update comment status`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleVersionChange = (versionStr: string | null) => {
    if (versionStr === null) return;
    const parsed = Number.parseInt(versionStr, 10);
    if (Number.isNaN(parsed)) return;
    canvasFlushRef.current?.();
    if (loaded?.artifact.kind !== "canvas") {
      setLoadingContent(true);
    }
    setSelectedVersion(latestKnownVersion > 0 && parsed === latestKnownVersion ? null : parsed);
    setBlockedPreviewState(null);
    setCommentState({ mode: "interact" });
  };

  const handleSelectCollection = (nextCollection: ArtifactCollectionFilter) => {
    if (nextCollection === "archived") {
      if (collection === "archived" && loadingArchived) return;
      setCollection("archived");
      setLoadingArchived(true);
      setArchivedError(null);
      setArchivedRefreshNonce((prev) => prev + 1);
      return;
    }
    if (nextCollection === "shared") {
      setCollection("shared");
      setSharesRefreshNonce((prev) => prev + 1);
      return;
    }
    if (collection === nextCollection) return;
    setCollection(nextCollection);
  };

  const handleRetryArchived = () => {
    if (loadingArchived) return;
    setLoadingArchived(true);
    setArchivedError(null);
    setArchivedRefreshNonce((prev) => prev + 1);
  };

  const handleTogglePin = async (target?: ProjectArtifactMeta) => {
    const meta = target ?? fresherLoadedMeta ?? selectedMeta ?? loaded?.artifact;
    if (!meta || !canPin || pinningArtifactId !== null) return;
    setPinningArtifactId(meta.id);
    const result = await pinArtifact({
      environmentId,
      input: {
        projectId,
        artifactId: meta.id,
        pinned: !meta.pinned,
      },
    });
    setPinningArtifactId(null);
    if (result._tag === "Success") {
      const updated = result.value;
      setLoaded((prev) =>
        prev && prev.artifact.id === updated.id ? { ...prev, artifact: updated } : prev,
      );
      setArchivedArtifacts((prev) =>
        prev === null
          ? null
          : prev.some((item) => item.id === updated.id)
            ? sortArtifacts(prev.map((item) => (item.id === updated.id ? updated : item)))
            : prev,
      );
      toastManager.add({
        type: "success",
        title: updated.pinned ? gt`Artifact pinned` : gt`Artifact unpinned`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update pin state`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSetArchived = async (artifactId: string, archived: boolean) => {
    if (!canArchive || archivingArtifactId !== null) return;
    setArchivingArtifactId(artifactId);
    const result = await archiveArtifact({
      environmentId,
      input: {
        projectId,
        artifactId,
        archived,
      },
    });
    setArchivingArtifactId(null);
    if (result._tag === "Success") {
      const updated = result.value;
      setLoaded((prev) =>
        prev && prev.artifact.id === updated.id ? { ...prev, artifact: updated } : prev,
      );
      setArchivedArtifacts((prev) => {
        const base = prev ?? snapshotArchivedArtifacts;
        return archived
          ? sortArtifacts([updated, ...base.filter((item) => item.id !== updated.id)])
          : base.filter((item) => item.id !== updated.id);
      });
      toastManager.add({
        type: "success",
        title: archived ? gt`Artifact archived` : gt`Artifact restored`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: archived ? gt`Failed to archive artifact` : gt`Failed to restore artifact`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handlePublish = async () => {
    const trimmedTitle = pubTitle.trim();
    const trimmedSlug = (pubSlug.trim() || slugifyTitle(trimmedTitle)).trim();
    if (!trimmedTitle || !trimmedSlug) {
      toastManager.add({ type: "error", title: gt`Enter an artifact title and slug` });
      return;
    }
    const tags = parseCsvTokens(pubTags);
    setPublishing(true);
    const result = await publishArtifact({
      environmentId,
      input: {
        projectId,
        slug: trimmedSlug,
        title: trimmedTitle,
        kind: pubKind,
        summary: pubSummary.trim(),
        ...(tags.length > 0 ? { tags } : {}),
        content: pubContent,
        ...(pubChangeNote.trim() ? { changeNote: pubChangeNote.trim() } : {}),
      },
    });
    setPublishing(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Published ${{ title: result.value.artifact.title }} (v${{ version: result.value.version.version }})`,
      });
      const publishedId = result.value.artifact.id;
      setLoaded(result.value);
      setSelectedArtifactId(publishedId);
      notifyActiveArtifactContext({
        artifactId: publishedId,
        version: result.value.version.version,
        authorThreadId:
          result.value.version.createdByThreadId ?? result.value.artifact.sourceThreadId,
      });
      setComments((prev) =>
        prev.artifactId === publishedId
          ? prev
          : { artifactId: publishedId, threads: NO_COMMENT_THREADS, activeAnchorId: null },
      );
      setSelectedVersion(null);
      setCommentState({ mode: "interact" });
      setShowPublishForm(false);
      setPubTitle("");
      setPubSlug("");
      setPubTags("");
      setPubSummary("");
      setPubChangeNote("");
      setPubContent("");
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to publish artifact`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const fresherLoadedMeta =
    loaded !== null &&
    loaded.artifact.id === selectedArtifactId &&
    (selectedMeta === null || loaded.artifact.updatedAt >= selectedMeta.updatedAt)
      ? loaded.artifact
      : null;
  const elementMode =
    loaded?.artifact.kind === "html" && canCreateComment
      ? (activeComment?.mode ?? "interact")
      : "interact";
  const cancelElementComment = useStableCallback(() => {
    setCommentState({ mode: "interact" });
    setNarrowPaneView("document");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Exits expanded artifact view on Escape when focus is outside editable inputs and open dialogs or popups.
  useEffect(() => {
    if (!isExpanded && elementMode === "interact") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (elementMode !== "interact") {
        event.preventDefault();
        event.stopPropagation();
        cancelElementComment();
        return;
      }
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
      event.preventDefault();
      exitExpanded();
    };
    const capture = elementMode !== "interact";
    window.addEventListener("keydown", handleKeyDown, capture);
    return () => window.removeEventListener("keydown", handleKeyDown, capture);
  }, [isExpanded, exitExpanded, elementMode, cancelElementComment]);

  const handleOpenInBrowser = async () => {
    const targetArtifact = fresherLoadedMeta ?? selectedMeta ?? loaded?.artifact ?? null;
    if (
      targetArtifact === null ||
      targetArtifact.kind !== "html" ||
      openingInBrowser ||
      !canOpenInBrowser
    ) {
      return;
    }
    if (httpBaseUrl === null) {
      toastManager.add({
        type: "error",
        title: gt`Failed to open artifact in browser`,
        description: gt`The environment HTTP endpoint is unavailable.`,
      });
      return;
    }
    setBlockedPreviewState(null);
    setOpeningInBrowser(true);

    const useDesktopShell =
      isElectron || (typeof window !== "undefined" && window.desktopBridge !== undefined);

    // Open an isolated blank tab synchronously inside the click gesture on web so popup blockers
    // do not reject opening the preview after the async mint RPC resolves.
    let pendingTab: Window | null = null;
    if (!useDesktopShell) {
      pendingTab = window.open("about:blank", "_blank");
      if (pendingTab !== null) {
        pendingTab.opener = null;
      }
    }

    const version =
      selectedVersion ??
      (loaded !== null && loaded.artifact.id === targetArtifact.id
        ? loaded.version.version
        : targetArtifact.currentVersion);
    const result = await createBrowserPreviewUrl({
      environmentId,
      input: {
        projectId,
        artifactId: targetArtifact.id,
        version,
      },
    });
    setOpeningInBrowser(false);
    if (result._tag !== "Success") {
      pendingTab?.close();
      toastManager.add({
        type: "error",
        title: gt`Failed to open artifact in browser`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
      return;
    }
    const resolvedUrl = resolveArtifactBrowserPreviewUrl(httpBaseUrl, result.value.path);
    if (resolvedUrl === null) {
      pendingTab?.close();
      toastManager.add({
        type: "error",
        title: gt`Failed to open artifact in browser`,
        description: gt`Could not resolve the preview URL for this environment.`,
      });
      return;
    }
    if (!useDesktopShell) {
      if (pendingTab !== null && !pendingTab.closed) {
        pendingTab.location.replace(resolvedUrl);
      } else {
        setBlockedPreviewState({ url: resolvedUrl, reason: "popup_blocked" });
        toastManager.add({
          type: "warning",
          title: gt`Browser blocked opening a new tab`,
          description: gt`Use the Open preview link to open it in a new tab.`,
        });
      }
      return;
    }

    let opened = false;
    const localApi = readLocalApi();
    if (localApi !== undefined) {
      try {
        const openResult: unknown = await localApi.shell.openExternal(resolvedUrl);
        opened = openResult !== false;
      } catch {
        opened = false;
      }
    }
    if (!opened) {
      setBlockedPreviewState({ url: resolvedUrl, reason: "open_failed" });
      toastManager.add({
        type: "error",
        title: gt`Failed to open artifact in browser`,
        description: gt`Copy the preview link to open it in your browser.`,
      });
    }
  };

  const handleCopyBlockedPreviewUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toastManager.add({
        type: "success",
        title: gt`Preview link copied`,
      });
      setBlockedPreviewState(null);
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Failed to copy preview link`,
      });
    }
  };

  const handleQuickCopyShareUrl = async (artifactId: string) => {
    if (copyingShareArtifactId !== null) return;
    let shareUrlToCopy: string | null = null;
    if (canReadShare) {
      setCopyingShareArtifactId(artifactId);
      const result = await getShareCommand({
        environmentId,
        input: { projectId, artifactId },
      });
      setCopyingShareArtifactId(null);
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to load share status.`,
          description: formatEnvironmentQueryError(result.cause, resolveMessage),
        });
        return;
      }
      setShareRelayConnected(result.value.relayConnected);
      handleShareChanged(artifactId, result.value.share);
      if (result.value.share === null) {
        toastManager.add({
          type: "info",
          title: gt`Share link is no longer active`,
          description: gt`This share was revoked elsewhere.`,
        });
        return;
      }
      shareUrlToCopy = result.value.share.shareUrl;
    } else {
      shareUrlToCopy = sharesByArtifactIdRef.current.get(artifactId)?.shareUrl ?? null;
    }
    if (shareUrlToCopy === null) {
      toastManager.add({
        type: "error",
        title: gt`Failed to copy share link`,
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(shareUrlToCopy);
      toastManager.add({
        type: "success",
        title: gt`Share link copied`,
      });
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Failed to copy share link`,
      });
    }
  };

  const handleQuickRevokeShare = async (artifactId: string) => {
    if (!canRevokeShare || revokingShareArtifactId !== null) return;
    setRevokingShareArtifactId(artifactId);
    const result = await revokeShareCommand({
      environmentId,
      input: { projectId, artifactId },
    });
    setRevokingShareArtifactId(null);
    if (result._tag === "Success") {
      handleShareChanged(artifactId, null);
      toastManager.add({
        type: "success",
        title: gt`Share link revoked`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to revoke share link`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const displayArtifact = fresherLoadedMeta ?? selectedMeta ?? loaded?.artifact ?? null;

  const handleOpenShareRequest = useStableCallback(() => {
    onConsumeOpenShareRequest?.();
    const target = displayArtifact ?? activeArtifacts[0] ?? null;
    if (target === null) {
      toastManager.add({
        type: "info",
        title: gt`No artifact selected`,
        description: gt`Publish or select an artifact before sharing.`,
      });
      return;
    }
    if (displayArtifact === null) {
      setSelectedArtifactId(target.id);
      setSelectedVersion(null);
      setRawView(false);
      setLoadingContent(true);
      setLoadingComments(true);
    }
    setPendingShareArtifactId(target.id);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consumes one-shot command palette share requests when openShareRequest turns true.
  useEffect(() => {
    if (!openShareRequest) return;
    handleOpenShareRequest();
  }, [openShareRequest, handleOpenShareRequest]);

  const loadedDisplayHtml =
    loaded !== null &&
    displayArtifact !== null &&
    loaded.artifact.id === displayArtifact.id &&
    loaded.artifact.kind === "html"
      ? loaded
      : null;
  const displayIsStudioHtml =
    loadedDisplayHtml !== null && isArtifactStudioHtml(loadedDisplayHtml.content);
  const displayStudioDeclaredSlugs =
    displayIsStudioHtml &&
    loadedDisplayHtml !== null &&
    loadedDisplayHtml.version.version === displayArtifact?.currentVersion
      ? parseDeclaredStudioJsonSources(loadedDisplayHtml.content)
      : [];
  const displayViewingVersion =
    displayArtifact !== null
      ? loaded !== null && loaded.artifact.id === displayArtifact.id
        ? loaded.version.version
        : (selectedVersion ?? displayArtifact.currentVersion)
      : undefined;
  const navigableArtifacts =
    displayArtifact !== null && filteredArtifacts.some((a) => a.id === displayArtifact.id)
      ? filteredArtifacts
      : collectionArtifacts;
  const currentArtifactIndex =
    displayArtifact === null
      ? -1
      : navigableArtifacts.findIndex((a) => a.id === displayArtifact.id);
  const prevArtifact =
    currentArtifactIndex > 0 ? (navigableArtifacts[currentArtifactIndex - 1] ?? null) : null;
  const nextArtifact =
    currentArtifactIndex >= 0 && currentArtifactIndex < navigableArtifacts.length - 1
      ? (navigableArtifacts[currentArtifactIndex + 1] ?? null)
      : null;
  const openCommentCount = commentThreads.filter((t) => t.anchor.resolvedAt === null).length;
  const isMarkdownPreview = loaded !== null && loaded.artifact.kind === "markdown" && !rawView;
  const isHtmlPreview = loaded !== null && loaded.artifact.kind === "html" && !rawView;
  const isCanvasPreview = loaded !== null && loaded.artifact.kind === "canvas" && !rawView;
  const pins = elementPins(commentThreads, showResolvedComments);
  const elementToggle =
    isHtmlPreview && canCreateComment && !loadingContent && !loadError ? (
      <Button
        size="xs"
        variant={elementMode === "interact" ? "ghost" : "secondary"}
        aria-pressed={elementMode !== "interact"}
        onClick={() => {
          if (elementMode !== "interact") return cancelElementComment();
          setCommentState({
            mode: "commenting",
            artifactId: loaded.artifact.id,
            artifactVersion: loaded.version.version,
          });
          setNarrowPaneView("document");
        }}
      >
        <MousePointerClickIcon />
        {elementMode === "interact" ? <T>Comment on element</T> : <T>Exit comment mode</T>}
      </Button>
    ) : null;
  const showCommentsPane =
    commentsPaneChoice !== null && commentsPaneChoice.artifactId === selectedArtifactId
      ? commentsPaneChoice.open
      : commentThreads.length > 0;
  // A tight detail pane swaps between document and comments instead of squeezing both.
  const commentsSwapWithDocument = showCommentsPane && !commentsRailFits;
  const toggleCommentsPane = () => {
    if (!showCommentsPane) setNarrowPaneView("comments");
    setCommentsPaneChoice({ artifactId: selectedArtifactId, open: !showCommentsPane });
  };
  const openCommentsRailFromStrip = () => {
    // The strip unmounts as the rail opens, so hand keyboard focus to the rail.
    flushSync(toggleCommentsPane);
    commentsRailRef.current?.focus();
  };
  const activePendingDraftAnchor = pendingDraft?.selector ?? null;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-artifact-expanded={isExpanded ? "true" : "false"}
    >
      {!isExpanded ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-56">
              <Input
                size="sm"
                type="search"
                value={filterText}
                onChange={(event) => setFilterText(event.target.value)}
                placeholder={gt`Filter artifacts by title, tag...`}
                aria-label={gt`Filter artifacts`}
              />
            </div>
            <div className="w-36">
              <Select
                value={kindFilter}
                onValueChange={(value) => {
                  if (value !== null) setKindFilter(value as ArtifactKindFilter);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Filter by kind`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="all">
                    <T>All kinds</T>
                  </SelectItem>
                  {ARTIFACT_KINDS.map((kind) => (
                    <SelectItem key={kind.value} value={kind.value}>
                      {resolveMessage(kind.label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div
              className="flex items-center gap-1"
              role="group"
              aria-label={gt`Artifact collection`}
            >
              {ARTIFACT_COLLECTIONS.map((entry) => (
                <Button
                  key={entry.value}
                  size="xs"
                  variant={collection === entry.value ? "secondary" : "ghost"}
                  aria-pressed={collection === entry.value}
                  onClick={() => handleSelectCollection(entry.value)}
                >
                  {resolveMessage(entry.label)}
                  {entry.value === "shared" && sharesByArtifactId.size > 0 ? (
                    <Badge variant="secondary" size="sm">
                      {sharesByArtifactId.size}
                    </Badge>
                  ) : null}
                </Button>
              ))}
            </div>
          </div>

          {canPublish ? (
            <div className="flex flex-wrap items-center gap-2">
              <ArtifactCanvasTemplateDialog
                environmentId={environmentId}
                projectId={projectId}
                existingArtifacts={snapshot.artifacts}
                supportsCanvas={supportsCanvas}
                autoOpen={openNewCanvasRequest}
                onAutoOpenConsumed={onConsumeOpenNewCanvasRequest}
                onCreated={(published) => {
                  setLoaded(published);
                  setLoadError(null);
                  setLoadingContent(false);
                  setSelectedArtifactId(published.artifact.id);
                  notifyActiveArtifactContext({
                    artifactId: published.artifact.id,
                    version: published.version.version,
                    authorThreadId:
                      published.version.createdByThreadId ?? published.artifact.sourceThreadId,
                  });
                  setSelectedVersion(null);
                  setRawView(false);
                  setContentReloadNonce((prev) => prev + 1);
                }}
              />
              <ArtifactStudioTemplatePicker
                environmentId={environmentId}
                projectId={projectId}
                existingArtifacts={snapshot.artifacts}
                onPublished={(published) => {
                  setLoaded(published);
                  setLoadError(null);
                  setLoadingContent(false);
                  setSelectedArtifactId(published.artifact.id);
                  notifyActiveArtifactContext({
                    artifactId: published.artifact.id,
                    version: published.version.version,
                    authorThreadId:
                      published.version.createdByThreadId ?? published.artifact.sourceThreadId,
                  });
                  setSelectedVersion(null);
                  setRawView(false);
                }}
              />
              <Button
                size="sm"
                variant={showPublishForm ? "secondary" : "default"}
                onClick={() => setShowPublishForm((prev) => !prev)}
              >
                <PlusIcon />
                <T>Publish Artifact</T>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {!isExpanded && canPublish && showPublishForm ? (
        <div className="border-b border-border bg-card/60 px-6 py-4">
          <div className="mx-auto flex max-w-4xl flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Publish Artifact</T>
              </h3>
              <Button size="xs" variant="ghost" onClick={() => setShowPublishForm(false)}>
                <T>Close</T>
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                size="sm"
                value={pubTitle}
                onChange={(event) => {
                  setPubTitle(event.target.value);
                  if (!pubSlug) setPubSlug(slugifyTitle(event.target.value));
                }}
                placeholder={gt`Title (e.g. Architecture Diagram)`}
                aria-label={gt`Artifact title`}
              />
              <Input
                size="sm"
                font="mono"
                value={pubSlug}
                onChange={(event) => setPubSlug(event.target.value)}
                placeholder="slug-identifier"
                aria-label={gt`Artifact slug`}
              />
              <Select
                value={pubKind}
                onValueChange={(value) => {
                  if (value !== null) setPubKind(value as ProjectArtifactKind);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Artifact kind`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {MANUAL_PUBLISH_ARTIFACT_KINDS.map((kind) => (
                    <SelectItem key={kind.value} value={kind.value}>
                      {resolveMessage(kind.label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                size="sm"
                value={pubSummary}
                onChange={(event) => setPubSummary(event.target.value)}
                placeholder={gt`Short summary`}
                aria-label={gt`Artifact summary`}
              />
              <Input
                size="sm"
                value={pubTags}
                onChange={(event) => setPubTags(event.target.value)}
                placeholder={gt`Tags (comma-separated)`}
                aria-label={gt`Artifact tags`}
              />
              <Input
                size="sm"
                value={pubChangeNote}
                onChange={(event) => setPubChangeNote(event.target.value)}
                placeholder={gt`Version change note`}
                aria-label={gt`Change note`}
              />
            </div>
            <Textarea
              rows={6}
              size="sm"
              value={pubContent}
              onChange={(event) => setPubContent(event.target.value)}
              placeholder={gt`Paste Markdown, HTML, JSON, or code reference content...`}
              aria-label={gt`Artifact content`}
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setShowPublishForm(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={publishing || !pubTitle.trim()}
                onClick={() => void handlePublish()}
              >
                {publishing ? <T>Publishing...</T> : <T>Publish</T>}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        ref={observeSplitRow}
        className={cn(
          "flex min-h-0 flex-1 divide-border",
          isExpanded ? "flex-col" : splitFits ? "flex-row divide-x" : "flex-col divide-y",
        )}
      >
        {!isExpanded ? (
          <ResizablePane
            as="aside"
            aria-label={gt`Artifacts`}
            resizable={splitFits}
            storageKey="t3code.projectHub.artifactListWidth"
            edge="right"
            defaultWidth={HUB_LIST_DEFAULT_WIDTH}
            defaultWidthFraction={HUB_LIST_DEFAULT_FRACTION}
            minWidth={HUB_LIST_MIN_WIDTH}
            maxWidth={HUB_LIST_MAX_WIDTH}
            contentMinWidth={HUB_DETAIL_MIN_WIDTH}
            resizeLabel={gt`Resize artifact list`}
            className="flex flex-col"
          >
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-1 p-2">
                {collection === "archived" && archivedError !== null ? (
                  <div
                    role="alert"
                    className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground"
                  >
                    <span>{archivedError}</span>
                    <div>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={loadingArchived}
                        onClick={handleRetryArchived}
                      >
                        <T>Retry</T>
                      </Button>
                    </div>
                  </div>
                ) : null}
                {collection === "archived" && loadingArchived && filteredArtifacts.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 px-2 py-8 text-xs text-muted-foreground">
                    <Spinner size="sm" />
                    <T>Loading archived artifacts...</T>
                  </div>
                ) : filteredArtifacts.length === 0 ? (
                  collection === "archived" && archivedError !== null ? null : (
                    <p className="px-2 py-8 text-center text-xs text-muted-foreground">
                      {collection === "archived" && !normalizedFilter && kindFilter === "all" ? (
                        <T>No archived artifacts.</T>
                      ) : collection === "shared" && !normalizedFilter && kindFilter === "all" ? (
                        <T>No shared artifacts yet.</T>
                      ) : (
                        <T>No artifacts match your filter.</T>
                      )}
                    </p>
                  )
                ) : (
                  filteredArtifacts.map((artifact) => {
                    const isSelected = selectedArtifactId === artifact.id;
                    const isArchived = artifact.archivedAt !== null;
                    const activeShare = sharesByArtifactId.get(artifact.id) ?? null;
                    const isShareOutdated =
                      activeShare !== null &&
                      artifact.currentVersion > activeShare.publishedVersion;
                    const rowMetadataParts = [
                      artifactKindLabel(artifact.kind, resolveMessage),
                      `v${artifact.currentVersion}`,
                      ...(activeShare !== null
                        ? [gt({ context: "artifact collection filter" })`Shared`]
                        : []),
                      ...(isArchived
                        ? [gt({ context: "artifact collection filter" })`Archived`]
                        : []),
                      formatHubTimestamp(artifact.updatedAt, resolveMessage),
                    ];
                    const isRowBusy =
                      pinningArtifactId === artifact.id || archivingArtifactId === artifact.id;
                    const showRowOverflow = canPin || canArchive;
                    return (
                      <div
                        key={artifact.id}
                        data-artifact-id={artifact.id}
                        className={cn(
                          "group flex w-full items-start gap-1.5 rounded-md px-2.5 py-2 transition-colors",
                          isSelected ? "bg-accent" : "hover:bg-accent/60",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => handleSelectArtifact(artifact.id)}
                          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                              {artifact.title}
                            </span>
                            {artifact.pinned ? (
                              <PinIcon
                                aria-label={gt`Pinned`}
                                className="size-3 shrink-0 text-muted-foreground"
                              />
                            ) : null}
                          </div>
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span className="truncate">{rowMetadataParts.join(" · ")}</span>
                            {isShareOutdated ? (
                              <Badge variant="warning" size="sm">
                                <T>Outdated</T>
                              </Badge>
                            ) : null}
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {collection === "shared" && activeShare !== null ? (
                            <>
                              <Button
                                size="icon-xs"
                                variant="outline"
                                aria-label={gt`Copy share link for ${{ title: artifact.title }}`}
                                title={gt`Copy share link`}
                                disabled={copyingShareArtifactId === artifact.id}
                                onClick={() => void handleQuickCopyShareUrl(artifact.id)}
                              >
                                <CopyIcon />
                              </Button>
                              {canRevokeShare ? (
                                <Button
                                  size="icon-xs"
                                  variant="destructive"
                                  aria-label={gt`Revoke share link for ${{ title: artifact.title }}`}
                                  title={gt`Revoke share link`}
                                  disabled={revokingShareArtifactId === artifact.id}
                                  onClick={() => void handleQuickRevokeShare(artifact.id)}
                                >
                                  <Trash2Icon />
                                </Button>
                              ) : null}
                            </>
                          ) : null}
                          {showRowOverflow ? (
                            <div className="opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                              <Menu>
                                <MenuTrigger
                                  aria-label={gt`More actions for ${{ title: artifact.title }}`}
                                  title={gt`More artifact actions`}
                                  render={
                                    <Button
                                      size="icon-micro"
                                      variant="ghost"
                                      disabled={isRowBusy}
                                    />
                                  }
                                >
                                  <MoreHorizontalIcon className="size-3.5" />
                                </MenuTrigger>
                                <MenuPopup align="end">
                                  {canPin ? (
                                    <MenuItem
                                      disabled={pinningArtifactId === artifact.id}
                                      onClick={() => void handleTogglePin(artifact)}
                                    >
                                      <PinIcon />
                                      {artifact.pinned ? <T>Unpin</T> : <T>Pin</T>}
                                    </MenuItem>
                                  ) : null}
                                  {canArchive ? (
                                    isArchived ? (
                                      <MenuItem
                                        disabled={archivingArtifactId === artifact.id}
                                        onClick={() => void handleSetArchived(artifact.id, false)}
                                      >
                                        <RotateCcwIcon />
                                        <T>Restore</T>
                                      </MenuItem>
                                    ) : (
                                      <MenuItem
                                        disabled={archivingArtifactId === artifact.id}
                                        onClick={() => void handleSetArchived(artifact.id, true)}
                                      >
                                        <ArchiveIcon />
                                        <T>Archive</T>
                                      </MenuItem>
                                    )
                                  ) : null}
                                </MenuPopup>
                              </Menu>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </ScrollArea>
          </ResizablePane>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {displayArtifact === null ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {isExpanded ? (
                <div className="flex min-h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={exitExpanded}
                    aria-label={gt`Exit expanded view`}
                    title={gt`Exit expanded view (Esc)`}
                  >
                    <Minimize2Icon />
                    <T>Collapse</T>
                  </Button>
                </div>
              ) : null}
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
                <FileCodeIcon className="size-6 opacity-50" />
                <span>
                  <T>Select an artifact to preview its contents.</T>
                </span>
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              {isExpanded ? (
                <div
                  data-expanded-artifact-bar="true"
                  className="flex min-h-(--workspace-topbar-height) shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-border bg-background px-3 py-1.5"
                >
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={exitExpanded}
                      aria-label={gt`Exit expanded view`}
                      title={gt`Exit expanded view (Esc)`}
                    >
                      <Minimize2Icon />
                      <T>Collapse</T>
                    </Button>
                    <h2 className="min-w-0 max-w-full truncate text-xs font-semibold text-foreground">
                      {displayArtifact.title}
                    </h2>
                    {displayArtifact.archivedAt !== null ? (
                      <Badge variant="outline" size="sm">
                        <T>Archived</T>
                      </Badge>
                    ) : null}
                    <Badge variant="secondary" size="sm">
                      {artifactKindLabel(displayArtifact.kind, resolveMessage)}
                    </Badge>
                    {versions.length > 0 ? (
                      <div className="shrink-0">
                        <Select
                          value={String(loaded?.version.version ?? displayArtifact.currentVersion)}
                          onValueChange={handleVersionChange}
                        >
                          <SelectTrigger
                            size="xs"
                            variant="ghost"
                            aria-label={gt`Artifact version`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            {versions.map((ver) => (
                              <SelectItem key={ver.id} value={String(ver.version)}>
                                {`v${ver.version} (${formatHubTimestamp(ver.createdAt, resolveMessage)})`}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : null}
                    {navigableArtifacts.length > 1 && currentArtifactIndex >= 0 ? (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={prevArtifact === null}
                          onClick={() => {
                            if (prevArtifact !== null) handleSelectArtifact(prevArtifact.id);
                          }}
                          aria-label={gt`Previous artifact`}
                          title={gt`Previous artifact`}
                        >
                          <ChevronLeftIcon />
                        </Button>
                        <span className="px-1 text-xs tabular-nums text-muted-foreground">
                          {gt`${{ current: currentArtifactIndex + 1 }} of ${{ total: navigableArtifacts.length }}`}
                        </span>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={nextArtifact === null}
                          onClick={() => {
                            if (nextArtifact !== null) handleSelectArtifact(nextArtifact.id);
                          }}
                          aria-label={gt`Next artifact`}
                          title={gt`Next artifact`}
                        >
                          <ChevronRightIcon />
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex max-w-full flex-wrap items-center gap-1">
                    {elementToggle}
                    {isHtmlPreview || (displayArtifact.kind === "markdown" && !rawView) ? (
                      <Button
                        size="xs"
                        variant={showCommentsPane ? "secondary" : "ghost"}
                        aria-pressed={showCommentsPane}
                        onClick={toggleCommentsPane}
                      >
                        <MessageSquareIcon />
                        <T>
                          Comments (<Var>{openCommentCount}</Var>)
                        </T>
                      </Button>
                    ) : null}

                    {displayArtifact.kind === "markdown" ||
                    displayArtifact.kind === "html" ||
                    displayArtifact.kind === "canvas" ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          if (!rawView) canvasFlushRef.current?.();
                          setCommentState({ mode: "interact" });
                          setRawView((prev) => !prev);
                        }}
                      >
                        {rawView ? <EyeIcon /> : <CodeIcon />}
                        {rawView ? <T>Preview</T> : <T>Raw</T>}
                      </Button>
                    ) : null}

                    {displayArtifact.kind === "html" && canOpenInBrowser ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={openingInBrowser}
                        onClick={() => void handleOpenInBrowser()}
                      >
                        <ExternalLinkIcon />
                        {openingInBrowser ? <T>Opening...</T> : <T>Open in browser</T>}
                      </Button>
                    ) : null}

                    <ArtifactSharePopover
                      key={displayArtifact.id}
                      environmentId={environmentId}
                      projectId={projectId}
                      artifact={displayArtifact}
                      share={sharesByArtifactId.get(displayArtifact.id) ?? null}
                      relayConnected={shareRelayConnected}
                      isStudioHtml={displayIsStudioHtml}
                      studioDeclaredSlugs={displayStudioDeclaredSlugs}
                      viewingVersion={displayViewingVersion}
                      autoOpen={pendingShareArtifactId === displayArtifact.id}
                      onAutoOpenConsumed={consumePendingShare}
                      onShareChanged={handleShareChanged}
                    />

                    {canPin ? (
                      <Button
                        size="xs"
                        variant={displayArtifact.pinned ? "secondary" : "ghost"}
                        disabled={pinningArtifactId === displayArtifact.id}
                        onClick={() => void handleTogglePin(displayArtifact)}
                      >
                        <PinIcon />
                        {displayArtifact.pinned ? <T>Pinned</T> : <T>Pin</T>}
                      </Button>
                    ) : null}

                    {canToggleCoordinatorInExpanded && onToggleCoordinatorInExpanded ? (
                      <Button
                        size="xs"
                        variant={showCoordinatorInExpanded ? "secondary" : "ghost"}
                        aria-pressed={showCoordinatorInExpanded}
                        aria-label={
                          expandedChatIsWorkerThread
                            ? showCoordinatorInExpanded
                              ? gt`Hide thread`
                              : gt`Show thread`
                            : showCoordinatorInExpanded
                              ? gt`Hide Coordinator`
                              : gt`Show Coordinator`
                        }
                        title={
                          expandedChatIsWorkerThread
                            ? showCoordinatorInExpanded
                              ? gt`Hide thread`
                              : gt`Show thread`
                            : showCoordinatorInExpanded
                              ? gt`Hide Coordinator`
                              : gt`Show Coordinator`
                        }
                        onClick={onToggleCoordinatorInExpanded}
                      >
                        <PanelRightIcon />
                        {expandedChatIsWorkerThread ? <T>Thread</T> : <T>Coordinator</T>}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate text-sm font-semibold text-foreground">
                        {displayArtifact.title}
                      </h2>
                      {displayArtifact.pinned ? (
                        <PinIcon
                          aria-label={gt`Pinned`}
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      ) : null}
                      {displayArtifact.archivedAt !== null ? (
                        <Badge variant="outline" size="sm">
                          <T>Archived</T>
                        </Badge>
                      ) : null}
                      <span className="text-xs text-muted-foreground">
                        {artifactKindLabel(displayArtifact.kind, resolveMessage)}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {displayArtifact.slug}
                      </span>
                      {displayArtifact.tags.map((tag) => (
                        <Badge key={tag} variant="outline" size="sm">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                    {displayArtifact.summary ? (
                      <p className="text-xs text-muted-foreground">{displayArtifact.summary}</p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {elementToggle}
                    {isHtmlPreview ||
                    (!rawView && displayArtifact.kind === "markdown") ||
                    commentThreads.length > 0 ||
                    sharesByArtifactId.has(displayArtifact.id) ? (
                      <Button
                        size="xs"
                        variant={showCommentsPane ? "secondary" : "ghost"}
                        aria-pressed={showCommentsPane}
                        onClick={toggleCommentsPane}
                      >
                        <MessageSquareIcon />
                        {openCommentCount > 0 ? (
                          <T>
                            Comments (<Var>{openCommentCount}</Var>)
                          </T>
                        ) : (
                          <T>Comments</T>
                        )}
                      </Button>
                    ) : null}

                    {versions.length > 0 ? (
                      <div className="shrink-0">
                        <Select
                          value={String(loaded?.version.version ?? displayArtifact.currentVersion)}
                          onValueChange={handleVersionChange}
                        >
                          <SelectTrigger
                            size="xs"
                            variant="ghost"
                            aria-label={gt`Artifact version`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            {versions.map((ver) => (
                              <SelectItem key={ver.id} value={String(ver.version)}>
                                {`v${ver.version} (${formatHubTimestamp(ver.createdAt, resolveMessage)})`}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : null}

                    <ArtifactSharePopover
                      key={displayArtifact.id}
                      environmentId={environmentId}
                      projectId={projectId}
                      artifact={displayArtifact}
                      share={sharesByArtifactId.get(displayArtifact.id) ?? null}
                      relayConnected={shareRelayConnected}
                      isStudioHtml={displayIsStudioHtml}
                      studioDeclaredSlugs={displayStudioDeclaredSlugs}
                      viewingVersion={displayViewingVersion}
                      autoOpen={pendingShareArtifactId === displayArtifact.id}
                      onAutoOpenConsumed={consumePendingShare}
                      onShareChanged={handleShareChanged}
                    />

                    <Button
                      ref={expandButtonRef}
                      size="icon-xs"
                      variant="ghost"
                      onClick={() => {
                        if (displayArtifact !== null) {
                          const loadedForDisplay =
                            loaded !== null && loaded.artifact.id === displayArtifact.id
                              ? loaded
                              : null;
                          notifyActiveArtifactContext({
                            artifactId: displayArtifact.id,
                            version: loadedForDisplay?.version.version ?? null,
                            authorThreadId:
                              loadedForDisplay?.version.createdByThreadId ??
                              displayArtifact.sourceThreadId,
                          });
                        }
                        setExpanded(true);
                      }}
                      aria-label={gt`Expand artifact`}
                      title={gt`Expand artifact`}
                    >
                      <Maximize2Icon />
                    </Button>

                    {displayArtifact.kind === "markdown" ||
                    displayArtifact.kind === "html" ||
                    displayArtifact.kind === "canvas" ||
                    canPin ||
                    canArchive ? (
                      <Menu>
                        <MenuTrigger
                          aria-label={gt`More artifact actions`}
                          title={gt`More artifact actions`}
                          render={<Button size="icon-xs" variant="ghost" />}
                        >
                          <MoreHorizontalIcon />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          {displayArtifact.kind === "markdown" ||
                          displayArtifact.kind === "html" ||
                          displayArtifact.kind === "canvas" ? (
                            <MenuItem
                              onClick={() => {
                                if (!rawView) canvasFlushRef.current?.();
                                setCommentState({ mode: "interact" });
                                setRawView((prev) => !prev);
                              }}
                            >
                              {rawView ? <EyeIcon /> : <CodeIcon />}
                              {rawView ? <T>Preview</T> : <T>Raw</T>}
                            </MenuItem>
                          ) : null}
                          {displayArtifact.kind === "html" && canOpenInBrowser ? (
                            <MenuItem
                              disabled={openingInBrowser}
                              onClick={() => void handleOpenInBrowser()}
                            >
                              <ExternalLinkIcon />
                              {openingInBrowser ? <T>Opening...</T> : <T>Open in browser</T>}
                            </MenuItem>
                          ) : null}
                          {(displayArtifact.kind === "markdown" ||
                            displayArtifact.kind === "html" ||
                            displayArtifact.kind === "canvas") &&
                          (canPin || canArchive) ? (
                            <MenuSeparator />
                          ) : null}
                          {canPin ? (
                            <MenuItem
                              disabled={pinningArtifactId === displayArtifact.id}
                              onClick={() => void handleTogglePin(displayArtifact)}
                            >
                              <PinIcon />
                              {displayArtifact.pinned ? <T>Unpin</T> : <T>Pin</T>}
                            </MenuItem>
                          ) : null}
                          {canArchive ? (
                            displayArtifact.archivedAt !== null ? (
                              <MenuItem
                                disabled={archivingArtifactId === displayArtifact.id}
                                onClick={() => void handleSetArchived(displayArtifact.id, false)}
                              >
                                <RotateCcwIcon />
                                <T>Restore</T>
                              </MenuItem>
                            ) : (
                              <MenuItem
                                disabled={archivingArtifactId === displayArtifact.id}
                                onClick={() => void handleSetArchived(displayArtifact.id, true)}
                              >
                                <ArchiveIcon />
                                <T>Archive</T>
                              </MenuItem>
                            )
                          ) : null}
                        </MenuPopup>
                      </Menu>
                    ) : null}
                  </div>
                </div>
              )}

              {blockedPreviewState !== null ? (
                <div
                  role="status"
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/80 px-3 py-1.5 text-xs"
                >
                  <span className="text-muted-foreground">
                    {blockedPreviewState.reason === "popup_blocked" ? (
                      <T>Browser blocked opening a new tab.</T>
                    ) : (
                      <T>Could not open the preview automatically.</T>
                    )}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {blockedPreviewState.reason === "open_failed" ||
                    isElectron ||
                    (typeof window !== "undefined" && window.desktopBridge !== undefined) ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => void handleCopyBlockedPreviewUrl(blockedPreviewState.url)}
                      >
                        <CopyIcon />
                        <T>Copy preview link</T>
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        render={
                          <a
                            href={blockedPreviewState.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={() => setBlockedPreviewState(null)}
                          />
                        }
                      >
                        <ExternalLinkIcon />
                        <T>Open preview</T>
                      </Button>
                    )}
                    <Button size="xs" variant="ghost" onClick={() => setBlockedPreviewState(null)}>
                      <T>Dismiss</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              {isCanvasPreview ? (
                loadingContent && loaded.artifact.id !== selectedArtifactId ? (
                  <div className="flex flex-1 items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
                    <Spinner size="sm" />
                    <T>Loading artifact...</T>
                  </div>
                ) : loadError ? (
                  <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                    {loadError}
                  </div>
                ) : (
                  <ArtifactCanvasEditor
                    environmentId={environmentId}
                    projectId={projectId}
                    workspaceRoot={workspaceRoot}
                    loaded={loaded}
                    isFollowingLatest={selectedVersion === null}
                    versions={versions}
                    supportsCanvas={supportsCanvas}
                    supportsCanvasLive={supportsCanvasLive}
                    activeShare={sharesByArtifactId.get(loaded.artifact.id) ?? null}
                    commentThreads={commentThreads}
                    resolvedAnchors={resolvedAnchors}
                    loadingComments={loadingComments}
                    showResolvedComments={showResolvedComments}
                    onToggleShowResolvedComments={() => setShowResolvedComments((prev) => !prev)}
                    activeCommentId={activeCommentId}
                    onSelectCommentThread={setActiveCommentId}
                    pendingDraftAnchor={activePendingDraftAnchor}
                    submittingDraft={submittingDraft}
                    onStartElementComment={handleStartComment}
                    onCancelDraft={() => setCommentState({ mode: "interact" })}
                    onSubmitDraft={handleSubmitDraft}
                    onSubmitDocumentComment={handleSubmitDocumentComment}
                    submittingReplyAnchorId={submittingReplyAnchorId}
                    resolvingAnchorId={resolvingAnchorId}
                    canCreateComment={canCreateComment}
                    canReplyComment={canReplyComment}
                    canResolveComment={canResolveComment}
                    onSubmitReply={handleSubmitReply}
                    onToggleResolveComment={handleToggleResolve}
                    moderatingCommentId={moderatingCommentId}
                    onModerateComment={
                      canModerateShareComment ? handleModerateShareComment : undefined
                    }
                    canSyncShareComments={
                      canSyncShareComments && sharesByArtifactId.has(loaded.artifact.id)
                    }
                    syncingShareComments={syncingShareComments}
                    onSyncShareComments={handleSyncShareComments}
                    flushRef={canvasFlushRef}
                    onArtifactUpdated={(nextLoaded) => {
                      setLoaded(nextLoaded);
                      setVersions((prev) => [
                        nextLoaded.version,
                        ...prev.filter((ver) => ver.version !== nextLoaded.version.version),
                      ]);
                      setSelectedVersion(null);
                      setCommentsRefreshNonce((prev) => prev + 1);
                    }}
                    onRequestReload={() => {
                      setSelectedVersion(null);
                      setContentReloadNonce((prev) => prev + 1);
                      setCommentsRefreshNonce((prev) => prev + 1);
                    }}
                  />
                )
              ) : isMarkdownPreview || isHtmlPreview ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  {commentsSwapWithDocument ? (
                    <div className="flex items-center gap-1.5 border-b border-border px-4 py-1.5">
                      <Button
                        size="xs"
                        variant={narrowPaneView === "document" ? "secondary" : "ghost"}
                        aria-pressed={narrowPaneView === "document"}
                        onClick={() => setNarrowPaneView("document")}
                      >
                        <T>Document</T>
                      </Button>
                      <Button
                        size="xs"
                        variant={narrowPaneView === "comments" ? "secondary" : "ghost"}
                        aria-pressed={narrowPaneView === "comments"}
                        onClick={() => setNarrowPaneView("comments")}
                      >
                        <T>
                          Comments (<Var>{openCommentCount}</Var>)
                        </T>
                      </Button>
                    </div>
                  ) : null}

                  <div ref={observeCommentsRailRow} className="flex min-h-0 flex-1">
                    <div
                      className={
                        commentsSwapWithDocument && narrowPaneView === "comments"
                          ? "hidden"
                          : "flex min-h-0 min-w-0 flex-1 flex-col"
                      }
                    >
                      {isHtmlPreview ? (
                        <div
                          className={cn(
                            "flex min-h-0 flex-1 flex-col",
                            isExpanded ? "p-0" : "gap-2 overflow-y-auto p-4",
                          )}
                        >
                          {loadingContent ? (
                            <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
                              <Spinner size="sm" />
                              <T>Loading artifact...</T>
                            </div>
                          ) : loadError ? (
                            <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                              {loadError}
                            </div>
                          ) : (
                            <>
                              {!isExpanded ? (
                                <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                  <span>
                                    <T>
                                      Version v<Var>{loaded.version.version}</Var>
                                    </T>
                                  </span>
                                  <span>{formatByteSize(loaded.version.byteSize)}</span>
                                  <span>
                                    {formatHubTimestamp(loaded.version.createdAt, resolveMessage)}
                                  </span>
                                  {loaded.version.changeNote ? (
                                    <span>
                                      <T>
                                        Note: <Var>{loaded.version.changeNote}</Var>
                                      </T>
                                    </span>
                                  ) : null}
                                  {loaded.artifact.sourcePath ? (
                                    <span className="font-mono">{loaded.artifact.sourcePath}</span>
                                  ) : null}
                                </div>
                              ) : null}
                              <ArtifactStudioFrame
                                environmentId={environmentId}
                                projectId={projectId}
                                snapshot={snapshot}
                                loaded={loaded}
                                expanded={isExpanded}
                                comments={{
                                  mode: elementMode,
                                  pins,
                                  focused: activeCommentId,
                                  scrollTarget,
                                  onPick: (elementSelector, quote) =>
                                    handleStartComment({
                                      quote,
                                      elementSelector,
                                      startOffset: 0,
                                      endOffset: 0,
                                      prefixContext: "",
                                      suffixContext: "",
                                    }),
                                  onCancel: cancelElementComment,
                                  onSelect: handleSelectHighlight,
                                  onMissing: setMissingElements,
                                }}
                                onRequestCollapse={
                                  elementMode !== "interact"
                                    ? cancelElementComment
                                    : isExpanded
                                      ? exitExpanded
                                      : undefined
                                }
                                onOpenThread={onOpenThread}
                                onOpenThreadRef={onOpenThreadRef}
                              />
                            </>
                          )}
                        </div>
                      ) : (
                        <ScrollArea className="min-h-0 flex-1">
                          <div
                            className={cn(
                              "flex flex-col gap-3",
                              isExpanded ? "mx-auto w-full max-w-4xl px-6 py-5" : "p-4",
                            )}
                          >
                            {loadingContent ? (
                              <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                                <Spinner size="sm" />
                                <T>Loading artifact...</T>
                              </div>
                            ) : loadError ? (
                              <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                                {loadError}
                              </div>
                            ) : (
                              <>
                                {!isExpanded ? (
                                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                    <span>
                                      <T>
                                        Version v<Var>{loaded.version.version}</Var>
                                      </T>
                                    </span>
                                    <span>{formatByteSize(loaded.version.byteSize)}</span>
                                    <span>
                                      {formatHubTimestamp(loaded.version.createdAt, resolveMessage)}
                                    </span>
                                    {loaded.version.changeNote ? (
                                      <span>
                                        <T>
                                          Note: <Var>{loaded.version.changeNote}</Var>
                                        </T>
                                      </span>
                                    ) : null}
                                    {loaded.artifact.sourcePath ? (
                                      <span className="font-mono">
                                        {loaded.artifact.sourcePath}
                                      </span>
                                    ) : null}
                                  </div>
                                ) : null}

                                <ArtifactMarkdownAnnotator
                                  artifactKey={`${loaded.artifact.id}:${loaded.version.version}`}
                                  artifactVersion={loaded.version.version}
                                  markdown={loaded.content}
                                  cwd={workspaceRoot}
                                  environmentId={environmentId}
                                  threads={commentThreads}
                                  showResolved={showResolvedComments}
                                  activeThreadId={activeCommentId}
                                  scrollTarget={scrollTarget}
                                  pendingDraftAnchor={activePendingDraftAnchor}
                                  canComment={canCreateComment}
                                  onStartComment={handleStartComment}
                                  onSelectThread={handleSelectHighlight}
                                  onAnchorsResolved={handleAnchorsResolved}
                                />
                              </>
                            )}
                          </div>
                        </ScrollArea>
                      )}
                    </div>

                    {showCommentsPane ? (
                      <ResizablePane
                        resizable={!commentsSwapWithDocument}
                        storageKey="t3code.projectHub.artifactCommentsWidth"
                        edge="left"
                        defaultWidth={COMMENTS_RAIL_DEFAULT_WIDTH}
                        minWidth={COMMENTS_RAIL_MIN_WIDTH}
                        maxWidth={COMMENTS_RAIL_MAX_WIDTH}
                        contentMinWidth={HUB_DETAIL_MIN_WIDTH}
                        resizeLabel={gt`Resize comments`}
                        className={cn(
                          "flex-col",
                          commentsSwapWithDocument
                            ? narrowPaneView === "document"
                              ? "hidden"
                              : "flex"
                            : "flex border-l border-border",
                        )}
                      >
                        <div
                          ref={commentsRailRef}
                          role="region"
                          aria-label={gt`Artifact comments`}
                          tabIndex={-1}
                          className="flex min-h-0 flex-1 flex-col outline-none"
                        >
                          <ArtifactCommentRail
                            key={loaded.artifact.id}
                            environmentId={environmentId}
                            workspaceRoot={workspaceRoot}
                            viewingVersion={loaded.version.version}
                            threads={commentThreads}
                            resolvedAnchors={resolvedAnchors}
                            loading={loadingComments}
                            showResolved={showResolvedComments}
                            onToggleShowResolved={() => setShowResolvedComments((prev) => !prev)}
                            activeThreadId={activeCommentId}
                            onFocusThread={handleFocusThreadCard}
                            pendingDraftAnchor={activePendingDraftAnchor}
                            missingElements={isHtmlPreview ? missingElements : undefined}
                            pins={pins}
                            supportsDocumentComments={isHtmlPreview}
                            onSubmitDocumentComment={handleSubmitDocumentComment}
                            submittingDraft={submittingDraft}
                            onCancelDraft={
                              isHtmlPreview
                                ? cancelElementComment
                                : () => setCommentState({ mode: "interact" })
                            }
                            onSubmitDraft={handleSubmitDraft}
                            submittingReplyAnchorId={submittingReplyAnchorId}
                            resolvingAnchorId={resolvingAnchorId}
                            canCreateComment={canCreateComment}
                            canReplyComment={canReplyComment}
                            canResolveComment={canResolveComment}
                            onSubmitReply={handleSubmitReply}
                            onToggleResolve={handleToggleResolve}
                            moderatingCommentId={moderatingCommentId}
                            onModerateComment={
                              canModerateShareComment ? handleModerateShareComment : undefined
                            }
                            headerActions={
                              canSyncShareComments && sharesByArtifactId.has(loaded.artifact.id) ? (
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={syncingShareComments}
                                  aria-label={gt`Sync shared comments`}
                                  title={gt`Sync shared comments`}
                                  onClick={() => void handleSyncShareComments()}
                                >
                                  <RefreshCwIcon
                                    className={syncingShareComments ? "animate-spin" : undefined}
                                  />
                                </Button>
                              ) : null
                            }
                          />
                        </div>
                      </ResizablePane>
                    ) : isHtmlPreview ? null : (
                      <div className="flex w-9 shrink-0 flex-col items-center gap-1 border-l border-border py-2">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Show comments (${{ count: openCommentCount }})`}
                          aria-expanded={false}
                          onClick={openCommentsRailFromStrip}
                        >
                          <MessageSquareIcon />
                        </Button>
                        {openCommentCount > 0 ? (
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {openCommentCount}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1">
                  <ScrollArea className="min-h-0 flex-1">
                    <div
                      className={cn("flex flex-col gap-3", isExpanded ? "min-h-full p-4" : "p-4")}
                    >
                      {loadingContent ? (
                        <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                          <Spinner size="sm" />
                          <T>Loading artifact...</T>
                        </div>
                      ) : loadError ? (
                        <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                          {loadError}
                        </div>
                      ) : loaded ? (
                        <>
                          {!isExpanded ? (
                            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <span>
                                <T>
                                  Version v<Var>{loaded.version.version}</Var>
                                </T>
                              </span>
                              <span>{formatByteSize(loaded.version.byteSize)}</span>
                              <span>
                                {formatHubTimestamp(loaded.version.createdAt, resolveMessage)}
                              </span>
                              {loaded.version.changeNote ? (
                                <span>
                                  <T>
                                    Note: <Var>{loaded.version.changeNote}</Var>
                                  </T>
                                </span>
                              ) : null}
                              {loaded.artifact.sourcePath ? (
                                <span className="font-mono">{loaded.artifact.sourcePath}</span>
                              ) : null}
                            </div>
                          ) : null}

                          {loaded.artifact.kind === "image" &&
                          !rawView &&
                          (loaded.content.startsWith("data:image/") ||
                            loaded.content.startsWith("https://") ||
                            loaded.content.startsWith("http://")) ? (
                            <div
                              className={cn(
                                "flex justify-center",
                                isExpanded
                                  ? "flex-1 items-center p-2"
                                  : "rounded-md border border-border bg-card p-4",
                              )}
                            >
                              <img
                                src={loaded.content}
                                alt={loaded.artifact.title}
                                className={cn(
                                  "max-w-full rounded object-contain",
                                  isExpanded ? "max-h-[calc(100dvh-6rem)]" : "max-h-[520px]",
                                )}
                              />
                            </div>
                          ) : (
                            <pre
                              className={cn(
                                "overflow-x-auto whitespace-pre-wrap font-mono text-xs text-foreground",
                                isExpanded ? "p-2" : "rounded-md border border-border bg-card p-4",
                              )}
                            >
                              <code>
                                {loaded.artifact.kind === "json" ||
                                loaded.artifact.kind === "canvas"
                                  ? formatJsonContent(loaded.content)
                                  : loaded.content}
                              </code>
                            </pre>
                          )}
                        </>
                      ) : null}
                    </div>
                  </ScrollArea>

                  {loaded &&
                  showCommentsPane &&
                  (commentThreads.length > 0 || sharesByArtifactId.has(loaded.artifact.id)) ? (
                    <aside
                      aria-label={gt`Artifact comments`}
                      className="flex w-80 shrink-0 flex-col border-l border-border"
                    >
                      <ArtifactCommentRail
                        environmentId={environmentId}
                        workspaceRoot={workspaceRoot}
                        viewingVersion={loaded.version.version}
                        threads={commentThreads}
                        resolvedAnchors={resolvedAnchors}
                        loading={loadingComments}
                        showResolved={showResolvedComments}
                        onToggleShowResolved={() => setShowResolvedComments((prev) => !prev)}
                        activeThreadId={activeCommentId}
                        onFocusThread={handleFocusThreadCard}
                        pendingDraftAnchor={null}
                        submittingDraft={submittingDraft}
                        onCancelDraft={() => setCommentState({ mode: "interact" })}
                        onSubmitDraft={handleSubmitDraft}
                        supportsDocumentComments={true}
                        onSubmitDocumentComment={handleSubmitDocumentComment}
                        submittingReplyAnchorId={submittingReplyAnchorId}
                        resolvingAnchorId={resolvingAnchorId}
                        canCreateComment={canCreateComment}
                        canReplyComment={canReplyComment}
                        canResolveComment={canResolveComment}
                        onSubmitReply={handleSubmitReply}
                        onToggleResolve={handleToggleResolve}
                        moderatingCommentId={moderatingCommentId}
                        onModerateComment={
                          canModerateShareComment ? handleModerateShareComment : undefined
                        }
                        headerActions={
                          canSyncShareComments && sharesByArtifactId.has(loaded.artifact.id) ? (
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              disabled={syncingShareComments}
                              aria-label={gt`Sync shared comments`}
                              title={gt`Sync shared comments`}
                              onClick={() => void handleSyncShareComments()}
                            >
                              <RefreshCwIcon
                                className={syncingShareComments ? "animate-spin" : undefined}
                              />
                            </Button>
                          ) : null
                        }
                      />
                    </aside>
                  ) : null}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
