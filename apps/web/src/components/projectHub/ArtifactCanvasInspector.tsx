import type { ResolvedArtifactCommentAnchor } from "@t3tools/contracts/artifactCommentAnchors";
import type { ShareCommentModerationAction } from "@t3tools/contracts/artifactShares";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import type {
  B3CanvasCodeRef,
  B3CanvasDocumentV1,
  B3CanvasEdgeElement,
  B3CanvasEdgeLineStyle,
  B3CanvasElement,
  B3CanvasElementType,
  B3CanvasFieldValue,
  B3CanvasFrameElement,
  B3CanvasNodeElement,
  B3CanvasNodeShape,
  B3CanvasNodeStatus,
  B3CanvasProposalAction,
  B3CanvasProposalDecision,
  B3CanvasProposalMeta,
  B3CanvasProposalState,
  B3CanvasProposedPatch,
  B3CanvasStickyColor,
  B3CanvasStickyStatus,
} from "@t3tools/contracts/projectHubCanvas";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  Code2Icon,
  GitBranchIcon,
  GlobeIcon,
  MessageSquarePlusIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import type { ArtifactDraftSelector } from "./artifactElementComments";
import { ArtifactCommentRail } from "./ArtifactCommentRail";
import { parseCanvasAnchorSelector } from "./canvasExcalidrawAdapter";

const NODE_STATUS_OPTIONS: ReadonlyArray<{
  readonly value: B3CanvasNodeStatus | "__none__";
  readonly label: string | Msg;
}> = [
  { value: "__none__", label: msg({ context: "canvas node status" })`No status` },
  { value: "planned", label: msg({ context: "canvas node status" })`Planned` },
  { value: "running", label: msg({ context: "canvas node status" })`Running` },
  { value: "passed", label: msg({ context: "canvas node status" })`Passed` },
  { value: "failed", label: msg({ context: "canvas node status" })`Failed` },
  { value: "blocked", label: msg({ context: "canvas node status" })`Blocked` },
  { value: "paused", label: msg({ context: "canvas node status" })`Paused` },
];

const NODE_SHAPE_OPTIONS: ReadonlyArray<{
  readonly value: B3CanvasNodeShape;
  readonly label: string | Msg;
}> = [
  { value: "card", label: msg({ context: "canvas node shape" })`Card` },
  { value: "rounded", label: msg({ context: "canvas node shape" })`Rounded` },
  { value: "rect", label: msg({ context: "canvas node shape" })`Rectangle` },
  { value: "diamond", label: msg({ context: "canvas node shape" })`Diamond` },
  { value: "ellipse", label: msg({ context: "canvas node shape" })`Ellipse` },
];

const STICKY_COLOR_OPTIONS: ReadonlyArray<{
  readonly value: B3CanvasStickyColor;
  readonly label: string | Msg;
}> = [
  { value: "yellow", label: msg({ context: "sticky note color" })`Yellow` },
  { value: "amber", label: msg({ context: "sticky note color" })`Amber` },
  { value: "blue", label: msg({ context: "sticky note color" })`Blue` },
  { value: "green", label: msg({ context: "sticky note color" })`Green` },
  { value: "pink", label: msg({ context: "sticky note color" })`Pink` },
  { value: "violet", label: msg({ context: "sticky note color" })`Violet` },
];

const EDGE_LINE_STYLE_OPTIONS: ReadonlyArray<{
  readonly value: B3CanvasEdgeLineStyle;
  readonly label: string | Msg;
}> = [
  { value: "solid", label: msg({ context: "canvas edge line style" })`Solid` },
  { value: "dashed", label: msg({ context: "canvas edge line style" })`Dashed` },
  { value: "dotted", label: msg({ context: "canvas edge line style" })`Dotted` },
];

const ELEMENT_TYPE_LABELS: Readonly<Record<B3CanvasElementType, string | Msg>> = {
  frame: msg({ context: "canvas element type" })`Frame`,
  node: msg({ context: "canvas element type" })`Card`,
  sticky: msg({ context: "canvas element type" })`Sticky note`,
  edge: msg({ context: "canvas element type" })`Connection`,
  annotation: msg({ context: "canvas element type" })`Annotation`,
};

const PROPOSAL_ACTION_LABELS: Readonly<Record<B3CanvasProposalAction, string | Msg>> = {
  add: msg({ context: "canvas proposal action" })`Add`,
  modify: msg({ context: "canvas proposal action" })`Edit`,
  delete: msg({ context: "canvas proposal action" })`Delete`,
  rewire: msg({ context: "canvas proposal action" })`Rewire`,
};

const PROPOSAL_STATE_LABELS: Readonly<Record<B3CanvasProposalState, string | Msg>> = {
  draft: msg({ context: "canvas proposal state" })`Draft`,
  submitted: msg({ context: "canvas proposal state" })`Sent to Coordinator`,
  accepted: msg({ context: "canvas proposal state" })`Accepted`,
  rejected: msg({ context: "canvas proposal state" })`Rejected`,
};

const STICKY_STATUS_LABELS: Readonly<Record<B3CanvasStickyStatus, string | Msg>> = {
  draft: msg({ context: "canvas sticky status" })`Draft`,
  sent_to_agent: msg({ context: "canvas sticky status" })`Sent to Coordinator`,
  resolved: msg({ context: "canvas sticky status" })`Resolved`,
};

function mergeDraftModifyProposal(
  element: B3CanvasNodeElement | B3CanvasEdgeElement,
  patchDelta: Partial<B3CanvasProposedPatch>,
): B3CanvasProposalMeta {
  const existingDraft = element.proposal?.state === "draft" ? element.proposal : undefined;
  const mergedFields =
    patchDelta.fields !== undefined
      ? {
          ...existingDraft?.proposedPatch?.fields,
          ...patchDelta.fields,
        }
      : existingDraft?.proposedPatch?.fields;
  const nextPatch: B3CanvasProposedPatch = {
    ...existingDraft?.proposedPatch,
    ...patchDelta,
    ...(mergedFields !== undefined ? { fields: mergedFields } : {}),
  };
  return {
    proposalId: existingDraft?.proposalId ?? defaultProposalId(),
    state: "draft",
    action: "modify",
    targetElementId: element.id,
    rationale: existingDraft?.rationale ?? "",
    proposedPatch: nextPatch,
    linkedAnchorId: existingDraft?.linkedAnchorId ?? null,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical authorLabel stored in b3.canvas.v1 proposal JSON.
    authorLabel: existingDraft?.authorLabel ?? "You",
    authorKind: existingDraft?.authorKind === "external" ? "external" : "user",
    createdAt: existingDraft?.createdAt ?? new Date().toISOString(),
  };
}

function getEffectiveNodeFields(
  node: B3CanvasNodeElement,
  patch: B3CanvasProposedPatch | undefined,
): Record<string, B3CanvasFieldValue> {
  const result: Record<string, B3CanvasFieldValue> = { ...node.fields };
  if (patch?.fields) {
    for (const [k, v] of Object.entries(patch.fields)) {
      if (v === null) {
        delete result[k];
      } else {
        result[k] = v;
      }
    }
  }
  return result;
}

function parseFieldValue(raw: string): B3CanvasFieldValue {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed !== "" && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return raw;
}

function defaultProposalId(): string {
  return `prop-${randomUUID()}`;
}

function describeElementQuote(el: B3CanvasElement): string {
  switch (el.type) {
    case "frame":
    case "node":
      return el.title.trim() || el.id;
    case "sticky":
      return el.text.trim().slice(0, 120) || el.id;
    case "edge":
      return el.label?.trim() || `${el.fromId} → ${el.toId}`;
    case "annotation":
      return el.text?.trim() || el.id;
  }
}

export interface ArtifactCanvasInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | undefined;
  readonly viewingVersion: number;
  readonly document: B3CanvasDocumentV1;
  readonly selectedElementId: string | null;
  readonly editorMode: "edit" | "propose";
  readonly readOnly: boolean;
  readonly activeTab: "properties" | "comments";
  readonly onActiveTabChange: (tab: "properties" | "comments") => void;
  readonly onUpdateElement: (
    elementId: string,
    updater: (el: B3CanvasElement) => B3CanvasElement,
  ) => void;
  readonly onDeleteElement: (elementId: string) => void;
  readonly canResolveProposal: boolean;
  readonly resolvingProposalId: string | null;
  readonly onResolveProposal: (
    proposalId: string,
    decision: B3CanvasProposalDecision,
    replyBody?: string,
  ) => Promise<void>;
  readonly commentThreads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly resolvedAnchors: ReadonlyMap<string, ResolvedArtifactCommentAnchor>;
  readonly loadingComments: boolean;
  readonly showResolvedComments: boolean;
  readonly onToggleShowResolvedComments: () => void;
  readonly activeCommentId: string | null;
  readonly onFocusCommentThread: (anchorId: string) => void;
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
}

function NodeFieldsEditor({
  fields,
  readOnly,
  onSetField,
  onRemoveField,
}: {
  readonly fields: Readonly<Record<string, B3CanvasFieldValue>>;
  readonly readOnly: boolean;
  readonly onSetField: (key: string, value: B3CanvasFieldValue) => void;
  readonly onRemoveField: (key: string) => void;
}) {
  const gt = useGT();
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");

  const entries = Object.entries(fields).toSorted(([a], [b]) => a.localeCompare(b));

  const handleAddField = () => {
    const trimmedKey = newKey.trim();
    if (
      !trimmedKey ||
      trimmedKey === "__proto__" ||
      trimmedKey === "constructor" ||
      trimmedKey === "prototype"
    ) {
      return;
    }
    onSetField(trimmedKey, parseFieldValue(newVal));
    setNewKey("");
    setNewVal("");
  };

  const handleUpdateField = (key: string, rawVal: string) => {
    onSetField(key, parseFieldValue(rawVal));
  };

  const handleRemoveField = (key: string) => {
    onRemoveField(key);
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <span className="text-xs font-medium text-foreground">
        <T>Structured fields</T>
      </span>
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No fields yet. Add experiment metrics, hyperparameters, or tags.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {entries.map(([key, val]) => (
            <div key={key} className="flex items-center gap-1.5">
              <span className="w-24 shrink-0 truncate font-mono text-xs text-muted-foreground">
                {key}
              </span>
              <div className="min-w-0 flex-1">
                <Input
                  size="sm"
                  disabled={readOnly}
                  value={String(val)}
                  aria-label={gt`Field ${{ key }} value`}
                  onChange={(event) => handleUpdateField(key, event.target.value)}
                />
              </div>
              {!readOnly ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Remove field ${{ key }}`}
                  onClick={() => handleRemoveField(key)}
                >
                  <XIcon />
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {!readOnly ? (
        <div className="flex items-center gap-1.5">
          <div className="w-24 shrink-0">
            <Input
              size="sm"
              font="mono"
              value={newKey}
              placeholder={gt`key`}
              aria-label={gt`New field key`}
              onChange={(event) => setNewKey(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleAddField();
                }
              }}
            />
          </div>
          <div className="min-w-0 flex-1">
            <Input
              size="sm"
              value={newVal}
              placeholder={gt`value`}
              aria-label={gt`New field value`}
              onChange={(event) => setNewVal(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleAddField();
                }
              }}
            />
          </div>
          <Button
            size="icon-xs"
            variant="outline"
            disabled={!newKey.trim()}
            aria-label={gt`Add field`}
            onClick={handleAddField}
          >
            <PlusIcon />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function NodeCodeRefEditor({
  codeRef,
  readOnly,
  onChangeCodeRef,
}: {
  readonly codeRef: B3CanvasCodeRef | undefined;
  readonly readOnly: boolean;
  readonly onChangeCodeRef: (next: B3CanvasCodeRef | undefined) => void;
}) {
  const gt = useGT();
  const pathVal = codeRef?.path ?? "";
  const symbolVal = codeRef?.symbol ?? "";
  const lineVal = codeRef?.line !== undefined ? String(codeRef.line) : "";

  const update = (patch: {
    readonly path?: string;
    readonly symbol?: string;
    readonly line?: string;
  }) => {
    const nextPath = (patch.path ?? pathVal).trim();
    const nextSymbol = (patch.symbol ?? symbolVal).trim();
    const nextLineRaw = (patch.line ?? lineVal).trim();
    const parsedLine = nextLineRaw ? Number.parseInt(nextLineRaw, 10) : Number.NaN;
    if (!nextPath) {
      onChangeCodeRef(undefined);
      return;
    }
    onChangeCodeRef({
      path: nextPath,
      ...(nextSymbol ? { symbol: nextSymbol } : {}),
      ...(Number.isInteger(parsedLine) && parsedLine > 0 ? { line: parsedLine } : {}),
    });
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex items-center gap-1.5">
        <Code2Icon className="size-3.5 text-muted-foreground" />
        <span className="text-xs font-medium text-foreground">
          <T>Code reference</T>
        </span>
      </div>
      <Input
        size="sm"
        font="mono"
        dir="ltr"
        disabled={readOnly}
        value={pathVal}
        placeholder="src/pipeline/router.ts"
        aria-label={gt`Code reference file path`}
        onChange={(event) => update({ path: event.target.value })}
      />
      <div className="grid grid-cols-3 gap-1.5">
        <div className="col-span-2">
          <Input
            size="sm"
            font="mono"
            dir="ltr"
            disabled={readOnly || !pathVal}
            value={symbolVal}
            placeholder={gt`symbol (optional)`}
            aria-label={gt`Code reference symbol`}
            onChange={(event) => update({ symbol: event.target.value })}
          />
        </div>
        <Input
          size="sm"
          font="mono"
          dir="ltr"
          disabled={readOnly || !pathVal}
          value={lineVal}
          placeholder={gt`line`}
          aria-label={gt`Code reference line number`}
          onChange={(event) => update({ line: event.target.value })}
        />
      </div>
    </div>
  );
}

function ProposalPanel({
  proposal,
  readOnly,
  canResolveProposal,
  resolvingProposalId,
  onUpdateProposal,
  onDiscardDraftProposal,
  onResolveProposal,
}: {
  readonly proposal: B3CanvasProposalMeta;
  readonly readOnly: boolean;
  readonly canResolveProposal: boolean;
  readonly resolvingProposalId: string | null;
  readonly onUpdateProposal: (next: B3CanvasProposalMeta) => void;
  readonly onDiscardDraftProposal: () => void;
  readonly onResolveProposal: (
    proposalId: string,
    decision: B3CanvasProposalDecision,
    replyBody?: string,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [replyBody, setReplyBody] = useState("");
  const isResolving = resolvingProposalId === proposal.proposalId;
  const isExternal = proposal.authorKind === "external";
  // Decision 3A: external proposals require explicit owner submission before resolution.
  const canResolveNow =
    canResolveProposal &&
    (proposal.state === "submitted" || (proposal.state === "draft" && !isExternal));

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <GitBranchIcon className="size-3.5 text-muted-foreground" />
          <span className="text-xs font-medium text-foreground">
            <T>Proposal</T>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={proposal.action === "delete" ? "destructive" : "info"} size="sm">
            {resolveMessage(PROPOSAL_ACTION_LABELS[proposal.action])}
          </Badge>
          <Badge variant="outline" size="sm">
            {resolveMessage(PROPOSAL_STATE_LABELS[proposal.state])}
          </Badge>
          {isExternal ? (
            <Badge variant="warning" size="sm">
              <GlobeIcon className="size-3" />
              <T>External</T>
            </Badge>
          ) : null}
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        <T>
          By <Var>{proposal.authorLabel}</Var>
        </T>
      </p>

      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">
          <T>Rationale</T>
        </span>
        <Textarea
          rows={2}
          size="sm"
          disabled={readOnly || proposal.state !== "draft"}
          value={proposal.rationale ?? ""}
          placeholder={gt`Explain why this change is proposed...`}
          aria-label={gt`Proposal rationale`}
          onChange={(event) =>
            onUpdateProposal({
              ...proposal,
              rationale: event.target.value,
            })
          }
        />
      </div>

      {canResolveNow ? (
        <div className="flex flex-col gap-2">
          <Input
            size="sm"
            value={replyBody}
            placeholder={gt`Optional resolution note...`}
            aria-label={gt`Proposal resolution note`}
            onChange={(event) => setReplyBody(event.target.value)}
          />
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="default"
              disabled={isResolving}
              onClick={() => void onResolveProposal(proposal.proposalId, "accept", replyBody)}
            >
              <CheckIcon />
              <T>Accept</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={isResolving}
              onClick={() => void onResolveProposal(proposal.proposalId, "reject", replyBody)}
            >
              <XIcon />
              <T>Reject</T>
            </Button>
          </div>
        </div>
      ) : null}

      {!readOnly && proposal.state === "draft" ? (
        <div>
          <Button size="xs" variant="ghost" onClick={onDiscardDraftProposal}>
            <Trash2Icon />
            {proposal.action === "add" ? <T>Remove draft element</T> : <T>Cancel proposal</T>}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function ArtifactCanvasInspector({
  environmentId,
  workspaceRoot,
  viewingVersion,
  document,
  selectedElementId,
  editorMode,
  readOnly,
  activeTab,
  onActiveTabChange,
  onUpdateElement,
  onDeleteElement,
  canResolveProposal,
  resolvingProposalId,
  onResolveProposal,
  commentThreads,
  resolvedAnchors,
  loadingComments,
  showResolvedComments,
  onToggleShowResolvedComments,
  activeCommentId,
  onFocusCommentThread,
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
}: ArtifactCanvasInspectorProps) {
  const gt = useGT();
  const resolveMessage = useMessages();

  const selectedElement =
    selectedElementId && Object.hasOwn(document.elements, selectedElementId)
      ? document.elements[selectedElementId]!
      : null;

  const frames: Array<B3CanvasFrameElement> = Object.values(document.elements).filter(
    (el): el is B3CanvasFrameElement => el.type === "frame",
  );

  const openCommentCount = commentThreads.filter((t) => t.anchor.resolvedAt === null).length;

  const linkedThreads = selectedElement
    ? commentThreads.filter((thread) => {
        const parsed = parseCanvasAnchorSelector(thread.anchor.elementSelector);
        if (!parsed) return false;
        if (parsed.kind === "element" && parsed.elementId === selectedElement.id) return true;
        if (parsed.kind === "proposal" && parsed.carrierId === selectedElement.id) return true;
        if (
          selectedElement.type === "sticky" &&
          selectedElement.linkedAnchorId === thread.anchor.id
        ) {
          return true;
        }
        return false;
      })
    : [];

  const handleAttachDraftProposal = (action: "modify" | "delete") => {
    if (!selectedElement || (selectedElement.type !== "node" && selectedElement.type !== "edge")) {
      return;
    }
    const proposal: B3CanvasProposalMeta = {
      proposalId: defaultProposalId(),
      state: "draft",
      action,
      targetElementId: selectedElement.id,
      rationale: "",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical authorLabel stored in b3.canvas.v1 proposal JSON.
      authorLabel: "You",
      authorKind: "user",
      createdAt: new Date().toISOString(),
    };
    onUpdateElement(selectedElement.id, (el) => {
      if (el.type !== "node" && el.type !== "edge") return el;
      return { ...el, proposal };
    });
  };

  return (
    <div
      role="region"
      aria-label={gt`Canvas inspector`}
      className="flex min-h-0 flex-1 flex-col bg-background/40"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1" role="tablist" aria-label={gt`Inspector views`}>
          <Button
            size="xs"
            role="tab"
            aria-selected={activeTab === "properties"}
            variant={activeTab === "properties" ? "secondary" : "ghost"}
            onClick={() => onActiveTabChange("properties")}
          >
            <T>Inspector</T>
          </Button>
          <Button
            size="xs"
            role="tab"
            aria-selected={activeTab === "comments"}
            variant={activeTab === "comments" ? "secondary" : "ghost"}
            onClick={() => onActiveTabChange("comments")}
          >
            <T>
              Comments (<Var>{openCommentCount}</Var>)
            </T>
          </Button>
        </div>
      </div>

      {activeTab === "comments" ? (
        <ArtifactCommentRail
          environmentId={environmentId}
          workspaceRoot={workspaceRoot}
          viewingVersion={viewingVersion}
          threads={commentThreads}
          resolvedAnchors={resolvedAnchors}
          loading={loadingComments}
          showResolved={showResolvedComments}
          onToggleShowResolved={onToggleShowResolvedComments}
          activeThreadId={activeCommentId}
          onFocusThread={onFocusCommentThread}
          pendingDraftAnchor={pendingDraftAnchor}
          submittingDraft={submittingDraft}
          onCancelDraft={onCancelDraft}
          onSubmitDraft={onSubmitDraft}
          supportsDocumentComments={true}
          onSubmitDocumentComment={onSubmitDocumentComment}
          submittingReplyAnchorId={submittingReplyAnchorId}
          resolvingAnchorId={resolvingAnchorId}
          canCreateComment={canCreateComment}
          canReplyComment={canReplyComment}
          canResolveComment={canResolveComment}
          onSubmitReply={onSubmitReply}
          onToggleResolve={onToggleResolveComment}
          moderatingCommentId={moderatingCommentId}
          onModerateComment={onModerateComment}
          headerActions={
            canSyncShareComments && onSyncShareComments ? (
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={syncingShareComments}
                aria-label={gt`Sync shared comments`}
                title={gt`Sync shared comments`}
                onClick={() => void onSyncShareComments()}
              >
                <RefreshCwIcon className={syncingShareComments ? "animate-spin" : undefined} />
              </Button>
            ) : null
          }
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-3">
            {selectedElement === null ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                <T>
                  Select any frame, card, sticky, or arrow on the canvas to inspect its fields and
                  comments.
                </T>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge variant="secondary" size="sm">
                      {resolveMessage(ELEMENT_TYPE_LABELS[selectedElement.type])}
                    </Badge>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {selectedElement.id}
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    {canCreateComment ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Comment on selected element`}
                        title={gt`Comment on element`}
                        onClick={() => {
                          onStartElementComment({
                            elementSelector: `canvas:el:${selectedElement.id}`,
                            quote: describeElementQuote(selectedElement),
                            prefixContext: "",
                            suffixContext: "",
                            startOffset: 0,
                            endOffset: 0,
                          });
                          onActiveTabChange("comments");
                        }}
                      >
                        <MessageSquarePlusIcon />
                      </Button>
                    ) : null}
                    {!readOnly ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Delete selected element`}
                        title={gt`Delete element`}
                        onClick={() => onDeleteElement(selectedElement.id)}
                      >
                        <Trash2Icon />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {selectedElement.type === "frame" ? (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-foreground">
                        <T>Frame title</T>
                      </span>
                      <Input
                        size="sm"
                        disabled={readOnly}
                        value={selectedElement.title}
                        aria-label={gt`Frame title`}
                        onChange={(event) =>
                          onUpdateElement(selectedElement.id, (el) =>
                            el.type === "frame" ? { ...el, title: event.target.value } : el,
                          )
                        }
                      />
                    </div>
                  </div>
                ) : null}

                {selectedElement.type === "node"
                  ? (() => {
                      // P1-4: In Propose Mode on a canonical node, edits go into proposal.proposedPatch without mutating canonical fields.
                      const isProposeCanonical =
                        editorMode === "propose" && selectedElement.proposal?.action !== "add";
                      const activePatch =
                        isProposeCanonical &&
                        (selectedElement.proposal?.state === "draft" ||
                          selectedElement.proposal?.state === "submitted")
                          ? selectedElement.proposal.proposedPatch
                          : undefined;
                      const fieldsReadOnly =
                        readOnly ||
                        (isProposeCanonical && selectedElement.proposal?.state === "submitted");
                      const effectiveTitle = activePatch?.title ?? selectedElement.title;
                      const effectiveBody =
                        activePatch?.body !== undefined
                          ? (activePatch.body ?? "")
                          : (selectedElement.body ?? "");
                      const effectiveStatus =
                        activePatch?.status !== undefined
                          ? activePatch.status
                          : (selectedElement.status ?? null);
                      const effectiveFrameId =
                        activePatch?.frameId !== undefined
                          ? activePatch.frameId
                          : (selectedElement.frameId ?? null);
                      const effectiveCodeRef =
                        activePatch?.codeRef !== undefined
                          ? (activePatch.codeRef ?? undefined)
                          : selectedElement.codeRef;
                      const effectiveFields = getEffectiveNodeFields(selectedElement, activePatch);

                      return (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-foreground">
                              <T>Title</T>
                            </span>
                            <Input
                              size="sm"
                              disabled={fieldsReadOnly}
                              value={effectiveTitle}
                              aria-label={gt`Element title`}
                              onChange={(event) => {
                                const val = event.target.value;
                                onUpdateElement(selectedElement.id, (el) => {
                                  if (el.type !== "node") return el;
                                  if (isProposeCanonical) {
                                    return {
                                      ...el,
                                      proposal: mergeDraftModifyProposal(el, { title: val }),
                                    };
                                  }
                                  return { ...el, title: val };
                                });
                              }}
                            />
                          </div>

                          <div className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-foreground">
                              <T>Notes</T>
                            </span>
                            <Textarea
                              rows={3}
                              size="sm"
                              disabled={fieldsReadOnly}
                              value={effectiveBody}
                              placeholder={gt`Add details or context...`}
                              aria-label={gt`Element body`}
                              onChange={(event) => {
                                const val = event.target.value;
                                onUpdateElement(selectedElement.id, (el) => {
                                  if (el.type !== "node") return el;
                                  if (isProposeCanonical) {
                                    return {
                                      ...el,
                                      proposal: mergeDraftModifyProposal(el, {
                                        body: val.length > 0 ? val : null,
                                      }),
                                    };
                                  }
                                  return { ...el, body: val };
                                });
                              }}
                            />
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <div className="flex flex-col gap-1">
                              <span className="text-xs font-medium text-foreground">
                                <T>Status</T>
                              </span>
                              <Select
                                value={effectiveStatus ?? "__none__"}
                                disabled={fieldsReadOnly}
                                onValueChange={(value) => {
                                  if (value === null) return;
                                  onUpdateElement(selectedElement.id, (el) => {
                                    if (el.type !== "node") return el;
                                    if (isProposeCanonical) {
                                      return {
                                        ...el,
                                        proposal: mergeDraftModifyProposal(el, {
                                          status:
                                            value === "__none__"
                                              ? null
                                              : (value as B3CanvasNodeStatus),
                                        }),
                                      };
                                    }
                                    if (value === "__none__") {
                                      const { status: _removed, ...rest } = el;
                                      return rest;
                                    }
                                    return { ...el, status: value as B3CanvasNodeStatus };
                                  });
                                }}
                              >
                                <SelectTrigger size="xs" aria-label={gt`Node status`}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  {NODE_STATUS_OPTIONS.map((opt) => (
                                    <SelectItem key={opt.value} value={opt.value}>
                                      {resolveMessage(opt.label)}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </div>

                            <div className="flex flex-col gap-1">
                              <span className="text-xs font-medium text-foreground">
                                <T>Shape</T>
                              </span>
                              <Select
                                value={selectedElement.shape}
                                disabled={fieldsReadOnly || isProposeCanonical}
                                onValueChange={(value) => {
                                  if (value === null || isProposeCanonical) return;
                                  onUpdateElement(selectedElement.id, (el) =>
                                    el.type === "node"
                                      ? { ...el, shape: value as B3CanvasNodeShape }
                                      : el,
                                  );
                                }}
                              >
                                <SelectTrigger size="xs" aria-label={gt`Node shape`}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  {NODE_SHAPE_OPTIONS.map((opt) => (
                                    <SelectItem key={opt.value} value={opt.value}>
                                      {resolveMessage(opt.label)}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </div>
                          </div>

                          {frames.length > 0 ? (
                            <div className="flex flex-col gap-1">
                              <span className="text-xs font-medium text-foreground">
                                <T>Frame</T>
                              </span>
                              <Select
                                value={effectiveFrameId ?? "__none__"}
                                disabled={fieldsReadOnly}
                                onValueChange={(value) => {
                                  if (value === null) return;
                                  const nextFrameId = value === "__none__" ? null : value;
                                  onUpdateElement(selectedElement.id, (el) => {
                                    if (el.type !== "node") return el;
                                    if (isProposeCanonical) {
                                      return {
                                        ...el,
                                        proposal: mergeDraftModifyProposal(el, {
                                          frameId: nextFrameId,
                                        }),
                                      };
                                    }
                                    return { ...el, frameId: nextFrameId };
                                  });
                                }}
                              >
                                <SelectTrigger size="xs" aria-label={gt`Parent frame`}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  <SelectItem value="__none__">
                                    <T>Ungrouped</T>
                                  </SelectItem>
                                  {frames.map((frame) => (
                                    <SelectItem key={frame.id} value={frame.id}>
                                      {frame.title || frame.id}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </div>
                          ) : null}

                          <NodeFieldsEditor
                            fields={effectiveFields}
                            readOnly={fieldsReadOnly}
                            onSetField={(key, value) =>
                              onUpdateElement(selectedElement.id, (el) => {
                                if (el.type !== "node") return el;
                                if (isProposeCanonical) {
                                  return {
                                    ...el,
                                    proposal: mergeDraftModifyProposal(el, {
                                      fields: { [key]: value },
                                    }),
                                  };
                                }
                                return {
                                  ...el,
                                  fields: { ...el.fields, [key]: value },
                                };
                              })
                            }
                            onRemoveField={(key) =>
                              onUpdateElement(selectedElement.id, (el) => {
                                if (el.type !== "node") return el;
                                if (isProposeCanonical) {
                                  const hasCanonicalKey = Object.hasOwn(el.fields ?? {}, key);
                                  if (hasCanonicalKey) {
                                    return {
                                      ...el,
                                      proposal: mergeDraftModifyProposal(el, {
                                        fields: { [key]: null },
                                      }),
                                    };
                                  }
                                  const existingDraft =
                                    el.proposal?.state === "draft" ? el.proposal : undefined;
                                  if (!existingDraft?.proposedPatch?.fields) return el;
                                  const nextPatchFields: Record<string, B3CanvasFieldValue | null> =
                                    {};
                                  for (const [k, v] of Object.entries(
                                    existingDraft.proposedPatch.fields,
                                  )) {
                                    if (k !== key) nextPatchFields[k] = v;
                                  }
                                  return {
                                    ...el,
                                    proposal: {
                                      ...existingDraft,
                                      proposedPatch: {
                                        ...existingDraft.proposedPatch,
                                        fields: nextPatchFields,
                                      },
                                    },
                                  };
                                }
                                const next: Record<string, B3CanvasFieldValue> = {};
                                for (const [k, v] of Object.entries(el.fields ?? {})) {
                                  if (k !== key) next[k] = v;
                                }
                                if (Object.keys(next).length === 0) {
                                  const { fields: _removed, ...rest } = el;
                                  return rest;
                                }
                                return { ...el, fields: next };
                              })
                            }
                          />

                          <NodeCodeRefEditor
                            codeRef={effectiveCodeRef}
                            readOnly={fieldsReadOnly}
                            onChangeCodeRef={(nextRef) =>
                              onUpdateElement(selectedElement.id, (el) => {
                                if (el.type !== "node") return el;
                                if (isProposeCanonical) {
                                  return {
                                    ...el,
                                    proposal: mergeDraftModifyProposal(el, {
                                      codeRef: nextRef ?? null,
                                    }),
                                  };
                                }
                                if (nextRef === undefined) {
                                  const { codeRef: _removed, ...rest } = el;
                                  return rest;
                                }
                                return { ...el, codeRef: nextRef };
                              })
                            }
                          />
                        </div>
                      );
                    })()
                  : null}

                {selectedElement.type === "sticky" ? (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" size="sm">
                        {resolveMessage(STICKY_STATUS_LABELS[selectedElement.status])}
                      </Badge>
                      {selectedElement.authorKind === "external" ? (
                        <Badge variant="warning" size="sm">
                          <GlobeIcon className="size-3" />
                          <T>External</T>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-foreground">
                        <T>Sticky note</T>
                      </span>
                      <Textarea
                        rows={4}
                        size="sm"
                        disabled={readOnly}
                        value={selectedElement.text}
                        aria-label={gt`Sticky note text`}
                        onChange={(event) =>
                          onUpdateElement(selectedElement.id, (el) =>
                            el.type === "sticky" ? { ...el, text: event.target.value } : el,
                          )
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-foreground">
                        <T>Color</T>
                      </span>
                      <Select
                        value={selectedElement.color}
                        disabled={readOnly}
                        onValueChange={(value) => {
                          if (value === null) return;
                          onUpdateElement(selectedElement.id, (el) =>
                            el.type === "sticky"
                              ? { ...el, color: value as B3CanvasStickyColor }
                              : el,
                          );
                        }}
                      >
                        <SelectTrigger size="xs" aria-label={gt`Sticky color`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {STICKY_COLOR_OPTIONS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {resolveMessage(opt.label)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                ) : null}

                {selectedElement.type === "edge"
                  ? (() => {
                      const isProposeCanonical =
                        editorMode === "propose" && selectedElement.proposal?.action !== "add";
                      const activePatch =
                        isProposeCanonical &&
                        (selectedElement.proposal?.state === "draft" ||
                          selectedElement.proposal?.state === "submitted")
                          ? selectedElement.proposal.proposedPatch
                          : undefined;
                      const fieldsReadOnly =
                        readOnly ||
                        (isProposeCanonical && selectedElement.proposal?.state === "submitted");
                      const effectiveLabel =
                        activePatch?.label !== undefined
                          ? (activePatch.label ?? "")
                          : (selectedElement.label ?? "");
                      const effectiveLineStyle =
                        activePatch?.lineStyle ?? selectedElement.lineStyle;

                      return (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-foreground">
                              <T>Edge label</T>
                            </span>
                            <Input
                              size="sm"
                              disabled={fieldsReadOnly}
                              value={effectiveLabel}
                              placeholder={gt`Optional label...`}
                              aria-label={gt`Edge label`}
                              onChange={(event) => {
                                const val = event.target.value;
                                onUpdateElement(selectedElement.id, (el) => {
                                  if (el.type !== "edge") return el;
                                  if (isProposeCanonical) {
                                    return {
                                      ...el,
                                      proposal: mergeDraftModifyProposal(el, {
                                        label: val.length > 0 ? val : null,
                                      }),
                                    };
                                  }
                                  if (!val) {
                                    const { label: _removed, ...rest } = el;
                                    return rest;
                                  }
                                  return { ...el, label: val };
                                });
                              }}
                            />
                          </div>

                          <div className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-foreground">
                              <T>Line style</T>
                            </span>
                            <Select
                              value={effectiveLineStyle}
                              disabled={fieldsReadOnly}
                              onValueChange={(value) => {
                                if (value === null) return;
                                const nextStyle = value as B3CanvasEdgeLineStyle;
                                onUpdateElement(selectedElement.id, (el) => {
                                  if (el.type !== "edge") return el;
                                  if (isProposeCanonical) {
                                    return {
                                      ...el,
                                      proposal: mergeDraftModifyProposal(el, {
                                        lineStyle: nextStyle,
                                      }),
                                    };
                                  }
                                  return { ...el, lineStyle: nextStyle };
                                });
                              }}
                            >
                              <SelectTrigger size="xs" aria-label={gt`Edge line style`}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectPopup>
                                {EDGE_LINE_STYLE_OPTIONS.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {resolveMessage(opt.label)}
                                  </SelectItem>
                                ))}
                              </SelectPopup>
                            </Select>
                          </div>

                          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                            <span className="text-muted-foreground">
                              <T>Directed arrow</T>
                            </span>
                            <Switch
                              size="sm"
                              disabled={fieldsReadOnly || isProposeCanonical}
                              checked={selectedElement.directed}
                              onCheckedChange={(checked) => {
                                if (isProposeCanonical) return;
                                onUpdateElement(selectedElement.id, (el) =>
                                  el.type === "edge" ? { ...el, directed: checked } : el,
                                );
                              }}
                            />
                          </label>
                        </div>
                      );
                    })()
                  : null}

                {selectedElement.type === "annotation" ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-foreground">
                        <T>Annotation text</T>
                      </span>
                      <Textarea
                        rows={3}
                        size="sm"
                        disabled={readOnly}
                        value={selectedElement.text ?? ""}
                        aria-label={gt`Annotation text`}
                        onChange={(event) =>
                          onUpdateElement(selectedElement.id, (el) =>
                            el.type === "annotation" ? { ...el, text: event.target.value } : el,
                          )
                        }
                      />
                    </div>
                  </div>
                ) : null}

                {(selectedElement.type === "node" || selectedElement.type === "edge") &&
                selectedElement.proposal ? (
                  <ProposalPanel
                    proposal={selectedElement.proposal}
                    readOnly={readOnly}
                    canResolveProposal={canResolveProposal}
                    resolvingProposalId={resolvingProposalId}
                    onUpdateProposal={(nextProposal) =>
                      onUpdateElement(selectedElement.id, (el) =>
                        el.type === "node" || el.type === "edge"
                          ? { ...el, proposal: nextProposal }
                          : el,
                      )
                    }
                    onDiscardDraftProposal={() => {
                      if (selectedElement.proposal?.action === "add") {
                        onDeleteElement(selectedElement.id);
                      } else {
                        onUpdateElement(selectedElement.id, (el) => {
                          if (el.type !== "node" && el.type !== "edge") return el;
                          const { proposal: _removed, ...rest } = el;
                          return rest;
                        });
                      }
                    }}
                    onResolveProposal={onResolveProposal}
                  />
                ) : !readOnly &&
                  editorMode === "propose" &&
                  (selectedElement.type === "node" || selectedElement.type === "edge") ? (
                  <div className="flex flex-col gap-2 border-t border-border pt-3">
                    <span className="text-xs font-medium text-foreground">
                      <T>Propose a change</T>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => handleAttachDraftProposal("modify")}
                      >
                        <GitBranchIcon />
                        <T>Propose edit</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => handleAttachDraftProposal("delete")}
                      >
                        <Trash2Icon />
                        <T>Propose delete</T>
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2 border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      <T>
                        Linked comments (<Var>{linkedThreads.length}</Var>)
                      </T>
                    </span>
                    {linkedThreads.length > 0 ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => onActiveTabChange("comments")}
                      >
                        <T>View all</T>
                      </Button>
                    ) : null}
                  </div>
                  {linkedThreads.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>No comment threads linked to this element yet.</T>
                    </p>
                  ) : (
                    <div className="flex flex-col divide-y divide-border">
                      {linkedThreads.map((thread) => (
                        <button
                          key={thread.anchor.id}
                          type="button"
                          onClick={() => {
                            onFocusCommentThread(thread.anchor.id);
                            onActiveTabChange("comments");
                          }}
                          className="flex w-full cursor-pointer flex-col gap-1 py-2 text-left hover:bg-muted/40"
                        >
                          <div className="flex items-center justify-between gap-1 text-2xs text-muted-foreground">
                            <span className="truncate font-medium text-foreground">
                              {thread.rootPost.authorLabel}
                            </span>
                            {thread.anchor.resolvedAt ? (
                              <Badge variant="secondary" size="sm">
                                <T>Resolved</T>
                              </Badge>
                            ) : null}
                          </div>
                          <span className="line-clamp-2 text-xs text-muted-foreground">
                            {thread.rootPost.body}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
