import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  findReviewCappedTaskForOutboxMessage,
  isCustomOutboxAnswer,
  isLongCoordinatorQuestionBody,
  openOutboxQuestions,
  outboxAnswerStaleCode,
  outboxMessageAnswerRevision,
  outboxQuestionChoices,
  type OutboxCustomReplyDraft,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubSnapshot,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  MessageCircleQuestionIcon,
  MessageSquareIcon,
  PlusIcon,
  SendIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

/** One-tap and free-form "Other" answers for an Outbox question. Picking another option changes the answer. */
export function OutboxQuestionChoices({
  environmentId,
  message,
  supportsCustomAnswer = false,
  supportsOptionlessReply = false,
  customReplyDraft,
  onCustomReplyDraftChange,
  onAnswered,
}: {
  readonly environmentId: EnvironmentId;
  readonly message: ProjectOutboxMessage;
  readonly supportsCustomAnswer?: boolean | undefined;
  readonly supportsOptionlessReply?: boolean | undefined;
  readonly customReplyDraft?: OutboxCustomReplyDraft | undefined;
  readonly onCustomReplyDraftChange?:
    | ((next: OutboxCustomReplyDraft | undefined) => void)
    | undefined;
  readonly onAnswered?: ((updated: ProjectOutboxMessage) => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const canAnswer = useAtomValue(
    serverEnvironment.projectHubOutboxAnswer.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.projectHubOutboxAnswer, {
    reportFailure: false,
  });
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const [localDraft, setLocalDraft] = useState<OutboxCustomReplyDraft | undefined>(undefined);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const choices = outboxQuestionChoices(message);
  const hasChoices = choices.length > 0;
  const isClosedStatus = message.status === "dismissed" || message.status === "suppressed";

  const draft = onCustomReplyDraftChange !== undefined ? customReplyDraft : localDraft;
  const setDraft = (next: OutboxCustomReplyDraft | undefined) => {
    if (onCustomReplyDraftChange !== undefined) {
      onCustomReplyDraftChange(next);
    } else {
      setLocalDraft(next);
    }
  };

  const canReplyCustom = hasChoices ? supportsCustomAnswer : supportsOptionlessReply;
  const otherOpen = canReplyCustom && draft?.open === true;
  const canOpenOptionlessReply =
    !hasChoices && supportsOptionlessReply && canAnswer && !isClosedStatus;
  if (!hasChoices && !canOpenOptionlessReply && !otherOpen && message.answer == null) {
    return null;
  }

  const otherDraft = draft?.text ?? "";
  const customAnswerSelected = isCustomOutboxAnswer(message.answer);
  const trimmedOtherDraft = otherDraft.trim();
  const otherUnchanged = customAnswerSelected && trimmedOtherDraft === message.answer?.label;
  const canSendOther =
    canReplyCustom &&
    canAnswer &&
    pendingOptionId === null &&
    trimmedOtherDraft.length > 0 &&
    trimmedOtherDraft.length <= MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS &&
    !otherUnchanged;

  const reportAnswerFailure = (result: Awaited<ReturnType<typeof answer>>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const staleCode = outboxAnswerStaleCode(result.cause);
    if (staleCode === "conflict") {
      const description = gt`This question was already answered while you were typing. Review the latest answer before replying again.`;
      setErrorNotice(description);
      const currentRevision = outboxMessageAnswerRevision(message);
      if (
        draft !== undefined &&
        currentRevision !== undefined &&
        currentRevision !== draft.expectedRevision
      ) {
        setDraft({ ...draft, expectedRevision: currentRevision });
      }
      toastManager.add({
        type: "error",
        title: gt`Question already answered`,
        description,
      });
      return;
    }
    if (staleCode === "not_found") {
      const description = gt`This question was dismissed before your reply was sent.`;
      setErrorNotice(description);
      toastManager.add({
        type: "error",
        title: gt`Question no longer available`,
        description,
      });
      return;
    }
    const error = squashAtomCommandFailure(result);
    const description =
      error instanceof Error
        ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
        : gt`An error occurred.`;
    setErrorNotice(description);
    toastManager.add({
      type: "error",
      title: gt`Could not send your answer`,
      description,
    });
  };

  const choose = async (optionId: string, label: string) => {
    setPendingOptionId(optionId);
    const result = await answer({
      environmentId,
      input: { projectId: message.projectId, messageId: message.id, optionId },
    });
    setPendingOptionId(null);
    if (result._tag === "Success") {
      setErrorNotice(null);
      setDraft(undefined);
      onAnswered?.(result.value);
      toastManager.add({
        type: "success",
        title: gt`Sent “${{ label }}” to the Coordinator`,
      });
    } else {
      reportAnswerFailure(result);
    }
  };

  const toggleOther = () => {
    if (!canReplyCustom) return;
    setErrorNotice(null);
    if (otherOpen) {
      setDraft(undefined);
      return;
    }
    setDraft({
      open: true,
      text: customAnswerSelected ? (message.answer?.label ?? "") : "",
      expectedRevision: outboxMessageAnswerRevision(message),
    });
  };

  const submitOther = async () => {
    if (!canSendOther) return;
    const expectedRevision = draft?.expectedRevision ?? outboxMessageAnswerRevision(message);
    setPendingOptionId(PROJECT_OUTBOX_OTHER_OPTION_ID);
    const result = await answer({
      environmentId,
      input: {
        projectId: message.projectId,
        messageId: message.id,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: trimmedOtherDraft,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    });
    setPendingOptionId(null);
    if (result._tag === "Success") {
      setErrorNotice(null);
      setDraft(undefined);
      onAnswered?.(result.value);
      toastManager.add({
        type: "success",
        title: gt`Sent reply to the Coordinator`,
      });
    } else {
      reportAnswerFailure(result);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {hasChoices ? (
        <div role="group" aria-label={gt`Answer options`} className="flex flex-wrap gap-1.5">
          {choices.map((choice) => (
            <Button
              key={choice.id}
              size="sm-multiline"
              className="max-w-full"
              variant={choice.selected ? "default" : "outline"}
              aria-pressed={choice.selected}
              disabled={!canAnswer || pendingOptionId !== null}
              onClick={() => {
                if (!choice.selected) void choose(choice.id, choice.label);
              }}
            >
              {choice.selected ? <CheckIcon /> : null}
              <span className="min-w-0 text-left wrap-anywhere">{choice.label}</span>
              {choice.recommended ? (
                <Badge variant={choice.selected ? "secondary" : "info"} size="sm">
                  <T>Recommended</T>
                </Badge>
              ) : null}
            </Button>
          ))}
          {supportsCustomAnswer ? (
            <Button
              size="sm-multiline"
              variant={customAnswerSelected || otherOpen ? "default" : "outline"}
              aria-pressed={customAnswerSelected || otherOpen}
              aria-expanded={otherOpen}
              disabled={!canAnswer || pendingOptionId !== null}
              onClick={toggleOther}
            >
              {customAnswerSelected ? <CheckIcon /> : <MessageSquareIcon />}
              <T context="free-form answer option for Coordinator question">Other…</T>
            </Button>
          ) : null}
        </div>
      ) : canOpenOptionlessReply && !otherOpen && message.answer == null ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            aria-expanded={false}
            disabled={pendingOptionId !== null}
            onClick={toggleOther}
          >
            <MessageSquareIcon />
            <T context="open inline reply composer on outbox card">Reply</T>
          </Button>
        </div>
      ) : null}

      {otherOpen ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border/70 bg-background p-2.5">
          <Textarea
            size="sm"
            rows={2}
            autoFocus
            maxLength={MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS}
            value={otherDraft}
            disabled={!canAnswer || pendingOptionId !== null}
            onChange={(event) => {
              setErrorNotice(null);
              setDraft({
                open: true,
                text: event.target.value,
                expectedRevision: draft?.expectedRevision ?? outboxMessageAnswerRevision(message),
              });
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setErrorNotice(null);
                setDraft(undefined);
              } else if (
                event.key === "Enter" &&
                (!event.shiftKey || event.metaKey || event.ctrlKey) &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void submitOther();
              }
            }}
            placeholder={
              hasChoices
                ? gt`Write a custom reply or ask to discuss tradeoffs…`
                : gt`Write a reply to the Coordinator…`
            }
            aria-label={
              hasChoices
                ? gt`Custom reply to Coordinator question`
                : gt`Reply to Coordinator message`
            }
          />
          {errorNotice !== null || message.status === "dismissed" ? (
            <p
              role="alert"
              className="min-w-0 break-words wrap-anywhere text-xs text-destructive-foreground"
            >
              {errorNotice ?? gt`This question was dismissed before your reply was sent.`}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              disabled={pendingOptionId !== null}
              onClick={() => {
                setErrorNotice(null);
                setDraft(undefined);
              }}
            >
              <T>Cancel</T>
            </Button>
            <Button size="xs" disabled={!canSendOther} onClick={() => void submitOther()}>
              <SendIcon />
              {pendingOptionId === PROJECT_OUTBOX_OTHER_OPTION_ID ? (
                <T>Sending…</T>
              ) : (
                <T context="submit custom outbox reply">Send reply</T>
              )}
            </Button>
          </div>
        </div>
      ) : null}

      {message.answer ? (
        hasChoices ? (
          <p className="min-w-0 break-words wrap-anywhere text-xs text-muted-foreground">
            {customAnswerSelected ? (
              <T>
                Answered: “<Var>{message.answer.label}</Var>”. Pick an option or edit your reply to
                change it.
              </T>
            ) : (
              <T>Answered. Pick another option to change your answer.</T>
            )}
          </p>
        ) : (
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <p className="min-w-0 break-words wrap-anywhere text-xs text-muted-foreground">
              <T context="recorded inline reply on optionless outbox card">
                Replied: “<Var>{message.answer.label}</Var>”
              </T>
            </p>
            {canOpenOptionlessReply && !otherOpen ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={pendingOptionId !== null}
                onClick={toggleOther}
              >
                <T context="edit recorded inline reply on optionless outbox card">Edit reply</T>
              </Button>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}

/** Unanswered Outbox questions, docked above the Coordinator chat. */
export function CoordinatorOutboxQuestions({
  environmentId,
  outbox,
  snapshot,
  supportsCustomAnswer = false,
  supportsOptionlessReply = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly outbox: ReadonlyArray<ProjectOutboxMessage>;
  readonly snapshot?:
    | Pick<ProjectHubSnapshot, "tasks" | "config" | "supportsReviewRoundGrant">
    | undefined;
  readonly supportsCustomAnswer?: boolean | undefined;
  readonly supportsOptionlessReply?: boolean | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const canDismiss = useAtomValue(
    serverEnvironment.projectHubOutboxDismiss.permissionAtom(environmentId),
  );
  const canGrantReviewRound =
    useAtomValue(serverEnvironment.projectHubGrantReviewRound.permissionAtom(environmentId)) &&
    snapshot?.supportsReviewRoundGrant === true;
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss);
  const grantReviewRound = useAtomCommand(serverEnvironment.projectHubGrantReviewRound, {
    reportFailure: false,
  });
  const [collapsedLeadId, setCollapsedLeadId] = useState<string | null>(null);
  const [busyDismissId, setBusyDismissId] = useState<string | null>(null);
  const [busyGrantTaskIds, setBusyGrantTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedBodyIds, setExpandedBodyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [customDraftsById, setCustomDraftsById] = useState<
    ReadonlyMap<string, OutboxCustomReplyDraft>
  >(() => new Map());

  const retainedMessageIds = new Set<string>();
  for (const [id, draft] of customDraftsById) {
    if (draft.open || draft.text.trim().length > 0) {
      retainedMessageIds.add(id);
    }
  }
  const questions = openOutboxQuestions(outbox, retainedMessageIds);
  if (questions.length === 0) return null;

  const leadQuestion = questions[0]!;
  const isCollapsed = collapsedLeadId === leadQuestion.id;

  const setCustomDraft = (messageId: string, next: OutboxCustomReplyDraft | undefined) => {
    setCustomDraftsById((prev) => {
      if (next === undefined) {
        if (!prev.has(messageId)) return prev;
        const copy = new Map(prev);
        copy.delete(messageId);
        return copy;
      }
      const copy = new Map(prev);
      copy.set(messageId, next);
      return copy;
    });
  };

  const handleToggleCollapse = () => {
    setCollapsedLeadId(isCollapsed ? null : leadQuestion.id);
  };

  const handleDismiss = async (messageId: string) => {
    if (!canDismiss) return;
    setBusyDismissId(messageId);
    const result = await dismissOutbox({
      environmentId,
      input: { projectId: leadQuestion.projectId, messageId },
    });
    setBusyDismissId(null);
    if (result._tag === "Success") {
      setCustomDraft(messageId, undefined);
      toastManager.add({
        type: "success",
        title: gt`Question dismissed`,
      });
    }
  };

  const handleGrantReviewRound = async (
    taskId: string,
    projectId: ProjectOutboxMessage["projectId"],
  ) => {
    if (!canGrantReviewRound || busyGrantTaskIds.has(taskId)) return;
    setBusyGrantTaskIds((prev) => {
      if (prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
    const result = await grantReviewRound({
      environmentId,
      input: { projectId, taskId, rounds: 1 },
    }).finally(() => {
      setBusyGrantTaskIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Granted +1 review round`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Failed to grant review round`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const toggleBodyExpanded = (messageId: string) => {
    setExpandedBodyIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  return (
    <section
      aria-label={gt`Coordinator questions`}
      className="flex min-h-0 max-h-[min(45%,16rem)] shrink flex-col overflow-hidden border-b bg-card"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
          <MessageCircleQuestionIcon
            aria-hidden
            className="size-3.5 shrink-0 text-info-foreground"
          />
          {isCollapsed ? (
            <span className="truncate font-medium text-foreground">{leadQuestion.title}</span>
          ) : (
            <span className="truncate">
              <T>The Coordinator is asking</T>
            </span>
          )}
          {questions.length > 1 ? (
            <Badge variant="secondary" size="sm">
              {questions.length}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={!isCollapsed}
            aria-label={
              isCollapsed ? gt`Expand Coordinator question` : gt`Collapse Coordinator question`
            }
            onClick={handleToggleCollapse}
          >
            {isCollapsed ? <ChevronDownIcon /> : <ChevronUpIcon />}
            {isCollapsed ? (
              <T context="expand collapsed Coordinator question banner">Expand</T>
            ) : (
              <T context="collapse Coordinator question banner">Collapse</T>
            )}
          </Button>
          {questions.length === 1 && canDismiss && leadQuestion.status !== "dismissed" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busyDismissId === leadQuestion.id}
              aria-label={gt`Dismiss question`}
              onClick={() => void handleDismiss(leadQuestion.id)}
            >
              <XIcon />
              <T>Dismiss</T>
            </Button>
          ) : null}
        </div>
      </div>

      {!isCollapsed ? (
        <div className="flex min-h-0 max-h-64 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-3 pt-1">
          {questions.map((message) => {
            const trimmedBody = message.body.trim();
            const longBody = isLongCoordinatorQuestionBody(trimmedBody);
            const bodyExpanded = expandedBodyIds.has(message.id);
            const cappedTask = canGrantReviewRound
              ? findReviewCappedTaskForOutboxMessage(message, snapshot)
              : null;
            return (
              <div key={message.id} className="flex min-w-0 flex-col gap-1.5">
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 break-words wrap-anywhere text-sm font-medium text-foreground">
                    {message.title}
                  </p>
                  {questions.length > 1 && canDismiss && message.status !== "dismissed" ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyDismissId === message.id}
                      aria-label={gt`Dismiss ${{ title: message.title }}`}
                      onClick={() => void handleDismiss(message.id)}
                    >
                      <XIcon />
                      <T>Dismiss</T>
                    </Button>
                  ) : null}
                </div>
                {trimmedBody.length > 0 ? (
                  <div className="flex w-full min-w-0 flex-col items-start gap-1">
                    <p
                      className={
                        longBody && !bodyExpanded
                          ? "line-clamp-3 min-w-0 max-w-full whitespace-pre-wrap break-words wrap-anywhere text-xs text-muted-foreground"
                          : "min-w-0 max-w-full whitespace-pre-wrap break-words wrap-anywhere text-xs text-muted-foreground"
                      }
                    >
                      {message.body}
                    </p>
                    {longBody ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => toggleBodyExpanded(message.id)}
                      >
                        {bodyExpanded ? <T>Show less</T> : <T>Read more</T>}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <OutboxQuestionChoices
                  environmentId={environmentId}
                  message={message}
                  supportsCustomAnswer={supportsCustomAnswer}
                  supportsOptionlessReply={supportsOptionlessReply}
                  customReplyDraft={customDraftsById.get(message.id)}
                  onCustomReplyDraftChange={(next) => setCustomDraft(message.id, next)}
                />
                {cappedTask !== null ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyGrantTaskIds.has(cappedTask.task.id)}
                      onClick={() =>
                        void handleGrantReviewRound(cappedTask.task.id, message.projectId)
                      }
                    >
                      <PlusIcon />
                      {busyGrantTaskIds.has(cappedTask.task.id) ? (
                        <T>Granting…</T>
                      ) : (
                        <T context="grant extra review round on outbox card">+1 review round</T>
                      )}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
