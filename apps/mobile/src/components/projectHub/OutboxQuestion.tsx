import { useAtomValue } from "@effect/atom-react";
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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubSnapshot,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import {
  KeyboardAwareScrollView,
  type KeyboardAwareScrollViewProps,
  type KeyboardAwareScrollViewRef,
} from "react-native-keyboard-controller";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";

// The controller measures from the caret, which can be on the first line above the action row.
const REPLY_CLEARANCE = 64 + 8 + 40 + 8;

export function OutboxScrollView({
  followEndOnShrink,
  ...props
}: Omit<KeyboardAwareScrollViewProps, "onLayout"> & { readonly followEndOnShrink?: boolean }) {
  const scroll = useRef<KeyboardAwareScrollViewRef>(null);
  const lastHeight = useRef(0);
  return (
    <KeyboardAwareScrollView
      {...props}
      ref={scroll}
      onLayout={({ nativeEvent: { layout } }) => {
        // Android FormSheet resizes its own dialog window outside the activity's keyboard provider.
        if (Platform.OS === "android" && followEndOnShrink && layout.height < lastHeight.current) {
          scroll.current?.scrollToEnd({ animated: false });
        }
        lastHeight.current = layout.height;
      }}
      bottomOffset={REPLY_CLEARANCE}
      keyboardShouldPersistTaps="handled"
    />
  );
}

/** One-tap and free-form "Other" answers for an Outbox question. Picking another option changes the answer. */
export function OutboxQuestionChoices(props: {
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
    serverEnvironment.projectHubOutboxAnswer.permissionAtom(props.environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.projectHubOutboxAnswer, {
    reportFailure: false,
  });
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const [localDraft, setLocalDraft] = useState<OutboxCustomReplyDraft | undefined>(undefined);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const choices = outboxQuestionChoices(props.message);
  const hasChoices = choices.length > 0;
  const isClosedStatus =
    props.message.status === "dismissed" || props.message.status === "suppressed";

  const supportsCustomAnswer = props.supportsCustomAnswer === true;
  const supportsOptionlessReply = props.supportsOptionlessReply === true;
  const canReplyCustom = hasChoices ? supportsCustomAnswer : supportsOptionlessReply;
  const draft = props.onCustomReplyDraftChange !== undefined ? props.customReplyDraft : localDraft;
  const setDraft = (next: OutboxCustomReplyDraft | undefined) => {
    if (props.onCustomReplyDraftChange !== undefined) {
      props.onCustomReplyDraftChange(next);
    } else {
      setLocalDraft(next);
    }
  };

  const otherOpen = canReplyCustom && draft?.open === true;
  const canOpenOptionlessReply =
    !hasChoices && supportsOptionlessReply && canAnswer && !isClosedStatus;
  if (!hasChoices && !canOpenOptionlessReply && !otherOpen && props.message.answer == null) {
    return null;
  }

  const otherDraft = draft?.text ?? "";
  const customAnswerSelected = isCustomOutboxAnswer(props.message.answer);
  const trimmedOtherDraft = otherDraft.trim();
  const otherUnchanged = customAnswerSelected && trimmedOtherDraft === props.message.answer?.label;
  const canSendOther =
    canReplyCustom &&
    canAnswer &&
    pendingOptionId === null &&
    trimmedOtherDraft.length > 0 &&
    trimmedOtherDraft.length <= MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS &&
    !otherUnchanged;

  const reportAnswerFailure = (result: Awaited<ReturnType<typeof answer>>) => {
    if (result._tag !== "Failure") return;
    const staleCode = outboxAnswerStaleCode(result.cause);
    if (staleCode === "conflict") {
      const description = gt`This question was already answered while you were typing. Review the latest answer before replying again.`;
      setErrorNotice(description);
      const currentRevision = outboxMessageAnswerRevision(props.message);
      if (
        draft !== undefined &&
        currentRevision !== undefined &&
        currentRevision !== draft.expectedRevision
      ) {
        setDraft({ ...draft, expectedRevision: currentRevision });
      }
      Dialog.alert(gt`Question already answered`, description);
      return;
    }
    if (staleCode === "not_found") {
      const description = gt`This question was dismissed before your reply was sent.`;
      setErrorNotice(description);
      Dialog.alert(gt`Question no longer available`, description);
      return;
    }
    const description = formatEnvironmentQueryError(result.cause, resolveMessage);
    setErrorNotice(description);
    Dialog.alert(gt`Could not send your answer`, description);
  };

  const choose = async (optionId: string) => {
    setPendingOptionId(optionId);
    const result = await answer({
      environmentId: props.environmentId,
      input: { projectId: props.message.projectId, messageId: props.message.id, optionId },
    });
    setPendingOptionId(null);
    if (result._tag === "Success") {
      setErrorNotice(null);
      setDraft(undefined);
      props.onAnswered?.(result.value);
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
      text: customAnswerSelected ? (props.message.answer?.label ?? "") : "",
      expectedRevision: outboxMessageAnswerRevision(props.message),
    });
  };

  const submitOther = async () => {
    if (!canSendOther) return;
    const expectedRevision = draft?.expectedRevision ?? outboxMessageAnswerRevision(props.message);
    setPendingOptionId(PROJECT_OUTBOX_OTHER_OPTION_ID);
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        projectId: props.message.projectId,
        messageId: props.message.id,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: trimmedOtherDraft,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    });
    setPendingOptionId(null);
    if (result._tag === "Success") {
      setErrorNotice(null);
      setDraft(undefined);
      props.onAnswered?.(result.value);
    } else {
      reportAnswerFailure(result);
    }
  };

  return (
    <View className="gap-2">
      {hasChoices ? (
        <View className="flex-row flex-wrap gap-2">
          {choices.map((choice) => (
            <Chip
              key={choice.id}
              label={choice.label}
              size="small"
              selected={choice.selected}
              {...(choice.selected ? { icon: "checkmark.circle.fill" as const } : {})}
              {...(choice.recommended ? { trailingIcon: "star.fill" as const } : {})}
              accessibilityLabel={
                choice.recommended ? gt`${{ label: choice.label }}, recommended` : choice.label
              }
              disabled={!canAnswer || pendingOptionId !== null}
              onPress={() => {
                if (!choice.selected) void choose(choice.id);
              }}
            />
          ))}
          {supportsCustomAnswer ? (
            <Chip
              label={gt({ context: "free-form answer option for Coordinator question" })`Other…`}
              size="small"
              selected={customAnswerSelected || otherOpen}
              icon={customAnswerSelected ? "checkmark.circle.fill" : "ellipsis.bubble"}
              disabled={!canAnswer || pendingOptionId !== null}
              onPress={toggleOther}
            />
          ) : null}
        </View>
      ) : canOpenOptionlessReply && !otherOpen && props.message.answer == null ? (
        <View className="flex-row flex-wrap gap-2">
          <Chip
            label={gt({ context: "open inline reply composer on outbox card" })`Reply`}
            size="small"
            icon="ellipsis.bubble"
            disabled={pendingOptionId !== null}
            onPress={toggleOther}
          />
        </View>
      ) : null}

      {otherOpen ? (
        <View className="gap-2 rounded-xl border border-border-subtle bg-screen p-2.5">
          <AppTextInput
            accessibilityLabel={
              hasChoices
                ? gt`Custom reply to Coordinator question`
                : gt`Reply to Coordinator message`
            }
            autoFocus
            multiline
            numberOfLines={2}
            maxLength={MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS}
            value={otherDraft}
            editable={canAnswer && pendingOptionId === null}
            onChangeText={(text) => {
              setErrorNotice(null);
              setDraft({
                open: true,
                text,
                expectedRevision:
                  draft?.expectedRevision ?? outboxMessageAnswerRevision(props.message),
              });
            }}
            placeholder={
              hasChoices
                ? gt`Write a custom reply or ask to discuss tradeoffs…`
                : gt`Write a reply to the Coordinator…`
            }
            textAlignVertical="top"
            className="min-h-16"
          />
          {errorNotice !== null || props.message.status === "dismissed" ? (
            <Text accessibilityRole="alert" textRole="caption" className="text-danger">
              {errorNotice ?? gt`This question was dismissed before your reply was sent.`}
            </Text>
          ) : null}
          <View className="flex-row justify-end gap-2">
            <Button
              label={gt`Cancel`}
              tone="secondary"
              size="compact"
              disabled={pendingOptionId !== null}
              onPress={() => {
                setErrorNotice(null);
                setDraft(undefined);
              }}
            />
            <Button
              label={
                pendingOptionId === PROJECT_OUTBOX_OTHER_OPTION_ID
                  ? gt`Sending…`
                  : gt({ context: "submit custom outbox reply" })`Send reply`
              }
              tone="primary"
              size="compact"
              disabled={!canSendOther}
              loading={pendingOptionId === PROJECT_OUTBOX_OTHER_OPTION_ID}
              onPress={() => void submitOther()}
            />
          </View>
        </View>
      ) : null}

      {props.message.answer ? (
        hasChoices ? (
          <Text textRole="caption" className="text-foreground-muted">
            {customAnswerSelected ? (
              <T>
                Answered: “<Var>{props.message.answer.label}</Var>”. Pick an option or edit your
                reply to change it.
              </T>
            ) : (
              <T>Answered. Pick another option to change your answer.</T>
            )}
          </Text>
        ) : (
          <View className="gap-1.5">
            <Text textRole="caption" className="text-foreground-muted">
              <T context="recorded inline reply on optionless outbox card">
                Replied: “<Var>{props.message.answer.label}</Var>”
              </T>
            </Text>
            {canOpenOptionlessReply && !otherOpen ? (
              <View className="flex-row flex-wrap gap-2">
                <Chip
                  label={gt({
                    context: "edit recorded inline reply on optionless outbox card",
                  })`Edit reply`}
                  size="small"
                  icon="ellipsis.bubble"
                  disabled={pendingOptionId !== null}
                  onPress={toggleOther}
                />
              </View>
            ) : null}
          </View>
        )
      ) : null}
    </View>
  );
}

const EMPTY_OUTBOX_DRAFTS: ReadonlyMap<string, OutboxCustomReplyDraft> = new Map();

/** Unanswered Outbox questions, docked above the Coordinator thread. */
export function CoordinatorOutboxQuestions(props: {
  readonly environmentId: EnvironmentId;
  readonly outbox: ReadonlyArray<ProjectOutboxMessage>;
  readonly snapshot?:
    | Pick<ProjectHubSnapshot, "tasks" | "config" | "supportsReviewRoundGrant">
    | undefined;
  readonly supportsCustomAnswer?: boolean | undefined;
  readonly supportsOptionlessReply?: boolean | undefined;
  readonly customDraftsById?: ReadonlyMap<string, OutboxCustomReplyDraft> | undefined;
  readonly onCustomDraftChange?:
    | ((
        messageId: string,
        next: OutboxCustomReplyDraft | undefined,
        message?: ProjectOutboxMessage,
      ) => void)
    | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const canDismiss = useAtomValue(
    serverEnvironment.projectHubOutboxDismiss.permissionAtom(props.environmentId),
  );
  const canGrantReviewRound =
    useAtomValue(
      serverEnvironment.projectHubGrantReviewRound.permissionAtom(props.environmentId),
    ) && props.snapshot?.supportsReviewRoundGrant === true;
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss, {
    reportFailure: false,
  });
  const grantReviewRound = useAtomCommand(serverEnvironment.projectHubGrantReviewRound, {
    reportFailure: false,
  });
  const [collapsedLeadId, setCollapsedLeadId] = useState<string | null>(null);
  const [busyDismissId, setBusyDismissId] = useState<string | null>(null);
  const [busyGrantTaskIds, setBusyGrantTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedBodyIds, setExpandedBodyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localCustomDraftsById, setLocalCustomDraftsById] = useState<
    ReadonlyMap<string, OutboxCustomReplyDraft>
  >(() => new Map());

  const customDraftsById =
    props.onCustomDraftChange !== undefined
      ? (props.customDraftsById ?? EMPTY_OUTBOX_DRAFTS)
      : localCustomDraftsById;

  const retainedMessageIds = new Set<string>();
  for (const [id, draft] of customDraftsById) {
    if (draft.open || draft.text.trim().length > 0) {
      retainedMessageIds.add(id);
    }
  }
  const questions = openOutboxQuestions(props.outbox, retainedMessageIds);
  if (questions.length === 0) return null;

  const leadQuestion = questions[0]!;
  const isCollapsed = collapsedLeadId === leadQuestion.id;

  const setCustomDraft = (
    messageId: string,
    next: OutboxCustomReplyDraft | undefined,
    message?: ProjectOutboxMessage,
  ) => {
    if (props.onCustomDraftChange !== undefined) {
      props.onCustomDraftChange(messageId, next, message);
      return;
    }
    setLocalCustomDraftsById((prev) => {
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

  const handleDismiss = async (message: ProjectOutboxMessage) => {
    if (!canDismiss) return;
    setBusyDismissId(message.id);
    const result = await dismissOutbox({
      environmentId: props.environmentId,
      input: { projectId: message.projectId, messageId: message.id },
    });
    setBusyDismissId(null);
    if (result._tag === "Success") {
      setCustomDraft(message.id, undefined);
    } else {
      Dialog.alert(
        gt`Could not dismiss message`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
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
      environmentId: props.environmentId,
      input: { projectId, taskId, rounds: 1 },
    }).finally(() => {
      setBusyGrantTaskIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    });
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to grant review round`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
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
    <View className="shrink-0 overflow-hidden border-b border-border-subtle bg-card">
      <View className="flex-row items-center justify-between gap-2 px-3 py-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: !isCollapsed }}
          accessibilityLabel={
            isCollapsed ? gt`Expand Coordinator question` : gt`Collapse Coordinator question`
          }
          hitSlop={6}
          onPress={handleToggleCollapse}
          className="min-w-0 flex-1 flex-row items-center justify-between gap-2 active:opacity-70"
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <SymbolView
              name="questionmark.bubble"
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            {isCollapsed ? (
              <Text
                textRole="footnote"
                numberOfLines={1}
                className="min-w-0 flex-1 font-t3-medium text-foreground"
              >
                {leadQuestion.title}
              </Text>
            ) : (
              <Text textRole="caption" className="text-foreground-muted">
                <T>The Coordinator is asking</T>
              </Text>
            )}
            {questions.length > 1 ? (
              <View className="rounded-full bg-subtle px-1.5 py-0.5">
                <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                  {questions.length}
                </Text>
              </View>
            ) : null}
          </View>

          <View className="shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2 py-1">
            <SymbolView
              name={isCollapsed ? "chevron.down" : "chevron.up"}
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              {isCollapsed ? (
                <T context="expand collapsed Coordinator question banner">Expand</T>
              ) : (
                <T context="collapse Coordinator question banner">Collapse</T>
              )}
            </Text>
          </View>
        </Pressable>

        {questions.length === 1 && canDismiss && leadQuestion.status !== "dismissed" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss question`}
            disabled={busyDismissId === leadQuestion.id}
            hitSlop={6}
            onPress={() => void handleDismiss(leadQuestion)}
            className={
              busyDismissId === leadQuestion.id
                ? "shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2 py-1 opacity-45"
                : "shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2 py-1 active:opacity-70"
            }
          >
            <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              <T>Dismiss</T>
            </Text>
          </Pressable>
        ) : null}
      </View>

      {!isCollapsed ? (
        <View className="max-h-56 overflow-hidden">
          <OutboxScrollView
            enabled={customDraftsById.size > 0}
            nestedScrollEnabled
            scrollsToTop={false}
            className="grow-0"
            contentContainerClassName="gap-3 px-3 pb-2.5 pt-1"
          >
            {questions.map((message) => {
              const trimmedBody = message.body.trim();
              const longBody = isLongCoordinatorQuestionBody(trimmedBody);
              const bodyExpanded = expandedBodyIds.has(message.id);
              const cappedTask = canGrantReviewRound
                ? findReviewCappedTaskForOutboxMessage(message, props.snapshot)
                : null;
              return (
                <View key={message.id} className="gap-1.5">
                  <View className="flex-row items-start justify-between gap-2">
                    <Text
                      textRole="footnote"
                      className="min-w-0 flex-1 font-t3-semibold text-foreground"
                    >
                      {message.title}
                    </Text>
                    {questions.length > 1 && canDismiss && message.status !== "dismissed" ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Dismiss ${{ title: message.title }}`}
                        disabled={busyDismissId === message.id}
                        hitSlop={6}
                        onPress={() => void handleDismiss(message)}
                        className={
                          busyDismissId === message.id
                            ? "flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5 opacity-45"
                            : "flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5 active:opacity-70"
                        }
                      >
                        <SymbolView
                          name="xmark"
                          size={11}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                          <T>Dismiss</T>
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {trimmedBody.length > 0 ? (
                    <View className="gap-1">
                      <Text
                        textRole="caption"
                        numberOfLines={longBody && !bodyExpanded ? 3 : undefined}
                        className="text-foreground-muted"
                      >
                        {message.body}
                      </Text>
                      {longBody ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => toggleBodyExpanded(message.id)}
                          className="self-start active:opacity-70"
                        >
                          <Text textRole="caption" className="font-t3-medium text-primary-text">
                            {bodyExpanded ? <T>Show less</T> : <T>Read more</T>}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  <OutboxQuestionChoices
                    environmentId={props.environmentId}
                    message={message}
                    supportsCustomAnswer={props.supportsCustomAnswer}
                    supportsOptionlessReply={props.supportsOptionlessReply}
                    customReplyDraft={customDraftsById.get(message.id)}
                    onCustomReplyDraftChange={(next) => setCustomDraft(message.id, next, message)}
                  />
                  {cappedTask !== null ? (
                    <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                      <Chip
                        label={
                          busyGrantTaskIds.has(cappedTask.task.id)
                            ? gt`Granting…`
                            : gt({
                                context: "grant extra review round on outbox card",
                              })`+1 review round`
                        }
                        icon="plus"
                        size="small"
                        disabled={busyGrantTaskIds.has(cappedTask.task.id)}
                        onPress={() =>
                          void handleGrantReviewRound(cappedTask.task.id, message.projectId)
                        }
                      />
                    </View>
                  ) : null}
                </View>
              );
            })}
          </OutboxScrollView>
        </View>
      ) : null}
    </View>
  );
}
