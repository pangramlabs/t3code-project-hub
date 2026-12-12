import {
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubHomeQuestion,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Chip } from "../ui/Chip";
import { alert } from "../ui/Dialog";
import type { HomeStore } from "./useHubHome";

export function HomeAction(props: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-11 max-w-full shrink justify-center px-2 active:opacity-70 disabled:opacity-50"
    >
      <Text textRole="footnote" className="font-t3-medium text-primary-text">
        {props.label}
      </Text>
    </Pressable>
  );
}

export function HubHomeQuestion({
  home,
  projectRef,
  question,
  onOpen,
}: {
  home: HomeStore;
  projectRef: ScopedProjectRef;
  question: ProjectHubHomeQuestion;
  onOpen: () => void;
}) {
  const gt = useGT();
  const target = { ...projectRef, messageId: question.id, answerRevision: question.answerRevision };
  const answer = useSyncExternalStore(home.subscribe, () => home.answer(target));
  const allowed = useSyncExternalStore(home.subscribe, () => home.canAnswer(target));
  const editable = useSyncExternalStore(home.subscribe, () => home.canEdit(target));
  const stale =
    answer.kind === "stale" ||
    (answer.kind === "editing" && answer.revision !== question.answerRevision);
  const draft = "draft" in answer ? answer.draft : "";
  const sending = answer.kind === "sending";
  const review = stale || answer.kind === "uncertain";
  const send = async (id: string) => {
    await home.send(target, id);
    if (home.answer(target).kind === "editing") {
      alert(gt`Could not send your answer`);
    }
  };
  return (
    <View
      className="gap-1 border-border-subtle py-3"
      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <Text textRole="body" className="font-t3-medium">
        {question.title}
      </Text>
      {question.bodyPreview || question.truncated ? (
        <Text selectable textRole="footnote">
          {question.bodyPreview}
          {question.truncated ? "…" : null}
        </Text>
      ) : null}
      {answer.kind === "acknowledged" ? (
        <Text textRole="footnote">{gt`Sent`}</Text>
      ) : review || question.action.kind === "openHub" || (answer.kind === "idle" && !editable) ? (
        <>
          {review ? (
            <Text textRole="footnote" className="text-warning">
              {stale
                ? gt`Question no longer available`
                : gt`Check the Inbox to see if your reply was sent.`}
            </Text>
          ) : null}
          {draft ? <Text selectable>{draft}</Text> : null}
          <HomeAction label={gt`Open in Hub`} onPress={onOpen} />
        </>
      ) : (
        <>
          <View className="flex-row flex-wrap gap-2">
            {question.action.options.map((option) => (
              <Chip
                key={option.id}
                label={option.label}
                size="small"
                {...(option.recommended ? { trailingIcon: "star.fill" as const } : {})}
                accessibilityLabel={
                  option.recommended ? gt`${{ label: option.label }}, recommended` : option.label
                }
                disabled={!allowed || answer.kind !== "idle"}
                onPress={() => void send(option.id)}
              />
            ))}
            {answer.kind === "idle" ? (
              <Chip
                label={gt({ context: "free-form answer option for Coordinator question" })`Other…`}
                size="small"
                icon="ellipsis.bubble"
                disabled={!allowed}
                onPress={() => home.edit(target, "")}
              />
            ) : null}
          </View>
          {answer.kind === "editing" ||
          (sending && answer.input.optionId === PROJECT_OUTBOX_OTHER_OPTION_ID) ? (
            <>
              <AppTextInput
                autoFocus
                multiline
                maxLength={MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS}
                accessibilityLabel={gt`Custom reply to Coordinator question`}
                placeholder={gt`Write a custom reply or ask to discuss tradeoffs…`}
                style={{ height: 64 }}
                editable={!sending}
                value={draft}
                onChangeText={(value) => home.edit(target, value)}
              />
              <View className="flex-row justify-end">
                <HomeAction
                  label={gt`Cancel`}
                  disabled={sending}
                  onPress={() => home.discardAfterReview(target)}
                />
                <HomeAction
                  label={
                    sending
                      ? gt`Sending…`
                      : gt({ context: "submit custom outbox reply" })`Send reply`
                  }
                  disabled={!allowed || !draft.trim()}
                  onPress={() => void send(PROJECT_OUTBOX_OTHER_OPTION_ID)}
                />
              </View>
            </>
          ) : null}
          {question.truncated ? <HomeAction label={gt`Open in Hub`} onPress={onOpen} /> : null}
        </>
      )}
    </View>
  );
}
