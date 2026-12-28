import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps, type ReactElement } from "react";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

const environmentQuery = vi.hoisted(() => ({
  error: "Pull request not found" as string | null,
  data: null as unknown,
  titles: null as Atom.Atom<AsyncResult.AsyncResult<Record<ThreadId, string>, never>> | null,
  titleEnvironments: [] as EnvironmentId[],
}));
vi.mock(import("~/state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadTitles: (target) => {
        if (environmentQuery.titles === null)
          return actual.orchestrationEnvironment.threadTitles(target);
        environmentQuery.titleEnvironments.push(target.environmentId);
        return environmentQuery.titles;
      },
    },
  };
});
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const paired = Atom.make({ connection: { phase: "connected" } });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: ((environmentId) =>
        String(environmentId) === "paired-machine"
          ? paired
          : actual.environmentPresentations.presentationAtom(
              environmentId,
            )) as typeof actual.environmentPresentations.presentationAtom,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: environmentQuery.data,
    dataUpdatedAt: 0,
    error: environmentQuery.error,
    failure: null,
    isPending: false,
    isSuccess: false,
    refresh: () => {},
  })) as never,
}));

const stubbedAsset = vi.hoisted(() => ({ url: "", failed: false }));
vi.mock(import("~/assets/assetUrls"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAssetUrlState: ((...args: Parameters<typeof actual.useAssetUrlState>) =>
      args[1] === null
        ? { _tag: "Loading" }
        : stubbedAsset.failed
          ? { _tag: "Failure" }
          : stubbedAsset.url
            ? { _tag: "Success", url: stubbedAsset.url }
            : actual.useAssetUrlState(...args)) as typeof actual.useAssetUrlState,
    useAssetUrls: ((...args: Parameters<typeof actual.useAssetUrls>) =>
      stubbedAsset.url
        ? args[1].map(() => stubbedAsset.url)
        : actual.useAssetUrls(...args)) as typeof actual.useAssetUrls,
  };
});

const previewAccess = vi.hoisted(() => ({ granted: false }));
vi.mock(import("~/browser/previewRuntime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    isPreviewAvailableFor: ((...args) =>
      previewAccess.granted ||
      actual.isPreviewAvailableFor(...args)) as typeof actual.isPreviewAvailableFor,
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: ((...args) =>
      previewAccess.granted ||
      actual.readEnvironmentScope(...args)) as typeof actual.readEnvironmentScope,
  };
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

// The timeline remembers scroll position and open disclosures per thread key,
// so every render gets a fresh thread.
function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

async function renderElement(element: ReactElement, options: { router?: false } = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  const screen = await render(element, { container, ...options });
  const buttons = (name: string | RegExp) =>
    [...container.querySelectorAll<HTMLElement>("button, [role=button]")].filter((button) => {
      const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
      return typeof name === "string" ? label === name : name.test(label);
    });
  return Object.assign(screen, {
    text: () => container.textContent ?? "",
    buttons,
    button: (name: string | RegExp) => {
      const [match] = buttons(name);
      if (!match) throw new Error(`Missing button: ${String(name)}`);
      return match;
    },
  });
}

function renderTimeline(entries: ReadonlyArray<Entry>, props: Partial<TimelineProps> = {}) {
  return renderElement(
    <MessagesTimeline {...baseProps()} timelineEntries={entries as Entry[]} {...props} />,
  );
}

it("folds <project_inbox_batch> cards in All activity, reveals them on find, and collapses background turns in For me mode", async () => {
  const inboxPrompt1 = [
    "<project_inbox_batch>",
    "You have 2 coalesced project events to process:",
    "",
    '- [task_completed] (source=board:task-138, at=2026-12-04T12:00:00Z): {"seq":138,"title":"Mobile scroll fix"}',
    '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:01:00Z): {"title":"PR triage tick","secretNeedle":"FIND_ME_IN_FOLDED_BATCH"}',
    "</project_inbox_batch>",
  ].join("\n");
  const rotationPrompt = [
    "<project_coordinator_session_rotation>",
    "Your Coordinator session has rotated to a fresh context boundary (rotation #2, trigger: threshold, reason: turn limit).",
    "</project_coordinator_session_rotation>",
  ].join("\n");

  const entries: ComponentProps<typeof MessagesTimeline>["timelineEntries"] = [
    {
      kind: "message",
      id: "coord-human",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-human"),
        role: "user",
        text: "Please keep the board moving.",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        runId: null,
        streaming: false,
      },
    },
    {
      kind: "message",
      id: "coord-human-reply",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-human-reply"),
        role: "assistant",
        text: "On it!",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        streaming: false,
        runId: RunId.make("coord-run-1"),
      },
    },
    {
      kind: "message",
      id: "coord-inbox-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-inbox-1"),
        role: "user",
        text: inboxPrompt1,
        createdBy: "system",
        creationSource: "server",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        runId: RunId.make("coord-run-2"),
        streaming: false,
      },
    },
    {
      kind: "message",
      id: "coord-inbox-reply-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-inbox-reply-1"),
        role: "assistant",
        text: "Logged background update.",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        streaming: false,
        runId: RunId.make("coord-run-2"),
      },
    },
    {
      kind: "message",
      id: "coord-rot-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-rot-1"),
        role: "user",
        text: rotationPrompt,
        createdBy: "system",
        creationSource: "server",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        runId: RunId.make("coord-run-3"),
        streaming: false,
      },
    },
    {
      kind: "message",
      id: "coord-rot-reply-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-rot-reply-1"),
        role: "assistant",
        text: "Session rotated.",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        streaming: false,
        runId: RunId.make("coord-run-3"),
      },
    },
    {
      kind: "message",
      id: "coord-wake-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-wake-1"),
        role: "user",
        text: [
          "Delegated task task-1 (Implement (web)) in child thread child-1 [completed]:",
          "WAKE_NEEDLE_IN_FOLDED_CARD",
          "",
          "Delegated task task-2 (Check mobile) in child thread child-2 [cancelled]. Use task_status with taskId task-2 to read the result.",
        ].join("\n"),
        createdBy: "agent",
        creationSource: "server",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        runId: RunId.make("coord-run-4"),
        streaming: false,
      },
    },
    {
      kind: "message",
      id: "coord-wake-reply-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("coord-wake-reply-1"),
        role: "assistant",
        text: "Processed worker batch.",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        streaming: false,
        runId: RunId.make("coord-run-4"),
      },
    },
  ];

  const sharedProps = {
    ...baseProps(),
    routeThreadKey: `${ENVIRONMENT_ID}:thread-coord`,
    liveFollowEnabled: false,
  };
  const renderMode = (props: Partial<ComponentProps<typeof MessagesTimeline>> = {}) => (
    <MessagesTimeline {...sharedProps} timelineEntries={entries} {...props} />
  );

  // 1. All activity mode: folded cards (inbox, rotation, worker wakeup) start collapsed and expand on 1 click.
  await using screen = await renderElement(renderMode({ coordinatorViewMode: "all" }));
  const inboxToggle = screen.getByRole("button", { name: /Project inbox/ });
  await expect.element(inboxToggle).toBeVisible();
  expect(inboxToggle.element()).toHaveAttribute("aria-expanded", "false");
  expect(screen.container.textContent).not.toContain("FIND_ME_IN_FOLDED_BATCH");

  await inboxToggle.click();
  expect(inboxToggle.element()).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText(/FIND_ME_IN_FOLDED_BATCH/)).toBeVisible();

  await inboxToggle.click();
  expect(inboxToggle.element()).toHaveAttribute("aria-expanded", "false");

  const wakeToggle = screen.getByRole("button", { name: /Worker wakeup/ });
  await expect.element(wakeToggle).toBeVisible();
  expect(wakeToggle.element()).toHaveAttribute("aria-expanded", "false");
  expect(screen.container.textContent).not.toContain("WAKE_NEEDLE_IN_FOLDED_CARD");

  await wakeToggle.click();
  expect(wakeToggle.element()).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText(/WAKE_NEEDLE_IN_FOLDED_CARD/)).toBeVisible();

  await wakeToggle.click();
  expect(wakeToggle.element()).toHaveAttribute("aria-expanded", "false");

  // 2. Thread find mounts the hidden folded bodies so Cmd+F matches inside folded cards.
  await screen.rerender(renderMode({ coordinatorViewMode: "all", findExpanded: true }));
  await vi.waitFor(() => {
    expect(screen.container.textContent).toContain("FIND_ME_IN_FOLDED_BATCH");
    expect(screen.container.textContent).toContain("WAKE_NEEDLE_IN_FOLDED_CARD");
  });

  // 3. For me mode: consecutive background turns collapse into an inline pill that expands/collapses in place.
  await screen.rerender(renderMode({ coordinatorViewMode: "for_me", findExpanded: false }));
  const pill = screen.getByRole("button", { name: /3 background updates/ });
  await expect.element(pill).toBeVisible();
  expect(pill.element()).toHaveAttribute("aria-expanded", "false");
  expect(screen.container.textContent).not.toContain("Logged background update.");
  expect(screen.container.textContent).toContain("Please keep the board moving.");

  await pill.click();
  expect(pill.element()).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Logged background update.")).toBeVisible();

  await pill.click();
  expect(pill.element()).toHaveAttribute("aria-expanded", "false");
  await vi.waitFor(() =>
    expect(screen.container.textContent).not.toContain("Logged background update."),
  );

  // 4. Citation navigation to a response inside a collapsed background group expands the group and highlights it.
  await screen.rerender(
    renderMode({
      coordinatorViewMode: "for_me",
      findExpanded: false,
      citationHistory: { _tag: "found" },
      citationRequest: {
        key: "cite-coord-bg-1",
        citation: {
          version: 1,
          environmentId: ENVIRONMENT_ID,
          threadId: ThreadId.make("thread-coord"),
          messageId: MessageId.make("coord-inbox-reply-1"),
          text: "Logged background update.",
          start: 0,
          end: 25,
          prefix: "",
          suffix: "",
        },
      },
    }),
  );
  await vi.waitFor(() => {
    const highlighted = document.querySelector("[data-citation-highlighted]");
    expect(highlighted?.textContent).toContain("Logged background update.");
  });
  expect(pill.element()).toHaveAttribute("aria-expanded", "true");
});

it("never folds Coordinator prompt tags in ordinary threads or when pasted by a human", async () => {
  const inboxText = [
    "<project_inbox_batch>",
    "You have 1 coalesced project event to process:",
    '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:01:00Z): {"title":"ORDINARY_VISIBLE_TEXT"}',
    "</project_inbox_batch>",
  ].join("\n");

  const ordinaryEntries: ComponentProps<typeof MessagesTimeline>["timelineEntries"] = [
    {
      kind: "message",
      id: "ord-msg-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("ord-msg-1"),
        role: "user",
        text: inboxText,
        createdBy: "system",
        creationSource: "server",
        attachments: [
          {
            type: "file",
            id: "file-1",
            name: "spec.txt",
            mimeType: "text/plain",
            sizeBytes: 128,
          },
        ],
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        runId: null,
        streaming: false,
      },
    },
  ];

  // Ordinary non-Coordinator thread: never folds and preserves attachments.
  await using screen = await renderTimeline(ordinaryEntries);
  expect(screen.container.querySelector("[data-coordinator-prompt-kind]")).toBeNull();
  expect(screen.container.textContent).toContain("ORDINARY_VISIBLE_TEXT");
  expect(screen.container.textContent).toContain("spec.txt");

  // Coordinator thread with a human pasting <project_inbox_batch>: never folds and never hides in For me.
  const humanPasteEntries: ComponentProps<typeof MessagesTimeline>["timelineEntries"] = [
    {
      kind: "message",
      id: "human-paste-1",
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("human-paste-1"),
        role: "user",
        text: inboxText,
        createdBy: "user",
        creationSource: "web",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        runId: RunId.make("run-paste"),
        streaming: false,
      },
    },
  ];
  await screen.rerender(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={humanPasteEntries}
      isCoordinatorThread
      coordinatorViewMode="for_me"
    />,
  );
  expect(screen.container.querySelector("[data-coordinator-prompt-kind]")).toBeNull();
  expect(screen.container.textContent).toContain("ORDINARY_VISIBLE_TEXT");
});

it("reopens a Coordinator background group if the cited turn settles and collapses mid-navigation", async () => {
  const bgRunId = RunId.make("run-coord-settle-mid-cite");
  const inboxText = [
    "<project_inbox_batch>",
    "You have 1 coalesced project event to process:",
    '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:01:00Z): {"title":"Heartbeat"}',
    "</project_inbox_batch>",
  ].join("\n");

  const makeEntries = (
    streaming: boolean,
  ): ComponentProps<typeof MessagesTimeline>["timelineEntries"] => [
    {
      kind: "message",
      id: "coord-human-mid",
      createdAt: "2026-12-04T12:00:00Z",
      message: {
        id: MessageId.make("coord-human-mid"),
        role: "user",
        text: "Watch the deploy.",
        createdBy: "user",
        creationSource: "web",
        createdAt: "2026-12-04T12:00:00Z",
        updatedAt: "2026-12-04T12:00:00Z",
        runId: RunId.make("run-human-mid"),
        streaming: false,
      },
    },
    {
      kind: "message",
      id: "coord-bg-mid-user",
      createdAt: "2026-12-04T12:01:00Z",
      message: {
        id: MessageId.make("coord-bg-mid-user"),
        role: "user",
        text: inboxText,
        createdBy: "system",
        creationSource: "server",
        createdAt: "2026-12-04T12:01:00Z",
        updatedAt: "2026-12-04T12:01:00Z",
        runId: bgRunId,
        streaming: false,
      },
    },
    {
      kind: "message",
      id: "coord-bg-mid-reply",
      createdAt: "2026-12-04T12:01:05Z",
      message: {
        id: MessageId.make("coord-bg-mid-reply"),
        role: "assistant",
        text: "Deploy heartbeat checked and green.",
        createdAt: "2026-12-04T12:01:05Z",
        updatedAt: "2026-12-04T12:01:05Z",
        runId: bgRunId,
        streaming,
      },
    },
  ];

  const citationRequest = {
    key: "cite-settle-mid-nav",
    citation: {
      version: 1 as const,
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-coord-mid"),
      messageId: MessageId.make("coord-bg-mid-reply"),
      text: "Deploy heartbeat checked and green.",
      start: 0,
      end: 35,
      prefix: "",
      suffix: "",
    },
  };

  const sharedProps = {
    ...baseProps(),
    routeThreadKey: `${ENVIRONMENT_ID}:thread-coord-mid`,
    liveFollowEnabled: false,
    isCoordinatorThread: true,
    coordinatorViewMode: "for_me" as const,
    citationRequest,
  };

  // Render 1: citation activates while the turn is still streaming (not yet collapsed into a
  // background group) and before citationHistory finishes loading.
  await using screen = await renderElement(
    <MessagesTimeline
      {...sharedProps}
      timelineEntries={makeEntries(true)}
      isWorking
      runningRunId={bgRunId}
      latestRun={{
        runId: bgRunId,
        status: "running",
        startedAt: "2026-12-04T12:01:00Z",
        completedAt: null,
      }}
      citationHistory={{ _tag: "loading" }}
    />,
  );
  expect(screen.container.querySelector("[aria-expanded][data-coordinator-bg-pill]")).toBeNull();

  // Render 2: before positioning finishes, the background turn settles into a collapsed group.
  // The same citation activation must reopen the group and land on the cited message.
  await screen.rerender(
    <MessagesTimeline
      {...sharedProps}
      timelineEntries={makeEntries(false)}
      isWorking={false}
      runningRunId={null}
      latestRun={{
        runId: bgRunId,
        status: "completed",
        startedAt: "2026-12-04T12:01:00Z",
        completedAt: "2026-12-04T12:01:05Z",
      }}
      citationHistory={{ _tag: "found" }}
    />,
  );

  await vi.waitFor(() => {
    const highlighted = document.querySelector("[data-citation-highlighted]");
    expect(highlighted?.textContent).toContain("Deploy heartbeat checked and green.");
  });

  const pill = screen.getByRole("button", { name: /1 background update/ });
  expect(pill.element()).toHaveAttribute("aria-expanded", "true");

  // After landing, the user can still manually collapse the group.
  await pill.click();
  expect(pill.element()).toHaveAttribute("aria-expanded", "false");
  await vi.waitFor(() =>
    expect(screen.container.textContent).not.toContain("Deploy heartbeat checked and green."),
  );
});

it("shows For me empty-state guidance on fresh or background-only Coordinator threads and lets users switch to All activity", async () => {
  const onShowAllCoordinatorActivity = vi.fn();
  const sharedProps = {
    ...baseProps(),
    routeThreadKey: `${ENVIRONMENT_ID}:thread-coord-empty`,
    liveFollowEnabled: false,
    onShowAllCoordinatorActivity,
  };

  // 1. Fresh Coordinator thread in For me mode clearly explains the filter and All activity option.
  await using screen = await renderElement(
    <MessagesTimeline {...sharedProps} timelineEntries={[]} coordinatorViewMode="for_me" />,
  );
  const emptyState = screen.getByTestId("coordinator-for-me-empty-state");
  await expect.element(emptyState).toBeVisible();
  expect(emptyState.element().textContent).toContain("Send a message to start the conversation.");
  expect(emptyState.element().textContent).toContain("All activity");

  // 2. Background-only Coordinator thread collapses background turns and offers a one-click Switch to All activity button.
  const bgRunId = RunId.make("run-coord-bg-only");
  const backgroundOnlyEntries: ComponentProps<typeof MessagesTimeline>["timelineEntries"] = [
    {
      id: "coord-bg-only-user",
      kind: "message",
      createdAt: "2026-12-04T12:01:00Z",
      message: {
        id: MessageId.make("coord-bg-only-user"),
        role: "user",
        text: [
          "<project_inbox_batch>",
          "You have 1 coalesced project event to process:",
          '- [timer_fired] (source=timer:t-bg, at=2026-12-04T12:01:00Z): {"title":"Nightly sync"}',
          "</project_inbox_batch>",
        ].join("\n"),
        createdAt: "2026-12-04T12:01:00Z",
        updatedAt: "2026-12-04T12:01:00Z",
        streaming: false,
        runId: bgRunId,
        createdBy: "system",
        creationSource: "server",
      },
    },
    {
      id: "coord-bg-only-reply",
      kind: "message",
      createdAt: "2026-12-04T12:01:05Z",
      message: {
        id: MessageId.make("coord-bg-only-reply"),
        role: "assistant",
        text: "Nightly sync finished quietly.",
        createdAt: "2026-12-04T12:01:05Z",
        updatedAt: "2026-12-04T12:01:05Z",
        streaming: false,
        runId: bgRunId,
      },
    },
  ];

  await screen.rerender(
    <MessagesTimeline
      {...sharedProps}
      timelineEntries={backgroundOnlyEntries}
      coordinatorViewMode="for_me"
    />,
  );
  const hint = screen.getByTestId("coordinator-for-me-background-only-hint");
  await expect.element(hint).toBeVisible();
  expect(hint.element().textContent).toContain("No messages for you yet.");
  expect(screen.container.textContent).not.toContain("Nightly sync finished quietly.");

  await screen.getByRole("button", { name: "Switch to All activity" }).click();
  expect(onShowAllCoordinatorActivity).toHaveBeenCalledTimes(1);

  // Expanding the collapsed background pill in place dismisses the background-only hint.
  await screen.getByRole("button", { name: /1 background update/ }).click();
  await expect.element(screen.getByText("Nightly sync finished quietly.")).toBeVisible();
  expect(
    screen.container.querySelector('[data-testid="coordinator-for-me-background-only-hint"]'),
  ).toBeNull();

  // Switching to All activity displays the background turns directly without the For me hint.
  await screen.rerender(
    <MessagesTimeline
      {...sharedProps}
      timelineEntries={backgroundOnlyEntries}
      coordinatorViewMode="all"
    />,
  );
  await expect.element(screen.getByText("Nightly sync finished quietly.")).toBeVisible();
  expect(
    screen.container.querySelector('[data-testid="coordinator-for-me-background-only-hint"]'),
  ).toBeNull();
});
