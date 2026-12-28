import {
  formatHomeBodyPreview,
  type createProjectHubHome,
} from "@t3tools/client-runtime/project-hub-home";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubHomeQuestion,
} from "@t3tools/contracts/projectHub";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, MessageSquareIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export type HubHome = ReturnType<typeof createProjectHubHome>;

export function HubHomeQuestion({
  home,
  projectRef,
  name,
  question,
  retain,
  missing,
}: {
  home: HubHome;
  projectRef: ScopedProjectRef;
  name: string;
  question: ProjectHubHomeQuestion;
  retain: () => void;
  missing: boolean;
}) {
  const gt = useGT();
  const editor = useRef<HTMLTextAreaElement>(null);
  const target = { ...projectRef, messageId: question.id, answerRevision: question.answerRevision };
  const answer = useSyncExternalStore(home.subscribe, () => home.answer(target));
  const canAnswer = useSyncExternalStore(home.subscribe, () => home.canAnswer(target));
  const [rejected, setRejected] = useState<ReturnType<HubHome["answer"]>>();
  const sending = answer.kind === "sending";
  const draft = "draft" in answer ? answer.draft : "";
  const changed =
    answer.kind === "stale" ||
    ("revision" in answer && answer.revision !== question.answerRevision);
  const review = missing || changed || answer.kind === "uncertain";
  const other = draft.length > 0 || (answer.kind === "editing" && rejected !== answer);
  const discard = () => home.discardAfterReview(target);
  const send = async (optionId: string) => {
    if (!canAnswer) return;
    retain();
    editor.current?.focus();
    await home.send(target, optionId);
    const result = home.answer(target);
    if (result.kind === "editing") setRejected(result);
  };
  const canSubmit = canAnswer && draft.trim().length > 0;
  const preview = formatHomeBodyPreview(question.bodyPreview);

  return (
    <article className="flex min-w-0 flex-col gap-2 py-3 wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="font-medium">{name}</span>
        <Link
          to="/project-hub/$environmentId/$projectId"
          params={projectRef}
          search={{ tab: "inbox" }}
          className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
        >
          <T>Open in Hub</T>
          <ArrowUpRightIcon aria-hidden className="size-3" />
        </Link>
      </div>
      <div>
        <h3 className="text-sm font-medium">{question.title}</h3>
        {preview || question.truncated ? (
          <p className="mt-1 line-clamp-3 text-sm whitespace-pre-wrap text-muted-foreground">
            {preview}
            {question.truncated ? "…" : null}
          </p>
        ) : null}
      </div>
      {question.action.kind === "inline" && !review && answer.kind !== "acknowledged" ? (
        <div role="group" aria-label={gt`Answer options`} className="flex flex-wrap gap-1.5">
          {question.action.options.map((option) => (
            <Button
              key={option.id}
              size="sm-multiline"
              variant="outline"
              className="max-w-full"
              disabled={!canAnswer}
              onClick={() => void send(option.id)}
            >
              <span className="min-w-0 text-left wrap-anywhere">{option.label}</span>
              {option.recommended ? (
                <Badge size="sm" variant="info">
                  <T>Recommended</T>
                </Badge>
              ) : null}
            </Button>
          ))}
          <Button
            size="sm-multiline"
            variant={other ? "default" : "outline"}
            aria-expanded={other}
            disabled={!canAnswer}
            onClick={() => {
              if (other) return editor.current?.focus();
              retain();
              home.edit(target, "");
            }}
          >
            <MessageSquareIcon />
            <T context="free-form answer option for Coordinator question">Other…</T>
          </Button>
        </div>
      ) : null}
      {other ? (
        <Textarea
          ref={editor}
          size="sm"
          rows={2}
          autoFocus
          aria-label={gt`Custom reply to Coordinator question`}
          maxLength={MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS}
          readOnly={sending || review}
          value={draft}
          onChange={(event) => home.edit(target, event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (canSubmit) void send(PROJECT_OUTBOX_OTHER_OPTION_ID);
            }
          }}
        />
      ) : null}
      {review || rejected === answer || sending || answer.kind === "acknowledged" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {sending ? (
            <T>Sending…</T>
          ) : answer.kind === "acknowledged" ? (
            <T>Sent</T>
          ) : answer.kind === "uncertain" ? (
            <T>Check the Inbox to see if your reply arrived.</T>
          ) : changed ? (
            <T>This question changed. Review it in the Inbox.</T>
          ) : missing ? (
            <T>Review this question in the Inbox.</T>
          ) : (
            gt`Could not send your answer`
          )}
        </p>
      ) : null}
      {other || review ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="xs" variant="ghost" disabled={sending} onClick={discard}>
            {review ? draft ? <T>Discard draft</T> : <T>Dismiss</T> : <T>Cancel</T>}
          </Button>
          {!review ? (
            <Button
              size="xs"
              disabled={!canSubmit}
              onClick={() => void send(PROJECT_OUTBOX_OTHER_OPTION_ID)}
            >
              <T context="submit custom outbox reply">Send reply</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
