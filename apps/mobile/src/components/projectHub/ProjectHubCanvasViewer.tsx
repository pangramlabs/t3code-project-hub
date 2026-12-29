import { useAtomValue } from "@effect/atom-react";
import {
  buildRelayCanvasRoomSubprotocols,
  createCanvasLiveRoomController,
  extractShareTokenFromUrl,
  fetchRelayCanvasRoomTicket,
  type CanvasLiveAuthority,
  type CanvasLiveConnectionDescriptor,
  type CanvasLiveSyncMachineState,
  type CanvasRoomWebSocketLike,
} from "@t3tools/client-runtime/project-hub-canvas-live";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { shareHasEditorAccess, type ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactMeta,
  ProjectArtifactVersion,
} from "@t3tools/contracts/projectHub";
import type {
  B3CanvasDocumentV1,
  B3CanvasElement,
  CanvasDiffItem,
} from "@t3tools/contracts/projectHubCanvas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { useSplitPage } from "../../features/layout/useSplitPage";
import { useWorkspaceTabControls } from "../../features/layout/workspace/WorkspaceTabsContext";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { Notice } from "../ui/Notice";
import { useControlTheme } from "../ui/useControlTheme";
import { ProjectHubCanvasDiffView } from "./ProjectHubCanvasDiffView";
import { ProjectHubCanvasInspectorSheet } from "./ProjectHubCanvasInspectorSheet";
import {
  isProjectHubCanvasLiveSupportedByConfig,
  isProjectHubCanvasSupportedByConfig,
} from "./projectHubCapabilities";
import {
  buildCanvasControlScript,
  buildCanvasInteractiveSvgMarkup,
  buildCanvasWebViewHtml,
  buildOwnerBatchSubmissionIds,
  parseCanvasDocumentContent,
  parseCanvasWebViewMessage,
  summarizeCanvasDraftActions,
} from "./projectHubCanvasHelpers";
import {
  resolveMobileCanvasRelayUrl,
  resolveMobileCanvasRoomUrl,
} from "./projectHubCanvasLiveBinding";

export type ProjectHubCanvasViewMode = "canvas" | "diffs";

export interface ProjectHubCanvasViewerProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly loaded: ProjectArtifactContent;
  readonly latestVersion?: number | undefined;
  readonly followingLatest?: boolean | undefined;
  readonly versions: ReadonlyArray<ProjectArtifactVersion>;
  readonly comments: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly activeShare?: ArtifactShareSummary | null | undefined;
  readonly mode?: ProjectHubCanvasViewMode | undefined;
  readonly onModeChange?: ((mode: ProjectHubCanvasViewMode) => void) | undefined;
  readonly hideInternalModeBar?: boolean | undefined;
  readonly inFullscreenModal?: boolean | undefined;
  readonly onJumpToLatest?: (() => void) | undefined;
  readonly onCanvasMutated: (artifact: ProjectArtifactMeta) => void;
  readonly onCommentsChanged: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly resolveLiveRoomConnection?: (() => Promise<CanvasLiveConnectionDescriptor>) | undefined;
  readonly createLiveWebSocket?:
    | ((url: string, protocols?: ReadonlyArray<string>) => CanvasRoomWebSocketLike)
    | undefined;
}

type InspectedSelection =
  | { readonly kind: "live"; readonly elementId: string }
  | { readonly kind: "removed"; readonly element: B3CanvasElement };

export function ProjectHubCanvasViewer(props: ProjectHubCanvasViewerProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { colorScheme } = useControlTheme();
  const insets = useSafeAreaInsets();
  const workspace = useWorkspaceTabControls();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const screenMetrics = useNativeLayoutMetrics();
  const usesNativeColumns = useNativeWorkspaceColumnsSupported();
  const split = useSplitPage();

  const inFullscreenModal = props.inFullscreenModal === true;
  const isSplitMode = split.mode === "split";
  const safeArea = usesNativeColumns ? (columnMetrics ?? screenMetrics)?.safeArea : undefined;
  const contentSideInsets =
    inFullscreenModal || isSplitMode
      ? { left: 0, right: 0 }
      : {
          left: safeArea?.left ?? split.horizontalSafeInsetLeft ?? 0,
          right: safeArea?.right ?? split.horizontalSafeInsetRight ?? 0,
        };
  const sheetSideInsets = {
    left: safeArea?.left ?? insets.left,
    right: safeArea?.right ?? insets.right,
  };

  const iosBottomClearance = Math.max(
    columnMetrics?.safeArea.bottom ?? insets.bottom,
    24,
    workspace?.bottomClearance ?? 0,
  );
  const bottomClearance = inFullscreenModal
    ? 16
    : Platform.OS === "ios"
      ? iosBottomClearance
      : Math.max(insets.bottom, 16);
  const sheetBottomClearance =
    Platform.OS === "ios" ? Math.max(insets.bottom, 24) : Math.max(insets.bottom, 16);

  const effectiveLatestVersion = Math.max(
    props.latestVersion ?? props.loaded.artifact.currentVersion,
    props.loaded.artifact.currentVersion,
  );
  const isBehindLatest = props.loaded.version.version < effectiveLatestVersion;
  const isFollowingLatest = props.followingLatest === true;
  const isHistoricalVersion = !isFollowingLatest && isBehindLatest;
  const isRefreshingLatest = isFollowingLatest && isBehindLatest;

  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const preparedConnection = usePreparedConnection(props.environmentId);
  const relaySession = useAtomValue(managedRelaySessionAtom);
  const supportsCanvas = isProjectHubCanvasSupportedByConfig(serverConfig);
  const supportsCanvasLive = isProjectHubCanvasLiveSupportedByConfig(serverConfig);

  const canPatch = useAtomValue(
    serverEnvironment.projectHubCanvasPatch.permissionAtom(props.environmentId),
  );
  const canSubmitProposals = useAtomValue(
    serverEnvironment.projectHubCanvasSubmitProposals.permissionAtom(props.environmentId),
  );
  const canResolveProposal = useAtomValue(
    serverEnvironment.projectHubCanvasResolveProposal.permissionAtom(props.environmentId),
  );
  const canCreateComment = useAtomValue(
    serverEnvironment.projectHubArtifactCreateComment.permissionAtom(props.environmentId),
  );
  const canReplyComment = useAtomValue(
    serverEnvironment.projectHubArtifactReplyComment.permissionAtom(props.environmentId),
  );
  const canResolveComment = useAtomValue(
    serverEnvironment.projectHubArtifactResolveComment.permissionAtom(props.environmentId),
  );

  const submitProposals = useAtomCommand(serverEnvironment.projectHubCanvasSubmitProposals, {
    reportFailure: false,
  });

  const [internalMode, setInternalMode] = useState<ProjectHubCanvasViewMode>("canvas");
  const mode = props.mode ?? internalMode;
  const setMode = (nextMode: ProjectHubCanvasViewMode) => {
    if (props.onModeChange) {
      props.onModeChange(nextMode);
    } else {
      setInternalMode(nextMode);
    }
  };

  const [selection, setSelection] = useState<InspectedSelection | null>(null);
  const [submittingBatch, setSubmittingBatch] = useState(false);
  const [webViewGeneration, setWebViewGeneration] = useState(0);
  const webViewRef = useRef<WebView<object>>(null);
  const handleRestartWebView = () => setWebViewGeneration((n) => n + 1);

  const parsedDoc = useMemo(
    () => parseCanvasDocumentContent(props.loaded.content),
    [props.loaded.content],
  );
  const snapshotDocument = parsedDoc.ok ? parsedDoc.document : null;

  const [liveSyncEntry, setLiveSyncEntry] = useState<{
    readonly sessionKey: string;
    readonly state: CanvasLiveSyncMachineState;
  } | null>(null);
  const [liveDocOverride, setLiveDocOverride] = useState<{
    readonly artifactKey: string;
    readonly doc: B3CanvasDocumentV1;
  } | null>(null);

  const artifactKey = `${props.loaded.artifact.id}:${props.loaded.version.version}`;
  const document =
    liveDocOverride !== null && liveDocOverride.artifactKey === artifactKey
      ? liveDocOverride.doc
      : snapshotDocument;

  const isRelayOwnedShare =
    props.activeShare != null &&
    shareHasEditorAccess({
      kind: "canvas",
      accessMode: props.activeShare.accessMode,
      defaultRole: props.activeShare.defaultRole,
      grants: props.activeShare.grants,
    });
  const relayShareToken =
    isRelayOwnedShare && props.activeShare
      ? extractShareTokenFromUrl(props.activeShare.shareUrl)
      : null;
  const relayUrl = isRelayOwnedShare ? resolveMobileCanvasRelayUrl() : null;
  const canObserveRelay =
    isRelayOwnedShare &&
    (props.resolveLiveRoomConnection !== undefined ||
      (relaySession !== null && relayUrl !== null && relayShareToken !== null));
  const desiredLiveAuthority: CanvasLiveAuthority = isRelayOwnedShare ? "relay" : "local";

  const shouldObserveLive =
    supportsCanvasLive &&
    !isHistoricalVersion &&
    mode === "canvas" &&
    snapshotDocument !== null &&
    (!isRelayOwnedShare || canObserveRelay);
  const liveSessionKey = shouldObserveLive
    ? `${artifactKey}:${desiredLiveAuthority}:${props.activeShare?.shareId ?? ""}`
    : null;
  const liveSyncState: CanvasLiveSyncMachineState =
    liveSessionKey !== null && liveSyncEntry !== null && liveSyncEntry.sessionKey === liveSessionKey
      ? liveSyncEntry.state
      : {
          kind: "snapshot_only",
          reason: !supportsCanvasLive
            ? "unsupported"
            : isHistoricalVersion
              ? "historical"
              : "inactive",
        };
  const mobileActorLabel = gt`Mobile`;
  const hostNotReadyMessage = gt`Host connection is not ready.`;

  const preparedRef = useRef(preparedConnection);
  const relaySessionRef = useRef(relaySession);
  const resolveLiveOverrideRef = useRef(props.resolveLiveRoomConnection);
  const createLiveWsOverrideRef = useRef(props.createLiveWebSocket);
  const svgTheme: "dark" | "light" = colorScheme === "dark" ? "dark" : "light";
  const svgThemeRef = useRef(svgTheme);
  const artifactKeyRef = useRef(artifactKey);
  const latestLiveDocRef = useRef<{
    readonly artifactKey: string;
    readonly doc: B3CanvasDocumentV1;
  } | null>(liveDocOverride);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps current prepared connection, theme, live doc, and optional test overrides readable inside the live observer and WebView load callbacks without reconnecting on every render.
  useEffect(() => {
    preparedRef.current = preparedConnection;
    relaySessionRef.current = relaySession;
    resolveLiveOverrideRef.current = props.resolveLiveRoomConnection;
    createLiveWsOverrideRef.current = props.createLiveWebSocket;
    svgThemeRef.current = svgTheme;
    artifactKeyRef.current = artifactKey;
    latestLiveDocRef.current = liveDocOverride;
  }, [
    artifactKey,
    liveDocOverride,
    preparedConnection,
    props.createLiveWebSocket,
    props.resolveLiveRoomConnection,
    relaySession,
    svgTheme,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to live Yjs presence and seamless canvas updates when the connected server supports projectHubCanvasLive.
  useEffect(() => {
    if (liveSessionKey === null || snapshotDocument === null) {
      return;
    }

    const controller = createCanvasLiveRoomController({
      authority: desiredLiveAuthority,
      initialDocument: snapshotDocument,
      localActorId:
        desiredLiveAuthority === "relay" && relaySessionRef.current !== null
          ? relaySessionRef.current.accountId
          : `mobile-${props.loaded.artifact.id}`,
      localLabel: mobileActorLabel,
      localColor: "#06b6d4",
      localTrustLevel: "trusted_owner",
      resolveConnection: async (): Promise<CanvasLiveConnectionDescriptor> => {
        if (resolveLiveOverrideRef.current) {
          return resolveLiveOverrideRef.current();
        }
        if (desiredLiveAuthority === "relay") {
          const activeRelaySession = relaySessionRef.current;
          if (!activeRelaySession || !relayUrl || !relayShareToken) {
            return {
              ok: false,
              terminal: true,
              reason: "room_closed",
              message: hostNotReadyMessage,
            };
          }
          const bearerToken = await Effect.runPromise(
            activeRelaySession.readClerkToken().pipe(Effect.orElseSucceed(() => null)),
          );
          const ticketRes = await fetchRelayCanvasRoomTicket({
            relayUrl,
            shareToken: relayShareToken,
            bearerToken,
          });
          if (!ticketRes.ok) {
            return {
              ok: false,
              terminal: ticketRes.terminal,
              reason: ticketRes.reason,
              message: ticketRes.message,
              downgradedToReadOnly: true,
            };
          }
          return {
            ok: true,
            authority: "relay",
            url: ticketRes.ticket.wsUrl,
            protocols: buildRelayCanvasRoomSubprotocols(ticketRes.ticket.ticket),
            canWrite: false,
            role: ticketRes.ticket.role,
            localActorId: activeRelaySession.accountId,
          };
        }
        const prepared = Option.getOrNull(preparedRef.current);
        if (prepared === null) {
          return {
            ok: false,
            terminal: false,
            reason: "room_closed",
            message: hostNotReadyMessage,
          };
        }
        const wsUrl = await resolveMobileCanvasRoomUrl(prepared, {
          projectId: props.projectId,
          artifactId: props.loaded.artifact.id,
          label: mobileActorLabel,
        });
        return {
          ok: true,
          authority: "local",
          url: wsUrl,
          canWrite: false,
          role: "viewer",
        };
      },
      createWebSocket: createLiveWsOverrideRef.current,
      onStateChange: (next) => {
        setLiveSyncEntry({ sessionKey: liveSessionKey, state: next });
      },
      onDocumentSync: (syncedDoc) => {
        const nextOverride = { artifactKey, doc: syncedDoc };
        latestLiveDocRef.current = nextOverride;
        setLiveDocOverride(nextOverride);
        const nextSvg = buildCanvasInteractiveSvgMarkup({
          document: syncedDoc,
          theme: svgThemeRef.current,
        });
        webViewRef.current?.injectJavaScript(
          buildCanvasControlScript({ kind: "updateSvg", svgMarkup: nextSvg }),
        );
      },
    });
    controller.start();
    return () => {
      controller.stop("inactive");
    };
  }, [
    artifactKey,
    desiredLiveAuthority,
    hostNotReadyMessage,
    liveSessionKey,
    mobileActorLabel,
    props.loaded.artifact.id,
    props.projectId,
    relayShareToken,
    relayUrl,
    snapshotDocument,
  ]);

  const draftSummary = useMemo(
    () => (document !== null ? summarizeCanvasDraftActions(document) : null),
    [document],
  );

  // Build base WebView HTML strictly from snapshotDocument so live Yjs updates refresh in-place via updateSvg without resetting pan/zoom.
  const webViewHtml = useMemo(
    () =>
      snapshotDocument !== null
        ? buildCanvasWebViewHtml({
            document: snapshotDocument,
            theme: svgTheme,
            selectedElementId: null,
          })
        : null,
    [snapshotDocument, svgTheme],
  );

  const livePeers = liveSyncState.kind === "synced_live" ? liveSyncState.peers : [];
  const activeAgentPeer = livePeers.find((peer) => peer.actorKind === "agent") ?? null;
  const activeHumanPeers = livePeers.filter((peer) => peer.actorKind === "human");
  const showPresenceOverlayPill =
    mode === "canvas" &&
    (activeAgentPeer !== null ||
      activeHumanPeers.length > 0 ||
      liveSyncState.kind === "reconnecting");

  const inspectedElement: B3CanvasElement | null = useMemo(() => {
    if (selection === null) return null;
    if (selection.kind === "removed") return selection.element;
    if (document === null) return null;
    return Object.hasOwn(document.elements, selection.elementId)
      ? (document.elements[selection.elementId] ?? null)
      : null;
  }, [selection, document]);

  const handleWebViewMessage = (event: WebViewMessageEvent) => {
    const parsed = parseCanvasWebViewMessage(event.nativeEvent.data);
    if (parsed === null) return;
    if (parsed.type === "select") {
      setSelection({ kind: "live", elementId: parsed.elementId });
    } else if (parsed.type === "backgroundTap") {
      setSelection(null);
    }
  };

  const handleSelectElementFromSheet = (elementId: string) => {
    setSelection({ kind: "live", elementId });
    webViewRef.current?.injectJavaScript(
      buildCanvasControlScript({ kind: "setSelected", elementId }),
    );
  };

  const handleCloseInspector = () => {
    setSelection(null);
    webViewRef.current?.injectJavaScript(
      buildCanvasControlScript({ kind: "setSelected", elementId: null }),
    );
  };

  const handleInspectDiffItem = (item: CanvasDiffItem) => {
    if (item.bucket === "removed" && item.before !== undefined) {
      setSelection({ kind: "removed", element: item.before });
      return;
    }
    if (document !== null && Object.hasOwn(document.elements, item.id)) {
      setSelection({ kind: "live", elementId: item.id });
      return;
    }
    const snapshotEl = item.after ?? item.before;
    if (snapshotEl !== undefined) {
      setSelection({ kind: "removed", element: snapshotEl });
    }
  };

  const handleSubmitOwnerDraftBatch = async () => {
    if (
      isHistoricalVersion ||
      isRefreshingLatest ||
      draftSummary === null ||
      draftSummary.ownerDraftCount === 0 ||
      submittingBatch ||
      !supportsCanvas ||
      !canSubmitProposals
    ) {
      return;
    }
    // Decision 3A: explicitly send ONLY owner-authored draft stickyIds & proposalIds.
    const { stickyIds, proposalIds } = buildOwnerBatchSubmissionIds(draftSummary);
    if (stickyIds.length === 0 && proposalIds.length === 0) return;

    setSubmittingBatch(true);
    const result = await submitProposals({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        artifactId: props.loaded.artifact.id,
        ...(stickyIds.length > 0 ? { stickyIds: [...stickyIds] } : {}),
        ...(proposalIds.length > 0 ? { proposalIds: [...proposalIds] } : {}),
        expectedVersion: props.loaded.version.version,
      },
    });
    setSubmittingBatch(false);
    if (result._tag === "Success") {
      props.onCanvasMutated(result.value.artifact);
      props.onCommentsChanged();
    } else {
      Dialog.alert(
        gt`Failed to send to Coordinator`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const firstExternalDraftElementId =
    draftSummary?.externalDraftStickies[0]?.id ??
    draftSummary?.externalDraftProposals[0]?.elementId ??
    null;

  const showDraftBar =
    mode === "canvas" &&
    supportsCanvas &&
    !isHistoricalVersion &&
    draftSummary !== null &&
    (draftSummary.ownerDraftCount > 0 || draftSummary.externalDraftCount > 0);
  const showHistoricalBar = mode === "canvas" && isHistoricalVersion;
  const showAnyBottomBar = showDraftBar || showHistoricalBar;

  const stickyCount = draftSummary?.ownerDraftStickies.length ?? 0;
  const proposalCount = draftSummary?.ownerDraftProposals.length ?? 0;
  const draftBarSummaryLabel = (() => {
    if (stickyCount > 0 && proposalCount > 0) {
      return gt`${plural(
        { stickyCount },
        {
          one: part`${{ stickyCount }} draft sticky`,
          other: part`${{ stickyCount }} draft stickies`,
        },
      )} · ${plural(
        { proposalCount },
        {
          one: part`${{ proposalCount }} proposed`,
          other: part`${{ proposalCount }} proposed`,
        },
      )}`;
    }
    if (stickyCount > 0) {
      return gt`${plural(
        { count: stickyCount },
        {
          one: part`${{ count: stickyCount }} draft sticky`,
          other: part`${{ count: stickyCount }} draft stickies`,
        },
      )}`;
    }
    if (proposalCount > 0) {
      return gt`${plural(
        { count: proposalCount },
        {
          one: part`${{ count: proposalCount }} proposed`,
          other: part`${{ count: proposalCount }} proposed`,
        },
      )}`;
    }
    const extCount = draftSummary?.externalDraftCount ?? 0;
    return gt`${plural(
      { count: extCount },
      {
        one: part`${{ count: extCount }} external draft · tap to review`,
        other: part`${{ count: extCount }} external drafts · tap to review`,
      },
    )}`;
  })();

  if (!parsedDoc.ok || document === null) {
    return (
      <View
        className="flex-1 bg-screen px-4 py-4"
        style={{
          paddingLeft: 16 + contentSideInsets.left,
          paddingRight: 16 + contentSideInsets.right,
          paddingBottom: bottomClearance,
        }}
      >
        <Notice
          tone="danger"
          icon="exclamationmark.triangle"
          title={gt`Invalid canvas document`}
          message={parsedDoc.ok ? gt`Could not render canvas.` : parsedDoc.message}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-screen">
      {!props.hideInternalModeBar ? (
        <View
          className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2"
          style={{
            paddingLeft: 16 + contentSideInsets.left,
            paddingRight: 16 + contentSideInsets.right,
          }}
        >
          <View className="flex-row items-center gap-1.5">
            <Chip
              label={gt({ context: "canvas view mode" })`Canvas`}
              size="small"
              selected={mode === "canvas"}
              onPress={() => setMode("canvas")}
            />
            <Chip
              label={gt({ context: "canvas view mode" })`Diffs`}
              size="small"
              selected={mode === "diffs"}
              onPress={() => setMode("diffs")}
            />
          </View>
          <View className="rounded-full bg-subtle px-2 py-0.5">
            <Text textRole="micro" className="font-t3-semibold text-foreground-secondary">
              {gt`v${{ version: props.loaded.version.version }}`}
            </Text>
          </View>
        </View>
      ) : null}

      {mode === "canvas" ? (
        <View className="relative flex-1 bg-screen">
          {!supportsCanvas ? (
            <View
              className="border-b border-border-subtle px-4 py-2.5"
              style={{
                paddingLeft: 16 + contentSideInsets.left,
                paddingRight: 16 + contentSideInsets.right,
              }}
            >
              <Notice
                tone="warning"
                icon="exclamationmark.triangle"
                title={gt`Read-only canvas preview`}
                message={gt`Update the connected T3 Code server to drop stickies, submit proposals, or compare canvas diffs.`}
              />
            </View>
          ) : null}

          <View className="flex-1">
            {webViewHtml !== null ? (
              <WebView
                key={webViewGeneration}
                ref={webViewRef}
                testID="project-hub-canvas-webview"
                source={{ html: webViewHtml }}
                originWhitelist={["about:blank", "data:*"]}
                javaScriptEnabled
                scrollEnabled={false}
                bounces={false}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                onShouldStartLoadWithRequest={(request) =>
                  request.url === "about:blank" || request.url.startsWith("data:")
                }
                onContentProcessDidTerminate={handleRestartWebView}
                onRenderProcessGone={handleRestartWebView}
                onLoadEnd={() => {
                  const currentLive = latestLiveDocRef.current;
                  if (currentLive === null || currentLive.artifactKey !== artifactKeyRef.current) {
                    return;
                  }
                  const nextSvg = buildCanvasInteractiveSvgMarkup({
                    document: currentLive.doc,
                    theme: svgThemeRef.current,
                  });
                  webViewRef.current?.injectJavaScript(
                    buildCanvasControlScript({ kind: "updateSvg", svgMarkup: nextSvg }),
                  );
                }}
                onMessage={handleWebViewMessage}
                style={{
                  flex: 1,
                  backgroundColor: svgTheme === "dark" ? "#000000" : "#f8fafc",
                }}
              />
            ) : null}

            {showPresenceOverlayPill ? (
              <View
                testID="canvas-live-presence-pill"
                pointerEvents="none"
                className="absolute top-3 flex-row flex-wrap items-center gap-1.5"
                style={{
                  left: 12 + contentSideInsets.left,
                  right: 12 + contentSideInsets.right,
                }}
              >
                {activeAgentPeer !== null ? (
                  <View
                    testID="canvas-mobile-agent-editing-pill"
                    className="flex-row items-center gap-1.5 rounded-full bg-update px-2.5 py-1"
                  >
                    <SymbolView
                      name="robot"
                      size={12}
                      tintColorClassName="accent-update-foreground"
                    />
                    <Text
                      textRole="micro"
                      numberOfLines={1}
                      className="font-t3-semibold text-update-foreground"
                    >
                      {gt`Agent is editing...`}
                    </Text>
                  </View>
                ) : null}

                {activeHumanPeers.length > 0 ? (
                  <View
                    testID="canvas-mobile-peers-pill"
                    className="flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-card/95 px-2.5 py-1"
                  >
                    <View
                      className="size-2 rounded-full"
                      style={{ backgroundColor: activeHumanPeers[0]!.color }}
                    />
                    <Text
                      textRole="micro"
                      numberOfLines={1}
                      className="font-t3-semibold text-foreground"
                    >
                      {activeHumanPeers.length === 1
                        ? activeHumanPeers[0]!.label
                        : gt`${plural(
                            { count: activeHumanPeers.length },
                            {
                              one: part`${{ count: activeHumanPeers.length }} collaborator`,
                              other: part`${{ count: activeHumanPeers.length }} collaborators`,
                            },
                          )}`}
                    </Text>
                  </View>
                ) : null}

                {liveSyncState.kind === "reconnecting" ? (
                  <View
                    testID="canvas-mobile-reconnecting-pill"
                    className="flex-row items-center gap-1.5 rounded-full bg-warning px-2.5 py-1"
                  >
                    <Text
                      textRole="micro"
                      numberOfLines={1}
                      className="font-t3-semibold text-warning-foreground"
                    >
                      {gt`Reconnecting...`}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            <View
              pointerEvents="box-none"
              className="absolute right-3 flex-row items-center gap-1 rounded-full border border-border-subtle bg-card/95 px-1.5 py-1"
              style={{
                right: 12 + contentSideInsets.right,
                bottom: showAnyBottomBar ? 12 : bottomClearance + 8,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Zoom out`}
                hitSlop={6}
                onPress={() =>
                  webViewRef.current?.injectJavaScript(
                    buildCanvasControlScript({ kind: "zoomOut" }),
                  )
                }
                className="size-8 items-center justify-center rounded-full active:opacity-70"
              >
                <SymbolView name="minus" size={14} tintColorClassName="accent-foreground" />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Fit to screen`}
                hitSlop={6}
                onPress={() =>
                  webViewRef.current?.injectJavaScript(buildCanvasControlScript({ kind: "fit" }))
                }
                className="h-8 items-center justify-center rounded-full px-2 active:opacity-70"
              >
                <Text textRole="micro" className="font-t3-semibold text-foreground">
                  {gt`Fit`}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Zoom in`}
                hitSlop={6}
                onPress={() =>
                  webViewRef.current?.injectJavaScript(buildCanvasControlScript({ kind: "zoomIn" }))
                }
                className="size-8 items-center justify-center rounded-full active:opacity-70"
              >
                <SymbolView name="plus" size={14} tintColorClassName="accent-foreground" />
              </Pressable>
            </View>
          </View>

          {showHistoricalBar ? (
            <View
              testID="canvas-historical-bar"
              className="flex-row items-center justify-between gap-3 border-t border-border-subtle bg-card px-4 pt-2.5"
              style={{
                paddingLeft: 16 + contentSideInsets.left,
                paddingRight: 16 + contentSideInsets.right,
                paddingBottom: bottomClearance,
              }}
            >
              <Text
                textRole="footnote"
                numberOfLines={1}
                className="min-w-0 flex-1 font-t3-medium text-foreground-muted"
              >
                {gt`Viewing v${{ version: props.loaded.version.version }} (read-only)`}
              </Text>
              {props.onJumpToLatest ? (
                <Button
                  label={gt`Jump to v${{ version: effectiveLatestVersion }}`}
                  tone="secondary"
                  size="compact"
                  onPress={props.onJumpToLatest}
                />
              ) : null}
            </View>
          ) : null}

          {showDraftBar ? (
            <View
              testID="canvas-draft-action-bar"
              className="flex-row items-center justify-between gap-3 border-t border-border-subtle bg-card px-4 pt-2.5"
              style={{
                paddingLeft: 16 + contentSideInsets.left,
                paddingRight: 16 + contentSideInsets.right,
                paddingBottom: bottomClearance,
              }}
            >
              {draftSummary.ownerDraftCount === 0 && firstExternalDraftElementId !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={draftBarSummaryLabel}
                  onPress={() => handleSelectElementFromSheet(firstExternalDraftElementId)}
                  className="min-w-0 flex-1 flex-row items-center justify-between gap-2 active:opacity-70"
                >
                  <Text
                    textRole="footnote"
                    numberOfLines={1}
                    className="min-w-0 flex-1 font-t3-semibold text-foreground"
                  >
                    {draftBarSummaryLabel}
                  </Text>
                  <SymbolView
                    name="chevron.right"
                    size={13}
                    tintColorClassName="accent-icon-muted"
                  />
                </Pressable>
              ) : (
                <>
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text
                      textRole="footnote"
                      numberOfLines={1}
                      className="font-t3-semibold text-foreground"
                    >
                      {draftBarSummaryLabel}
                    </Text>
                    {draftSummary.ownerDraftCount > 0 && draftSummary.externalDraftCount > 0 ? (
                      <Text textRole="micro" numberOfLines={1} className="text-foreground-muted">
                        {gt`${plural(
                          { count: draftSummary.externalDraftCount },
                          {
                            one: part`${{ count: draftSummary.externalDraftCount }} external draft excluded until promoted`,
                            other: part`${{ count: draftSummary.externalDraftCount }} external drafts excluded until promoted`,
                          },
                        )}`}
                      </Text>
                    ) : null}
                  </View>
                  {draftSummary.ownerDraftCount > 0 && canSubmitProposals ? (
                    <Button
                      label={submittingBatch ? gt`Sending…` : gt`Send to Coordinator`}
                      icon="arrow.up.circle"
                      tone="primary"
                      size="compact"
                      disabled={submittingBatch || isRefreshingLatest}
                      onPress={() => void handleSubmitOwnerDraftBatch()}
                    />
                  ) : null}
                </>
              )}
            </View>
          ) : null}
        </View>
      ) : (
        <ProjectHubCanvasDiffView
          environmentId={props.environmentId}
          projectId={props.projectId}
          artifactId={props.loaded.artifact.id}
          activeVersion={props.loaded.version.version}
          versions={props.versions}
          supportsCanvas={supportsCanvas}
          contentSideInsets={contentSideInsets}
          bottomClearance={bottomClearance}
          onInspectDiffItem={handleInspectDiffItem}
        />
      )}

      <ProjectHubCanvasInspectorSheet
        visible={inspectedElement !== null}
        environmentId={props.environmentId}
        projectId={props.projectId}
        artifactId={props.loaded.artifact.id}
        artifactVersion={props.loaded.version.version}
        document={document}
        element={inspectedElement}
        isRemovedGhost={selection?.kind === "removed"}
        isHistoricalVersion={isHistoricalVersion}
        writeDisabled={isRefreshingLatest}
        activeShare={props.activeShare}
        supportsCanvas={supportsCanvas}
        canPatch={canPatch}
        canSubmitProposals={canSubmitProposals}
        canResolveProposal={canResolveProposal}
        canCreateComment={canCreateComment}
        canReplyComment={canReplyComment}
        canResolveComment={canResolveComment}
        comments={props.comments}
        contentSideInsets={sheetSideInsets}
        bottomClearance={sheetBottomClearance}
        onClose={handleCloseInspector}
        onSelectElement={handleSelectElementFromSheet}
        onCanvasMutated={props.onCanvasMutated}
        onCommentsChanged={props.onCommentsChanged}
        onOpenThread={props.onOpenThread}
      />
    </View>
  );
}
