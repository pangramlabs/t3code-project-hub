import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  ProjectHubRequestError,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-questions");
const answerSpy = vi.fn();
const dismissSpy = vi.fn();
const grantReviewRoundSpy = vi.fn();
const permission = vi.hoisted(() => ({
  canAnswer: true,
  canDismiss: true,
  canGrantReviewRound: true,
}));
const nextAnswerResult = vi.hoisted(() => ({
  current: null as
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }
    | null,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const deny = Atom.make(false);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubOutboxAnswer: {
        ...actual.serverEnvironment.projectHubOutboxAnswer,
        __mockKind: "answer",
        permissionAtom: () => (permission.canAnswer ? allow : deny),
      } as never,
      projectHubOutboxDismiss: {
        ...actual.serverEnvironment.projectHubOutboxDismiss,
        __mockKind: "dismiss",
        permissionAtom: () => (permission.canDismiss ? allow : deny),
      } as never,
      projectHubGrantReviewRound: {
        ...actual.serverEnvironment.projectHubGrantReviewRound,
        __mockKind: "grantReviewRound",
        permissionAtom: () => (permission.canGrantReviewRound ? allow : deny),
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "dismiss") {
      dismissSpy(payload);
      return { _tag: "Success" as const, value: {} };
    }
    if (cmd?.__mockKind === "grantReviewRound") {
      grantReviewRoundSpy(payload);
      return { _tag: "Success" as const, value: {} };
    }
    answerSpy(payload);
    if (nextAnswerResult.current !== null) {
      const result = nextAnswerResult.current;
      nextAnswerResult.current = null;
      return result;
    }
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { CoordinatorOutboxQuestions, OutboxQuestionChoices } from "./OutboxQuestion";

const question = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage => ({
  id: "q1",
  projectId: ProjectId.make("proj-questions"),
  level: "attention",
  title: "Flaky upload test: which fix?",
  body: "The worker found two fixes.",
  dedupeKey: null,
  sourceRunId: null,
  relatedTaskId: null,
  relatedArtifactId: null,
  status: "delivered",
  options: [
    { id: "timeout", label: "Raise the timeout" },
    { id: "mock", label: "Mock the S3 client", recommended: true },
  ],
  answer: null,
  createdAt: "2026-11-29T12:00:00.000Z",
  deliveredAt: "2026-11-29T12:00:00.000Z",
  readAt: null,
  ...overrides,
});

it("answers an open question from the Coordinator pane in one tap", async () => {
  answerSpy.mockClear();
  await using _screen = await render(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      outbox={[question(), question({ id: "plain", title: "FYI", options: undefined })]}
    />,
  );

  await expect.element(page.getByText("The Coordinator is asking")).toBeVisible();
  await expect.element(page.getByText("FYI")).not.toBeInTheDocument();
  await page.getByRole("button", { name: /Mock the S3 client/ }).click();

  expect(answerSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: "proj-questions", messageId: "q1", optionId: "mock" },
  });
});

it("shows the answer and lets the user change it", async () => {
  answerSpy.mockClear();
  await using _screen = await render(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      message={question({
        status: "read",
        answer: {
          optionId: "timeout",
          label: "Raise the timeout",
          answeredAt: "2026-11-29T12:05:00.000Z",
        },
      })}
    />,
  );

  const chosen = page.getByRole("button", { name: /Raise the timeout/ });
  await expect.element(chosen).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("Answered. Pick another option to change your answer."))
    .toBeVisible();

  await chosen.click();
  expect(answerSpy).not.toHaveBeenCalled();

  await page.getByRole("button", { name: /Mock the S3 client/ }).click();
  expect(answerSpy).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ optionId: "mock" }) }),
  );
});

it("keeps every choice disabled on a client that cannot answer", async () => {
  answerSpy.mockClear();
  permission.canAnswer = false;
  try {
    await using _screen = await render(
      <OutboxQuestionChoices environmentId={ENV_ID} message={question()} />,
    );
    const choice = page.getByRole("button", { name: /Mock the S3 client/ });
    await expect.element(choice).toBeDisabled();
    await expect.element(page.getByRole("button", { name: /Raise the timeout/ })).toBeDisabled();
    expect(answerSpy).not.toHaveBeenCalled();
  } finally {
    permission.canAnswer = true;
  }
});

it("wraps a long choice inside a narrow pane", async () => {
  const label = `Roll back the release and ${"re-run every migration ".repeat(6)}`.trim();
  const unbroken = `release_${"candidate_".repeat(8)}2026_11_29`;
  await using screen = await render(
    <div style={{ width: 240 }}>
      <OutboxQuestionChoices
        environmentId={ENV_ID}
        message={question({
          options: [
            { id: "long", label },
            { id: "unbroken", label: unbroken },
            { id: "short", label: "Keep" },
          ],
        })}
      />
    </div>,
  );
  const choice = page.getByRole("button", { name: label });
  await expect.element(choice).toBeVisible();
  const group = screen.container.querySelector<HTMLElement>('[role="group"]')!;
  expect(group.scrollWidth).toBeLessThanOrEqual(group.clientWidth);
  expect(choice.element().getBoundingClientRect().width).toBeLessThanOrEqual(240);
  const unbrokenChoice = page.getByRole("button", { name: unbroken }).element();
  expect(unbrokenChoice.scrollWidth).toBeLessThanOrEqual(unbrokenChoice.clientWidth);
});

it("collapses, expands, and dismisses the Coordinator question banner without leaving chat", async () => {
  dismissSpy.mockClear();
  permission.canDismiss = true;
  await using _screen = await render(
    <CoordinatorOutboxQuestions environmentId={ENV_ID} outbox={[question()]} />,
  );

  await expect.element(page.getByText("The Coordinator is asking")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Mock the S3 client/ })).toBeVisible();

  await page.getByRole("button", { name: "Collapse Coordinator question" }).click();
  await expect
    .element(page.getByRole("button", { name: /Mock the S3 client/ }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Flaky upload test: which fix?")).toBeVisible();

  await page.getByRole("button", { name: "Expand Coordinator question" }).click();
  await expect.element(page.getByRole("button", { name: /Mock the S3 client/ })).toBeVisible();

  await page.getByRole("button", { name: "Dismiss question" }).click();
  expect(dismissSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: "proj-questions", messageId: "q1" },
  });
});

it("hides Dismiss on the Coordinator banner when the client lacks dismiss permission", async () => {
  permission.canDismiss = false;
  try {
    await using _screen = await render(
      <CoordinatorOutboxQuestions environmentId={ENV_ID} outbox={[question()]} />,
    );
    await expect
      .element(page.getByRole("button", { name: "Dismiss question" }))
      .not.toBeInTheDocument();
  } finally {
    permission.canDismiss = true;
  }
});

it("sends a free-form Other reply with expectedRevision and displays custom answers cleanly", async () => {
  answerSpy.mockClear();
  await using _screen = await render(
    <OutboxQuestionChoices environmentId={ENV_ID} message={question()} supportsCustomAnswer />,
  );

  await page.getByRole("button", { name: "Other…" }).click();
  const textarea = page.getByRole("textbox", { name: "Custom reply to Coordinator question" });
  await expect.element(textarea).toBeVisible();

  const sendButton = page.getByRole("button", { name: "Send reply" });
  await expect.element(sendButton).toBeDisabled();

  await userEvent.type(textarea, "Let's discuss timeout vs mock tradeoffs in chat first.");
  await expect.element(sendButton).toBeEnabled();
  await sendButton.click();

  expect(answerSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: "proj-questions",
      messageId: "q1",
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      customText: "Let's discuss timeout vs mock tradeoffs in chat first.",
      expectedRevision: 0,
    },
  });
});

it("hides the Other affordance on older hosts that do not advertise custom answer support", async () => {
  await using _screen = await render(
    <OutboxQuestionChoices environmentId={ENV_ID} message={question()} />,
  );
  await expect.element(page.getByRole("button", { name: /Mock the S3 client/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Other…" })).not.toBeInTheDocument();
});

it("shows a saved Other reply and pre-fills the composer when editing it", async () => {
  await using _screen = await render(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      supportsCustomAnswer
      message={question({
        status: "read",
        answerRevision: 2,
        answer: {
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          label: "Let's defer until after the release",
          answeredAt: "2026-11-29T12:10:00.000Z",
        },
      })}
    />,
  );

  await expect
    .element(
      page.getByText(
        "Answered: “Let's defer until after the release”. Pick an option or edit your reply to change it.",
      ),
    )
    .toBeVisible();
  const otherButton = page.getByRole("button", { name: "Other…" });
  await expect.element(otherButton).toHaveAttribute("aria-pressed", "true");
  await otherButton.click();

  const textarea = page.getByRole("textbox", { name: "Custom reply to Coordinator question" });
  await expect.element(textarea).toHaveValue("Let's defer until after the release");
  await expect.element(page.getByRole("button", { name: "Send reply" })).toBeDisabled();
});

it("captures expectedRevision when editing starts and surfaces conflicts without discarding draft", async () => {
  answerSpy.mockClear();
  const initialMessage = question({ answerRevision: 1 });
  await using screen = await render(
    <OutboxQuestionChoices environmentId={ENV_ID} message={initialMessage} supportsCustomAnswer />,
  );

  await page.getByRole("button", { name: "Other…" }).click();
  const textarea = page.getByRole("textbox", { name: "Custom reply to Coordinator question" });
  await userEvent.type(textarea, "Hold off until telemetry lands");

  // Simulate another device answering and incrementing answerRevision before this user submits.
  await screen.rerender(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      supportsCustomAnswer
      message={question({
        answerRevision: 2,
        status: "read",
        answer: {
          optionId: "mock",
          label: "Mock the S3 client",
          answeredAt: "2026-11-29T12:15:00.000Z",
        },
      })}
    />,
  );

  nextAnswerResult.current = {
    _tag: "Failure",
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "conflict",
        message: "this question was already answered",
      }),
    ),
  };

  await page.getByRole("button", { name: "Send reply" }).click();
  expect(answerSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: "proj-questions",
      messageId: "q1",
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      customText: "Hold off until telemetry lands",
      expectedRevision: 1,
    },
  });
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(textarea).toHaveValue("Hold off until telemetry lands");
});

it("preserves custom reply draft across banner collapse and expand and clears it on submit", async () => {
  answerSpy.mockClear();
  await using _screen = await render(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      outbox={[question({ answerRevision: 0 })]}
      supportsCustomAnswer
    />,
  );

  await page.getByRole("button", { name: "Other…" }).click();
  const textarea = page.getByRole("textbox", { name: "Custom reply to Coordinator question" });
  await userEvent.type(textarea, "Draft reply preserved across collapse");

  await page.getByRole("button", { name: "Collapse Coordinator question" }).click();
  await expect.element(textarea).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Expand Coordinator question" }).click();
  const restoredTextarea = page.getByRole("textbox", {
    name: "Custom reply to Coordinator question",
  });
  await expect.element(restoredTextarea).toBeVisible();
  await expect.element(restoredTextarea).toHaveValue("Draft reply preserved across collapse");

  await page.getByRole("button", { name: "Send reply" }).click();
  expect(answerSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: "proj-questions",
      messageId: "q1",
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      customText: "Draft reply preserved across collapse",
      expectedRevision: 0,
    },
  });
  await expect.element(restoredTextarea).not.toBeInTheDocument();
});

it("keeps an in-progress Coordinator reply draft visible across live answer and dismissal updates until cancelled", async () => {
  answerSpy.mockClear();
  await using screen = await render(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      outbox={[question({ answerRevision: 0 })]}
      supportsCustomAnswer
    />,
  );

  await page.getByRole("button", { name: "Other…" }).click();
  const textarea = page.getByRole("textbox", { name: "Custom reply to Coordinator question" });
  await userEvent.type(textarea, "My in-progress custom reply");

  // Live snapshot arrives after another device answered the question.
  await screen.rerender(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      supportsCustomAnswer
      outbox={[
        question({
          status: "read",
          answerRevision: 1,
          answer: {
            optionId: "mock",
            label: "Mock the S3 client",
            answeredAt: "2026-11-29T12:15:00.000Z",
            isCustom: false,
          },
        }),
      ]}
    />,
  );

  await expect.element(textarea).toBeVisible();
  await expect.element(textarea).toHaveValue("My in-progress custom reply");
  await expect
    .element(page.getByText("Answered. Pick another option to change your answer."))
    .toBeVisible();

  // Live snapshot arrives after another device dismissed the question.
  await screen.rerender(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      supportsCustomAnswer
      outbox={[
        question({
          status: "dismissed",
          answerRevision: 0,
          answer: null,
        }),
      ]}
    />,
  );

  await expect.element(textarea).toBeVisible();
  await expect.element(textarea).toHaveValue("My in-progress custom reply");
  await expect
    .element(page.getByText("This question was dismissed before your reply was sent."))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Dismiss question" }))
    .not.toBeInTheDocument();

  // Cancelling clears the draft and removes the dismissed question from the banner.
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByText("The Coordinator is asking")).not.toBeInTheDocument();
});

it("bounds banner height in a 240x260 pane so chat stays visible and wraps long unbroken body text without horizontal overflow", async () => {
  const longUnbrokenBody = `https://example.com/${"unbroken_segment_".repeat(16)}end`;
  await using screen = await render(
    <div style={{ width: 240, height: 260 }} className="flex flex-col overflow-hidden">
      <CoordinatorOutboxQuestions
        environmentId={ENV_ID}
        supportsCustomAnswer
        outbox={[
          question({
            id: "q-long",
            title: `Investigate_${"very_long_unbroken_title_".repeat(6)}`,
            body: longUnbrokenBody,
            createdAt: "2026-11-29T12:02:00.000Z",
          }),
          question({
            id: "q-second",
            title: "Second open question?",
            body: "Another pending choice for the Coordinator.",
            createdAt: "2026-11-29T12:01:00.000Z",
          }),
        ]}
      />
      <div data-testid="chat-area" className="min-h-0 flex-1 overflow-auto">
        Coordinator chat stays visible
      </div>
    </div>,
  );

  const banner = screen.container.querySelector<HTMLElement>(
    'section[aria-label="Coordinator questions"]',
  )!;
  const chatArea = screen.container.querySelector<HTMLElement>('[data-testid="chat-area"]')!;
  expect(banner.getBoundingClientRect().height).toBeLessThanOrEqual(120);
  expect(chatArea.getBoundingClientRect().height).toBeGreaterThan(100);

  await page.getByRole("button", { name: "Read more" }).click();
  expect(banner.scrollWidth).toBeLessThanOrEqual(banner.clientWidth);
  const bodyEl = page.getByText(longUnbrokenBody).element() as HTMLElement;
  expect(bodyEl.scrollWidth).toBeLessThanOrEqual(bodyEl.clientWidth);
  expect(chatArea.getBoundingClientRect().height).toBeGreaterThan(100);
});

it("renders +1 review round in CoordinatorOutboxQuestions for a capped related task", async () => {
  grantReviewRoundSpy.mockClear();
  permission.canGrantReviewRound = true;
  const projectId = ProjectId.make("proj-questions");
  const cappedTask = {
    id: "task-capped-banner",
    projectId,
    channelId: "chan-1",
    seq: 241,
    title: "Review capped banner task",
    description: "",
    status: "claimed" as const,
    priority: 1,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    targetEnvironmentId: null,
    reviewRound: 2,
    reviewBonusRounds: 0,
    createdByThreadId: null,
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    completedAt: null,
  };
  await using screen = await render(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      outbox={[question({ relatedTaskId: cappedTask.id })]}
      snapshot={{
        config: { reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true } } as never,
        tasks: [cappedTask],
        supportsReviewRoundGrant: true,
      }}
    />,
  );

  await page.getByRole("button", { name: "+1 review round" }).click();
  expect(grantReviewRoundSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId,
      taskId: cappedTask.id,
      rounds: 1,
    },
  });
  expect(screen.container).toBeTruthy();
});

it("hides +1 review round in CoordinatorOutboxQuestions when grant permission is denied", async () => {
  permission.canGrantReviewRound = false;
  try {
    const projectId = ProjectId.make("proj-questions");
    const cappedTask = {
      id: "task-capped-denied",
      projectId,
      channelId: "chan-1",
      seq: 241,
      title: "Review capped banner task (denied)",
      description: "",
      status: "claimed" as const,
      priority: 1,
      labels: [],
      dependsOn: [],
      claimedByThreadId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultArtifactIds: [],
      linkedPrUrl: null,
      linkedBranch: null,
      targetEnvironmentId: null,
      reviewRound: 2,
      reviewBonusRounds: 0,
      createdByThreadId: null,
      createdAt: "2026-12-11T10:00:00.000Z",
      updatedAt: "2026-12-11T10:00:00.000Z",
      completedAt: null,
    };
    await using _screen = await render(
      <CoordinatorOutboxQuestions
        environmentId={ENV_ID}
        outbox={[question({ relatedTaskId: cappedTask.id })]}
        snapshot={{
          config: { reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true } } as never,
          tasks: [cappedTask],
          supportsReviewRoundGrant: true,
        }}
      />,
    );

    await expect
      .element(page.getByRole("button", { name: "+1 review round" }))
      .not.toBeInTheDocument();
  } finally {
    permission.canGrantReviewRound = true;
  }
});

it("toggles inline Reply on an optionless card, submits, renders recorded reply, and edits with expectedRevision", async () => {
  answerSpy.mockClear();
  nextAnswerResult.current = null;
  const optionless = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage =>
    question({
      id: "notice-1",
      title: "Rollout brief ready",
      body: "Review the stage 2 checklist before deploying.",
      options: undefined,
      answer: undefined,
      ...overrides,
    });

  await using screen = await render(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      message={optionless()}
      supportsCustomAnswer
      supportsOptionlessReply
    />,
  );

  // Collapsed by default: flat Reply button visible, no textarea clutter.
  await expect.element(page.getByRole("button", { name: "Reply" })).toBeVisible();
  await expect
    .element(page.getByRole("textbox", { name: "Reply to Coordinator message" }))
    .not.toBeInTheDocument();

  await page.getByRole("button", { name: "Reply" }).click();
  const textarea = page.getByRole("textbox", { name: "Reply to Coordinator message" });
  await expect.element(textarea).toBeVisible();

  const sendButton = page.getByRole("button", { name: "Send reply" });
  await expect.element(sendButton).toBeDisabled();

  await userEvent.type(textarea, "Looks good, go ahead with stage 2.");
  await expect.element(sendButton).toBeEnabled();
  await sendButton.click();

  expect(answerSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: "proj-questions",
      messageId: "notice-1",
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      customText: "Looks good, go ahead with stage 2.",
      expectedRevision: 0,
    },
  });

  // Render updated card with persisted reply and verify Edit reply flow.
  await screen.rerender(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      supportsCustomAnswer
      supportsOptionlessReply
      message={optionless({
        status: "read",
        answerRevision: 1,
        answer: {
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          label: "Looks good, go ahead with stage 2.",
          answeredAt: "2026-12-15T10:01:00.000Z",
          isCustom: true,
        },
      })}
    />,
  );

  await expect
    .element(page.getByText("Replied: “Looks good, go ahead with stage 2.”"))
    .toBeVisible();
  await page.getByRole("button", { name: "Edit reply" }).click();

  const editTextarea = page.getByRole("textbox", { name: "Reply to Coordinator message" });
  await expect.element(editTextarea).toHaveValue("Looks good, go ahead with stage 2.");
  await expect.element(page.getByRole("button", { name: "Send reply" })).toBeDisabled();

  await userEvent.clear(editTextarea);
  await userEvent.type(editTextarea, "Hold until QA signs off.");
  await page.getByRole("button", { name: "Send reply" }).click();

  expect(answerSpy).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: "proj-questions",
      messageId: "notice-1",
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      customText: "Hold until QA signs off.",
      expectedRevision: 1,
    },
  });
});

it("surfaces mixed-version server errors inline on optionless cards without losing draft text and respects operate permission", async () => {
  answerSpy.mockClear();
  const optionless = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage =>
    question({
      id: "notice-err",
      title: "Rollout brief ready",
      body: "Review the stage 2 checklist before deploying.",
      options: undefined,
      answer: undefined,
      ...overrides,
    });
  nextAnswerResult.current = {
    _tag: "Failure",
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "invalid_request",
        message: "this message has no options to choose from",
      }),
    ),
  };

  try {
    await using screen = await render(
      <OutboxQuestionChoices
        environmentId={ENV_ID}
        message={optionless()}
        supportsCustomAnswer
        supportsOptionlessReply
      />,
    );

    await page.getByRole("button", { name: "Reply" }).click();
    const textarea = page.getByRole("textbox", { name: "Reply to Coordinator message" });
    await userEvent.type(textarea, "Draft that must survive an older host error");
    await page.getByRole("button", { name: "Send reply" }).click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("this message has no options to choose from");
    await expect.element(textarea).toHaveValue("Draft that must survive an older host error");

    // Without operate permission, Reply/Edit triggers stay hidden while a recorded reply remains readable.
    permission.canAnswer = false;
    await screen.rerender(
      <OutboxQuestionChoices
        environmentId={ENV_ID}
        supportsCustomAnswer
        supportsOptionlessReply
        message={optionless({
          status: "read",
          answerRevision: 1,
          answer: {
            optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
            label: "Recorded reply",
            answeredAt: "2026-12-15T10:02:00.000Z",
            isCustom: true,
          },
        })}
      />,
    );
    await expect.element(page.getByText("Replied: “Recorded reply”")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Edit reply" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Reply" })).not.toBeInTheDocument();
  } finally {
    permission.canAnswer = true;
    nextAnswerResult.current = null;
  }
});

it("hides Reply on optionless cards when supportsOptionlessReply is absent or false (.43 host) while keeping Other… on optioned cards", async () => {
  const optionless = question({
    id: "notice-legacy-host",
    title: "Status update",
    body: "Build finished cleanly.",
    options: undefined,
    answer: undefined,
  });

  await using screen = await render(
    <OutboxQuestionChoices environmentId={ENV_ID} message={optionless} supportsCustomAnswer />,
  );
  await expect.element(page.getByRole("button", { name: "Reply" })).not.toBeInTheDocument();

  await screen.rerender(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      message={optionless}
      supportsCustomAnswer
      supportsOptionlessReply={false}
    />,
  );
  await expect.element(page.getByRole("button", { name: "Reply" })).not.toBeInTheDocument();

  // Optioned cards on a .43 host still render Other….
  await screen.rerender(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      message={question()}
      supportsCustomAnswer
      supportsOptionlessReply={false}
    />,
  );
  await expect.element(page.getByRole("button", { name: "Other…" })).toBeVisible();
});
