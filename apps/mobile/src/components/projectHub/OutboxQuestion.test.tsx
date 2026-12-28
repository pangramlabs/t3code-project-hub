import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  ProjectHubRequestError,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-outbox");
const answerSpy = vi.fn();
const dismissSpy = vi.fn();
const alertSpy = vi.hoisted(() => vi.fn());
const permission = vi.hoisted(() => ({ canAnswer: true, canDismiss: true }));
const nextAnswerResult = vi.hoisted(() => ({
  current: null as
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }
    | null,
}));

vi.mock("react-native", () => {
  const View = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="view" data-class={className}>
      {children}
    </div>
  );
  const ScrollView = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="scrollview" data-class={className}>
      {children}
    </div>
  );
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; selected?: boolean; disabled?: boolean };
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, Text: View, View };
});

vi.mock("react-native-keyboard-controller", async () => ({
  KeyboardAwareScrollView: (await import("react-native")).ScrollView,
}));

vi.mock("../ui/AppSymbol", () => ({
  SymbolView: () => null,
}));

vi.mock("../ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => <span role={accessibilityRole}>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
    editable = true,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
    accessibilityLabel?: string;
    editable?: boolean;
  }) => (
    <textarea
      aria-label={accessibilityLabel}
      value={value}
      disabled={!editable}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));

vi.mock("../ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    onPress,
    disabled,
    selected,
    accessibilityLabel,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      aria-label={accessibilityLabel ?? label}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

vi.mock("../ui/Dialog", () => ({
  alert: alertSpy,
}));

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: (cause: Cause.Cause<unknown>) => {
    const err = Cause.squash(cause);
    return err instanceof Error ? err.message : "Error";
  },
}));

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const deny = Atom.make(false);
  return {
    serverEnvironment: {
      projectHubOutboxAnswer: {
        __mockKind: "answer",
        permissionAtom: () => (permission.canAnswer ? allow : deny),
      },
      projectHubOutboxDismiss: {
        __mockKind: "dismiss",
        permissionAtom: () => (permission.canDismiss ? allow : deny),
      },
      projectHubGrantReviewRound: {
        __mockKind: "grantReviewRound",
        permissionAtom: () => allow,
      },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "dismiss") {
      dismissSpy(payload);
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

const makeQuestion = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage => ({
  id: "q-mobile-1",
  projectId: ProjectId.make("proj-mobile"),
  level: "attention",
  title: "Choose deployment rollout strategy?",
  body: "Should we roll out to canary first or ship globally?",
  dedupeKey: null,
  sourceRunId: null,
  relatedTaskId: null,
  relatedArtifactId: null,
  status: "delivered",
  options: [
    { id: "canary", label: "Canary first", recommended: true },
    { id: "global", label: "Ship globally" },
  ],
  answer: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  deliveredAt: "2026-12-01T10:00:00.000Z",
  readAt: null,
  ...overrides,
});

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

it("collapses, expands, bounds overflow, and dismisses the mobile Coordinator question banner", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dismissSpy.mockClear();
  permission.canDismiss = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(<CoordinatorOutboxQuestions environmentId={ENV_ID} outbox={[makeQuestion()]} />);
    });

    const outer = container.querySelector<HTMLElement>('[data-rn="view"]');
    expect(outer?.dataset.class).toContain("overflow-hidden");
    expect(container.textContent).toContain("The Coordinator is asking");
    expect(container.textContent).toContain("Canary first");

    const collapseButtons = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Collapse Coordinator question"]',
    );
    expect(collapseButtons).toHaveLength(1);
    act(() => {
      collapseButtons[0]!.click();
    });

    expect(container.textContent).not.toContain("Canary first");
    expect(container.textContent).toContain("Choose deployment rollout strategy?");

    const expandButtons = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Expand Coordinator question"]',
    );
    expect(expandButtons).toHaveLength(1);
    act(() => {
      expandButtons[0]!.click();
    });
    expect(container.textContent).toContain("Canary first");

    const dismissButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss question"]',
    );
    expect(dismissButton).not.toBeNull();
    await act(async () => {
      dismissButton!.click();
    });

    expect(dismissSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: "proj-mobile", messageId: "q-mobile-1" },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides Dismiss on mobile Coordinator banner when dismiss permission is denied", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  permission.canDismiss = false;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(<CoordinatorOutboxQuestions environmentId={ENV_ID} outbox={[makeQuestion()]} />);
    });
    expect(container.querySelector('button[aria-label="Dismiss question"]')).toBeNull();
  } finally {
    permission.canDismiss = true;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("submits a free-form Other custom reply with expectedRevision on mobile OutboxQuestionChoices", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answerSpy.mockClear();
  permission.canAnswer = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          message={makeQuestion({ answerRevision: 0 })}
          supportsCustomAnswer
        />,
      );
    });

    const otherButton = container.querySelector<HTMLButtonElement>('button[aria-label="Other…"]');
    expect(otherButton).not.toBeNull();
    act(() => {
      otherButton!.click();
    });

    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    );
    expect(input).not.toBeNull();
    act(() => {
      setTextareaValue(input!, "Hold rollout until we discuss telemetry metrics");
    });

    const sendButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send reply",
    );
    expect(sendButton).toBeDefined();
    expect(sendButton!.disabled).toBe(false);

    await act(async () => {
      sendButton!.click();
    });

    expect(answerSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: "proj-mobile",
        messageId: "q-mobile-1",
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "Hold rollout until we discuss telemetry metrics",
        expectedRevision: 0,
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides Other chip on mobile when the host does not advertise custom answer support", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  permission.canAnswer = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(<OutboxQuestionChoices environmentId={ENV_ID} message={makeQuestion()} />);
    });
    expect(container.textContent).toContain("Canary first");
    expect(container.querySelector('button[aria-label="Other…"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("captures expectedRevision when mobile editing starts and surfaces conflict without losing draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answerSpy.mockClear();
  alertSpy.mockClear();
  permission.canAnswer = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          message={makeQuestion({ answerRevision: 1 })}
          supportsCustomAnswer
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Other…"]')!.click();
    });
    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    )!;
    act(() => {
      setTextareaValue(input, "Pause rollout until canary metrics stabilize");
    });

    // Another device answers and advances revision before submit.
    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          supportsCustomAnswer
          message={makeQuestion({
            answerRevision: 2,
            status: "read",
            answer: {
              optionId: "canary",
              label: "Canary first",
              answeredAt: "2026-12-01T10:05:00.000Z",
            },
          })}
        />,
      );
    });

    nextAnswerResult.current = {
      _tag: "Failure",
      cause: Cause.fail(
        new ProjectHubRequestError({
          code: "conflict",
          message: "this question was already answered",
        }),
      ),
    };

    const sendButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send reply",
    )!;
    await act(async () => {
      sendButton.click();
    });

    expect(answerSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: "proj-mobile",
        messageId: "q-mobile-1",
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "Pause rollout until canary metrics stabilize",
        expectedRevision: 1,
      },
    });
    expect(alertSpy).toHaveBeenCalledWith(
      "Question already answered",
      "This question was already answered while you were typing. Review the latest answer before replying again.",
    );
    const preservedInput = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    );
    expect(preservedInput?.value).toBe("Pause rollout until canary metrics stabilize");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("preserves custom reply draft across mobile banner collapse and expand and clears it on submit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answerSpy.mockClear();
  permission.canAnswer = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <CoordinatorOutboxQuestions
          environmentId={ENV_ID}
          outbox={[makeQuestion({ answerRevision: 0 })]}
          supportsCustomAnswer
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Other…"]')!.click();
    });
    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    )!;
    act(() => {
      setTextareaValue(input, "Mobile draft stays across collapse");
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Collapse Coordinator question"]')!
        .click();
    });
    expect(
      container.querySelector('textarea[aria-label="Custom reply to Coordinator question"]'),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand Coordinator question"]')!
        .click();
    });
    const restored = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    );
    expect(restored?.value).toBe("Mobile draft stays across collapse");

    const sendButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send reply",
    )!;
    await act(async () => {
      sendButton.click();
    });

    expect(answerSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: "proj-mobile",
        messageId: "q-mobile-1",
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "Mobile draft stays across collapse",
        expectedRevision: 0,
      },
    });
    expect(
      container.querySelector('textarea[aria-label="Custom reply to Coordinator question"]'),
    ).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps an in-progress mobile Coordinator reply draft visible across live answer and dismissal updates until cancelled", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  permission.canAnswer = true;
  permission.canDismiss = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <CoordinatorOutboxQuestions
          environmentId={ENV_ID}
          outbox={[makeQuestion({ answerRevision: 0 })]}
          supportsCustomAnswer
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Other…"]')!.click();
    });
    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    )!;
    act(() => {
      setTextareaValue(input, "Mobile draft kept during live update");
    });

    // Live snapshot updates the question as answered on another device.
    act(() => {
      root.render(
        <CoordinatorOutboxQuestions
          environmentId={ENV_ID}
          supportsCustomAnswer
          outbox={[
            makeQuestion({
              status: "read",
              answerRevision: 1,
              answer: {
                optionId: "canary",
                label: "Canary first",
                answeredAt: "2026-12-01T10:05:00.000Z",
                isCustom: false,
              },
            }),
          ]}
        />,
      );
    });

    const inputAfterAnswer = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    );
    expect(inputAfterAnswer?.value).toBe("Mobile draft kept during live update");
    expect(container.textContent).toContain("Answered. Pick another option to change your answer.");

    // Live snapshot updates the question as dismissed on another device.
    act(() => {
      root.render(
        <CoordinatorOutboxQuestions
          environmentId={ENV_ID}
          supportsCustomAnswer
          outbox={[
            makeQuestion({
              status: "dismissed",
              answerRevision: 0,
              answer: null,
            }),
          ]}
        />,
      );
    });

    const inputAfterDismiss = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Custom reply to Coordinator question"]',
    );
    expect(inputAfterDismiss?.value).toBe("Mobile draft kept during live update");
    expect(container.textContent).toContain(
      "This question was dismissed before your reply was sent.",
    );
    expect(container.querySelector('button[aria-label="Dismiss question"]')).toBeNull();

    // Cancelling clears the draft and hides the dismissed question.
    const cancelButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Cancel",
    )!;
    act(() => {
      cancelButton.click();
    });
    expect(container.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("toggles inline Reply on an optionless mobile card, submits, displays recorded reply, and supports Edit reply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answerSpy.mockClear();
  alertSpy.mockClear();
  permission.canAnswer = true;
  nextAnswerResult.current = null;
  const makeNotice = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage =>
    makeQuestion({
      id: "mobile-notice-1",
      title: "Release notes published",
      body: "Ready for final check.",
      options: undefined,
      answer: undefined,
      ...overrides,
    });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          message={makeNotice()}
          supportsCustomAnswer
          supportsOptionlessReply
        />,
      );
    });

    const replyChip = container.querySelector<HTMLButtonElement>('button[aria-label="Reply"]');
    expect(replyChip).not.toBeNull();
    expect(
      container.querySelector('textarea[aria-label="Reply to Coordinator message"]'),
    ).toBeNull();

    act(() => {
      replyChip!.click();
    });
    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Reply to Coordinator message"]',
    );
    expect(input).not.toBeNull();

    act(() => {
      setTextareaValue(input!, "Ship it after QA checks pass.");
    });
    const sendButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send reply",
    );
    expect(sendButton?.disabled).toBe(false);

    await act(async () => {
      sendButton!.click();
    });
    expect(answerSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: "proj-mobile",
        messageId: "mobile-notice-1",
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "Ship it after QA checks pass.",
        expectedRevision: 0,
      },
    });

    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          supportsCustomAnswer
          supportsOptionlessReply
          message={makeNotice({
            status: "read",
            answerRevision: 1,
            answer: {
              optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
              label: "Ship it after QA checks pass.",
              answeredAt: "2026-12-15T10:01:00.000Z",
              isCustom: true,
            },
          })}
        />,
      );
    });
    expect(container.textContent).toContain("Replied: “Ship it after QA checks pass.”");

    const editChip = container.querySelector<HTMLButtonElement>('button[aria-label="Edit reply"]');
    expect(editChip).not.toBeNull();
    act(() => {
      editChip!.click();
    });
    const editInput = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Reply to Coordinator message"]',
    );
    expect(editInput?.value).toBe("Ship it after QA checks pass.");

    act(() => {
      setTextareaValue(editInput!, "Hold until Monday.");
    });
    const updateButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send reply",
    );
    await act(async () => {
      updateButton!.click();
    });
    expect(answerSpy).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: "proj-mobile",
        messageId: "mobile-notice-1",
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "Hold until Monday.",
        expectedRevision: 1,
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("preserves mobile draft and surfaces server error inline when an older host rejects optionless reply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answerSpy.mockClear();
  alertSpy.mockClear();
  permission.canAnswer = true;
  nextAnswerResult.current = {
    _tag: "Failure",
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "invalid_request",
        message: "this message has no options to choose from",
      }),
    ),
  };
  const makeNotice = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage =>
    makeQuestion({
      id: "mobile-notice-err",
      title: "Release notes published",
      body: "Ready for final check.",
      options: undefined,
      answer: undefined,
      ...overrides,
    });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          message={makeNotice()}
          supportsCustomAnswer
          supportsOptionlessReply
        />,
      );
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click();
    });
    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Reply to Coordinator message"]',
    )!;
    act(() => {
      setTextareaValue(input, "Keep my mobile draft intact");
    });
    const sendButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Send reply",
    )!;
    await act(async () => {
      sendButton.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "this message has no options to choose from",
    );
    expect(
      container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Reply to Coordinator message"]',
      )?.value,
    ).toBe("Keep my mobile draft intact");
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not send your answer",
      "this message has no options to choose from",
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides Reply on optionless mobile cards when supportsOptionlessReply is absent or false (.43 host) while keeping Other… on optioned cards", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  permission.canAnswer = true;
  const notice = makeQuestion({
    id: "mobile-notice-legacy-host",
    title: "Status update",
    body: "Build finished cleanly.",
    options: undefined,
    answer: undefined,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <OutboxQuestionChoices environmentId={ENV_ID} message={notice} supportsCustomAnswer />,
      );
    });
    expect(container.querySelector('button[aria-label="Reply"]')).toBeNull();

    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          message={notice}
          supportsCustomAnswer
          supportsOptionlessReply={false}
        />,
      );
    });
    expect(container.querySelector('button[aria-label="Reply"]')).toBeNull();

    act(() => {
      root.render(
        <OutboxQuestionChoices
          environmentId={ENV_ID}
          message={makeQuestion()}
          supportsCustomAnswer
          supportsOptionlessReply={false}
        />,
      );
    });
    expect(container.querySelector('button[aria-label="Other…"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
