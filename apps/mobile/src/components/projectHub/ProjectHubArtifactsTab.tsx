import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isShareableArtifactKind,
  type ArtifactShareSummary,
  type ShareCommentModerationAction,
} from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactKind,
  ProjectArtifactMeta,
  ProjectArtifactVersion,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import {
  isArtifactStudioHtml,
  parseDeclaredStudioJsonSources,
  resolveArtifactBrowserPreviewUrl,
  selectStudioJsonArtifacts,
  summarizeStudioBoardTasks,
} from "@t3tools/shared/artifactStudio";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ArtifactShareModal } from "./ArtifactShareModal";
import { partitionAndSortMobileArtifactComments } from "./projectHubArtifactComments";
import { ProjectHubCanvasViewer, type ProjectHubCanvasViewMode } from "./ProjectHubCanvasViewer";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import { shouldReloadArtifactVersion } from "./projectHubRequestState";
import {
  ARTIFACT_KIND_FILTERS,
  artifactKindLabel,
  formatByteSize,
  formatHubTimestamp,
  formatJsonContent,
} from "./projectHubUtils";

function HtmlDocumentComment({
  environmentId,
  projectId,
  loaded,
  onPosted,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly loaded: ProjectArtifactContent;
  readonly onPosted: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [body, setBody] = useState("");
  const [posting, setPosting] = useState(false);
  const create = useAtomCommand(serverEnvironment.projectHubArtifactCreateComment, {
    reportFailure: false,
  });
  const submit = async () => {
    if (!body.trim() || posting) return;
    setPosting(true);
    const result = await create({
      environmentId,
      input: {
        projectId,
        artifactId: loaded.artifact.id,
        artifactVersion: loaded.version.version,
        anchorKind: "document",
        quote: "",
        startOffset: 0,
        endOffset: 0,
        body: body.trim(),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      setBody("");
      onPosted();
    } else
      Dialog.alert(
        gt`Failed to add comment`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
  };
  return (
    <View className="gap-2">
      <AppTextInput
        multiline
        editable={!posting}
        accessibilityLabel={gt`Comment on artifact`}
        placeholder={gt`Comment on artifact`}
        value={body}
        onChangeText={setBody}
        className="min-h-10 py-2"
      />
      <View className="flex-row justify-end">
        <Chip
          label={gt`Comment`}
          size="small"
          disabled={posting || !body.trim()}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}

type ArtifactKindFilter = "all" | ProjectArtifactKind;
type ArtifactCollectionFilter = "active" | "shared" | "archived";
type CanvasDrawerPanel = null | "versions" | "comments";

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
  return [...artifacts].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function ProjectHubArtifactsTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly requestedArtifactId?: string | null;
  readonly requestedArtifactNonce?: number | undefined;
  readonly scrollsToTop?: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const insets = useSafeAreaInsets();
  const { environmentId, projectId, snapshot } = props;
  const preparedConnection = usePreparedConnection(environmentId);
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;

  const activeArtifacts = sortArtifacts(
    snapshot.artifacts.filter((artifact) => artifact.archivedAt === null),
  );
  const snapshotArchivedArtifacts = sortArtifacts(
    snapshot.artifacts.filter((artifact) => artifact.archivedAt !== null),
  );

  const [collection, setCollection] = useState<ArtifactCollectionFilter>("active");
  const [sharesRefreshNonce, setSharesRefreshNonce] = useState(0);
  const [archivedArtifacts, setArchivedArtifacts] =
    useState<ReadonlyArray<ProjectArtifactMeta> | null>(null);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const [archivedError, setArchivedError] = useState<string | null>(null);
  const [archivedRefreshNonce, setArchivedRefreshNonce] = useState(0);
  const [archivingArtifactId, setArchivingArtifactId] = useState<string | null>(null);

  const [filterText, setFilterText] = useState("");
  const [kindFilter, setKindFilter] = useState<ArtifactKindFilter>("all");
  const nextRequestedArtifactKey = `${props.requestedArtifactId ?? ""}:${props.requestedArtifactNonce ?? 0}`;
  const [syncedRequestedArtifactKey, setSyncedRequestedArtifactKey] =
    useState(nextRequestedArtifactKey);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(
    () => props.requestedArtifactId ?? null,
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [requestNonce, setRequestNonce] = useState(0);
  const [rawView, setRawView] = useState(false);
  const [canvasViewMode, setCanvasViewMode] = useState<ProjectHubCanvasViewMode>("canvas");
  const [canvasDrawerPanel, setCanvasDrawerPanel] = useState<CanvasDrawerPanel>(null);

  const [loaded, setLoaded] = useState<ProjectArtifactContent | null>(null);
  const [versions, setVersions] = useState<ReadonlyArray<ProjectArtifactVersion>>([]);
  const [resolvedNonce, setResolvedNonce] = useState(-1);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);
  const [openingInBrowser, setOpeningInBrowser] = useState(false);
  const [expandedReaderOpen, setExpandedReaderOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [sharesByArtifactId, setSharesByArtifactId] = useState<
    ReadonlyMap<string, ArtifactShareSummary>
  >(() => new Map());
  const sharesByArtifactIdRef = useRef<ReadonlyMap<string, ArtifactShareSummary>>(new Map());
  const [shareRelayConnected, setShareRelayConnected] = useState(false);

  const [commentThreads, setCommentThreads] = useState<ReadonlyArray<ProjectArtifactCommentThread>>(
    [],
  );
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const [submittingReplyAnchorId, setSubmittingReplyAnchorId] = useState<string | null>(null);
  const [resolvingAnchorId, setResolvingAnchorId] = useState<string | null>(null);
  const [moderatingCommentId, setModeratingCommentId] = useState<string | null>(null);
  const [syncingShareComments, setSyncingShareComments] = useState(false);
  const [commentsRefreshNonce, setCommentsRefreshNonce] = useState(0);

  const nextRequestedArtifactId = props.requestedArtifactId ?? null;
  if (syncedRequestedArtifactKey !== nextRequestedArtifactKey) {
    setSyncedRequestedArtifactKey(nextRequestedArtifactKey);
    if (nextRequestedArtifactId !== null) {
      setSelectedArtifactId(nextRequestedArtifactId);
      setSelectedVersion(null);
      setRawView(false);
      setCanvasViewMode("canvas");
      setCanvasDrawerPanel(null);
      setExpandedReaderOpen(false);
      setLoadError(null);
      setCommentThreads([]);
      setRequestNonce((prev) => prev + 1);
    }
  }

  const canPin = useAtomValue(
    serverEnvironment.projectHubArtifactPin.permissionAtom(environmentId),
  );
  const canArchive = useAtomValue(
    serverEnvironment.projectHubArtifactArchive.permissionAtom(environmentId),
  );
  const canOpenInBrowser = useAtomValue(
    serverEnvironment.projectHubArtifactBrowserPreviewUrl.permissionAtom(environmentId),
  );
  const canCreateComment = useAtomValue(
    serverEnvironment.projectHubArtifactCreateComment.permissionAtom(environmentId),
  );
  const canReplyComment = useAtomValue(
    serverEnvironment.projectHubArtifactReplyComment.permissionAtom(environmentId),
  );
  const canResolveComment = useAtomValue(
    serverEnvironment.projectHubArtifactResolveComment.permissionAtom(environmentId),
  );
  const canListShares = useAtomValue(
    serverEnvironment.projectHubArtifactShareList.permissionAtom(environmentId),
  );
  const canReadShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareGet.permissionAtom(environmentId),
  );
  const canManageShare = useAtomValue(
    serverEnvironment.projectHubArtifactSharePublish.permissionAtom(environmentId),
  );
  const canSyncShareComments = useAtomValue(
    serverEnvironment.projectHubArtifactShareSyncComments.permissionAtom(environmentId),
  );
  const canModerateShareComment = useAtomValue(
    serverEnvironment.projectHubArtifactShareModerateComment.permissionAtom(environmentId),
  );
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

  const loadingContent = selectedArtifactId !== null && resolvedNonce !== requestNonce;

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

  const handleShareChanged = useCallback(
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
      if (shareIdentityChanged) {
        setCommentsRefreshNonce((prev) => prev + 1);
      }
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches active artifact shares on mount and whenever the Shared filter is selected so badges, filters, and modal stay fresh.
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
  const sharedArtifacts = useMemo(() => {
    const byId = new Map<string, ProjectArtifactMeta>();
    for (const artifact of activeArtifacts) {
      if (sharesByArtifactId.has(artifact.id)) byId.set(artifact.id, artifact);
    }
    for (const artifact of effectiveArchivedArtifacts) {
      if (sharesByArtifactId.has(artifact.id) && !byId.has(artifact.id)) {
        byId.set(artifact.id, artifact);
      }
    }
    return [...byId.values()].sort((a, b) => {
      const shareA = sharesByArtifactId.get(a.id);
      const shareB = sharesByArtifactId.get(b.id);
      return (shareB?.updatedAt ?? b.updatedAt).localeCompare(shareA?.updatedAt ?? a.updatedAt);
    });
  }, [activeArtifacts, effectiveArchivedArtifacts, sharesByArtifactId]);
  const collectionArtifacts =
    collection === "archived"
      ? effectiveArchivedArtifacts
      : collection === "shared"
        ? sharedArtifacts
        : activeArtifacts;
  const selectedKnownMeta =
    selectedArtifactId !== null
      ? (collectionArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
        activeArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
        effectiveArchivedArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
        null)
      : null;
  const loadedArtifactCurrentVersion =
    loaded?.artifact.id === selectedArtifactId ? loaded.artifact.currentVersion : 0;
  const maxKnownVersion = Math.max(
    selectedKnownMeta?.currentVersion ?? 0,
    loadedArtifactCurrentVersion,
  );
  const latestKnownVersion = maxKnownVersion > 0 ? maxKnownVersion : null;
  const effectiveVersion = selectedVersion === null ? latestKnownVersion : selectedVersion;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected artifact content and version history from server RPCs.
  useEffect(() => {
    if (selectedArtifactId === null) {
      return;
    }
    let cancelled = false;
    const expectedNonce = requestNonce;
    void (async () => {
      const [contentResult, historyResult] = await Promise.all([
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
      if (contentResult._tag === "Success") {
        setLoaded(contentResult.value);
        setLoadError(null);
      } else {
        setLoaded(null);
        setLoadError(formatEnvironmentQueryError(contentResult.cause, resolveMessage));
      }
      if (historyResult._tag === "Success") {
        setVersions(historyResult.value.versions);
      }
      setResolvedNonce(expectedNonce);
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
    requestNonce,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads and refreshes inline and document artifact comments (including owner-visible hidden external comments) when an artifact is open or hub revision updates.
  useEffect(() => {
    if (selectedArtifactId === null || snapshot.revision < 0 || commentsRefreshNonce < 0) return;
    let cancelled = false;
    void (async () => {
      const commentsResult = await runAtomCommand(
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
      if (commentsResult._tag === "Success") {
        setCommentThreads(commentsResult.value.comments);
      }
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
    setLoadError(null);
    setSelectedArtifactId(artifactId);
    setSelectedVersion(null);
    setRawView(false);
    setCanvasViewMode("canvas");
    setCanvasDrawerPanel(null);
    setExpandedReaderOpen(false);
    setCommentThreads([]);
    setReplyDrafts({});
    setRequestNonce((prev) => prev + 1);
  };

  const handleOpenInBrowser = async (artifactId: string, version?: number | null) => {
    if (!canOpenInBrowser || openingInBrowser) return;
    if (httpBaseUrl === null) {
      Dialog.alert(
        gt`Failed to open artifact in browser`,
        gt`The environment HTTP endpoint is unavailable.`,
      );
      return;
    }
    setOpeningInBrowser(true);
    const result = await createBrowserPreviewUrl({
      environmentId,
      input: {
        projectId,
        artifactId,
        ...(version !== undefined && version !== null ? { version } : {}),
      },
    });
    setOpeningInBrowser(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to open artifact in browser`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return;
    }
    const resolvedUrl = resolveArtifactBrowserPreviewUrl(httpBaseUrl, result.value.path);
    if (resolvedUrl === null) {
      Dialog.alert(
        gt`Failed to open artifact in browser`,
        gt`Could not resolve the preview URL for this environment.`,
      );
      return;
    }
    const opened = await tryOpenExternalUrl(resolvedUrl, "artifact-preview");
    if (!opened) {
      Dialog.alert(
        gt`Failed to open artifact in browser`,
        gt`Unable to open the link in your browser.`,
      );
    }
  };

  const handleSubmitReply = async (anchorId: string) => {
    const body = (replyDrafts[anchorId] ?? "").trim();
    if (!body || submittingReplyAnchorId === anchorId) return;
    const targetThread = commentThreads.find((t) => t.anchor.id === anchorId);
    const activeShareForReply =
      selectedArtifactId !== null ? (sharesByArtifactId.get(selectedArtifactId) ?? null) : null;
    const publishToShare =
      targetThread?.sharedThread?.shareActive === true &&
      activeShareForReply !== null &&
      targetThread.sharedThread.shareId === activeShareForReply.shareId;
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
      setCommentThreads((prev) =>
        prev.map((thread) => (thread.anchor.id === anchorId ? result.value : thread)),
      );
      setReplyDrafts((prev) => ({ ...prev, [anchorId]: "" }));
    } else {
      Dialog.alert(
        gt`Failed to reply to comment`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSyncShareComments = async () => {
    if (selectedArtifactId === null || syncingShareComments) return;
    setSyncingShareComments(true);
    const result = await syncShareCommentsCommand({
      environmentId,
      input: { projectId, artifactId: selectedArtifactId },
    });
    setSyncingShareComments(false);
    if (result._tag === "Success") {
      setCommentsRefreshNonce((prev) => prev + 1);
    } else {
      Dialog.alert(
        gt`Failed to sync shared comments`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleModerateShareComment = async (
    cloudCommentId: string,
    action: ShareCommentModerationAction,
  ) => {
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
      Dialog.alert(
        gt`Failed to moderate shared comment`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleToggleResolve = async (anchorId: string, resolved: boolean) => {
    if (resolvingAnchorId === anchorId) return;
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
      setCommentThreads((prev) =>
        prev.map((thread) => (thread.anchor.id === anchorId ? result.value : thread)),
      );
    } else {
      Dialog.alert(
        gt`Failed to update comment status`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSelectVersion = (targetVersion: number, activeVersion: number | null) => {
    if (
      !shouldReloadArtifactVersion({
        activeVersion,
        targetVersion,
        hasLoadedVersion: loaded !== null,
        hasError: loadError !== null,
      })
    ) {
      return;
    }
    setLoadError(null);
    setSelectedVersion(
      latestKnownVersion !== null && targetVersion === latestKnownVersion ? null : targetVersion,
    );
    setRequestNonce((prev) => prev + 1);
  };

  const handleCanvasMutated = (updatedArtifact: ProjectArtifactMeta) => {
    setLoaded((prev) =>
      prev !== null && prev.artifact.id === updatedArtifact.id
        ? { ...prev, artifact: updatedArtifact }
        : prev,
    );
    setSelectedVersion(null);
    setRequestNonce((prev) => prev + 1);
  };

  const handleJumpToLatestVersion = () => {
    setLoadError(null);
    setSelectedVersion(null);
    setRequestNonce((prev) => prev + 1);
  };

  const handleRetryLoad = () => {
    if (selectedArtifactId === null) return;
    setLoadError(null);
    setRequestNonce((prev) => prev + 1);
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

  const handleTogglePin = async () => {
    const meta =
      (selectedArtifactId
        ? (collectionArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
          activeArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
          effectiveArchivedArtifacts.find((artifact) => artifact.id === selectedArtifactId))
        : null) ?? loaded?.artifact;
    if (!meta || pinning) return;
    setPinning(true);
    const result = await pinArtifact({
      environmentId,
      input: {
        projectId,
        artifactId: meta.id,
        pinned: !meta.pinned,
      },
    });
    setPinning(false);
    if (result._tag === "Success") {
      setLoaded((prev) =>
        prev && prev.artifact.id === result.value.id ? { ...prev, artifact: result.value } : prev,
      );
    } else {
      Dialog.alert(
        gt`Failed to update pin state`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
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
    } else {
      Dialog.alert(
        archived ? gt`Failed to archive artifact` : gt`Failed to restore artifact`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredArtifacts = collectionArtifacts.filter((artifact) => {
    if (kindFilter !== "all" && artifact.kind !== kindFilter) return false;
    if (normalizedFilter.length === 0) return true;
    return (
      artifact.title.toLowerCase().includes(normalizedFilter) ||
      artifact.slug.toLowerCase().includes(normalizedFilter) ||
      artifact.summary.toLowerCase().includes(normalizedFilter) ||
      artifact.tags.some((tag) => tag.toLowerCase().includes(normalizedFilter))
    );
  });

  const loadedMarkdownContent =
    selectedArtifactId !== null && !loadingContent && loaded?.artifact.kind === "markdown"
      ? loaded.content
      : null;
  const loadedArtifactVersion =
    selectedArtifactId !== null &&
    loaded !== null &&
    loaded.artifact.id === selectedArtifactId &&
    (!loadingContent || loaded.artifact.kind === "canvas")
      ? loaded.version.version
      : null;
  const partitionedComments = useMemo(() => {
    if (loadedArtifactVersion === null) {
      return null;
    }
    return partitionAndSortMobileArtifactComments(
      commentThreads,
      loadedMarkdownContent,
      loadedArtifactVersion,
      showResolvedComments,
    );
  }, [commentThreads, loadedMarkdownContent, loadedArtifactVersion, showResolvedComments]);

  if (selectedArtifactId !== null) {
    const snapshotSelectedMeta =
      collectionArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
      activeArtifacts.find((artifact) => artifact.id === selectedArtifactId) ??
      effectiveArchivedArtifacts.find((artifact) => artifact.id === selectedArtifactId);
    const selectedMeta =
      loaded !== null &&
      loaded.artifact.id === selectedArtifactId &&
      (snapshotSelectedMeta === undefined ||
        loaded.artifact.updatedAt >= snapshotSelectedMeta.updatedAt)
        ? loaded.artifact
        : (snapshotSelectedMeta ?? loaded?.artifact);
    const isMarkdown = (loaded?.artifact.kind ?? selectedMeta?.kind) === "markdown";
    const isHtml = (loaded?.artifact.kind ?? selectedMeta?.kind) === "html";
    const isJson = (loaded?.artifact.kind ?? selectedMeta?.kind) === "json";
    const isImage = (loaded?.artifact.kind ?? selectedMeta?.kind) === "image";
    const isCanvas = (loaded?.artifact.kind ?? selectedMeta?.kind) === "canvas";
    const hasRenderableImage =
      isImage &&
      loaded !== null &&
      !rawView &&
      (loaded.content.startsWith("data:image/") ||
        loaded.content.startsWith("https://") ||
        loaded.content.startsWith("http://"));
    const activeVersion =
      selectedVersion ?? loaded?.version.version ?? selectedMeta?.currentVersion ?? null;
    const expectedVersion = selectedVersion ?? latestKnownVersion ?? null;
    const isLoadedForSelection =
      !loadingContent &&
      loaded !== null &&
      loaded.artifact.id === selectedArtifactId &&
      (expectedVersion === null || loaded.version.version === expectedVersion);
    const hasLoadedCanvasForArtifact =
      isCanvas &&
      !rawView &&
      loaded !== null &&
      loaded.artifact.id === selectedArtifactId &&
      loadError === null;
    const canvasCommentCount =
      partitionedComments !== null
        ? partitionedComments.openCount > 0
          ? partitionedComments.openCount
          : partitionedComments.resolvedCount
        : commentThreads.length;
    const studioDeclaredSlugs =
      isHtml && isLoadedForSelection && loaded
        ? parseDeclaredStudioJsonSources(loaded.content)
        : [];
    const loadedShareHtml =
      isHtml &&
      loaded !== null &&
      selectedMeta !== undefined &&
      loaded.artifact.id === selectedMeta.id
        ? loaded
        : null;
    const shareIsStudioHtml =
      loadedShareHtml !== null && isArtifactStudioHtml(loadedShareHtml.content);
    const shareStudioDeclaredSlugs =
      shareIsStudioHtml &&
      loadedShareHtml !== null &&
      loadedShareHtml.version.version === selectedMeta?.currentVersion
        ? parseDeclaredStudioJsonSources(loadedShareHtml.content)
        : [];
    const shareViewingVersion =
      selectedMeta !== undefined
        ? loaded !== null && loaded.artifact.id === selectedMeta.id
          ? loaded.version.version
          : (selectedVersion ?? selectedMeta.currentVersion)
        : undefined;
    const selectedShare = selectedMeta ? (sharesByArtifactId.get(selectedMeta.id) ?? null) : null;
    const selectedShareOutdated =
      selectedMeta !== undefined &&
      selectedShare !== null &&
      selectedMeta.currentVersion > selectedShare.publishedVersion;
    const studioSelection = isHtml
      ? selectStudioJsonArtifacts(snapshot.artifacts, studioDeclaredSlugs)
      : { selected: [], missing: [] };
    const boardSummary = isHtml ? summarizeStudioBoardTasks(snapshot.tasks) : null;

    const renderArtifactComments = () => {
      if (loaded === null || partitionedComments === null) return null;
      const { openCount, resolvedCount, visible } = partitionedComments;
      const viewingVersion = loaded.version.version;
      return (
        <View className="gap-2.5 border-t border-border-subtle py-4">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text textRole="label" className="font-t3-semibold text-foreground">
              {isMarkdown
                ? gt`Inline comments (${{ count: openCount }})`
                : gt`Comments (${{ count: openCount }})`}
            </Text>
            <View className="flex-row flex-wrap items-center gap-1.5">
              {canSyncShareComments && selectedShare !== null ? (
                <Chip
                  label={syncingShareComments ? gt`Syncing…` : gt`Sync`}
                  icon="arrow.clockwise"
                  size="small"
                  disabled={syncingShareComments}
                  onPress={() => void handleSyncShareComments()}
                />
              ) : null}
              {resolvedCount > 0 ? (
                <Chip
                  label={
                    showResolvedComments
                      ? gt`Hide resolved`
                      : gt`Show resolved (${{ count: resolvedCount }})`
                  }
                  size="small"
                  selected={showResolvedComments}
                  onPress={() => setShowResolvedComments((prev) => !prev)}
                />
              ) : null}
            </View>
          </View>

          {(isHtml || isCanvas) &&
          canCreateComment &&
          (isLoadedForSelection || hasLoadedCanvasForArtifact) ? (
            <HtmlDocumentComment
              key={isCanvas ? loaded.artifact.id : loaded.version.id}
              environmentId={environmentId}
              projectId={projectId}
              loaded={loaded}
              onPosted={() => setCommentsRefreshNonce((n) => n + 1)}
            />
          ) : null}
          {visible.length === 0 ? (
            <Text textRole="caption" className="text-foreground-muted">
              {isMarkdown ? (
                <T>No open inline comments on this artifact.</T>
              ) : (
                <T>No open comments on this artifact.</T>
              )}
            </Text>
          ) : (
            visible.map(({ thread, resolvedAnchor, isResolved }) => {
              const anchorId = thread.anchor.id;
              const replyDraft = replyDrafts[anchorId] ?? "";
              const isReplying = submittingReplyAnchorId === anchorId;
              const isResolving = resolvingAnchorId === anchorId;
              const isDocumentAnchor = thread.anchor.anchorKind === "document";
              const isSharedHubThread =
                thread.sharedThread !== undefined || thread.rootPost.authorKind === "external";
              const isSelectedShareActive =
                selectedShare !== null &&
                (thread.sharedThread?.shareId === undefined ||
                  thread.sharedThread.shareId === selectedShare.shareId);
              const canPublishExternalReply =
                !isSharedHubThread ||
                (thread.sharedThread?.shareActive === true && isSelectedShareActive);
              const canReplyThisThread = canReplyComment && canPublishExternalReply;

              const rootHubInfo = thread.sharedThread?.commentsByPostId[thread.rootPost.id];
              const rootCloudCommentId =
                rootHubInfo?.cloudCommentId ?? thread.sharedThread?.rootCloudCommentId ?? null;
              const rootHiddenAt = rootHubInfo?.hiddenAt ?? null;
              const rootAuthorEmail = rootHubInfo?.authorEmail ?? null;

              return (
                <View key={anchorId} className="gap-2 border-t border-border-subtle py-3">
                  <View className="flex-row flex-wrap items-center gap-1.5">
                    {isSharedHubThread ? (
                      <View className="rounded-full bg-update px-2 py-0.5">
                        <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                          <T>External · Shared link</T>
                        </Text>
                      </View>
                    ) : null}
                    {thread.anchor.anchorKind === "element" ? (
                      <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                        <T>Element comment</T>
                      </Text>
                    ) : null}
                    {isDocumentAnchor ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="micro" className="text-foreground-muted">
                          <T>Document comment</T>
                        </Text>
                      </View>
                    ) : null}
                    {rootHiddenAt !== null ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text
                          textRole="micro"
                          className="font-t3-semibold text-foreground-secondary"
                        >
                          <T>Hidden from shared link</T>
                        </Text>
                      </View>
                    ) : null}
                    {!isDocumentAnchor && resolvedAnchor.status === "detached" ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="micro" className="text-foreground-muted">
                          {gt`Passage changed in v${{ version: viewingVersion }}`}
                        </Text>
                      </View>
                    ) : null}
                    {thread.anchor.artifactVersion !== viewingVersion ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="micro" className="text-foreground-muted">
                          {gt`v${{ version: thread.anchor.artifactVersion }}`}
                        </Text>
                      </View>
                    ) : null}
                    {isResolved ? (
                      <View className="rounded-full bg-update px-2 py-0.5">
                        <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                          <T>Resolved</T>
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {!isDocumentAnchor && thread.anchor.quote ? (
                    <View className="border-l-2 border-border-strong pl-2.5">
                      <Text textRole="caption" numberOfLines={3} className="text-foreground-muted">
                        {thread.anchor.quote}
                      </Text>
                    </View>
                  ) : null}

                  <View className="gap-1">
                    <View className="flex-row items-center justify-between gap-2">
                      <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                        <Text textRole="caption" className="font-t3-semibold text-foreground">
                          {thread.rootPost.authorLabel}
                        </Text>
                        {rootAuthorEmail ? (
                          <Text
                            textRole="micro"
                            numberOfLines={1}
                            className="text-foreground-muted"
                          >
                            {rootAuthorEmail}
                          </Text>
                        ) : null}
                      </View>
                      <Text textRole="micro" className="text-foreground-muted">
                        {formatHubTimestamp(thread.rootPost.createdAt, resolveMessage)}
                      </Text>
                    </View>
                    <ProjectHubMarkdown
                      environmentId={environmentId}
                      markdown={thread.rootPost.body}
                      onOpenThreadLink={(threadId) => {
                        setCanvasDrawerPanel(null);
                        props.onOpenThread(threadId);
                      }}
                    />
                    {canModerateShareComment && rootCloudCommentId !== null ? (
                      <View className="flex-row flex-wrap items-center gap-1.5 pt-1">
                        <Chip
                          label={rootHiddenAt !== null ? gt`Unhide` : gt`Hide`}
                          icon={rootHiddenAt !== null ? "eye" : "eye.slash"}
                          size="small"
                          disabled={moderatingCommentId === rootCloudCommentId}
                          onPress={() =>
                            void handleModerateShareComment(
                              rootCloudCommentId,
                              rootHiddenAt !== null ? "unhide" : "hide",
                            )
                          }
                        />
                        <Chip
                          label={gt`Delete`}
                          icon="trash"
                          size="small"
                          disabled={moderatingCommentId === rootCloudCommentId}
                          onPress={() =>
                            void handleModerateShareComment(rootCloudCommentId, "delete")
                          }
                        />
                      </View>
                    ) : null}
                  </View>

                  {thread.replies.length > 0 ? (
                    <View className="gap-2 border-t border-border-subtle pt-2">
                      {thread.replies.map((reply) => {
                        const replyHubInfo = thread.sharedThread?.commentsByPostId[reply.id];
                        const replyCloudCommentId = replyHubInfo?.cloudCommentId ?? null;
                        const replyHiddenAt = replyHubInfo?.hiddenAt ?? null;
                        const replyAuthorEmail = replyHubInfo?.authorEmail ?? null;
                        return (
                          <View key={reply.id} className="gap-1 pl-2">
                            <View className="flex-row items-center justify-between gap-2">
                              <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                                <Text
                                  textRole="caption"
                                  className="font-t3-semibold text-foreground"
                                >
                                  {reply.authorLabel}
                                </Text>
                                {replyAuthorEmail ? (
                                  <Text
                                    textRole="micro"
                                    numberOfLines={1}
                                    className="text-foreground-muted"
                                  >
                                    {replyAuthorEmail}
                                  </Text>
                                ) : null}
                                {replyHiddenAt !== null ? (
                                  <View className="rounded-full bg-subtle px-2 py-0.5">
                                    <Text
                                      textRole="micro"
                                      className="font-t3-semibold text-foreground-secondary"
                                    >
                                      <T>Hidden</T>
                                    </Text>
                                  </View>
                                ) : null}
                              </View>
                              <Text textRole="micro" className="text-foreground-muted">
                                {formatHubTimestamp(reply.createdAt, resolveMessage)}
                              </Text>
                            </View>
                            <ProjectHubMarkdown
                              environmentId={environmentId}
                              markdown={reply.body}
                              onOpenThreadLink={(threadId) => {
                                setCanvasDrawerPanel(null);
                                props.onOpenThread(threadId);
                              }}
                            />
                            {canModerateShareComment && replyCloudCommentId !== null ? (
                              <View className="flex-row flex-wrap items-center gap-1.5 pt-1">
                                <Chip
                                  label={replyHiddenAt !== null ? gt`Unhide` : gt`Hide`}
                                  icon={replyHiddenAt !== null ? "eye" : "eye.slash"}
                                  size="small"
                                  disabled={moderatingCommentId === replyCloudCommentId}
                                  onPress={() =>
                                    void handleModerateShareComment(
                                      replyCloudCommentId,
                                      replyHiddenAt !== null ? "unhide" : "hide",
                                    )
                                  }
                                />
                                <Chip
                                  label={gt`Delete`}
                                  icon="trash"
                                  size="small"
                                  disabled={moderatingCommentId === replyCloudCommentId}
                                  onPress={() =>
                                    void handleModerateShareComment(replyCloudCommentId, "delete")
                                  }
                                />
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  ) : null}

                  {isSharedHubThread && !canPublishExternalReply ? (
                    <Text
                      textRole="caption"
                      className="border-t border-border-subtle pt-2 text-foreground-muted"
                    >
                      <T>Shared link was revoked; external replies are disabled.</T>
                    </Text>
                  ) : null}

                  {canReplyThisThread ? (
                    <View className="gap-2 border-t border-border-subtle pt-2">
                      {isSharedHubThread ? (
                        <Text textRole="micro" className="text-foreground-muted">
                          <T>Your reply will be visible on the shared link.</T>
                        </Text>
                      ) : null}
                      <AppTextInput
                        accessibilityLabel={
                          isSharedHubThread
                            ? gt`Reply to shared thread`
                            : gt`Reply to comment thread`
                        }
                        value={replyDraft}
                        onChangeText={(value) =>
                          setReplyDrafts((prev) => ({ ...prev, [anchorId]: value }))
                        }
                        placeholder={
                          isSharedHubThread ? gt`Reply to shared thread…` : gt`Reply in thread…`
                        }
                        multiline
                        className="min-h-10 py-2"
                      />
                      <View className="flex-row flex-wrap items-center justify-between gap-2">
                        {!isSharedHubThread ? (
                          <Chip
                            label="@coordinator"
                            size="small"
                            onPress={() =>
                              setReplyDrafts((prev) => {
                                const curr = (prev[anchorId] ?? "").trimEnd();
                                if (/(^|\s)@coordinator\b/i.test(curr)) return prev;
                                return {
                                  ...prev,
                                  [anchorId]: curr ? `${curr} @coordinator ` : "@coordinator ",
                                };
                              })
                            }
                          />
                        ) : (
                          <View />
                        )}
                        <View className="flex-row items-center gap-2">
                          {canResolveComment ? (
                            <Chip
                              label={isResolved ? gt`Reopen` : gt`Resolve`}
                              size="small"
                              disabled={isResolving}
                              onPress={() => void handleToggleResolve(anchorId, !isResolved)}
                            />
                          ) : null}
                          <Button
                            label={
                              isReplying
                                ? gt`Sending…`
                                : isSharedHubThread
                                  ? gt`Reply to shared thread`
                                  : gt`Reply`
                            }
                            tone="primary"
                            size="compact"
                            disabled={isReplying || !replyDraft.trim()}
                            onPress={() => void handleSubmitReply(anchorId)}
                          />
                        </View>
                      </View>
                    </View>
                  ) : canResolveComment ? (
                    <View className="flex-row justify-end border-t border-border-subtle pt-2">
                      <Chip
                        label={isResolved ? gt`Reopen` : gt`Resolve`}
                        size="small"
                        disabled={isResolving}
                        onPress={() => void handleToggleResolve(anchorId, !isResolved)}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      );
    };

    return (
      <View className="flex-1 bg-screen">
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
          <Chip
            label={gt`All artifacts`}
            icon="chevron.left"
            size="small"
            onPress={() => {
              setExpandedReaderOpen(false);
              setSelectedArtifactId(null);
              setSelectedVersion(null);
              setCanvasViewMode("canvas");
              setCanvasDrawerPanel(null);
              setLoaded(null);
              setVersions([]);
              setLoadError(null);
            }}
          />
          {isCanvas ? (
            <ScrollView
              horizontal
              scrollsToTop={false}
              showsHorizontalScrollIndicator={false}
              className="min-w-0 flex-1"
              contentContainerClassName="flex-grow flex-row items-center justify-end gap-1.5"
            >
              {!rawView ? (
                <>
                  <Chip
                    label={gt({ context: "canvas view mode" })`Canvas`}
                    size="small"
                    selected={canvasViewMode === "canvas"}
                    onPress={() => setCanvasViewMode("canvas")}
                  />
                  <Chip
                    label={gt({ context: "canvas view mode" })`Diffs`}
                    size="small"
                    selected={canvasViewMode === "diffs"}
                    onPress={() => setCanvasViewMode("diffs")}
                  />
                  {activeVersion !== null ? (
                    <Chip
                      label={gt`v${{ version: activeVersion }}`}
                      icon={versions.length > 1 ? "chevron.down" : undefined}
                      size="small"
                      selected={canvasDrawerPanel === "versions"}
                      disabled={versions.length <= 1}
                      onPress={() => setCanvasDrawerPanel("versions")}
                    />
                  ) : null}
                  <Chip
                    label={
                      canvasCommentCount > 0
                        ? gt`Comments (${{ count: canvasCommentCount }})`
                        : gt`Comments`
                    }
                    icon="bubble.left"
                    size="small"
                    selected={canvasDrawerPanel === "comments"}
                    onPress={() => setCanvasDrawerPanel("comments")}
                  />
                </>
              ) : null}
              {isLoadedForSelection || hasLoadedCanvasForArtifact ? (
                <Chip
                  label={gt`Expand`}
                  icon="arrow.up.left.and.arrow.down.right"
                  size="small"
                  onPress={() => setExpandedReaderOpen(true)}
                />
              ) : null}
              <Chip
                label={rawView ? gt`Preview` : gt`Raw`}
                icon={rawView ? "eye" : "chevron.left.forwardslash.chevron.right"}
                size="small"
                onPress={() => setRawView((prev) => !prev)}
              />
              {(canReadShare || canManageShare) && selectedMeta ? (
                <Chip
                  label={selectedShare ? gt`Shared` : gt`Share`}
                  icon="square.and.arrow.up"
                  size="small"
                  selected={selectedShare !== null}
                  disabled={!isShareableArtifactKind(selectedMeta.kind) && selectedShare === null}
                  onPress={() => setShareModalOpen(true)}
                />
              ) : null}
              {canPin && selectedMeta ? (
                <Chip
                  label={selectedMeta.pinned ? gt`Unpin` : gt`Pin`}
                  icon={selectedMeta.pinned ? "pin.slash" : "pin"}
                  size="small"
                  selected={selectedMeta.pinned}
                  disabled={pinning}
                  onPress={() => void handleTogglePin()}
                />
              ) : null}
              {canArchive && selectedMeta ? (
                selectedMeta.archivedAt !== null ? (
                  <Chip
                    label={gt`Restore`}
                    icon="arrow.uturn.backward"
                    size="small"
                    disabled={archivingArtifactId === selectedMeta.id}
                    onPress={() => void handleSetArchived(selectedMeta.id, false)}
                  />
                ) : (
                  <Chip
                    label={gt`Archive`}
                    icon="archivebox"
                    size="small"
                    disabled={archivingArtifactId === selectedMeta.id}
                    onPress={() => void handleSetArchived(selectedMeta.id, true)}
                  />
                )
              ) : null}
            </ScrollView>
          ) : (
            <View className="flex-row flex-wrap items-center justify-end gap-1.5">
              {isLoadedForSelection ? (
                <Chip
                  label={gt`Expand`}
                  icon="arrow.up.left.and.arrow.down.right"
                  size="small"
                  onPress={() => setExpandedReaderOpen(true)}
                />
              ) : null}
              {isMarkdown || isHtml ? (
                <Chip
                  label={rawView ? gt`Preview` : gt`Raw`}
                  icon={rawView ? "eye" : "chevron.left.forwardslash.chevron.right"}
                  size="small"
                  onPress={() => setRawView((prev) => !prev)}
                />
              ) : null}
              {(canReadShare || canManageShare) && selectedMeta ? (
                <Chip
                  label={selectedShare ? gt`Shared` : gt`Share`}
                  icon="square.and.arrow.up"
                  size="small"
                  selected={selectedShare !== null}
                  disabled={!isShareableArtifactKind(selectedMeta.kind) && selectedShare === null}
                  onPress={() => setShareModalOpen(true)}
                />
              ) : null}
              {canPin && selectedMeta ? (
                <Chip
                  label={selectedMeta.pinned ? gt`Unpin` : gt`Pin`}
                  icon={selectedMeta.pinned ? "pin.slash" : "pin"}
                  size="small"
                  selected={selectedMeta.pinned}
                  disabled={pinning}
                  onPress={() => void handleTogglePin()}
                />
              ) : null}
              {canArchive && selectedMeta ? (
                selectedMeta.archivedAt !== null ? (
                  <Chip
                    label={gt`Restore`}
                    icon="arrow.uturn.backward"
                    size="small"
                    disabled={archivingArtifactId === selectedMeta.id}
                    onPress={() => void handleSetArchived(selectedMeta.id, false)}
                  />
                ) : (
                  <Chip
                    label={gt`Archive`}
                    icon="archivebox"
                    size="small"
                    disabled={archivingArtifactId === selectedMeta.id}
                    onPress={() => void handleSetArchived(selectedMeta.id, true)}
                  />
                )
              ) : null}
            </View>
          )}
        </View>

        {hasLoadedCanvasForArtifact && loaded ? (
          <ProjectHubCanvasViewer
            key={loaded.artifact.id}
            environmentId={environmentId}
            projectId={projectId}
            loaded={loaded}
            latestVersion={latestKnownVersion ?? undefined}
            followingLatest={selectedVersion === null}
            versions={versions}
            comments={commentThreads}
            activeShare={selectedShare}
            mode={canvasViewMode}
            onModeChange={setCanvasViewMode}
            hideInternalModeBar
            onJumpToLatest={handleJumpToLatestVersion}
            onCanvasMutated={handleCanvasMutated}
            onCommentsChanged={() => setCommentsRefreshNonce((prev) => prev + 1)}
            onOpenThread={props.onOpenThread}
          />
        ) : (
          <ScrollView
            className="flex-1"
            contentContainerClassName="gap-3 px-4 py-4 pb-10"
            scrollsToTop={props.scrollsToTop ?? true}
          >
            {selectedMeta ? (
              <View className="gap-2 rounded-2xl border border-border-subtle bg-card p-4">
                <View className="flex-row flex-wrap items-center gap-1.5">
                  {selectedMeta.pinned ? (
                    <SymbolView name="pin" size={14} tintColorClassName="accent-primary-text" />
                  ) : null}
                  {selectedMeta.archivedAt !== null ? (
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-foreground-secondary">
                        <T>Archived</T>
                      </Text>
                    </View>
                  ) : null}
                  <View className="rounded-full bg-update px-2 py-0.5">
                    <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                      {artifactKindLabel(selectedMeta.kind, resolveMessage)}
                    </Text>
                  </View>
                  {selectedMeta.kind === "html" ? (
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-foreground-secondary">
                        <T>Studio</T>
                      </Text>
                    </View>
                  ) : null}
                  <View className="rounded-full bg-subtle px-2 py-0.5">
                    <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                      {gt`v${{ version: activeVersion ?? selectedMeta.currentVersion }}`}
                    </Text>
                  </View>
                  {selectedShare !== null ? (
                    <View className="rounded-full bg-update px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                        <T>Shared</T>
                      </Text>
                    </View>
                  ) : null}
                  {selectedShareOutdated ? (
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-warning-foreground">
                        <T>Outdated</T>
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text textRole="headline" className="font-t3-semibold text-foreground">
                  {selectedMeta.title}
                </Text>
                {selectedMeta.summary.trim().length > 0 ? (
                  <Text textRole="label" className="text-foreground-muted">
                    {selectedMeta.summary}
                  </Text>
                ) : null}
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`${{ slug: selectedMeta.slug }} · ${{
                    when: formatHubTimestamp(
                      (isLoadedForSelection ? loaded?.version.createdAt : null) ??
                        selectedMeta.updatedAt,
                      resolveMessage,
                    ),
                  }}`}
                  {isLoadedForSelection && loaded
                    ? ` · ${formatByteSize(loaded.version.byteSize)}`
                    : ""}
                </Text>

                {versions.length > 1 ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerClassName="gap-1.5 pt-1"
                  >
                    {versions.map((ver) => {
                      const active = activeVersion === ver.version;
                      return (
                        <Chip
                          key={ver.id}
                          label={gt`v${{ version: ver.version }}`}
                          size="small"
                          selected={active}
                          onPress={() => handleSelectVersion(ver.version, activeVersion)}
                        />
                      );
                    })}
                  </ScrollView>
                ) : null}
              </View>
            ) : null}

            {loadingContent ? (
              <View className="items-center justify-center py-8">
                <AppActivityIndicator colorClassName="accent-icon-muted" />
              </View>
            ) : loadError ? (
              <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
                <Text textRole="footnote" className="text-danger-foreground">
                  {loadError}
                </Text>
                <View className="flex-row justify-start">
                  <Button
                    label={gt`Retry`}
                    icon="arrow.clockwise"
                    tone="secondary"
                    size="compact"
                    onPress={handleRetryLoad}
                  />
                </View>
              </View>
            ) : isLoadedForSelection && loaded ? (
              <>
                <View className="rounded-2xl border border-border-subtle bg-card p-4">
                  {isMarkdown && !rawView ? (
                    <ProjectHubMarkdown
                      environmentId={environmentId}
                      markdown={loaded.content}
                      onOpenThreadLink={props.onOpenThread}
                    />
                  ) : isHtml && !rawView ? (
                    <View className="gap-3">
                      <View className="flex-row flex-wrap items-center justify-between gap-2">
                        <View className="flex-row items-center gap-1.5">
                          <View className="rounded-full bg-update px-2 py-0.5">
                            <Text
                              textRole="micro"
                              className="font-t3-semibold text-update-foreground"
                            >
                              <T>Artifact Studio</T>
                            </Text>
                          </View>
                          <Text textRole="caption" className="font-mono text-foreground-muted">
                            {`r${snapshot.revision}`}
                          </Text>
                        </View>
                      </View>

                      <View className="flex-row flex-wrap items-center gap-2">
                        {canOpenInBrowser ? (
                          <Button
                            label={openingInBrowser ? gt`Opening...` : gt`Open in browser`}
                            icon="safari"
                            tone="primary"
                            size="compact"
                            disabled={openingInBrowser}
                            onPress={() =>
                              void handleOpenInBrowser(loaded.artifact.id, loaded.version.version)
                            }
                          />
                        ) : null}
                        <Chip
                          label={gt`View HTML source`}
                          icon="chevron.left.forwardslash.chevron.right"
                          size="small"
                          onPress={() => setRawView(true)}
                        />
                      </View>

                      <Text textRole="footnote" className="text-foreground-muted">
                        <T>
                          Open this HTML artifact in your browser to interact with it full screen.
                          Live Board metrics and bound JSON datasets are summarized below.
                        </T>
                      </Text>

                      {boardSummary ? (
                        <View className="gap-1.5 rounded-xl border border-border-subtle bg-subtle/40 p-3">
                          <Text textRole="label" className="font-t3-semibold text-foreground">
                            <T>Live Board State</T>
                          </Text>
                          <Text textRole="caption" className="text-foreground-muted">
                            <T>
                              <Var>{boardSummary.total}</Var> total ·{" "}
                              <Var>{boardSummary.completed}</Var> completed ·{" "}
                              <Var>{boardSummary.claimed}</Var> active ·{" "}
                              <Var>{boardSummary.ready}</Var> ready ·{" "}
                              <Var>{boardSummary.blocked}</Var> blocked
                            </T>
                          </Text>
                        </View>
                      ) : null}

                      <View className="gap-2">
                        <Text textRole="label" className="font-t3-semibold text-foreground">
                          {gt`Bound JSON Sources (${{ count: studioSelection.selected.length }})`}
                        </Text>
                        {studioSelection.selected.length === 0 ? (
                          <Text textRole="caption" className="text-foreground-muted">
                            <T>No JSON artifacts bound yet.</T>
                          </Text>
                        ) : (
                          studioSelection.selected.map((jsonArtifact) => (
                            <Pressable
                              key={jsonArtifact.id}
                              accessibilityRole="button"
                              accessibilityLabel={gt`Open JSON dataset ${{ title: jsonArtifact.title }}`}
                              onPress={() => handleSelectArtifact(jsonArtifact.id)}
                              className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-subtle/40 px-3 py-2.5 active:opacity-75"
                            >
                              <View className="min-w-0 flex-1 gap-0.5">
                                <Text
                                  textRole="footnote"
                                  className="font-t3-semibold text-foreground"
                                >
                                  {jsonArtifact.title}
                                </Text>
                                <Text
                                  textRole="caption"
                                  className="font-mono text-foreground-muted"
                                >
                                  {`${jsonArtifact.slug} · v${jsonArtifact.currentVersion}`}
                                </Text>
                              </View>
                              <SymbolView
                                name="chevron.right"
                                size={14}
                                tintColorClassName="accent-icon-muted"
                              />
                            </Pressable>
                          ))
                        )}

                        {studioSelection.missing.length > 0 ? (
                          <Text textRole="caption" className="text-warning-foreground">
                            {gt`Missing declared datasets: ${{ slugs: studioSelection.missing.join(", ") }}`}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                  ) : hasRenderableImage ? (
                    <Image
                      source={{ uri: loaded.content }}
                      accessibilityLabel={loaded.artifact.title}
                      resizeMode="contain"
                      className="h-80 w-full rounded-xl"
                    />
                  ) : (
                    <ScrollView horizontal showsHorizontalScrollIndicator>
                      <Text textRole="caption" selectable className="font-mono text-foreground">
                        {isJson || isCanvas ? formatJsonContent(loaded.content) : loaded.content}
                      </Text>
                    </ScrollView>
                  )}
                </View>

                {(isMarkdown || isHtml || commentThreads.length > 0 || selectedShare !== null) &&
                partitionedComments !== null
                  ? renderArtifactComments()
                  : null}
              </>
            ) : null}
          </ScrollView>
        )}

        <Modal
          visible={isCanvas && canvasDrawerPanel !== null}
          transparent
          animationType="slide"
          onRequestClose={() => setCanvasDrawerPanel(null)}
        >
          <KeyboardAvoidingView
            behavior={Platform.OS === "ios" ? "padding" : undefined}
            className="flex-1 justify-end bg-black/60"
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close panel`}
              onPress={() => setCanvasDrawerPanel(null)}
              className="flex-1"
            />
            <View
              testID={
                canvasDrawerPanel === "versions" ? "canvas-versions-sheet" : "canvas-comments-sheet"
              }
              className="max-h-[78%] rounded-t-3xl border-t border-border bg-card"
              style={{ paddingBottom: Math.max(insets.bottom, 20) }}
            >
              <View className="items-center py-2">
                <View className="h-1 w-10 rounded-full bg-border-strong" />
              </View>
              <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 pb-3">
                <Text textRole="headline" className="font-t3-semibold text-foreground">
                  {canvasDrawerPanel === "versions" ? gt`Versions` : gt`Comments`}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Close`}
                  hitSlop={8}
                  onPress={() => setCanvasDrawerPanel(null)}
                  className="size-8 items-center justify-center rounded-full bg-subtle active:opacity-70"
                >
                  <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground" />
                </Pressable>
              </View>
              <ScrollView
                className="shrink"
                contentContainerClassName="px-4 py-2 pb-6"
                keyboardShouldPersistTaps="handled"
              >
                {canvasDrawerPanel === "versions"
                  ? versions.map((ver, idx) => {
                      const isCurrent = activeVersion === ver.version;
                      const isLatest = latestKnownVersion === ver.version;
                      return (
                        <Pressable
                          key={ver.id}
                          accessibilityRole="button"
                          accessibilityLabel={gt`Open version v${{ version: ver.version }}`}
                          onPress={() => {
                            handleSelectVersion(ver.version, activeVersion);
                            setCanvasDrawerPanel(null);
                          }}
                          className={
                            idx > 0
                              ? "gap-1 border-t border-border-subtle py-3 active:opacity-70"
                              : "gap-1 py-2.5 active:opacity-70"
                          }
                        >
                          <View className="flex-row items-center justify-between gap-2">
                            <View className="flex-row items-center gap-1.5">
                              <Text
                                textRole="footnote"
                                className="font-t3-semibold text-foreground"
                              >
                                {gt`v${{ version: ver.version }}`}
                              </Text>
                              {isLatest ? (
                                <View className="rounded-full bg-update px-2 py-0.5">
                                  <Text
                                    textRole="micro"
                                    className="font-t3-semibold text-update-foreground"
                                  >
                                    <T>Latest</T>
                                  </Text>
                                </View>
                              ) : null}
                              {isCurrent ? (
                                <View className="rounded-full bg-subtle px-2 py-0.5">
                                  <Text
                                    textRole="micro"
                                    className="font-t3-semibold text-foreground-secondary"
                                  >
                                    <T>Viewing</T>
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                            <Text textRole="micro" className="text-foreground-muted">
                              {formatHubTimestamp(ver.createdAt, resolveMessage)}
                            </Text>
                          </View>
                          {ver.changeNote.trim().length > 0 ? (
                            <Text textRole="caption" className="text-foreground-muted">
                              {ver.changeNote}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })
                  : renderArtifactComments()}
              </ScrollView>
            </View>
          </KeyboardAvoidingView>
        </Modal>

        {selectedMeta ? (
          <ArtifactShareModal
            visible={shareModalOpen}
            onClose={() => setShareModalOpen(false)}
            environmentId={environmentId}
            projectId={projectId}
            artifact={selectedMeta}
            share={selectedShare}
            relayConnected={shareRelayConnected}
            isStudioHtml={shareIsStudioHtml}
            studioDeclaredSlugs={shareStudioDeclaredSlugs}
            viewingVersion={shareViewingVersion}
            onShareChanged={handleShareChanged}
          />
        ) : null}

        <Modal
          visible={expandedReaderOpen}
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => setExpandedReaderOpen(false)}
        >
          <View
            className="flex-1 bg-screen"
            style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
          >
            <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
              <View className="min-w-0 flex-1 flex-row items-center gap-2">
                <Text
                  textRole="label"
                  numberOfLines={1}
                  className="min-w-0 flex-1 font-t3-semibold text-foreground"
                >
                  {selectedMeta?.title ?? loaded?.artifact.title ?? ""}
                </Text>
                {activeVersion !== null ? (
                  <View className="rounded-full bg-subtle px-2 py-0.5">
                    <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                      {gt`v${{ version: activeVersion }}`}
                    </Text>
                  </View>
                ) : null}
              </View>
              <View className="flex-row items-center gap-1.5">
                {isHtml && canOpenInBrowser && isLoadedForSelection && loaded ? (
                  <Chip
                    label={openingInBrowser ? gt`Opening...` : gt`Open in browser`}
                    icon="safari"
                    size="small"
                    disabled={openingInBrowser}
                    onPress={() =>
                      void handleOpenInBrowser(loaded.artifact.id, loaded.version.version)
                    }
                  />
                ) : null}
                {isCanvas && !rawView ? (
                  <>
                    <Chip
                      label={gt({ context: "canvas view mode" })`Canvas`}
                      size="small"
                      selected={canvasViewMode === "canvas"}
                      onPress={() => setCanvasViewMode("canvas")}
                    />
                    <Chip
                      label={gt({ context: "canvas view mode" })`Diffs`}
                      size="small"
                      selected={canvasViewMode === "diffs"}
                      onPress={() => setCanvasViewMode("diffs")}
                    />
                  </>
                ) : null}
                {isMarkdown || isHtml || isCanvas ? (
                  <Chip
                    label={rawView ? gt`Preview` : gt`Raw`}
                    icon={rawView ? "eye" : "chevron.left.forwardslash.chevron.right"}
                    size="small"
                    onPress={() => setRawView((prev) => !prev)}
                  />
                ) : null}
                <Chip
                  label={gt`Close`}
                  icon="xmark"
                  size="small"
                  onPress={() => setExpandedReaderOpen(false)}
                />
              </View>
            </View>

            {hasLoadedCanvasForArtifact && loaded ? (
              <ProjectHubCanvasViewer
                key={loaded.artifact.id}
                environmentId={environmentId}
                projectId={projectId}
                loaded={loaded}
                latestVersion={latestKnownVersion ?? undefined}
                followingLatest={selectedVersion === null}
                versions={versions}
                comments={commentThreads}
                activeShare={selectedShare}
                mode={canvasViewMode}
                onModeChange={setCanvasViewMode}
                hideInternalModeBar
                inFullscreenModal
                onJumpToLatest={handleJumpToLatestVersion}
                onCanvasMutated={handleCanvasMutated}
                onCommentsChanged={() => setCommentsRefreshNonce((prev) => prev + 1)}
                onOpenThread={(threadId) => {
                  setExpandedReaderOpen(false);
                  props.onOpenThread(threadId);
                }}
              />
            ) : loadingContent ? (
              <View className="flex-1 items-center justify-center py-8">
                <AppActivityIndicator colorClassName="accent-icon-muted" />
              </View>
            ) : loadError ? (
              <View className="p-4">
                <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
                  <Text textRole="footnote" className="text-danger-foreground">
                    {loadError}
                  </Text>
                  <View className="flex-row justify-start">
                    <Button
                      label={gt`Retry`}
                      icon="arrow.clockwise"
                      tone="secondary"
                      size="compact"
                      onPress={handleRetryLoad}
                    />
                  </View>
                </View>
              </View>
            ) : isLoadedForSelection && loaded ? (
              <ScrollView className="flex-1" contentContainerClassName="gap-4 px-4 py-4 pb-10">
                {isMarkdown && !rawView ? (
                  <ProjectHubMarkdown
                    environmentId={environmentId}
                    markdown={loaded.content}
                    onOpenThreadLink={(threadId) => {
                      setExpandedReaderOpen(false);
                      props.onOpenThread(threadId);
                    }}
                  />
                ) : isHtml && !rawView ? (
                  <View className="gap-4">
                    <Text textRole="footnote" className="text-foreground-muted">
                      <T>
                        Open this HTML artifact in your browser for full interactive rendering, or
                        switch to Raw to inspect the HTML source.
                      </T>
                    </Text>
                    {boardSummary ? (
                      <View className="gap-1.5 rounded-xl border border-border-subtle bg-card p-3">
                        <Text textRole="label" className="font-t3-semibold text-foreground">
                          <T>Live Board State</T>
                        </Text>
                        <Text textRole="caption" className="text-foreground-muted">
                          <T>
                            <Var>{boardSummary.total}</Var> total ·{" "}
                            <Var>{boardSummary.completed}</Var> completed ·{" "}
                            <Var>{boardSummary.claimed}</Var> active ·{" "}
                            <Var>{boardSummary.ready}</Var> ready ·{" "}
                            <Var>{boardSummary.blocked}</Var> blocked
                          </T>
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : hasRenderableImage ? (
                  <Image
                    source={{ uri: loaded.content }}
                    accessibilityLabel={loaded.artifact.title}
                    resizeMode="contain"
                    className="h-[480px] w-full rounded-xl"
                  />
                ) : (
                  <ScrollView horizontal showsHorizontalScrollIndicator>
                    <Text textRole="caption" selectable className="font-mono text-foreground">
                      {isJson || isCanvas ? formatJsonContent(loaded.content) : loaded.content}
                    </Text>
                  </ScrollView>
                )}
              </ScrollView>
            ) : (
              <View className="flex-1 items-center justify-center py-8">
                <AppActivityIndicator colorClassName="accent-icon-muted" />
              </View>
            )}
          </View>
        </Modal>
      </View>
    );
  }

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-3 px-4 py-3 pb-10"
      keyboardShouldPersistTaps="handled"
      scrollsToTop={props.scrollsToTop ?? true}
    >
      <AppTextInput
        accessibilityLabel={gt`Filter artifacts`}
        value={filterText}
        onChangeText={setFilterText}
        placeholder={gt`Filter by title, slug, or tag…`}
        className="min-h-11 py-2"
      />

      <View className="flex-row flex-wrap items-center gap-1.5">
        {ARTIFACT_COLLECTIONS.map((entry) => (
          <Chip
            key={entry.value}
            label={
              entry.value === "shared" && sharesByArtifactId.size > 0
                ? gt`Shared (${{ count: sharesByArtifactId.size }})`
                : resolveMessage(entry.label)
            }
            size="small"
            selected={collection === entry.value}
            onPress={() => handleSelectCollection(entry.value)}
          />
        ))}
      </View>

      <ScrollView
        horizontal
        scrollsToTop={false}
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-1.5"
      >
        {ARTIFACT_KIND_FILTERS.map((filter) => (
          <Chip
            key={filter.value}
            label={resolveMessage(filter.label)}
            size="small"
            selected={kindFilter === filter.value}
            onPress={() => setKindFilter(filter.value)}
          />
        ))}
      </ScrollView>

      <Text textRole="label" className="font-t3-semibold text-foreground">
        {collection === "archived"
          ? gt`Archived artifacts (${{ count: filteredArtifacts.length }})`
          : collection === "shared"
            ? gt`Shared artifacts (${{ count: filteredArtifacts.length }})`
            : gt`Artifacts (${{ count: filteredArtifacts.length }})`}
      </Text>

      {collection === "archived" && archivedError !== null ? (
        <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
          <Text textRole="footnote" className="text-danger-foreground">
            {archivedError}
          </Text>
          <View className="flex-row justify-start">
            <Button
              label={gt`Retry`}
              icon="arrow.clockwise"
              tone="secondary"
              size="compact"
              disabled={loadingArchived}
              onPress={handleRetryArchived}
            />
          </View>
        </View>
      ) : null}

      {collection === "archived" && loadingArchived && filteredArtifacts.length === 0 ? (
        <View className="items-center justify-center py-8">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : filteredArtifacts.length === 0 ? (
        collection === "archived" && archivedError !== null ? null : (
          <View className="rounded-2xl border border-border-subtle bg-card p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {collection === "archived" &&
              normalizedFilter.length === 0 &&
              kindFilter === "all" ? (
                <T>No archived artifacts.</T>
              ) : collection === "shared" &&
                normalizedFilter.length === 0 &&
                kindFilter === "all" ? (
                <T>No shared artifacts yet.</T>
              ) : (
                <T>No artifacts match the current filter.</T>
              )}
            </Text>
          </View>
        )
      ) : (
        filteredArtifacts.map((artifact) => {
          const activeShare = sharesByArtifactId.get(artifact.id) ?? null;
          const isShareOutdated =
            activeShare !== null && artifact.currentVersion > activeShare.publishedVersion;
          return (
            <View
              key={artifact.id}
              className="gap-2 rounded-2xl border border-border-subtle bg-card p-3.5"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Open artifact ${{ title: artifact.title }}`}
                onPress={() => handleSelectArtifact(artifact.id)}
                className="gap-2 active:opacity-75"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <View className="flex-row flex-wrap items-center gap-1.5">
                    {artifact.pinned ? (
                      <SymbolView name="pin" size={14} tintColorClassName="accent-primary-text" />
                    ) : null}
                    {artifact.archivedAt !== null ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text
                          textRole="micro"
                          className="font-t3-semibold text-foreground-secondary"
                        >
                          <T>Archived</T>
                        </Text>
                      </View>
                    ) : null}
                    <View className="flex-row items-center gap-1 rounded-full bg-update px-2 py-0.5">
                      {artifact.kind === "canvas" ? (
                        <SymbolView
                          name="flowchart"
                          size={11}
                          tintColorClassName="accent-update-foreground"
                        />
                      ) : null}
                      <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                        {artifactKindLabel(artifact.kind, resolveMessage)}
                      </Text>
                    </View>
                    {artifact.kind === "html" ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text
                          textRole="micro"
                          className="font-t3-semibold text-foreground-secondary"
                        >
                          <T>Studio</T>
                        </Text>
                      </View>
                    ) : null}
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                        {gt`v${{ version: artifact.currentVersion }}`}
                      </Text>
                    </View>
                    {activeShare !== null ? (
                      <View className="rounded-full bg-update px-2 py-0.5">
                        <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                          <T>Shared</T>
                        </Text>
                      </View>
                    ) : null}
                    {isShareOutdated ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="micro" className="font-t3-semibold text-warning-foreground">
                          <T>Outdated</T>
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text textRole="caption" className="text-foreground-muted">
                    {formatHubTimestamp(artifact.updatedAt, resolveMessage)}
                  </Text>
                </View>

                <Text textRole="footnote" className="font-t3-semibold text-foreground">
                  {artifact.title}
                </Text>

                {artifact.summary.trim().length > 0 ? (
                  <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
                    {artifact.summary}
                  </Text>
                ) : null}

                {artifact.tags.length > 0 ? (
                  <View className="flex-row flex-wrap gap-1.5">
                    {artifact.tags.map((tag) => (
                      <View key={tag} className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="micro" className="text-foreground-muted">
                          {tag}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </Pressable>

              {canArchive ? (
                <View className="flex-row justify-end border-t border-border-subtle pt-2">
                  {artifact.archivedAt !== null ? (
                    <Button
                      label={gt`Restore`}
                      icon="arrow.uturn.backward"
                      tone="secondary"
                      size="compact"
                      disabled={archivingArtifactId === artifact.id}
                      onPress={() => void handleSetArchived(artifact.id, false)}
                    />
                  ) : (
                    <Button
                      label={gt`Archive`}
                      icon="archivebox"
                      tone="secondary"
                      size="compact"
                      disabled={archivingArtifactId === artifact.id}
                      onPress={() => void handleSetArchived(artifact.id, true)}
                    />
                  )}
                </View>
              ) : null}
            </View>
          );
        })
      )}
    </ScrollView>
  );
}
