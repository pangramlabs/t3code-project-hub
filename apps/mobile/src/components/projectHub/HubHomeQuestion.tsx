import { formatHomeBodyPreview } from "@t3tools/client-runtime/project-hub-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubHomeQuestion,
} from "@t3tools/contracts/projectHub";
import { useGT, useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { cn } from "../../lib/cn";
import { ProjectFavicon } from "../ProjectFavicon";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Chip } from "../ui/Chip";
import { alert } from "../ui/Dialog";
import { formatHubTimestamp } from "./projectHubUtils";
import type { HomeStore } from "./useHubHome";

export type HubQuestionProject = Pick<
  EnvironmentProject,
  "environmentId" | "title" | "workspaceRoot" | "faviconPath" | "projectIcon"
>;

export function HomeAction(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: "primary" | "muted";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-11 max-w-full shrink justify-center px-2 active:opacity-70 disabled:opacity-50"
    >
      <Text
        textRole="footnote"
        className={cn(
          "font-t3-medium",
          props.tone === "muted" ? "text-foreground-muted" : "text-primary-text",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function HubHomeQuestion({
  home,
  project,
  hubLabel,
  projectRef,
  question,
  onOpen,
}: {
  home: HomeStore;
  project?: HubQuestionProject;
  hubLabel?: string;
  projectRef: ScopedProjectRef;
  question: ProjectHubHomeQuestion;
  onOpen: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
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
  const preview = formatHomeBodyPreview(question.bodyPreview);
  const age = formatHubTimestamp(question.createdAt, resolveMessage);
  const send = async (id: string) => {
    await home.send(target, id);
    if (home.answer(target).kind === "editing") {
      alert(gt`Could not send your answer`);
    }
  };
  return (
    <View
      className="gap-2 border-border-subtle py-3"
      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          onPress={onOpen}
          hitSlop={8}
          className="min-h-8 min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-70"
        >
          {project ? (
            <ProjectFavicon
              environmentId={project.environmentId}
              projectTitle={project.title}
              workspaceRoot={project.workspaceRoot}
              faviconPath={project.faviconPath}
              projectIcon={project.projectIcon}
              size={16}
            />
          ) : null}
          {hubLabel ? (
            <Text
              textRole="caption"
              numberOfLines={1}
              className="shrink font-t3-medium text-foreground-muted"
            >
              {hubLabel}
            </Text>
          ) : null}
          {age ? (
            <Text textRole="caption" className="shrink-0 text-foreground-muted">
              {hubLabel ? `· ${age}` : age}
            </Text>
          ) : null}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={onOpen}
          hitSlop={8}
          className="min-h-8 shrink-0 flex-row items-center gap-0.5 pl-2 active:opacity-70"
        >
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {gt`Open in Hub`}
          </Text>
          <SymbolView name="arrow.up.right" size={11} tintColorClassName="accent-chevron" />
        </Pressable>
      </View>
      <View className="gap-1">
        <Text textRole="body" className="font-t3-semibold text-foreground">
          {question.title}
        </Text>
        {preview || question.truncated ? (
          <Text selectable numberOfLines={3} textRole="footnote" className="text-foreground-muted">
            {preview}
            {question.truncated ? "…" : null}
          </Text>
        ) : null}
      </View>
      {answer.kind === "acknowledged" ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Sent`}
        </Text>
      ) : review || question.action.kind === "openHub" || (answer.kind === "idle" && !editable) ? (
        review || draft ? (
          <View className="gap-1">
            {review ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {stale
                  ? gt`Question no longer available`
                  : gt`Check the Inbox to see if your reply was sent.`}
              </Text>
            ) : null}
            {draft ? <Text selectable>{draft}</Text> : null}
          </View>
        ) : null
      ) : (
        <>
          <View className="flex-row flex-wrap gap-2 pt-0.5">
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
                  tone="muted"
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
        </>
      )}
    </View>
  );
}
