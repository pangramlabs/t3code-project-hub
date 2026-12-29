import type { CanvasRoomWebSocketLike } from "@t3tools/client-runtime/project-hub-canvas-live";
import { useAuth, useClerk, useUser } from "@clerk/react";
import type { ResolvedArtifactCommentAnchor } from "@t3tools/contracts/artifactCommentAnchors";
import type {
  ShareCommentModerationAction,
  ShareReportReason,
} from "@t3tools/contracts/artifactShares";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import type {
  RelayPublicShareComment,
  RelayPublicShareCommentsListResponse,
  RelayPublicShareViewResponse,
} from "@t3tools/contracts/relay";
import {
  ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
  ARTIFACT_FRAME_READY_MESSAGE_TYPE,
  DEFAULT_SHARED_ARTIFACT_SANDBOX_ORIGIN,
  SHARED_ARTIFACT_SANDBOX_PATH,
} from "@t3tools/shared/artifactFrame";
import {
  buildSharedArtifactCommentHtml,
  createArtifactStudioBridgeToken,
} from "@t3tools/shared/artifactStudio";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  AlertTriangleIcon,
  FlagIcon,
  GlobeIcon,
  InfoIcon,
  LockIcon,
  LogInIcon,
  LogOutIcon,
  MessageSquareIcon,
  MousePointerClickIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
  resolveRelayClerkTokenOptions,
} from "../../cloud/publicConfig";
import { useStableCallback } from "../../hooks/useStableCallback";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { ArtifactCommentRail, type SharedCommentCapability } from "./ArtifactCommentRail";
import {
  elementPins,
  useElementComments,
  type ArtifactDraftSelector,
  type ElementComments,
} from "./artifactElementComments";
import commentBootstrap from "./artifactElementPicker.js?raw";
import { ArtifactMarkdownAnnotator } from "./ArtifactMarkdownAnnotator";
import type { ExcalidrawCanvasSurfaceProps } from "./ExcalidrawCanvasSurface";

const LazySharedCanvasViewer = lazy(() => import("./SharedCanvasViewer"));
import {
  artifactKindLabel,
  formatByteSize,
  formatHubTimestamp,
  formatJsonContent,
} from "./projectHubUtils";

export interface SharedArtifactAuthController {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId?: string | null | undefined;
  readonly displayName?: string | null | undefined;
  readonly sessionKey?: string | null | undefined;
  readonly getToken: () => Promise<string | null>;
  readonly signIn: () => void;
  readonly signOut: () => Promise<void>;
}

const SHARED_PLACEHOLDER_PROJECT_ID = ProjectId.make("shared-artifact");
const EMPTY_MISSING_ELEMENTS: ReadonlySet<string> = new Set();

type SharedCommentState =
  | { readonly mode: "interact" }
  | { readonly mode: "commenting"; readonly scopeKey: string }
  | {
      readonly mode: "draft";
      readonly scopeKey: string;
      readonly selector: ArtifactDraftSelector;
    };

const REPORT_REASONS: ReadonlyArray<{
  readonly value: ShareReportReason;
  readonly label: string | Msg;
}> = [
  { value: "phishing", label: msg("Phishing or impersonation") },
  { value: "malware", label: msg("Malware or unsafe content") },
  { value: "spam", label: msg("Spam or unwanted link") },
  { value: "copyright", label: msg("Copyright violation") },
  { value: "other", label: msg("Other") },
];

function resolveSharedArtifactSandboxOrigin(): string {
  const configured = (
    import.meta.env.VITE_SHARED_ARTIFACT_SANDBOX_ORIGIN as string | undefined
  )?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (
        parsed.protocol === "https:" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1"
      ) {
        return parsed.origin;
      }
    } catch {
      // Fall back to the production cross-eTLD+1 sandbox origin.
    }
  }
  return DEFAULT_SHARED_ARTIFACT_SANDBOX_ORIGIN;
}

type ShareFetchState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly share: RelayPublicShareViewResponse }
  | { readonly status: "sign_in_required" }
  | { readonly status: "access_denied" }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly message: string };

function buildSharedCommentThreads(commentsResponse: RelayPublicShareCommentsListResponse | null): {
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly capabilitiesByPostId: Readonly<Record<string, SharedCommentCapability>>;
} {
  if (!commentsResponse) {
    return { threads: [], capabilitiesByPostId: {} };
  }
  const isOwner = commentsResponse.effectiveRole === "owner";
  const canComment = commentsResponse.canComment;
  const capabilitiesByPostId: Record<string, SharedCommentCapability> = {};
  const roots: Array<RelayPublicShareComment> = [];
  const repliesByParent = new Map<string, Array<RelayPublicShareComment>>();

  for (const comment of commentsResponse.comments) {
    capabilitiesByPostId[comment.id] = {
      cloudCommentId: comment.id,
      canResolve:
        comment.parentCommentId === null && (isOwner || (canComment && comment.isOwnComment)),
      canDelete: isOwner || (canComment && comment.isOwnComment),
      canModerate: isOwner,
      hiddenAt: comment.hiddenAt,
      authorEmail: comment.authorEmail,
    };
    if (comment.parentCommentId === null) {
      roots.push(comment);
    } else {
      const list = repliesByParent.get(comment.parentCommentId);
      if (list) list.push(comment);
      else repliesByParent.set(comment.parentCommentId, [comment]);
    }
  }

  const toPost = (comment: RelayPublicShareComment) => ({
    id: comment.id,
    projectId: SHARED_PLACEHOLDER_PROJECT_ID,
    channelId: "shared",
    taskId: null,
    authorKind: comment.isOwnerAuthor ? ("user" as const) : ("external" as const),
    authorThreadId: null,
    authorLabel: comment.authorDisplayName,
    kind: "review" as const,
    body: comment.body,
    artifactIds: [comment.shareId],
    mentions: [],
    createdAt: comment.createdAt,
  });

  const threads: Array<ProjectArtifactCommentThread> = roots.map((root) => {
    const replies = (repliesByParent.get(root.id) ?? []).toSorted(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq,
    );
    return {
      anchor: {
        id: root.id,
        projectId: SHARED_PLACEHOLDER_PROJECT_ID,
        artifactId: root.shareId,
        artifactVersion: root.artifactVersion,
        rootPostId: root.id,
        anchorKind: root.anchorKind,
        elementSelector: root.elementSelector,
        quote: root.quote,
        prefixContext: root.prefixContext,
        suffixContext: root.suffixContext,
        startOffset: root.startOffset,
        endOffset: root.endOffset,
        resolvedAt: root.resolvedAt,
        resolvedBy: root.resolvedBy,
        createdAt: root.createdAt,
        updatedAt: root.updatedAt,
      },
      rootPost: toPost(root),
      replies: replies.map(toPost),
    };
  });

  return { threads, capabilitiesByPostId };
}

function generateMountNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface SharedHtmlSandboxFrameProps {
  readonly html: string;
  readonly title: string;
  readonly sandboxFrameUrl: string;
  readonly comments?: ElementComments | undefined;
}

function SharedHtmlSandboxFrame({
  html,
  title,
  sandboxFrameUrl,
  comments,
}: SharedHtmlSandboxFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [nonce] = useState(generateMountNonce);
  const [bridgeToken] = useState(createArtifactStudioBridgeToken);
  const frameSrc = `${sandboxFrameUrl}#nonce=${nonce}`;

  useElementComments(iframeRef, bridgeToken, comments);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- completes the opaque-origin MessagePort handshake with the sandboxed iframe to mount untrusted HTML
  useEffect(() => {
    let mounted = false;
    const mountHtml = buildSharedArtifactCommentHtml({
      html,
      commentBootstrap,
      bridgeToken,
    });
    const onMessage = (event: MessageEvent) => {
      if (mounted) return;
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow || event.origin !== "null") {
        return;
      }
      const data = event.data as { readonly type?: unknown; readonly nonce?: unknown } | null;
      if (data?.type !== ARTIFACT_FRAME_READY_MESSAGE_TYPE || data.nonce !== nonce) {
        return;
      }
      const port = event.ports[0];
      if (!port) return;
      mounted = true;
      port.postMessage({ type: ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE, html: mountHtml });
      port.close();
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [bridgeToken, html, nonce]);

  return (
    <iframe
      ref={iframeRef}
      title={title}
      src={frameSrc}
      // Strict cross-eTLD+1 opaque-origin sandbox: no allow-same-origin, allow-top-navigation, allow-forms, or allow-popups.
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="block h-full min-h-0 w-full flex-1 border-0 bg-background"
    />
  );
}

interface SharedImageViewerProps {
  readonly blobUrl: string;
  readonly title: string;
  readonly auth: SharedArtifactAuthController;
  readonly fetchImpl: typeof fetch;
}

function SharedImageViewer({ blobUrl, title, auth, fetchImpl }: SharedImageViewerProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads authenticated raster image blob into an object URL and revokes it on cleanup
  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    void (async () => {
      try {
        const token = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
        const headers: Record<string, string> = {};
        if (token) headers.authorization = `Bearer ${token}`;
        const response = await fetchImpl(blobUrl, { headers });
        if (!response.ok) {
          if (active) setLoadFailed(true);
          return;
        }
        const blob = await response.blob();
        createdUrl = URL.createObjectURL(blob);
        if (active) {
          setObjectUrl(createdUrl);
        } else {
          URL.revokeObjectURL(createdUrl);
          createdUrl = null;
        }
      } catch {
        if (active) setLoadFailed(true);
      }
    })();

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [auth, blobUrl, fetchImpl]);

  if (loadFailed) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive-foreground">
          <T>Unable to load shared image.</T>
        </div>
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <Spinner size="sm" />
        <T>Loading image...</T>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2">
      <img src={objectUrl} alt={title} className="max-h-full max-w-full object-contain" />
    </div>
  );
}

interface ReportAbuseDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly relayUrl: string;
  readonly shareToken: string;
  readonly auth: SharedArtifactAuthController;
  readonly fetchImpl: typeof fetch;
}

function ReportAbuseDialog({
  open,
  onOpenChange,
  relayUrl,
  shareToken,
  auth,
  fetchImpl,
}: ReportAbuseDialogProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [reason, setReason] = useState<ShareReportReason>("phishing");
  const [details, setDetails] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setSubmitted(false);
      setError(null);
      setDetails("");
      setReason("phishing");
    }
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const token = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetchImpl(
        `${relayUrl.replace(/\/+$/u, "")}/v1/shares/${encodeURIComponent(shareToken)}/report`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            reason,
            details: details.trim(),
          }),
        },
      );
      if (response.status === 429) {
        setError(gt`Too many reports submitted recently. Please try again later.`);
        setSubmitting(false);
        return;
      }
      if (!response.ok) {
        setError(gt`Unable to submit report right now. Please try again.`);
        setSubmitting(false);
        return;
      }
      setSubmitted(true);
      setSubmitting(false);
    } catch {
      setError(gt`Network error while submitting report.`);
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Report abuse</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Flag this shared artifact if it contains phishing, malware, spam, or unauthorized
              material.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {submitted ? (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
              <T>Thank you. Your abuse report has been recorded for review.</T>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Reason</T>
                </span>
                <Select
                  value={reason}
                  onValueChange={(value) => {
                    if (value) setReason(value as ShareReportReason);
                  }}
                >
                  <SelectTrigger aria-label={gt`Abuse reason`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {REPORT_REASONS.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {resolveMessage(entry.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Additional details (optional)</T>
                </span>
                <Textarea
                  value={details}
                  onChange={(event) => setDetails(event.target.value)}
                  maxLength={2000}
                  rows={4}
                  placeholder={gt`Describe what looks suspicious or harmful...`}
                />
              </div>
              {error ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => handleOpenChange(false)}>
            {submitted ? <T>Close</T> : <T>Cancel</T>}
          </Button>
          {!submitted ? (
            <Button
              variant="destructive"
              size="sm"
              disabled={submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting ? <T>Submitting...</T> : <T>Submit report</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export interface SharedArtifactPageContentProps {
  readonly shareToken: string;
  readonly auth: SharedArtifactAuthController;
  readonly relayUrl?: string | null;
  readonly sandboxOrigin?: string;
  readonly sandboxFrameUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly createCanvasWebSocket?:
    | ((url: string, protocols?: ReadonlyArray<string>) => CanvasRoomWebSocketLike)
    | undefined;
  readonly CanvasSurfaceComponent?: React.ComponentType<ExcalidrawCanvasSurfaceProps> | undefined;
}

async function fetchShareViewState(
  fetchImpl: typeof fetch,
  baseUrl: string,
  shareToken: string,
  headers: Record<string, string>,
  gt: ReturnType<typeof useGT>,
): Promise<ShareFetchState> {
  const response = await fetchImpl(`${baseUrl}/v1/shares/${encodeURIComponent(shareToken)}`, {
    method: "GET",
    headers,
  });
  if (response.status === 401) return { status: "sign_in_required" };
  if (response.status === 403) return { status: "access_denied" };
  if (response.status === 404) return { status: "not_found" };
  if (response.status === 429) {
    return {
      status: "unavailable",
      message: gt`Too many requests. Please wait a moment and try again.`,
    };
  }
  if (!response.ok) {
    return {
      status: "unavailable",
      message: gt`Shared artifact service is temporarily unavailable.`,
    };
  }
  const share = (await response.json()) as RelayPublicShareViewResponse;
  return { status: "ready", share };
}

async function parseVersionMismatch(
  response: Response,
): Promise<{ readonly matched: boolean; readonly publishedVersion?: number | undefined }> {
  if (response.status !== 400) return { matched: false };
  try {
    const payload = (await response.json()) as {
      readonly reason?: unknown;
      readonly publishedVersion?: unknown;
    } | null;
    if (payload?.reason === "version_mismatch") {
      return {
        matched: true,
        publishedVersion:
          typeof payload.publishedVersion === "number" ? payload.publishedVersion : undefined,
      };
    }
  } catch {
    // Ignore non-JSON error responses.
  }
  return { matched: false };
}

function formatSnapshotUpdatedNotice(gt: ReturnType<typeof useGT>, version: number): string {
  return gt`This artifact was updated to v${{ version }} and refreshed to the latest version. Review your highlight or resubmit.`;
}

function SharedArtifactDetailsPopover({ share }: { readonly share: RelayPublicShareViewResponse }) {
  const gt = useGT();
  const resolveMessage = useMessages();

  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Artifact details`} />}
      >
        <InfoIcon />
      </PopoverTrigger>
      <PopoverPopup width="md" align="start" side="bottom">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2">
            <PopoverTitle>
              <span className="block break-words leading-snug">{share.title}</span>
            </PopoverTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary" size="sm">
                {artifactKindLabel(share.kind, resolveMessage)}
              </Badge>
              <Badge variant="outline" size="sm">
                {share.accessMode === "public" ? (
                  <>
                    <GlobeIcon className="size-3" />
                    <T>Public link</T>
                  </>
                ) : (
                  <>
                    <LockIcon className="size-3" />
                    <T>Invited only</T>
                  </>
                )}
              </Badge>
              {share.effectiveRole === "editor" ? (
                <Badge variant="outline" size="sm">
                  <T>Editor</T>
                </Badge>
              ) : share.effectiveRole === "commenter" ? (
                <Badge variant="outline" size="sm">
                  <T>Commenter</T>
                </Badge>
              ) : share.effectiveRole === "owner" ? (
                <Badge variant="outline" size="sm">
                  <T>Owner</T>
                </Badge>
              ) : null}
            </div>
          </div>

          {share.summary ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{share.summary}</p>
          ) : null}

          <div className="flex flex-col gap-1 border-t border-border pt-2.5 text-xs text-muted-foreground">
            <span className="font-mono break-all text-foreground/85">{share.slug}</span>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>
                <T>
                  Version v<Var>{share.publishedVersion}</Var>
                </T>
              </span>
              <span>{formatByteSize(share.contentByteSize)}</span>
              <span>{formatHubTimestamp(share.updatedAt, resolveMessage)}</span>
            </div>
            {share.ownerDisplayName ? (
              <span>
                <T>
                  Shared by <Var>{share.ownerDisplayName}</Var>
                </T>
              </span>
            ) : null}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SharedArtifactPageContent({
  shareToken,
  auth,
  relayUrl: relayUrlProp,
  sandboxOrigin: sandboxOriginProp,
  sandboxFrameUrl: sandboxFrameUrlProp,
  fetchImpl = globalThis.fetch.bind(globalThis),
  createCanvasWebSocket,
  CanvasSurfaceComponent,
}: SharedArtifactPageContentProps) {
  const gt = useGT();
  const relayUrl = relayUrlProp !== undefined ? relayUrlProp : resolveCloudPublicConfig().relayUrl;
  const sandboxOrigin = sandboxOriginProp ?? resolveSharedArtifactSandboxOrigin();
  const sandboxFrameUrl = sandboxFrameUrlProp ?? `${sandboxOrigin}${SHARED_ARTIFACT_SANDBOX_PATH}`;
  const [fetched, setFetched] = useState<{
    readonly requestKey: string;
    readonly state: ShareFetchState;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [reportOpen, setReportOpen] = useState(false);

  const [commentsState, setCommentsState] = useState<{
    readonly key: string;
    readonly cacheScope: string;
    readonly data: RelayPublicShareCommentsListResponse | null;
  }>({ key: "", cacheScope: "", data: null });
  const [commentsReloadNonce, setCommentsReloadNonce] = useState(0);
  const [commentsPanelOpen, setCommentsPanelOpen] = useState(true);
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const commentsRailRef = useRef<HTMLDivElement | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{
    readonly threadId: string;
    readonly nonce: number;
  } | null>(null);
  const [commentState, setCommentState] = useState<SharedCommentState>({ mode: "interact" });
  const [missingElementsState, setMissingElementsState] = useState<{
    readonly key: string;
    readonly ids: ReadonlySet<string>;
  }>(() => ({ key: "", ids: EMPTY_MISSING_ELEMENTS }));
  const [resolvedAnchors, setResolvedAnchors] = useState<
    ReadonlyMap<string, ResolvedArtifactCommentAnchor>
  >(() => new Map());
  const [submittingDraft, setSubmittingDraft] = useState(false);
  const [submittingReplyAnchorId, setSubmittingReplyAnchorId] = useState<string | null>(null);
  const [resolvingAnchorId, setResolvingAnchorId] = useState<string | null>(null);
  const [moderatingCommentId, setModeratingCommentId] = useState<string | null>(null);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [snapshotUpdateNotice, setSnapshotUpdateNotice] = useState<{
    readonly requestKey: string;
    readonly message: string;
  } | null>(null);

  const authSessionKey = auth.isSignedIn ? (auth.sessionKey ?? "signed-in") : "anon";
  const normalizedRelayUrl = relayUrl?.replace(/\/+$/u, "") ?? "";
  const requestKey = `${relayUrl ?? ""}:${shareToken}:${authSessionKey}:${reloadNonce}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the shared artifact snapshot from the cloud relay whenever the token, auth state, or retry trigger changes
  useEffect(() => {
    if (!auth.isLoaded || !normalizedRelayUrl) return;

    let cancelled = false;

    void (async () => {
      try {
        const bearer = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
        const headers: Record<string, string> = { accept: "application/json" };
        if (bearer) {
          headers.authorization = `Bearer ${bearer}`;
        }
        const nextState = await fetchShareViewState(
          fetchImpl,
          normalizedRelayUrl,
          shareToken,
          headers,
          gt,
        );
        if (!cancelled) {
          setFetched({ requestKey, state: nextState });
        }
      } catch {
        if (!cancelled) {
          setFetched({
            requestKey,
            state: {
              status: "unavailable",
              message: gt`Could not reach the shared artifact service.`,
            },
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [auth, fetchImpl, gt, normalizedRelayUrl, requestKey, shareToken]);

  const state: ShareFetchState = !relayUrl
    ? {
        status: "unavailable",
        message: gt`Shared artifact service is not configured in this environment.`,
      }
    : fetched !== null && fetched.requestKey === requestKey
      ? fetched.state
      : { status: "loading" };

  const readyShare = state.status === "ready" ? state.share : null;
  const commentsCacheScope = readyShare
    ? `${normalizedRelayUrl}:${shareToken}:${readyShare.shareId}:${authSessionKey}:${readyShare.effectiveRole}:`
    : "";
  const commentsFetchKey = readyShare ? `${commentsCacheScope}${commentsReloadNonce}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads hosted comments from the cloud relay whenever the share or auth session changes
  useEffect(() => {
    if (!readyShare || !normalizedRelayUrl) return;
    let cancelled = false;

    void (async () => {
      try {
        const bearer = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
        const headers: Record<string, string> = { accept: "application/json" };
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const response = await fetchImpl(
          `${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/comments`,
          { method: "GET", headers },
        );
        if (cancelled) return;
        if (!response.ok) {
          const shouldDiscard =
            response.status === 401 || response.status === 403 || response.status === 404;
          setCommentsState((prev) => ({
            key: commentsFetchKey,
            cacheScope: commentsCacheScope,
            data: shouldDiscard || prev.cacheScope !== commentsCacheScope ? null : prev.data,
          }));
          return;
        }
        const data =
          (await response.json()) as Partial<RelayPublicShareCommentsListResponse> | null;
        if (!cancelled && data && Array.isArray(data.comments)) {
          const typed = data as RelayPublicShareCommentsListResponse;
          setCommentsState({
            key: commentsFetchKey,
            cacheScope: commentsCacheScope,
            data: typed,
          });
          const versionUpdated =
            (typeof typed.publishedVersion === "number" &&
              typed.publishedVersion !== readyShare.publishedVersion) ||
            (typeof typed.snapshotSeq === "number" && typed.snapshotSeq !== readyShare.snapshotSeq);
          if (versionUpdated) {
            const nextState = await fetchShareViewState(
              fetchImpl,
              normalizedRelayUrl,
              shareToken,
              headers,
              gt,
            );
            if (!cancelled && nextState.status === "ready") {
              setFetched((prev) =>
                prev !== null && prev.requestKey === requestKey
                  ? { requestKey, state: nextState }
                  : prev,
              );
              if (
                nextState.share.publishedVersion !== readyShare.publishedVersion ||
                nextState.share.snapshotSeq !== readyShare.snapshotSeq
              ) {
                setSnapshotUpdateNotice({
                  requestKey,
                  message: formatSnapshotUpdatedNotice(gt, nextState.share.publishedVersion),
                });
              }
            }
          }
        } else if (!cancelled) {
          setCommentsState((prev) => ({
            key: commentsFetchKey,
            cacheScope: commentsCacheScope,
            data: prev.cacheScope === commentsCacheScope ? prev.data : null,
          }));
        }
      } catch {
        if (!cancelled) {
          setCommentsState((prev) => ({
            key: commentsFetchKey,
            cacheScope: commentsCacheScope,
            data: prev.cacheScope === commentsCacheScope ? prev.data : null,
          }));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    auth,
    commentsCacheScope,
    commentsFetchKey,
    fetchImpl,
    gt,
    normalizedRelayUrl,
    readyShare,
    requestKey,
    shareToken,
  ]);

  const loadingComments = Boolean(readyShare && commentsState.key !== commentsFetchKey);
  const activeCommentsData =
    readyShare && commentsState.cacheScope === commentsCacheScope ? commentsState.data : null;
  const { threads: commentThreads, capabilitiesByPostId } =
    buildSharedCommentThreads(activeCommentsData);
  const handleAnchorsResolved = (next: ReadonlyMap<string, ResolvedArtifactCommentAnchor>) => {
    setResolvedAnchors((prev) => {
      if (prev.size === next.size) {
        let same = true;
        for (const [id, entry] of next) {
          const prevEntry = prev.get(id);
          if (
            !prevEntry ||
            prevEntry.status !== entry.status ||
            prevEntry.startOffset !== entry.startOffset ||
            prevEntry.endOffset !== entry.endOffset
          ) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return next;
    });
  };
  const openCommentCount = commentThreads.filter((t) => t.anchor.resolvedAt === null).length;

  const canCommentNow = Boolean(activeCommentsData?.canComment);
  const requiresSignInToComment = Boolean(
    readyShare &&
    (readyShare.effectiveRole === "commenter" ||
      activeCommentsData?.effectiveRole === "commenter") &&
    !auth.isSignedIn,
  );
  const showCommentsSection = Boolean(
    readyShare &&
    (readyShare.effectiveRole === "editor" ||
      readyShare.effectiveRole === "commenter" ||
      readyShare.effectiveRole === "owner" ||
      commentThreads.length > 0),
  );
  const commentScopeKey = readyShare
    ? readyShare.kind === "html"
      ? `${readyShare.shareId}:${readyShare.snapshotSeq}:${authSessionKey}`
      : `${readyShare.shareId}:${authSessionKey}`
    : "";
  const activeComment =
    commentState.mode !== "interact" && commentState.scopeKey === commentScopeKey
      ? commentState
      : null;
  const pendingDraftAnchor = activeComment?.mode === "draft" ? activeComment.selector : null;
  const elementMode =
    (readyShare?.kind === "html" || readyShare?.kind === "canvas") && canCommentNow
      ? (activeComment?.mode ?? "interact")
      : "interact";
  const htmlFrameKey = readyShare
    ? `${sandboxFrameUrl}:${readyShare.shareId}:${readyShare.snapshotSeq}`
    : "";
  const missingElements =
    missingElementsState.key === htmlFrameKey ? missingElementsState.ids : EMPTY_MISSING_ELEMENTS;
  const htmlPins =
    readyShare?.kind === "html" || readyShare?.kind === "canvas"
      ? elementPins(commentThreads, showResolvedComments)
      : [];

  const cancelElementComment = useStableCallback(() => {
    setCommentState({ mode: "interact" });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Exits HTML element comment mode on Escape when focus is outside the iframe.
  useEffect(() => {
    if (elementMode === "interact") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
        ) !== null
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      cancelElementComment();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [elementMode, cancelElementComment]);

  const handleMissingElements = (nextIds: ReadonlySet<string>) => {
    setMissingElementsState((prev) => {
      if (prev.key === htmlFrameKey && prev.ids.size === nextIds.size) {
        let same = true;
        for (const id of nextIds) {
          if (!prev.ids.has(id)) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return { key: htmlFrameKey, ids: nextIds };
    });
  };

  const handleSelectElementPin = (anchorId: string) => {
    flushSync(() => {
      setActiveThreadId(anchorId);
      setCommentsPanelOpen(true);
    });
    const rail = commentsRailRef.current;
    const card = rail?.querySelector<HTMLElement>(
      `[data-artifact-comment-card="${CSS.escape(anchorId)}"] button`,
    );
    (card ?? rail)?.focus();
  };

  const authHeaders = async (withJson: boolean): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (withJson) headers["content-type"] = "application/json";
    const bearer = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return headers;
  };

  const mapCommentHttpError = (status: number, fallback: string): string => {
    if (status === 401) return gt`Please sign in to comment on this shared artifact.`;
    if (status === 403) return gt`You do not have permission for this comment action.`;
    if (status === 413) return gt`This shared artifact has reached its comment limit.`;
    if (status === 429) return gt`Too many comment actions. Please wait a moment and try again.`;
    return fallback;
  };

  const refreshShare = async (fallbackVersion?: number): Promise<void> => {
    if (!normalizedRelayUrl || !readyShare) return;
    const activeRequestKey = requestKey;
    let refreshedVersion: number | undefined;
    try {
      const nextState = await fetchShareViewState(
        fetchImpl,
        normalizedRelayUrl,
        shareToken,
        await authHeaders(false),
        gt,
      );
      if (nextState.status !== "unavailable" && nextState.status !== "loading") {
        setFetched((prev) =>
          prev !== null && prev.requestKey === activeRequestKey
            ? { requestKey: activeRequestKey, state: nextState }
            : prev,
        );
        if (nextState.status === "ready") {
          refreshedVersion = nextState.share.publishedVersion;
        }
      }
    } catch {
      // Fall back to version from the mismatch response below.
    }
    const noticeVersion = refreshedVersion ?? fallbackVersion;
    if (noticeVersion !== undefined) {
      setSnapshotUpdateNotice({
        requestKey: activeRequestKey,
        message: formatSnapshotUpdatedNotice(gt, noticeVersion),
      });
    }
  };

  const activeSnapshotNotice =
    snapshotUpdateNotice !== null && snapshotUpdateNotice.requestKey === requestKey
      ? snapshotUpdateNotice.message
      : null;

  const submitTopLevelComment = async (
    payload: Record<string, unknown>,
    onCreated?: () => void,
  ): Promise<boolean> => {
    if (!readyShare || !normalizedRelayUrl) return false;
    setSubmittingDraft(true);
    setCommentError(null);
    let ok = false;
    try {
      const response = await fetchImpl(
        `${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/comments`,
        {
          method: "POST",
          headers: await authHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      if (!response.ok) {
        const mismatch = await parseVersionMismatch(response);
        if (mismatch.matched) {
          await refreshShare(mismatch.publishedVersion);
          setCommentsReloadNonce((prev) => prev + 1);
        } else {
          setCommentError(mapCommentHttpError(response.status, gt`Failed to post comment.`));
        }
      } else {
        const created = (await response.json()) as RelayPublicShareComment;
        onCreated?.();
        setSnapshotUpdateNotice(null);
        setActiveThreadId(created.id);
        setCommentsReloadNonce((prev) => prev + 1);
        ok = true;
      }
    } catch {
      setCommentError(gt`Network error while posting comment.`);
    }
    setSubmittingDraft(false);
    return ok;
  };

  const handleSubmitDraft = async (body: string): Promise<boolean> => {
    if (!readyShare || !pendingDraftAnchor) return false;
    const submittedComment = activeComment;
    const isElementAnchor = pendingDraftAnchor.elementSelector !== undefined;
    return submitTopLevelComment(
      isElementAnchor
        ? {
            anchorKind: "element",
            elementSelector: pendingDraftAnchor.elementSelector,
            artifactVersion: readyShare.publishedVersion,
            quote: pendingDraftAnchor.quote,
            prefixContext: "",
            suffixContext: "",
            startOffset: 0,
            endOffset: 0,
            body,
          }
        : {
            anchorKind: "text_range",
            artifactVersion: readyShare.publishedVersion,
            quote: pendingDraftAnchor.quote,
            prefixContext: pendingDraftAnchor.prefixContext,
            suffixContext: pendingDraftAnchor.suffixContext,
            startOffset: pendingDraftAnchor.startOffset,
            endOffset: pendingDraftAnchor.endOffset,
            body,
          },
      () => setCommentState((prev) => (prev === submittedComment ? { mode: "interact" } : prev)),
    );
  };

  const handleSubmitDocumentComment = async (body: string): Promise<boolean> => {
    if (!readyShare) return false;
    return submitTopLevelComment({
      anchorKind: "document",
      artifactVersion: readyShare.publishedVersion,
      body,
    });
  };

  const handleSubmitReply = async (anchorId: string, body: string): Promise<boolean> => {
    if (!readyShare || !normalizedRelayUrl) return false;
    setSubmittingReplyAnchorId(anchorId);
    setCommentError(null);
    let ok = false;
    try {
      const response = await fetchImpl(
        `${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/comments`,
        {
          method: "POST",
          headers: await authHeaders(true),
          body: JSON.stringify({
            parentCommentId: anchorId,
            body,
          }),
        },
      );
      if (!response.ok) {
        setCommentError(mapCommentHttpError(response.status, gt`Failed to post reply.`));
      } else {
        setCommentsReloadNonce((prev) => prev + 1);
        ok = true;
      }
    } catch {
      setCommentError(gt`Network error while posting reply.`);
    }
    setSubmittingReplyAnchorId(null);
    return ok;
  };

  const handleToggleResolve = async (anchorId: string, resolved: boolean): Promise<void> => {
    if (!normalizedRelayUrl) return;
    setResolvingAnchorId(anchorId);
    setCommentError(null);
    try {
      const response = await fetchImpl(
        `${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/comments/${encodeURIComponent(anchorId)}/resolve`,
        {
          method: "POST",
          headers: await authHeaders(true),
          body: JSON.stringify({ resolved }),
        },
      );
      if (!response.ok) {
        setCommentError(
          mapCommentHttpError(response.status, gt`Failed to update comment resolution.`),
        );
      } else {
        setCommentsReloadNonce((prev) => prev + 1);
      }
    } catch {
      setCommentError(gt`Network error while updating comment.`);
    }
    setResolvingAnchorId(null);
  };

  const handleDeleteOwnComment = async (cloudCommentId: string): Promise<void> => {
    if (!normalizedRelayUrl) return;
    setDeletingCommentId(cloudCommentId);
    setCommentError(null);
    try {
      const response = await fetchImpl(
        `${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/comments/${encodeURIComponent(cloudCommentId)}`,
        {
          method: "DELETE",
          headers: await authHeaders(false),
        },
      );
      if (!response.ok) {
        setCommentError(mapCommentHttpError(response.status, gt`Failed to delete comment.`));
      } else {
        setCommentsReloadNonce((prev) => prev + 1);
      }
    } catch {
      setCommentError(gt`Network error while deleting comment.`);
    }
    setDeletingCommentId(null);
  };

  const handleModerateComment = async (
    cloudCommentId: string,
    action: ShareCommentModerationAction,
  ): Promise<void> => {
    if (!normalizedRelayUrl) return;
    setModeratingCommentId(cloudCommentId);
    setCommentError(null);
    try {
      const response = await fetchImpl(
        `${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/comments/${encodeURIComponent(cloudCommentId)}/moderate`,
        {
          method: "POST",
          headers: await authHeaders(true),
          body: JSON.stringify({ action }),
        },
      );
      if (!response.ok) {
        setCommentError(mapCommentHttpError(response.status, gt`Failed to moderate comment.`));
      } else {
        setCommentsReloadNonce((prev) => prev + 1);
      }
    } catch {
      setCommentError(gt`Network error while moderating comment.`);
    }
    setModeratingCommentId(null);
  };

  const ugcNotice = (
    <span className="inline-flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
      <ShieldAlertIcon className="size-3 shrink-0" />
      <span>
        <T>User-generated content. Not affiliated with B3 Project Hub.</T>
      </span>
    </span>
  );

  return (
    <div className="flex h-dvh max-h-full flex-col overflow-hidden bg-background pb-safe text-foreground">
      {/* Persistent unforgeable UGC header bar rendered outside any artifact iframe. */}
      <header
        role="banner"
        className="z-20 flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-card/95 px-3 py-1.5 backdrop-blur-xs"
      >
        <div
          className={
            readyShare
              ? "flex min-w-[min(100%,14rem)] flex-1 items-center gap-2"
              : "flex min-w-0 flex-wrap items-center gap-2"
          }
        >
          <Badge variant="secondary" size="sm">
            <T>Shared Artifact</T>
          </Badge>
          {readyShare ? (
            <>
              <h1 className="min-w-0 truncate text-sm font-medium text-foreground">
                {readyShare.title}
              </h1>
              <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                v{readyShare.publishedVersion}
              </span>
              <SharedArtifactDetailsPopover share={readyShare} />
            </>
          ) : (
            ugcNotice
          )}
        </div>
        {readyShare ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            {ugcNotice}
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {(readyShare.kind === "html" || readyShare.kind === "canvas") &&
              (canCommentNow || requiresSignInToComment) ? (
                <Button
                  size="xs"
                  variant={elementMode === "interact" ? "outline" : "secondary"}
                  aria-pressed={canCommentNow ? elementMode !== "interact" : undefined}
                  onClick={() => {
                    if (requiresSignInToComment) {
                      auth.signIn();
                      return;
                    }
                    if (elementMode !== "interact") {
                      cancelElementComment();
                      return;
                    }
                    setCommentState({ mode: "commenting", scopeKey: commentScopeKey });
                  }}
                >
                  <MousePointerClickIcon />
                  {elementMode === "interact" ? (
                    <T>Comment on element</T>
                  ) : (
                    <T>Exit comment mode</T>
                  )}
                </Button>
              ) : null}
              {showCommentsSection ? (
                <Button
                  size="xs"
                  variant={commentsPanelOpen ? "secondary" : "outline"}
                  onClick={() => setCommentsPanelOpen((prev) => !prev)}
                >
                  <MessageSquareIcon />
                  <T>
                    Comments (<Var>{openCommentCount}</Var>)
                  </T>
                </Button>
              ) : null}
              {normalizedRelayUrl ? (
                <Button size="xs" variant="outline" onClick={() => setReportOpen(true)}>
                  <FlagIcon />
                  <T>Report abuse</T>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </header>

      <main className="flex min-h-0 flex-1 flex-col">
        {state.status === "loading" ? (
          <div className="flex min-h-0 flex-1 items-center-safe justify-center gap-2 overflow-y-auto scrollbar-gutter-both p-8 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <T>Loading shared artifact...</T>
          </div>
        ) : state.status === "sign_in_required" ? (
          <div className="flex min-h-0 flex-1 items-center-safe justify-center overflow-y-auto scrollbar-gutter-both p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <LockIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Sign in to view this artifact</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>
                  This shared artifact is restricted to invited email addresses. Sign in with an
                  invited account to continue.
                </T>
              </p>
              <Button size="sm" onClick={auth.signIn}>
                <LogInIcon />
                <T>Sign in</T>
              </Button>
            </div>
          </div>
        ) : state.status === "access_denied" ? (
          <div className="flex min-h-0 flex-1 items-center-safe justify-center overflow-y-auto scrollbar-gutter-both p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <LockIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Access denied</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>Your signed-in account does not have permission to view this shared artifact.</T>
              </p>
              {auth.isSignedIn ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void auth.signOut().then(() => auth.signIn());
                  }}
                >
                  <LogOutIcon />
                  <T>Switch account</T>
                </Button>
              ) : null}
            </div>
          </div>
        ) : state.status === "not_found" ? (
          <div className="flex min-h-0 flex-1 items-center-safe justify-center overflow-y-auto scrollbar-gutter-both p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <AlertTriangleIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Shared artifact not found</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>This link is invalid or the owner has revoked sharing for this artifact.</T>
              </p>
            </div>
          </div>
        ) : state.status === "unavailable" ? (
          <div className="flex min-h-0 flex-1 items-center-safe justify-center overflow-y-auto scrollbar-gutter-both p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <AlertTriangleIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Unable to load artifact</T>
              </h1>
              <p className="text-sm text-muted-foreground">{state.message}</p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setReloadNonce((prev) => prev + 1)}
              >
                <RefreshCwIcon />
                <T>Try again</T>
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
            {state.share.kind === "html" ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <SharedHtmlSandboxFrame
                  key={htmlFrameKey}
                  html={state.share.content ?? ""}
                  title={state.share.title}
                  sandboxFrameUrl={sandboxFrameUrl}
                  comments={{
                    mode: elementMode,
                    pins: htmlPins,
                    focused: activeThreadId,
                    scrollTarget,
                    onPick: (elementSelector, quote) => {
                      if (!canCommentNow) return;
                      setCommentState({
                        mode: "draft",
                        scopeKey: commentScopeKey,
                        selector: {
                          quote,
                          elementSelector,
                          prefixContext: "",
                          suffixContext: "",
                          startOffset: 0,
                          endOffset: 0,
                        },
                      });
                      setCommentsPanelOpen(true);
                    },
                    onCancel: cancelElementComment,
                    onSelect: handleSelectElementPin,
                    onMissing: handleMissingElements,
                  }}
                />
              </div>
            ) : state.share.kind === "canvas" ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <Suspense
                  fallback={
                    <div className="flex flex-1 items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
                      <Spinner size="sm" />
                      <T>Loading canvas...</T>
                    </div>
                  }
                >
                  <LazySharedCanvasViewer
                    content={state.share.content ?? ""}
                    title={state.share.title}
                    shareId={state.share.shareId}
                    shareToken={shareToken}
                    relayUrl={normalizedRelayUrl || undefined}
                    effectiveRole={state.share.effectiveRole}
                    auth={auth}
                    fetchImpl={fetchImpl}
                    createWebSocket={createCanvasWebSocket}
                    SurfaceComponent={CanvasSurfaceComponent}
                    onRequestReloadShare={() => setReloadNonce((prev) => prev + 1)}
                    comments={{
                      mode: elementMode,
                      pins: htmlPins,
                      focused: activeThreadId,
                      scrollTarget,
                      onPick: (elementSelector, quote) => {
                        if (!canCommentNow) return;
                        setCommentState({
                          mode: "draft",
                          scopeKey: commentScopeKey,
                          selector: {
                            quote,
                            elementSelector,
                            prefixContext: "",
                            suffixContext: "",
                            startOffset: 0,
                            endOffset: 0,
                          },
                        });
                        setCommentsPanelOpen(true);
                      },
                      onCancel: cancelElementComment,
                      onSelect: handleSelectElementPin,
                      onMissing: handleMissingElements,
                    }}
                  />
                </Suspense>
              </div>
            ) : state.share.kind === "image" ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <SharedImageViewer
                  key={`${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/blob:${state.share.snapshotSeq}`}
                  blobUrl={`${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/blob`}
                  title={state.share.title}
                  auth={auth}
                  fetchImpl={fetchImpl}
                />
              </div>
            ) : state.share.kind === "markdown" ? (
              <ScrollArea className="min-h-0 min-w-0 flex-1">
                <div className="mx-auto w-full max-w-4xl px-4 py-4 sm:px-6">
                  <ArtifactMarkdownAnnotator
                    artifactKey={`${state.share.shareId}:${state.share.snapshotSeq}`}
                    artifactVersion={state.share.publishedVersion}
                    markdown={state.share.content ?? ""}
                    cwd={undefined}
                    threads={commentThreads}
                    showResolved={showResolvedComments}
                    activeThreadId={activeThreadId}
                    scrollTarget={scrollTarget}
                    pendingDraftAnchor={pendingDraftAnchor}
                    canComment={canCommentNow}
                    onStartComment={(selector) => {
                      setCommentState({
                        mode: "draft",
                        scopeKey: commentScopeKey,
                        selector,
                      });
                      setCommentsPanelOpen(true);
                    }}
                    onSelectThread={(anchorId) => {
                      setActiveThreadId(anchorId);
                      setCommentsPanelOpen(true);
                    }}
                    onAnchorsResolved={handleAnchorsResolved}
                  />
                </div>
              </ScrollArea>
            ) : (
              <ScrollArea className="min-h-0 min-w-0 flex-1">
                <div className="w-full p-3 sm:p-4">
                  <pre className="overflow-x-auto whitespace-pre-wrap rounded-md border border-border bg-card p-4 font-mono text-xs text-foreground">
                    <code>
                      {state.share.kind === "json"
                        ? formatJsonContent(state.share.content ?? "")
                        : (state.share.content ?? "")}
                    </code>
                  </pre>
                </div>
              </ScrollArea>
            )}

            {showCommentsSection ? (
              <aside
                ref={commentsRailRef}
                tabIndex={-1}
                hidden={!commentsPanelOpen}
                aria-label={gt`Shared artifact comments`}
                className={
                  commentsPanelOpen
                    ? "flex h-[45%] min-h-0 w-full shrink-0 flex-col border-t border-border outline-none lg:h-full lg:w-96 lg:border-t-0 lg:border-l"
                    : "hidden"
                }
              >
                <ArtifactCommentRail
                  mode="shared"
                  workspaceRoot={undefined}
                  viewingVersion={state.share.publishedVersion}
                  threads={commentThreads}
                  resolvedAnchors={resolvedAnchors}
                  loading={loadingComments}
                  showResolved={showResolvedComments}
                  onToggleShowResolved={() => setShowResolvedComments((prev) => !prev)}
                  activeThreadId={activeThreadId}
                  missingElements={state.share.kind === "html" ? missingElements : undefined}
                  pins={htmlPins}
                  onFocusThread={(anchorId) => {
                    setActiveThreadId(anchorId);
                    if (state.share.kind === "html" && missingElements.has(anchorId)) return;
                    setScrollTarget((prev) => ({
                      threadId: anchorId,
                      nonce: (prev?.nonce ?? 0) + 1,
                    }));
                  }}
                  pendingDraftAnchor={pendingDraftAnchor}
                  submittingDraft={submittingDraft}
                  onCancelDraft={() => setCommentState({ mode: "interact" })}
                  onSubmitDraft={handleSubmitDraft}
                  supportsDocumentComments={state.share.kind !== "markdown"}
                  onSubmitDocumentComment={handleSubmitDocumentComment}
                  requiresSignInToComment={requiresSignInToComment}
                  onSignInToComment={auth.signIn}
                  submittingReplyAnchorId={submittingReplyAnchorId}
                  resolvingAnchorId={resolvingAnchorId}
                  canCreateComment={canCommentNow}
                  canReplyComment={canCommentNow}
                  canResolveComment={canCommentNow || state.share.effectiveRole === "owner"}
                  onSubmitReply={handleSubmitReply}
                  onToggleResolve={handleToggleResolve}
                  commentCapabilitiesByPostId={capabilitiesByPostId}
                  moderatingCommentId={moderatingCommentId}
                  onModerateComment={handleModerateComment}
                  deletingCommentId={deletingCommentId}
                  onDeleteOwnComment={handleDeleteOwnComment}
                  noticeBanner={activeSnapshotNotice}
                  errorBanner={commentError}
                  headerActions={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Refresh comments`}
                      onClick={() => setCommentsReloadNonce((prev) => prev + 1)}
                    >
                      <RefreshCwIcon />
                    </Button>
                  }
                />
              </aside>
            ) : null}
          </div>
        )}
      </main>

      {normalizedRelayUrl ? (
        <ReportAbuseDialog
          open={reportOpen}
          onOpenChange={setReportOpen}
          relayUrl={normalizedRelayUrl}
          shareToken={shareToken}
          auth={auth}
          fetchImpl={fetchImpl}
        />
      ) : null}
    </div>
  );
}

function ClerkBackedSharedArtifactPage({ shareToken }: { readonly shareToken: string }) {
  const { isLoaded, isSignedIn, userId, sessionId } = useAuth();
  const { user } = useUser();
  const clerk = useClerk();
  const sessionKey = isSignedIn ? `${userId ?? ""}:${sessionId ?? ""}` : "anon";
  const displayName =
    user?.fullName?.trim() ||
    user?.firstName?.trim() ||
    user?.primaryEmailAddress?.emailAddress?.trim() ||
    null;
  const auth: SharedArtifactAuthController = {
    isLoaded,
    isSignedIn: Boolean(isSignedIn),
    userId: userId ?? null,
    displayName,
    sessionKey,
    getToken: async () =>
      clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null,
    signIn: () => {
      void clerk.redirectToSignIn({ redirectUrl: window.location.href });
    },
    signOut: async () => {
      await clerk.signOut();
    },
  };
  return <SharedArtifactPageContent shareToken={shareToken} auth={auth} />;
}

const ANONYMOUS_AUTH_CONTROLLER: SharedArtifactAuthController = {
  isLoaded: true,
  isSignedIn: false,
  sessionKey: "anon",
  getToken: async () => null,
  signIn: () => {},
  signOut: async () => {},
};

export default function SharedArtifactPage({ shareToken }: { readonly shareToken: string }) {
  if (hasCloudPublicConfig()) {
    return <ClerkBackedSharedArtifactPage shareToken={shareToken} />;
  }
  return <SharedArtifactPageContent shareToken={shareToken} auth={ANONYMOUS_AUTH_CONTROLLER} />;
}
