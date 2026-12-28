import { useAtomValue } from "@effect/atom-react";
import type { ProjectHubCallActionState } from "@t3tools/client-runtime/project-hub-call-actions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, RotateCcwIcon, XIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { serverEnvironment } from "~/state/server";

export interface ActionStripProps {
  readonly environmentId: EnvironmentId;
  readonly hubName: string;
  readonly action: ProjectHubCallActionState;
  readonly onConfirm: (proposalId: string) => void;
  readonly onDismiss: (proposalId: string) => void;
  readonly onUndoDismiss: (proposalId: string) => void;
  readonly onReviewInHub: () => void;
}

export function ActionStrip({
  environmentId,
  hubName,
  action,
  onConfirm,
  onDismiss,
  onUndoDismiss,
  onReviewInHub,
}: ActionStripProps) {
  const gt = useGT();
  const canConfirm = useAtomValue(
    serverEnvironment.projectHubVoiceConfirm.permissionAtom(environmentId),
  );

  if (action.kind === "empty") {
    return null;
  }

  const proposal = action.proposal;
  const isOutboxAnswer = proposal.action.kind === "outbox_answer";

  return (
    <div
      role="region"
      aria-label={gt`Proposed Coordinator action`}
      aria-live="polite"
      data-testid="coordinator-call-action-strip"
      className="flex flex-col gap-2 border-b px-3 py-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge variant="outline" size="sm" data-testid="coordinator-call-action-hub-badge">
            {hubName}
          </Badge>
          <span className="truncate text-muted-foreground">
            {isOutboxAnswer ? <T>Inbox reply</T> : <T>Coordinator action</T>}
          </span>
        </div>

        {action.kind === "staged" && action.locked ? (
          <Badge variant="warning" size="sm" data-testid="coordinator-call-action-status">
            <T>Unlock to confirm</T>
          </Badge>
        ) : action.kind === "confirming" ? (
          <Badge variant="secondary" size="sm" data-testid="coordinator-call-action-status">
            <T>Confirming…</T>
          </Badge>
        ) : action.kind === "confirmed" ? (
          <Badge
            variant={action.receipt.status === "started" ? "success" : "secondary"}
            size="sm"
            data-testid="coordinator-call-action-status"
          >
            {action.receipt.status === "started" ? <T>Started</T> : <T>Queued</T>}
          </Badge>
        ) : action.kind === "dismissed" ? (
          <Badge variant="outline" size="sm" data-testid="coordinator-call-action-status">
            <T>Dismissed</T>
          </Badge>
        ) : action.kind === "expired" ? (
          <Badge variant="warning" size="sm" data-testid="coordinator-call-action-status">
            {action.reason === "rotated" ? (
              <T>Coordinator rotated</T>
            ) : action.reason === "revoked" ? (
              <T>Access revoked</T>
            ) : action.reason === "superseded" ? (
              <T>Out of date</T>
            ) : (
              <T>Expired</T>
            )}
          </Badge>
        ) : action.kind === "uncertain" ? (
          <Badge variant="warning" size="sm" data-testid="coordinator-call-action-status">
            <T>Check in Hub</T>
          </Badge>
        ) : action.kind === "failed" ? (
          <Badge variant="error" size="sm" data-testid="coordinator-call-action-status">
            <T>Failed</T>
          </Badge>
        ) : null}
      </div>

      {proposal.action.kind === "send" ? (
        <div className="max-h-36 overflow-y-auto">
          <p
            className="whitespace-pre-wrap break-words text-foreground"
            data-testid="coordinator-call-action-summary"
          >
            {proposal.action.text}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <p
            className="whitespace-pre-wrap break-words text-muted-foreground"
            data-testid="coordinator-call-action-summary"
          >
            {proposal.summary}
          </p>
          {(proposal.answerLabel ?? proposal.action.customText) !== undefined ? (
            <div
              className="max-h-36 overflow-y-auto rounded-md border bg-muted/40 px-2 py-1.5"
              data-testid="coordinator-call-action-answer-label"
            >
              <p
                className="whitespace-pre-wrap break-words font-medium text-foreground"
                data-testid="coordinator-call-action-payload"
              >
                {proposal.answerLabel ?? proposal.action.customText}
              </p>
            </div>
          ) : null}
        </div>
      )}

      {action.kind === "staged" && !canConfirm ? (
        <p
          className="text-muted-foreground text-xs"
          data-testid="coordinator-call-action-permission-notice"
        >
          <T>You don’t have permission to confirm Hub actions on this environment.</T>
        </p>
      ) : null}

      {action.kind === "uncertain" ? (
        <p
          className="text-muted-foreground text-xs"
          data-testid="coordinator-call-action-uncertain"
        >
          <T>Connection dropped before a receipt arrived. Check the Hub before trying again.</T>
        </p>
      ) : null}

      {action.kind === "failed" ? (
        <p className="text-destructive text-xs" data-testid="coordinator-call-action-error">
          {action.message}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {action.kind === "staged" ? (
          <>
            <Button
              size="xs"
              variant="default"
              disabled={!canConfirm || action.locked}
              onClick={() => onConfirm(proposal.proposalId)}
              data-testid="coordinator-call-action-confirm"
            >
              <CheckIcon className="size-3.5" aria-hidden="true" />
              <T>Confirm</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => onDismiss(proposal.proposalId)}
              data-testid="coordinator-call-action-dismiss"
            >
              <XIcon className="size-3.5" aria-hidden="true" />
              <T>Dismiss</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={onReviewInHub}
              data-testid="coordinator-call-action-review"
            >
              <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
              <T>Review in Hub</T>
            </Button>
          </>
        ) : action.kind === "confirming" ? (
          <Button
            size="xs"
            variant="default"
            disabled
            data-testid="coordinator-call-action-confirm"
          >
            <T>Confirming…</T>
          </Button>
        ) : action.kind === "confirmed" ? (
          <>
            <Button
              size="xs"
              variant="ghost"
              onClick={onReviewInHub}
              data-testid="coordinator-call-action-review"
            >
              <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
              <T>Open in Hub</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => onDismiss(proposal.proposalId)}
              data-testid="coordinator-call-action-clear"
            >
              <T>Dismiss</T>
            </Button>
          </>
        ) : action.kind === "dismissed" ? (
          <>
            {action.canUndo ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => onUndoDismiss(proposal.proposalId)}
                data-testid="coordinator-call-action-undo"
              >
                <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                <T>Undo</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              onClick={() => onDismiss(proposal.proposalId)}
              data-testid="coordinator-call-action-clear"
            >
              <T>Close</T>
            </Button>
          </>
        ) : (
          <>
            {action.kind === "uncertain" ||
            (action.kind === "expired" && action.reason === "rotated") ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={onReviewInHub}
                data-testid="coordinator-call-action-review"
              >
                <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
                <T>Open in Hub</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              onClick={() => onDismiss(proposal.proposalId)}
              data-testid="coordinator-call-action-clear"
            >
              <T>Dismiss</T>
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
