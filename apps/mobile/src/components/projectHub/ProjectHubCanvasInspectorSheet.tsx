import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactMeta,
} from "@t3tools/contracts/projectHub";
import type {
  B3CanvasDocumentV1,
  B3CanvasElement,
  B3CanvasProposalDecision,
  B3CanvasStickyColor,
} from "@t3tools/contracts/projectHubCanvas";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, View } from "react-native";

import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import {
  canvasElementAnchorSelector,
  canvasElementTypeLabel,
  canvasNodeStatusTone,
  canvasProposalActionLabel,
  canvasProposalStateTone,
  canvasStickyStatusTone,
  describeCanvasElementTitle,
  formatCanvasCodeRef,
  getAttachedStickies,
  matchCommentsForCanvasElement,
  sortedNodeFields,
  STICKY_COLOR_OPTIONS,
  targetFrameIdForStickyAttachment,
} from "./projectHubCanvasHelpers";
import { formatHubTimestamp } from "./projectHubUtils";

export interface ProjectHubCanvasInspectorSheetProps {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifactId: string;
  readonly artifactVersion: number;
  readonly document: B3CanvasDocumentV1;
  readonly element: B3CanvasElement | null;
  readonly isRemovedGhost?: boolean | undefined;
  readonly isHistoricalVersion?: boolean | undefined;
  readonly writeDisabled?: boolean | undefined;
  readonly activeShare?: ArtifactShareSummary | null | undefined;
  readonly supportsCanvas: boolean;
  readonly canPatch: boolean;
  readonly canSubmitProposals: boolean;
  readonly canResolveProposal: boolean;
  readonly canCreateComment: boolean;
  readonly canReplyComment: boolean;
  readonly canResolveComment: boolean;
  readonly comments: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly contentSideInsets: { readonly left: number; readonly right: number };
  readonly bottomClearance: number;
  readonly onClose: () => void;
  readonly onSelectElement: (elementId: string) => void;
  readonly onCanvasMutated: (artifact: ProjectArtifactMeta) => void;
  readonly onCommentsChanged: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
}

export function ProjectHubCanvasInspectorSheet(props: ProjectHubCanvasInspectorSheetProps) {
  if (!props.visible || props.element === null) {
    return null;
  }
  return (
    <ProjectHubCanvasInspectorSheetInner
      key={props.element.id}
      {...props}
      element={props.element}
    />
  );
}

function ProjectHubCanvasInspectorSheetInner(
  props: ProjectHubCanvasInspectorSheetProps & { readonly element: B3CanvasElement },
) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { element } = props;

  const [stickyText, setStickyText] = useState("");
  const [stickyColor, setStickyColor] = useState<B3CanvasStickyColor>("yellow");
  const [droppingSticky, setDroppingSticky] = useState(false);
  const [submittingElement, setSubmittingElement] = useState(false);
  const [resolvingDecision, setResolvingDecision] = useState<B3CanvasProposalDecision | null>(null);
  const [newCommentText, setNewCommentText] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const [submittingReplyAnchorId, setSubmittingReplyAnchorId] = useState<string | null>(null);
  const [resolvingAnchorId, setResolvingAnchorId] = useState<string | null>(null);
  const [copiedCodeRef, setCopiedCodeRef] = useState(false);

  const patchCanvas = useAtomCommand(serverEnvironment.projectHubCanvasPatch, {
    reportFailure: false,
  });
  const submitProposals = useAtomCommand(serverEnvironment.projectHubCanvasSubmitProposals, {
    reportFailure: false,
  });
  const resolveProposal = useAtomCommand(serverEnvironment.projectHubCanvasResolveProposal, {
    reportFailure: false,
  });
  const createComment = useAtomCommand(serverEnvironment.projectHubArtifactCreateComment, {
    reportFailure: false,
  });
  const replyComment = useAtomCommand(serverEnvironment.projectHubArtifactReplyComment, {
    reportFailure: false,
  });
  const resolveComment = useAtomCommand(serverEnvironment.projectHubArtifactResolveComment, {
    reportFailure: false,
  });

  const isRemovedGhost = props.isRemovedGhost === true;
  const isHistoricalVersion = props.isHistoricalVersion === true;
  const isWriteDisabled = props.writeDisabled === true;
  const isReadOnlySnapshot = isRemovedGhost || isHistoricalVersion;
  const title = describeCanvasElementTitle(props.document, element);
  const elementComments = matchCommentsForCanvasElement(element, props.comments);
  const attachedStickies = isRemovedGhost ? [] : getAttachedStickies(props.document, element.id);
  const nodeFields = element.type === "node" ? sortedNodeFields(element) : [];
  const codeRef = element.type === "node" ? (element.codeRef ?? null) : null;
  const proposal =
    element.type === "node" || element.type === "edge" ? (element.proposal ?? null) : null;
  const isExternalElement =
    (element.type === "sticky" && element.authorKind === "external") ||
    (proposal !== null && proposal.authorKind === "external");

  const canDropStickyHere =
    !isReadOnlySnapshot && props.supportsCanvas && props.canPatch && element.type !== "sticky";
  const canSendThisSticky =
    !isReadOnlySnapshot &&
    props.supportsCanvas &&
    props.canSubmitProposals &&
    element.type === "sticky" &&
    element.status === "draft";
  const canSendThisProposal =
    !isReadOnlySnapshot &&
    props.supportsCanvas &&
    props.canSubmitProposals &&
    proposal !== null &&
    proposal.state === "draft";
  const canResolveThisProposal =
    !isReadOnlySnapshot &&
    props.supportsCanvas &&
    props.canResolveProposal &&
    proposal !== null &&
    proposal.state === "submitted";

  const handleCopyCodeRef = async () => {
    if (codeRef === null) return;
    const copied = await tryCopyTextWithHaptic(formatCanvasCodeRef(codeRef));
    if (copied) {
      setCopiedCodeRef(true);
    }
  };

  const handleDropSticky = async () => {
    const trimmed = stickyText.trim();
    if (!trimmed || droppingSticky || isWriteDisabled || !canDropStickyHere) return;
    setDroppingSticky(true);
    const targetFrameId = targetFrameIdForStickyAttachment(element);
    const result = await patchCanvas({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        artifactId: props.artifactId,
        expectedVersion: props.artifactVersion,
        changeNote: `Dropped sticky note on ${title}`,
        ops: [
          {
            op: "add_sticky",
            text: trimmed,
            color: stickyColor,
            attachedToId: element.id,
            ...(targetFrameId !== null ? { frameId: targetFrameId } : {}),
            status: "draft",
            // oxlint-disable-next-line t3code/no-untranslated-copy -- Server-stored author label matching ws.ts canvas submission provenance.
            authorLabel: "You",
            authorKind: "user",
          },
        ],
      },
    });
    setDroppingSticky(false);
    if (result._tag === "Success") {
      setStickyText("");
      props.onCanvasMutated(result.value.artifact);
    } else {
      Dialog.alert(
        gt`Failed to drop sticky note`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSubmitSingleItem = async () => {
    if (submittingElement || isWriteDisabled) return;
    const stickyIds = canSendThisSticky && element.type === "sticky" ? [element.id] : [];
    const proposalIds = canSendThisProposal && proposal !== null ? [proposal.proposalId] : [];
    if (stickyIds.length === 0 && proposalIds.length === 0) return;
    setSubmittingElement(true);
    const result = await submitProposals({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        artifactId: props.artifactId,
        ...(stickyIds.length > 0 ? { stickyIds } : {}),
        ...(proposalIds.length > 0 ? { proposalIds } : {}),
        expectedVersion: props.artifactVersion,
      },
    });
    setSubmittingElement(false);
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

  const handleResolveProposal = async (decision: B3CanvasProposalDecision) => {
    if (
      proposal === null ||
      resolvingDecision !== null ||
      isWriteDisabled ||
      !canResolveThisProposal
    )
      return;
    setResolvingDecision(decision);
    const result = await resolveProposal({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        artifactId: props.artifactId,
        proposalId: proposal.proposalId,
        decision,
        expectedVersion: props.artifactVersion,
      },
    });
    setResolvingDecision(null);
    if (result._tag === "Success") {
      props.onCanvasMutated(result.value.artifact);
      props.onCommentsChanged();
      props.onClose();
    } else {
      Dialog.alert(
        decision === "accept" ? gt`Failed to accept proposal` : gt`Failed to reject proposal`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleCreateElementComment = async () => {
    const trimmed = newCommentText.trim();
    if (!trimmed || postingComment || !props.canCreateComment) return;
    setPostingComment(true);
    const result = await createComment({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        artifactId: props.artifactId,
        artifactVersion: props.artifactVersion,
        anchorKind: "element",
        elementSelector: canvasElementAnchorSelector(element.id),
        quote: title,
        startOffset: 0,
        endOffset: 0,
        body: trimmed,
      },
    });
    setPostingComment(false);
    if (result._tag === "Success") {
      setNewCommentText("");
      props.onCommentsChanged();
    } else {
      Dialog.alert(
        gt`Failed to add comment`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleReplyComment = async (anchorId: string) => {
    const body = (replyDrafts[anchorId] ?? "").trim();
    if (!body || submittingReplyAnchorId === anchorId) return;
    const targetThread = props.comments.find((thread) => thread.anchor.id === anchorId);
    const activeShare = props.activeShare ?? null;
    const publishToShare =
      targetThread?.sharedThread?.shareActive === true &&
      activeShare !== null &&
      targetThread.sharedThread.shareId === activeShare.shareId;
    setSubmittingReplyAnchorId(anchorId);
    const result = await replyComment({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        anchorId,
        body,
        ...(publishToShare ? { publishToShare: true } : {}),
      },
    });
    setSubmittingReplyAnchorId(null);
    if (result._tag === "Success") {
      setReplyDrafts((prev) => ({ ...prev, [anchorId]: "" }));
      props.onCommentsChanged();
    } else {
      Dialog.alert(
        gt`Failed to reply to comment`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleToggleResolveComment = async (anchorId: string, resolved: boolean) => {
    if (resolvingAnchorId === anchorId) return;
    setResolvingAnchorId(anchorId);
    const result = await resolveComment({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        anchorId,
        resolved,
      },
    });
    setResolvingAnchorId(null);
    if (result._tag === "Success") {
      props.onCommentsChanged();
    } else {
      Dialog.alert(
        gt`Failed to update comment status`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1 justify-end bg-black/60"
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss inspector`}
          onPress={props.onClose}
          className="flex-1"
        />
        <View
          testID="canvas-inspector-sheet"
          className="max-h-[82%] rounded-t-3xl border-t border-border bg-card"
          style={{
            paddingLeft: props.contentSideInsets.left,
            paddingRight: props.contentSideInsets.right,
            paddingBottom: props.bottomClearance,
          }}
        >
          <View className="items-center py-2">
            <View className="h-1 w-10 rounded-full bg-border-strong" />
          </View>

          <View className="flex-row items-start justify-between gap-2 border-b border-border-subtle px-4 pb-3">
            <View className="min-w-0 flex-1 gap-1.5">
              <View className="flex-row flex-wrap items-center gap-1.5">
                <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                  {canvasElementTypeLabel(element.type, resolveMessage)}
                </Text>
                {isRemovedGhost ? (
                  <StatusPill
                    size="compact"
                    label={gt`Removed`}
                    pillClassName="bg-danger"
                    textClassName="text-danger-foreground"
                  />
                ) : null}
                {element.type === "node" && element.status !== undefined ? (
                  <StatusPill
                    size="compact"
                    {...canvasNodeStatusTone(element.status, resolveMessage)}
                  />
                ) : null}
                {element.type === "sticky" ? (
                  <StatusPill
                    size="compact"
                    {...canvasStickyStatusTone(element.status, resolveMessage)}
                  />
                ) : null}
                {proposal !== null ? (
                  <StatusPill
                    size="compact"
                    {...canvasProposalStateTone(proposal.state, resolveMessage)}
                  />
                ) : null}
                {isExternalElement ? (
                  <StatusPill
                    size="compact"
                    label={gt`External`}
                    pillClassName="bg-warning"
                    textClassName="text-warning-foreground"
                  />
                ) : null}
              </View>
              <Text textRole="headline" className="font-t3-semibold text-foreground">
                {title}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close inspector`}
              hitSlop={8}
              onPress={props.onClose}
              className="size-8 items-center justify-center rounded-full bg-subtle active:opacity-70"
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground" />
            </Pressable>
          </View>

          <ScrollView
            className="shrink"
            contentContainerClassName="px-4 py-3"
            keyboardShouldPersistTaps="handled"
          >
            {element.type === "node" && element.body && element.body.trim().length > 0 ? (
              <View className="border-b border-border-subtle pb-3">
                <Text textRole="footnote" className="text-foreground-secondary">
                  {element.body}
                </Text>
              </View>
            ) : null}

            {element.type === "sticky" ? (
              <View className="gap-2 border-b border-border-subtle py-3">
                <Text textRole="footnote" className="text-foreground">
                  {element.text}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Author: ${{ author: element.authorLabel }}`}
                </Text>
                {canSendThisSticky ? (
                  <View className="pt-1">
                    <Button
                      label={
                        submittingElement
                          ? gt`Sending…`
                          : element.authorKind === "external"
                            ? gt`Promote & Send to Coordinator`
                            : gt`Send to Coordinator`
                      }
                      icon="arrow.up.circle"
                      tone="primary"
                      size="compact"
                      disabled={submittingElement || isWriteDisabled}
                      onPress={() => void handleSubmitSingleItem()}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {element.type === "edge" ? (
              <View className="gap-1 border-b border-border-subtle py-3">
                <Text textRole="caption" className="text-foreground-muted">
                  <T>Connection</T>
                </Text>
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  {describeCanvasElementTitle(props.document, element)}
                </Text>
              </View>
            ) : null}

            {nodeFields.length > 0 ? (
              <View className="border-b border-border-subtle py-3">
                <Text textRole="caption" className="pb-1.5 font-t3-semibold text-foreground-muted">
                  <T>Fields</T>
                </Text>
                {nodeFields.map(([key, value], index) => (
                  <View
                    key={key}
                    className={
                      index > 0
                        ? "flex-row items-center justify-between gap-3 border-t border-border-subtle py-2"
                        : "flex-row items-center justify-between gap-3 py-1.5"
                    }
                  >
                    <Text textRole="caption" className="font-mono text-foreground-muted">
                      {key}
                    </Text>
                    <Text
                      textRole="footnote"
                      selectable
                      className="font-t3-medium tabular-nums text-foreground"
                    >
                      {value}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {codeRef !== null ? (
              <View className="border-b border-border-subtle py-3">
                <Text textRole="caption" className="pb-1.5 font-t3-semibold text-foreground-muted">
                  <T>Code reference</T>
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Copy code reference`}
                  onPress={() => void handleCopyCodeRef()}
                  className="flex-row items-center justify-between gap-2 py-1 active:opacity-70"
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-2">
                    <SymbolView
                      name="chevron.left.forwardslash.chevron.right"
                      size={14}
                      tintColorClassName="accent-primary-text"
                    />
                    <Text
                      textRole="caption"
                      numberOfLines={2}
                      selectable
                      className="min-w-0 flex-1 font-mono text-foreground"
                    >
                      {formatCanvasCodeRef(codeRef)}
                    </Text>
                  </View>
                  <Text textRole="micro" className="font-t3-semibold text-primary-text">
                    {copiedCodeRef ? gt`Copied` : gt`Copy`}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {proposal !== null ? (
              <View className="gap-2 border-b border-border-subtle py-3">
                <View className="flex-row items-center justify-between gap-2">
                  <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                    {gt`Proposal · ${{
                      action: canvasProposalActionLabel(proposal.action, resolveMessage),
                    }}`}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {proposal.authorLabel}
                  </Text>
                </View>
                {proposal.rationale && proposal.rationale.trim().length > 0 ? (
                  <Text textRole="footnote" className="text-foreground">
                    {proposal.rationale}
                  </Text>
                ) : null}
                {canSendThisProposal ? (
                  <View className="flex-row flex-wrap items-center gap-2 pt-1">
                    <Button
                      label={
                        submittingElement
                          ? gt`Sending…`
                          : proposal.authorKind === "external"
                            ? gt`Promote & Send to Coordinator`
                            : gt`Send to Coordinator`
                      }
                      icon="arrow.up.circle"
                      tone="primary"
                      size="compact"
                      disabled={submittingElement || isWriteDisabled}
                      onPress={() => void handleSubmitSingleItem()}
                    />
                  </View>
                ) : null}
                {canResolveThisProposal ? (
                  <View className="flex-row flex-wrap items-center gap-2 pt-1">
                    <Button
                      label={resolvingDecision === "accept" ? gt`Accepting…` : gt`Accept`}
                      icon="checkmark.circle"
                      tone="primary"
                      size="compact"
                      disabled={resolvingDecision !== null || isWriteDisabled}
                      onPress={() => void handleResolveProposal("accept")}
                    />
                    <Button
                      label={resolvingDecision === "reject" ? gt`Rejecting…` : gt`Reject`}
                      icon="xmark.circle"
                      tone="danger"
                      size="compact"
                      disabled={resolvingDecision !== null || isWriteDisabled}
                      onPress={() => void handleResolveProposal("reject")}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {attachedStickies.length > 0 ? (
              <View className="border-b border-border-subtle py-3">
                <Text textRole="caption" className="pb-1.5 font-t3-semibold text-foreground-muted">
                  {gt`Attached stickies (${{ count: attachedStickies.length }})`}
                </Text>
                {attachedStickies.map((sticky, index) => (
                  <Pressable
                    key={sticky.id}
                    accessibilityRole="button"
                    accessibilityLabel={gt`Inspect sticky note`}
                    onPress={() => props.onSelectElement(sticky.id)}
                    className={
                      index > 0
                        ? "flex-row items-center justify-between gap-2 border-t border-border-subtle py-2 active:opacity-70"
                        : "flex-row items-center justify-between gap-2 py-1.5 active:opacity-70"
                    }
                  >
                    <Text
                      textRole="footnote"
                      numberOfLines={2}
                      className="min-w-0 flex-1 text-foreground"
                    >
                      {sticky.text}
                    </Text>
                    <StatusPill
                      size="compact"
                      {...canvasStickyStatusTone(sticky.status, resolveMessage)}
                    />
                  </Pressable>
                ))}
              </View>
            ) : null}

            {canDropStickyHere ? (
              <View className="gap-2 border-b border-border-subtle py-3">
                <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                  <T>Drop Sticky Note</T>
                </Text>
                <View className="flex-row flex-wrap items-center gap-1.5">
                  {STICKY_COLOR_OPTIONS.map((option) => (
                    <Chip
                      key={option.value}
                      label={resolveMessage(option.label)}
                      size="small"
                      selected={stickyColor === option.value}
                      onPress={() => setStickyColor(option.value)}
                    />
                  ))}
                </View>
                <AppTextInput
                  multiline
                  editable={!droppingSticky}
                  accessibilityLabel={gt`Sticky note text`}
                  placeholder={gt`Write a sticky note for this element…`}
                  value={stickyText}
                  onChangeText={setStickyText}
                  className="min-h-12 py-2"
                />
                <View className="flex-row justify-end">
                  <Button
                    label={droppingSticky ? gt`Saving…` : gt`Drop Sticky Note`}
                    icon="plus"
                    tone="primary"
                    size="compact"
                    disabled={droppingSticky || isWriteDisabled || stickyText.trim().length === 0}
                    onPress={() => void handleDropSticky()}
                  />
                </View>
              </View>
            ) : null}

            <View className="gap-2.5 py-3">
              <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                {gt`Comments (${{ count: elementComments.length }})`}
              </Text>
              {elementComments.length === 0 ? (
                <Text textRole="caption" className="text-foreground-muted">
                  <T>No comments on this element yet.</T>
                </Text>
              ) : (
                elementComments.map((thread) => {
                  const anchorId = thread.anchor.id;
                  const isResolved = thread.anchor.resolvedAt !== null;
                  const replyDraft = replyDrafts[anchorId] ?? "";
                  const isReplying = submittingReplyAnchorId === anchorId;
                  const isResolving = resolvingAnchorId === anchorId;
                  const isSharedHubThread =
                    thread.sharedThread !== undefined || thread.rootPost.authorKind === "external";
                  const activeShare = props.activeShare ?? null;
                  const isSelectedShareActive =
                    activeShare !== null &&
                    (thread.sharedThread?.shareId === undefined ||
                      thread.sharedThread.shareId === activeShare.shareId);
                  const canPublishExternalReply =
                    !isSharedHubThread ||
                    (thread.sharedThread?.shareActive === true && isSelectedShareActive);
                  const canReplyThisThread = props.canReplyComment && canPublishExternalReply;
                  const rootHiddenAt =
                    thread.sharedThread?.commentsByPostId[thread.rootPost.id]?.hiddenAt ?? null;
                  return (
                    <View key={anchorId} className="gap-2 border-t border-border-subtle pt-2.5">
                      <View className="flex-row items-center justify-between gap-2">
                        <View className="flex-row flex-wrap items-center gap-1.5">
                          <Text textRole="caption" className="font-t3-semibold text-foreground">
                            {thread.rootPost.authorLabel}
                          </Text>
                          {rootHiddenAt !== null ? (
                            <StatusPill
                              size="compact"
                              label={gt`Hidden`}
                              pillClassName="bg-subtle"
                              textClassName="text-foreground-secondary"
                            />
                          ) : null}
                          {isResolved ? (
                            <StatusPill
                              size="compact"
                              label={gt`Resolved`}
                              pillClassName="bg-adaptive-emerald-500-a12-a16"
                              textClassName="text-adaptive-emerald-700-300"
                            />
                          ) : null}
                        </View>
                        <Text textRole="micro" className="text-foreground-muted">
                          {formatHubTimestamp(thread.rootPost.createdAt, resolveMessage)}
                        </Text>
                      </View>
                      <ProjectHubMarkdown
                        environmentId={props.environmentId}
                        markdown={thread.rootPost.body}
                        onOpenThreadLink={(threadId) => {
                          props.onClose();
                          props.onOpenThread(threadId);
                        }}
                      />
                      {thread.replies.map((reply) => {
                        const replyHiddenAt =
                          thread.sharedThread?.commentsByPostId[reply.id]?.hiddenAt ?? null;
                        return (
                          <View
                            key={reply.id}
                            className="gap-1 border-l-2 border-border-subtle pl-2.5"
                          >
                            <View className="flex-row items-center justify-between gap-2">
                              <View className="flex-row flex-wrap items-center gap-1.5">
                                <Text
                                  textRole="caption"
                                  className="font-t3-semibold text-foreground"
                                >
                                  {reply.authorLabel}
                                </Text>
                                {replyHiddenAt !== null ? (
                                  <StatusPill
                                    size="compact"
                                    label={gt`Hidden`}
                                    pillClassName="bg-subtle"
                                    textClassName="text-foreground-secondary"
                                  />
                                ) : null}
                              </View>
                              <Text textRole="micro" className="text-foreground-muted">
                                {formatHubTimestamp(reply.createdAt, resolveMessage)}
                              </Text>
                            </View>
                            <ProjectHubMarkdown
                              environmentId={props.environmentId}
                              markdown={reply.body}
                              onOpenThreadLink={(threadId) => {
                                props.onClose();
                                props.onOpenThread(threadId);
                              }}
                            />
                          </View>
                        );
                      })}
                      {isSharedHubThread && !canPublishExternalReply ? (
                        <Text textRole="caption" className="text-foreground-muted">
                          <T>Shared link was revoked; external replies are disabled.</T>
                        </Text>
                      ) : null}
                      {canReplyThisThread ? (
                        <View className="gap-2 pt-1">
                          {isSharedHubThread ? (
                            <Text textRole="micro" className="text-foreground-muted">
                              <T>Your reply will be visible on the shared link.</T>
                            </Text>
                          ) : null}
                          <AppTextInput
                            multiline
                            editable={!isReplying}
                            accessibilityLabel={
                              isSharedHubThread
                                ? gt`Reply to shared thread`
                                : gt`Reply to element comment`
                            }
                            placeholder={
                              isSharedHubThread ? gt`Reply to shared thread…` : gt`Reply in thread…`
                            }
                            value={replyDraft}
                            onChangeText={(value) =>
                              setReplyDrafts((prev) => ({ ...prev, [anchorId]: value }))
                            }
                            className="min-h-10 py-2"
                          />
                          <View className="flex-row items-center justify-between gap-2">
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
                            <View className="flex-row items-center gap-1.5">
                              {props.canResolveComment ? (
                                <Chip
                                  label={isResolved ? gt`Reopen` : gt`Resolve`}
                                  size="small"
                                  disabled={isResolving}
                                  onPress={() =>
                                    void handleToggleResolveComment(anchorId, !isResolved)
                                  }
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
                                disabled={isReplying || replyDraft.trim().length === 0}
                                onPress={() => void handleReplyComment(anchorId)}
                              />
                            </View>
                          </View>
                        </View>
                      ) : props.canResolveComment ? (
                        <View className="flex-row justify-end pt-1">
                          <Chip
                            label={isResolved ? gt`Reopen` : gt`Resolve`}
                            size="small"
                            disabled={isResolving}
                            onPress={() => void handleToggleResolveComment(anchorId, !isResolved)}
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })
              )}

              {!isRemovedGhost && props.canCreateComment ? (
                <View className="gap-2 border-t border-border-subtle pt-2.5">
                  <AppTextInput
                    multiline
                    editable={!postingComment}
                    accessibilityLabel={gt`Add comment on element`}
                    placeholder={gt`Add a comment on this element…`}
                    value={newCommentText}
                    onChangeText={setNewCommentText}
                    className="min-h-10 py-2"
                  />
                  <View className="flex-row justify-end">
                    <Button
                      label={postingComment ? gt`Posting…` : gt`Add comment`}
                      tone="secondary"
                      size="compact"
                      disabled={postingComment || newCommentText.trim().length === 0}
                      onPress={() => void handleCreateElementComment()}
                    />
                  </View>
                </View>
              ) : null}
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
