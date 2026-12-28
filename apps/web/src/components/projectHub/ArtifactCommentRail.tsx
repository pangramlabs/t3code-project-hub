import type { ResolvedArtifactCommentAnchor } from "@t3tools/contracts/artifactCommentAnchors";
import type { ShareCommentModerationAction } from "@t3tools/contracts/artifactShares";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  AtSignIcon,
  CheckCircle2Icon,
  EyeIcon,
  EyeOffIcon,
  FileTextIcon,
  GlobeIcon,
  LogInIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import type { ArtifactDraftSelector, ElementComments } from "./artifactElementComments";
import { formatHubTimestamp } from "./projectHubUtils";

export interface SharedCommentCapability {
  readonly cloudCommentId: string;
  readonly canResolve: boolean;
  readonly canDelete: boolean;
  readonly canModerate: boolean;
  readonly hiddenAt: string | null;
  readonly authorEmail: string | null;
}

function authorBadgeInitial(label: string): string {
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed[0]!.toUpperCase() : "?";
}

function appendCoordinatorMention(current: string): string {
  const trimmed = current.trimEnd();
  if (/(^|\s)@coordinator\b/i.test(trimmed)) {
    return current;
  }
  return trimmed.length === 0 ? "@coordinator " : `${trimmed} @coordinator `;
}

function DraftCommentComposer({
  pendingDraftAnchor,
  submittingDraft,
  allowCoordinatorMention,
  onCancelDraft,
  onSubmitDraft,
}: {
  readonly pendingDraftAnchor: ArtifactDraftSelector;
  readonly submittingDraft: boolean;
  readonly allowCoordinatorMention: boolean;
  readonly onCancelDraft: () => void;
  readonly onSubmitDraft: (body: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draftBody, setDraftBody] = useState("");

  const handleDraftSubmit = async () => {
    const trimmed = draftBody.trim();
    if (!trimmed || submittingDraft) return;
    const ok = await onSubmitDraft(trimmed);
    if (ok) {
      setDraftBody("");
    }
  };

  return (
    <div className="flex flex-col gap-2 border-b border-border pb-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {pendingDraftAnchor.elementSelector ? <T>Element comment</T> : <T>New inline comment</T>}
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setDraftBody("");
            onCancelDraft();
          }}
        >
          <T>Cancel</T>
        </Button>
      </div>
      <blockquote className="line-clamp-3 border-l-2 border-primary/60 pl-2 text-xs text-muted-foreground">
        {pendingDraftAnchor.quote}
      </blockquote>
      <Textarea
        autoFocus
        rows={3}
        size="sm"
        value={draftBody}
        onChange={(event) => setDraftBody(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void handleDraftSubmit();
          }
        }}
        placeholder={
          allowCoordinatorMention
            ? gt`Write a comment... Use @coordinator to notify the coordinator`
            : gt`Write a comment on this selection...`
        }
        aria-label={gt`Inline comment text`}
      />
      <div className="flex items-center justify-between gap-2">
        {allowCoordinatorMention ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setDraftBody((prev) => appendCoordinatorMention(prev))}
          >
            <AtSignIcon />
            <span>@coordinator</span>
          </Button>
        ) : (
          <span />
        )}
        <Button
          size="xs"
          disabled={submittingDraft || !draftBody.trim()}
          onClick={() => void handleDraftSubmit()}
        >
          <SendIcon />
          {submittingDraft ? <T>Posting...</T> : <T>Comment</T>}
        </Button>
      </div>
    </div>
  );
}

function DocumentCommentComposer({
  submittingDraft,
  allowCoordinatorMention,
  onSubmitDocumentComment,
}: {
  readonly submittingDraft: boolean;
  readonly allowCoordinatorMention: boolean;
  readonly onSubmitDocumentComment: (body: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [body, setBody] = useState("");

  const handleSubmit = async () => {
    const trimmed = body.trim();
    if (!trimmed || submittingDraft) return;
    const ok = await onSubmitDocumentComment(trimmed);
    if (ok) {
      setBody("");
    }
  };

  return (
    <div className="flex flex-col gap-2 border-b border-border pb-3">
      <span className="text-xs font-medium text-foreground">
        <T>Add a comment</T>
      </span>
      <Textarea
        rows={2}
        size="sm"
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void handleSubmit();
          }
        }}
        placeholder={
          allowCoordinatorMention
            ? gt`Add a document comment... Use @coordinator to notify the coordinator`
            : gt`Write a comment on this artifact...`
        }
        aria-label={gt`Document comment text`}
      />
      <div className="flex items-center justify-between gap-2">
        {allowCoordinatorMention ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setBody((prev) => appendCoordinatorMention(prev))}
          >
            <AtSignIcon />
            <span>@coordinator</span>
          </Button>
        ) : (
          <span />
        )}
        <Button
          size="xs"
          disabled={submittingDraft || !body.trim()}
          onClick={() => void handleSubmit()}
        >
          <SendIcon />
          {submittingDraft ? <T>Posting...</T> : <T>Comment</T>}
        </Button>
      </div>
    </div>
  );
}

export function ArtifactCommentRail({
  mode = "hub",
  environmentId,
  workspaceRoot,
  viewingVersion,
  threads,
  resolvedAnchors,
  loading,
  showResolved,
  onToggleShowResolved,
  activeThreadId,
  onFocusThread,
  missingElements,
  pins,
  pendingDraftAnchor,
  submittingDraft,
  onCancelDraft,
  onSubmitDraft,
  supportsDocumentComments = false,
  onSubmitDocumentComment,
  requiresSignInToComment = false,
  onSignInToComment,
  submittingReplyAnchorId,
  resolvingAnchorId,
  canCreateComment,
  canReplyComment,
  canResolveComment,
  onSubmitReply,
  onToggleResolve,
  commentCapabilitiesByPostId,
  moderatingCommentId,
  onModerateComment,
  deletingCommentId,
  onDeleteOwnComment,
  headerActions,
  noticeBanner,
  errorBanner,
}: {
  readonly mode?: "hub" | "shared" | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly workspaceRoot: string | undefined;
  readonly viewingVersion: number;
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly resolvedAnchors: ReadonlyMap<string, ResolvedArtifactCommentAnchor>;
  readonly loading: boolean;
  readonly showResolved: boolean;
  readonly onToggleShowResolved: () => void;
  readonly activeThreadId: string | null;
  readonly missingElements?: ReadonlySet<string> | undefined;
  readonly pins?: ElementComments["pins"];
  readonly onFocusThread: (anchorId: string) => void;
  readonly pendingDraftAnchor: ArtifactDraftSelector | null;
  readonly submittingDraft: boolean;
  readonly onCancelDraft: () => void;
  readonly onSubmitDraft: (body: string) => Promise<boolean>;
  readonly supportsDocumentComments?: boolean | undefined;
  readonly onSubmitDocumentComment?: ((body: string) => Promise<boolean>) | undefined;
  readonly requiresSignInToComment?: boolean | undefined;
  readonly onSignInToComment?: (() => void) | undefined;
  readonly submittingReplyAnchorId: string | null;
  readonly resolvingAnchorId: string | null;
  readonly canCreateComment: boolean;
  readonly canReplyComment: boolean;
  readonly canResolveComment: boolean;
  readonly onSubmitReply: (anchorId: string, body: string) => Promise<boolean>;
  readonly onToggleResolve: (anchorId: string, resolved: boolean) => Promise<void>;
  readonly commentCapabilitiesByPostId?:
    | Readonly<Record<string, SharedCommentCapability>>
    | undefined;
  readonly moderatingCommentId?: string | null | undefined;
  readonly onModerateComment?:
    | ((cloudCommentId: string, action: ShareCommentModerationAction) => Promise<void>)
    | undefined;
  readonly deletingCommentId?: string | null | undefined;
  readonly onDeleteOwnComment?: ((cloudCommentId: string) => Promise<void>) | undefined;
  readonly headerActions?: ReactNode | undefined;
  readonly noticeBanner?: string | null | undefined;
  readonly errorBanner?: string | null | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();

  const [replyDrafts, setReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const [openReplyAnchorId, setOpenReplyAnchorId] = useState<string | null>(null);

  const pinNumbers = new Map(pins?.map((pin) => [pin.id, pin.number]));
  const openThreads = threads.filter((thread) => thread.anchor.resolvedAt === null);
  const resolvedThreads = threads.filter((thread) => thread.anchor.resolvedAt !== null);
  const visibleThreads = (showResolved ? threads : openThreads).toSorted((a, b) => {
    const resA = resolvedAnchors.get(a.anchor.id);
    const resB = resolvedAnchors.get(b.anchor.id);
    const anchoredA = resA?.status === "anchored" && resA.startOffset !== null;
    const anchoredB = resB?.status === "anchored" && resB.startOffset !== null;
    if (anchoredA && anchoredB) {
      if (resA.startOffset! !== resB.startOffset!) {
        return resA.startOffset! - resB.startOffset!;
      }
    } else if (anchoredA !== anchoredB) {
      return anchoredA ? -1 : 1;
    }
    return a.anchor.createdAt.localeCompare(b.anchor.createdAt);
  });

  const handleReplySubmit = async (anchorId: string) => {
    const trimmed = (replyDrafts[anchorId] ?? "").trim();
    if (!trimmed || submittingReplyAnchorId === anchorId) return;
    const ok = await onSubmitReply(anchorId, trimmed);
    if (ok) {
      setReplyDrafts((prev) => ({ ...prev, [anchorId]: "" }));
      setOpenReplyAnchorId(null);
    }
  };

  const renderCommentControls = (params: {
    readonly postId: string;
    readonly cloudCommentId: string | null;
    readonly hiddenAt: string | null;
    readonly canModerate: boolean;
    readonly canDeleteOwn: boolean;
  }) => {
    if (!params.cloudCommentId) return null;
    const isModerating = moderatingCommentId === params.cloudCommentId;
    const isDeleting = deletingCommentId === params.cloudCommentId;
    const busy = isModerating || isDeleting;
    const isHidden = params.hiddenAt !== null;

    if (!params.canModerate && !params.canDeleteOwn) return null;

    return (
      <div className="flex items-center gap-1">
        {params.canModerate && onModerateComment ? (
          <>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void onModerateComment(params.cloudCommentId!, isHidden ? "unhide" : "hide")
              }
            >
              {isHidden ? <EyeIcon className="size-3" /> : <EyeOffIcon className="size-3" />}
              {isHidden ? <T>Unhide</T> : <T>Hide</T>}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void onModerateComment(params.cloudCommentId!, "delete")}
            >
              <Trash2Icon className="size-3 text-destructive" />
              <T>Delete</T>
            </Button>
          </>
        ) : params.canDeleteOwn && onDeleteOwnComment ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void onDeleteOwnComment(params.cloudCommentId!)}
          >
            <Trash2Icon className="size-3 text-destructive" />
            <T>Delete</T>
          </Button>
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background/40">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <MessageSquareIcon className="size-3.5 text-muted-foreground" />
          <span className="text-xs font-semibold text-foreground">
            <T>Comments</T>
          </span>
          <Badge variant="secondary" size="sm">
            {openThreads.length}
          </Badge>
        </div>

        <div className="flex items-center gap-1">
          {headerActions}
          {resolvedThreads.length > 0 ? (
            <Button
              size="xs"
              variant={showResolved ? "secondary" : "ghost"}
              onClick={onToggleShowResolved}
            >
              {showResolved ? (
                <T>Hide resolved</T>
              ) : (
                <T>
                  Show resolved (<Var>{resolvedThreads.length}</Var>)
                </T>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2.5 p-3">
          {noticeBanner ? (
            <div
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
            >
              {noticeBanner}
            </div>
          ) : null}

          {errorBanner ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
            >
              {errorBanner}
            </div>
          ) : null}

          {mode === "shared" && requiresSignInToComment ? (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3 text-xs">
              <p className="text-muted-foreground">
                <T>Sign in to leave comments or replies on this shared artifact.</T>
              </p>
              {onSignInToComment ? (
                <div>
                  <Button size="xs" variant="outline" onClick={onSignInToComment}>
                    <LogInIcon />
                    <T>Sign in to comment</T>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {pendingDraftAnchor !== null && canCreateComment ? (
            <DraftCommentComposer
              key={
                mode === "shared"
                  ? `${pendingDraftAnchor.elementSelector ?? ""}:${pendingDraftAnchor.startOffset}:${pendingDraftAnchor.endOffset}:${pendingDraftAnchor.quote}`
                  : `${viewingVersion}:${pendingDraftAnchor.elementSelector ?? ""}:${pendingDraftAnchor.startOffset}:${pendingDraftAnchor.endOffset}:${pendingDraftAnchor.quote}`
              }
              pendingDraftAnchor={pendingDraftAnchor}
              submittingDraft={submittingDraft}
              allowCoordinatorMention={mode === "hub"}
              onCancelDraft={onCancelDraft}
              onSubmitDraft={onSubmitDraft}
            />
          ) : null}

          {supportsDocumentComments && canCreateComment && onSubmitDocumentComment ? (
            <div hidden={pendingDraftAnchor !== null}>
              <DocumentCommentComposer
                submittingDraft={submittingDraft}
                allowCoordinatorMention={mode === "hub"}
                onSubmitDocumentComment={onSubmitDocumentComment}
              />
            </div>
          ) : null}

          {loading && threads.length === 0 ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <Spinner size="sm" />
              <T>Loading comments...</T>
            </div>
          ) : visibleThreads.length === 0 &&
            pendingDraftAnchor === null &&
            !(supportsDocumentComments && canCreateComment) ? (
            <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              {canCreateComment ? (
                supportsDocumentComments ? (
                  <T>No comments yet on this artifact.</T>
                ) : (
                  <T>Select any text in the Markdown document to start an inline comment thread.</T>
                )
              ) : (
                <T>No open comments on this artifact.</T>
              )}
            </div>
          ) : (
            visibleThreads.map((thread) => {
              const anchorId = thread.anchor.id;
              const isResolved = thread.anchor.resolvedAt !== null;
              const isActive = activeThreadId === anchorId;
              const isDocumentAnchor = thread.anchor.anchorKind === "document";
              const resolvedAnchor = resolvedAnchors.get(anchorId);
              const isDetached = !isDocumentAnchor && resolvedAnchor?.status === "detached";
              const isSharedHubThread =
                mode === "hub" &&
                (thread.sharedThread !== undefined || thread.rootPost.authorKind === "external");
              const canPublishExternalReply =
                !isSharedHubThread || thread.sharedThread?.shareActive === true;
              const isReplying = openReplyAnchorId === anchorId || isActive;
              const replyValue = replyDrafts[anchorId] ?? "";
              const submittingThisReply = submittingReplyAnchorId === anchorId;
              const resolvingThis = resolvingAnchorId === anchorId;

              const rootHubInfo = thread.sharedThread?.commentsByPostId[thread.rootPost.id];
              const rootSharedCap = commentCapabilitiesByPostId?.[thread.rootPost.id];
              const rootCloudCommentId =
                rootHubInfo?.cloudCommentId ??
                thread.sharedThread?.rootCloudCommentId ??
                rootSharedCap?.cloudCommentId ??
                null;
              const rootHiddenAt = rootHubInfo?.hiddenAt ?? rootSharedCap?.hiddenAt ?? null;
              const rootAuthorEmail =
                rootHubInfo?.authorEmail ?? rootSharedCap?.authorEmail ?? null;
              const canModerateRoot =
                mode === "hub"
                  ? Boolean(rootCloudCommentId && onModerateComment)
                  : Boolean(rootSharedCap?.canModerate && onModerateComment);
              const canDeleteRootOwn =
                mode === "shared" && Boolean(rootSharedCap?.canDelete && onDeleteOwnComment);
              const canResolveThisThread =
                mode === "hub"
                  ? canResolveComment
                  : Boolean(canResolveComment && rootSharedCap?.canResolve);
              const canReplyThisThread = canReplyComment && canPublishExternalReply;
              const allowCoordinatorReplyMention = mode === "hub" && !isSharedHubThread;

              return (
                <div
                  key={anchorId}
                  data-artifact-comment-card={anchorId}
                  className={`flex flex-col gap-2 border-b border-border px-2 py-3 ${isActive ? "bg-accent" : isResolved ? "opacity-80" : "hover:bg-muted/40"}`}
                >
                  <button
                    type="button"
                    onClick={() => onFocusThread(anchorId)}
                    className="flex w-full cursor-pointer flex-col gap-1.5 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isSharedHubThread ? (
                        <Badge variant="outline" size="sm">
                          <GlobeIcon className="size-3" />
                          <T>External · Shared link</T>
                        </Badge>
                      ) : null}
                      {thread.anchor.anchorKind === "element" ? (
                        <>
                          <Badge variant="secondary" size="sm">
                            {pinNumbers.get(anchorId)} <T>Element comment</T>
                          </Badge>
                          {missingElements?.has(anchorId) ? (
                            <span className="text-xs text-muted-foreground">
                              <T>Not in current view</T>
                            </span>
                          ) : null}
                        </>
                      ) : null}
                      {isDocumentAnchor ? (
                        <Badge variant="outline" size="sm">
                          <FileTextIcon className="size-3" />
                          <T>Document comment</T>
                        </Badge>
                      ) : null}
                      {rootHiddenAt !== null ? (
                        <Badge variant="secondary" size="sm">
                          <EyeOffIcon className="size-3" />
                          <T>Hidden from shared link</T>
                        </Badge>
                      ) : null}
                      {isDetached ? (
                        <Badge variant="outline" size="sm">
                          <AlertTriangleIcon className="size-3 text-warning" />
                          <T>
                            Passage changed in v<Var>{viewingVersion}</Var>
                          </T>
                        </Badge>
                      ) : null}
                      {thread.anchor.artifactVersion !== viewingVersion ? (
                        <Badge variant="outline" size="sm">
                          {`v${thread.anchor.artifactVersion}`}
                        </Badge>
                      ) : null}
                      {isResolved ? (
                        <Badge variant="secondary" size="sm">
                          <T>Resolved</T>
                        </Badge>
                      ) : null}
                    </div>
                    {!isDocumentAnchor && thread.anchor.quote ? (
                      <blockquote className="line-clamp-3 border-l-2 border-warning/60 pl-2 text-xs text-muted-foreground">
                        {thread.anchor.quote}
                      </blockquote>
                    ) : null}
                  </button>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent text-3xs font-semibold text-accent-foreground">
                          {authorBadgeInitial(thread.rootPost.authorLabel)}
                        </span>
                        <span className="truncate font-medium text-foreground">
                          {thread.rootPost.authorLabel}
                        </span>
                        {rootAuthorEmail ? (
                          <span className="truncate text-2xs text-muted-foreground">
                            {rootAuthorEmail}
                          </span>
                        ) : null}
                      </div>
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {formatHubTimestamp(thread.rootPost.createdAt, resolveMessage)}
                      </span>
                    </div>
                    <div className="min-w-0 break-words text-xs text-foreground">
                      <ChatMarkdown
                        text={thread.rootPost.body}
                        cwd={workspaceRoot}
                        environmentId={environmentId}
                      />
                    </div>
                    {renderCommentControls({
                      postId: thread.rootPost.id,
                      cloudCommentId: rootCloudCommentId,
                      hiddenAt: rootHiddenAt,
                      canModerate: canModerateRoot,
                      canDeleteOwn: canDeleteRootOwn,
                    })}
                  </div>

                  {thread.replies.length > 0 ? (
                    <div className="flex flex-col gap-2 border-t border-border/70 pt-2">
                      {thread.replies.map((reply) => {
                        const replyHubInfo = thread.sharedThread?.commentsByPostId[reply.id];
                        const replySharedCap = commentCapabilitiesByPostId?.[reply.id];
                        const replyCloudCommentId =
                          replyHubInfo?.cloudCommentId ?? replySharedCap?.cloudCommentId ?? null;
                        const replyHiddenAt =
                          replyHubInfo?.hiddenAt ?? replySharedCap?.hiddenAt ?? null;
                        const replyAuthorEmail =
                          replyHubInfo?.authorEmail ?? replySharedCap?.authorEmail ?? null;
                        const canModerateReply =
                          mode === "hub"
                            ? Boolean(replyCloudCommentId && onModerateComment)
                            : Boolean(replySharedCap?.canModerate && onModerateComment);
                        const canDeleteReplyOwn =
                          mode === "shared" &&
                          Boolean(replySharedCap?.canDelete && onDeleteOwnComment);

                        return (
                          <div key={reply.id} className="flex flex-col gap-1 pl-2">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-secondary text-3xs font-semibold text-secondary-foreground">
                                  {authorBadgeInitial(reply.authorLabel)}
                                </span>
                                <span className="truncate font-medium text-foreground">
                                  {reply.authorLabel}
                                </span>
                                {replyAuthorEmail ? (
                                  <span className="truncate text-2xs text-muted-foreground">
                                    {replyAuthorEmail}
                                  </span>
                                ) : null}
                                {replyHiddenAt !== null ? (
                                  <Badge variant="secondary" size="sm">
                                    <T>Hidden</T>
                                  </Badge>
                                ) : null}
                              </div>
                              <span className="shrink-0 text-2xs text-muted-foreground">
                                {formatHubTimestamp(reply.createdAt, resolveMessage)}
                              </span>
                            </div>
                            <div className="min-w-0 break-words text-xs text-foreground">
                              <ChatMarkdown
                                text={reply.body}
                                cwd={workspaceRoot}
                                environmentId={environmentId}
                              />
                            </div>
                            {renderCommentControls({
                              postId: reply.id,
                              cloudCommentId: replyCloudCommentId,
                              hiddenAt: replyHiddenAt,
                              canModerate: canModerateReply,
                              canDeleteOwn: canDeleteReplyOwn,
                            })}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {canReplyThisThread ||
                  canResolveThisThread ||
                  (isSharedHubThread && !canPublishExternalReply) ? (
                    <div className="flex flex-col gap-2 border-t border-border/70 pt-2">
                      {isSharedHubThread && !canPublishExternalReply ? (
                        <p className="text-2xs text-muted-foreground">
                          <T>Shared link was revoked; external replies are disabled.</T>
                        </p>
                      ) : null}

                      {canReplyThisThread && isReplying ? (
                        <div className="flex flex-col gap-1.5">
                          {isSharedHubThread ? (
                            <p className="text-2xs text-muted-foreground">
                              <T>Your reply will be visible on the shared link.</T>
                            </p>
                          ) : null}
                          <Textarea
                            autoFocus={openReplyAnchorId === anchorId}
                            rows={2}
                            size="sm"
                            value={replyValue}
                            onChange={(event) =>
                              setReplyDrafts((prev) => ({
                                ...prev,
                                [anchorId]: event.target.value,
                              }))
                            }
                            onKeyDown={(event) => {
                              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                                event.preventDefault();
                                void handleReplySubmit(anchorId);
                              }
                            }}
                            placeholder={
                              isSharedHubThread
                                ? gt`Reply to shared thread...`
                                : gt`Reply in thread...`
                            }
                            aria-label={
                              isSharedHubThread
                                ? gt`Reply to shared thread`
                                : gt`Reply to comment thread`
                            }
                          />
                          <div className="flex items-center justify-between gap-1.5">
                            {allowCoordinatorReplyMention ? (
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() =>
                                  setReplyDrafts((prev) => ({
                                    ...prev,
                                    [anchorId]: appendCoordinatorMention(prev[anchorId] ?? ""),
                                  }))
                                }
                              >
                                <AtSignIcon />
                                <span>@coordinator</span>
                              </Button>
                            ) : (
                              <span />
                            )}
                            <div className="flex items-center gap-1">
                              <Button
                                size="xs"
                                disabled={submittingThisReply || !replyValue.trim()}
                                onClick={() => void handleReplySubmit(anchorId)}
                              >
                                <SendIcon />
                                {submittingThisReply ? (
                                  <T>Sending...</T>
                                ) : isSharedHubThread ? (
                                  <T>Reply to shared thread</T>
                                ) : (
                                  <T>Reply</T>
                                )}
                              </Button>
                            </div>
                          </div>
                        </div>
                      ) : null}

                      <div className="flex items-center justify-between gap-1.5">
                        {canReplyThisThread && !isReplying ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setOpenReplyAnchorId(anchorId)}
                          >
                            {isSharedHubThread ? <T>Reply to shared thread</T> : <T>Reply</T>}
                          </Button>
                        ) : (
                          <span />
                        )}

                        {canResolveThisThread ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={resolvingThis}
                            onClick={() => void onToggleResolve(anchorId, !isResolved)}
                          >
                            {isResolved ? <RotateCcwIcon /> : <CheckCircle2Icon />}
                            {isResolved ? <T>Reopen</T> : <T>Resolve</T>}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
