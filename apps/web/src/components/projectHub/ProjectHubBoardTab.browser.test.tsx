import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectBoardGroomingReport,
  ProjectHubBoardGroomApplyResult,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-board");
const PROJECT_ID = ProjectId.make("proj-board");
const THREAD_ID = ThreadId.make("worker-thread-42");

const mockScopedBoardListPosts = vi.fn<
  (
    input: {
      readonly projectId: string;
      readonly channelId?: string;
      readonly taskId?: string;
      readonly cursor?: string;
      readonly limit?: number;
    },
    options?: { readonly signal?: AbortSignal | undefined },
  ) => Promise<
    | {
        readonly _tag: "Success";
        readonly value: {
          readonly posts: ProjectHubSnapshot["recentPosts"];
          readonly nextCursor?: string | null;
          readonly hasMore?: boolean;
          readonly totalCount?: number;
        };
      }
    | { readonly _tag: "Failure"; readonly cause: unknown }
  >
>(async () => ({ _tag: "Success", value: { posts: [] } }));

const mockTaskCommand = vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(async () => ({
  _tag: "Success",
  value: { status: "completed" },
}));

const mockPostCommand = vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(async () => ({
  _tag: "Success",
  value: { id: "post-created" },
}));

const mockGroomPreview = vi.fn<
  (
    input: Record<string, unknown>,
  ) => Promise<
    | { readonly _tag: "Success"; readonly value: ProjectBoardGroomingReport }
    | { readonly _tag: "Failure"; readonly cause: unknown }
  >
>(async () => ({
  _tag: "Success",
  value: {
    projectId: PROJECT_ID,
    detectedAt: "2026-11-27T20:00:00.000Z",
    suggestionCount: 0,
    suggestions: [],
  },
}));

const mockGroomApply = vi.fn<
  (
    input: Record<string, unknown>,
  ) => Promise<
    | { readonly _tag: "Success"; readonly value: ProjectHubBoardGroomApplyResult }
    | { readonly _tag: "Failure"; readonly cause: unknown }
  >
>(async () => ({
  _tag: "Success",
  value: {
    appliedCount: 0,
    skippedCount: 0,
    appliedSuggestionIds: [],
    skipped: [],
    updatedTaskIds: [],
  },
}));

const mockGroomCommands = vi.hoisted(() => ({
  preview: null as unknown,
  apply: null as unknown,
  grantReviewRound: null as unknown,
}));

const mockGrantReviewRound = vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(
  async () => ({
    _tag: "Success",
    value: {
      scopeKey: "task:task-24",
      dispatchedCount: 2,
      bonusRounds: 1,
      effectiveCap: 3,
    },
  }),
);

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      registry: unknown,
      command: unknown,
      payload: unknown,
      options: unknown,
    ) => {
      const input =
        payload !== null && typeof payload === "object" && "input" in payload
          ? (payload as { input: Record<string, unknown> }).input
          : null;
      if (command === mockGroomCommands.preview && input !== null) {
        return await mockGroomPreview(input);
      }
      if (command === mockGroomCommands.apply && input !== null) {
        return await mockGroomApply(input);
      }
      if (command === mockGroomCommands.grantReviewRound && input !== null) {
        return await mockGrantReviewRound(input);
      }
      if (input !== null && ("land" in input || "status" in input)) {
        return await mockTaskCommand(input);
      }
      if (input !== null && "body" in input && "kind" in input) {
        return await mockPostCommand(input);
      }
      if (
        payload !== null &&
        typeof payload === "object" &&
        "input" in payload &&
        typeof (payload as { input?: { limit?: number } }).input?.limit === "number"
      ) {
        return await mockScopedBoardListPosts(
          (payload as { input: Parameters<typeof mockScopedBoardListPosts>[0] }).input,
          options as { readonly signal?: AbortSignal | undefined } | undefined,
        );
      }
      return actual.runAtomCommand(
        registry as never,
        command as never,
        payload as never,
        options as never,
      );
    }) as typeof actual.runAtomCommand,
  };
});

const boardPermissions = vi.hoisted(() => ({ allowed: true }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  const permissionAtom = () => (boardPermissions.allowed ? allowed : denied);
  const env = actual.serverEnvironment;
  const projectHubBoardGroomPreview = { ...env.projectHubBoardGroomPreview, permissionAtom };
  const projectHubBoardGroomApply = { ...env.projectHubBoardGroomApply, permissionAtom };
  const projectHubGrantReviewRound = { ...env.projectHubGrantReviewRound, permissionAtom };
  mockGroomCommands.preview = projectHubBoardGroomPreview;
  mockGroomCommands.apply = projectHubBoardGroomApply;
  mockGroomCommands.grantReviewRound = projectHubGrantReviewRound;
  return {
    ...actual,
    serverEnvironment: {
      ...env,
      configValueAtom: (() => noConfig) as never,
      projectHubBoardCompleteTask: { ...env.projectHubBoardCompleteTask, permissionAtom },
      projectHubBoardUpdateTask: { ...env.projectHubBoardUpdateTask, permissionAtom },
      projectHubBoardPost: { ...env.projectHubBoardPost, permissionAtom },
      projectHubBoardGroomPreview,
      projectHubBoardGroomApply,
      projectHubGrantReviewRound,
    },
  };
});

vi.mock(import("../../state/session"), async (original) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts/auth");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const shell = Atom.make({ title: "Fix markdown worker", projectId: "board-project" });
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      quietThreadShellAtom: () => shell as never,
    },
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    ref?.environmentId === ENV_ID && ref.threadId === THREAD_ID
      ? ({
          environmentId: ENV_ID,
          id: THREAD_ID,
          title: "Fix markdown worker",
          projectId: PROJECT_ID,
          lineage: {
            rootThreadId: THREAD_ID,
            parentThreadId: null,
            relationshipToParent: null,
          },
        } as never)
      : null,
  readThreadShell: () => null,
  useThreadTitlesForProjectRefs: () => new Map([[THREAD_ID, "Fix markdown worker"]]),
  useThreadRefs: () => [],
  useProject: () => null,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  usePrimaryEnvironmentId: (() => ENV_ID) as never,
  useEnvironmentIdentities: () => [{ environmentId: ENV_ID, label: "Local" }],
  useConnectedEnvironmentIds: () => [ENV_ID] as never,
}));

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: () => new Map(),
}));

vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => <span aria-hidden>P</span>,
}));

vi.mock(import("../ThreadChipHoverCard"), () => ({
  ThreadChipHoverCard: () => <span />,
}));

vi.mock(import("../../remoteOpen"), () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
  resolveRemoteOpenState: () => ({ mode: "local-exec" }) as never,
}));

import { ProjectHubBoardTab } from "./ProjectHubBoardTab";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-11-27T20:00:00.000Z";
  const channelId = "chan-general";
  const longUrl = `https://example.com/${"very-long-segment-".repeat(12)}end`;
  const longTaskTitle = `RenderMarkdownInBoard_${"UnbrokenTitleSegment".repeat(5)}`;
  const longAuthorLabel = `CoordinatorAgent_${"UnbrokenAuthorLabel".repeat(4)}`;
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship markdown rendering",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 40,
        maxHoursBeforeRotate: 24,
        lastRotatedAt: null,
        rotationCount: 0,
      },
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 1000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [
      {
        id: channelId,
        projectId: PROJECT_ID,
        name: "general",
        description: "General channel",
        createdAt: now,
      },
    ],
    tasks: [
      {
        id: "task-md-1",
        projectId: PROJECT_ID,
        channelId,
        seq: 108,
        title: longTaskTitle,
        description: [
          "Render **bold summary** with `ChatMarkdown` and [Docs](https://example.com/docs).",
          "",
          "# Compact section heading",
          "",
          "## Compact subheading",
          "",
          "- First bullet item",
          `- See worker [Fix markdown worker](t3-thread://v2/${ENV_ID}/${THREAD_ID})`,
          "",
          "```ts",
          `const veryLongIdentifier = "${"x".repeat(160)}";`,
          "```",
          "",
          longUrl,
        ].join("\n"),
        status: "completed",
        priority: 1,
        labels: ["area=web"],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary:
          "Verified **formatted result** with `ProjectHubBoardTab` and [Spec](https://example.com/spec).",
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      },
    ],
    recentPosts: [
      {
        id: "post-md-1",
        projectId: PROJECT_ID,
        channelId,
        taskId: "task-md-1",
        authorKind: "coordinator",
        authorThreadId: null,
        authorLabel: longAuthorLabel,
        kind: "status",
        body: [
          "Update with **strong text**, `inline_code`, and [Release Notes](https://example.com/notes).",
          "",
          "- Check [Fix markdown worker](t3-thread://v2/env-board/worker-thread-42)",
          "",
          "| Surface | TargetColumnAlpha | TargetColumnBeta | TargetColumnGamma | FinalColumnMarker |",
          "| --- | --- | --- | --- | --- |",
          "| BoardRail | WideValueTokenAlpha001 | WideValueTokenBeta002 | WideValueTokenGamma003 | ReachableTailCell |",
          "",
          "```ts",
          `export const boardDiscussionLongLine = "${"rail_code_segment_".repeat(12)}end";`,
          "```",
          "",
          longUrl,
        ].join("\n"),
        artifactIds: [],
        mentions: [],
        createdAt: now,
      },
    ],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: {
      wakesInWindow: 0,
      maxWakesPerHour: 20,
      tripped: false,
      cooldownUntil: null,
    },
    revision: 1,
  };
}

it("renders compact Markdown, navigates clicked thread links, wraps long headers, and keeps wide blocks scrollable", async () => {
  await page.viewport(1200, 800);
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={makeSnapshot()}
    />,
    { container },
  );

  const taskCard = screen.container.querySelector<HTMLElement>('[data-board-task-id="task-md-1"]');
  expect(taskCard).not.toBeNull();
  // Tasks view and Posts view are separated; channel posts are not squeezed alongside the task list.
  expect(
    screen.container.querySelector<HTMLElement>('[data-board-post-id="post-md-1"]'),
  ).toBeNull();

  // Task description renders Markdown HTML instead of raw syntax on the row, and full resultSummary renders in Task Detail.
  const taskStrongs = [...taskCard!.querySelectorAll("strong")].map((el) => el.textContent);
  expect(taskStrongs).toContain("bold summary");

  const taskInlineCodes = [...taskCard!.querySelectorAll(":not(pre) > code")].map(
    (el) => el.textContent,
  );
  expect(taskInlineCodes).toContain("ChatMarkdown");

  expect(taskCard!.querySelectorAll("ul li").length).toBeGreaterThanOrEqual(2);
  expect(taskCard!.textContent).not.toContain("**bold summary**");
  expect(taskCard!.textContent).not.toContain("t3-thread://");

  const taskDocsLink = taskCard!.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/docs"]',
  );
  expect(taskDocsLink?.textContent).toContain("Docs");
  const taskThreadLink = taskCard!.querySelector<HTMLAnchorElement>(
    `a[href="/${ENV_ID}/${THREAD_ID}"]`,
  );
  expect(taskThreadLink).not.toBeNull();
  expect(taskThreadLink!.textContent).toContain("Fix markdown worker");

  // Compact board Markdown rules win over unlayered chat-markdown defaults.
  const taskHeading = taskCard!.querySelector<HTMLElement>(".project-hub-board-markdown h1");
  const taskSubheading = taskCard!.querySelector<HTMLElement>(".project-hub-board-markdown h2");
  expect(taskHeading).not.toBeNull();
  expect(taskSubheading).not.toBeNull();
  const headingStyle = getComputedStyle(taskHeading!);
  expect(Number.parseFloat(headingStyle.fontSize)).toBeLessThanOrEqual(14);
  expect(Number.parseFloat(headingStyle.marginTop)).toBeLessThanOrEqual(8.5);
  expect(Number.parseFloat(getComputedStyle(taskSubheading!).fontSize)).toBeLessThanOrEqual(12);

  const taskFirstParagraph = taskCard!.querySelector<HTMLElement>(".project-hub-board-markdown p");
  expect(taskFirstParagraph).not.toBeNull();
  const paragraphStyle = getComputedStyle(taskFirstParagraph!);
  expect(Number.parseFloat(paragraphStyle.marginTop)).toBe(0);
  expect(Number.parseFloat(paragraphStyle.marginBottom)).toBeLessThanOrEqual(6.5);

  // Rows do not apply row-wide overflow-hidden; long unbroken headers wrap cleanly without clipping.
  expect(getComputedStyle(taskCard!).overflowX).toBe("visible");

  const taskTitleEl = [...taskCard!.querySelectorAll<HTMLElement>("span")].find((el) =>
    el.textContent?.startsWith("RenderMarkdownInBoard_"),
  );
  expect(taskTitleEl).not.toBeNull();
  expect(taskTitleEl!.getBoundingClientRect().right).toBeLessThanOrEqual(
    taskCard!.getBoundingClientRect().right + 1,
  );
  expect(taskTitleEl!.getBoundingClientRect().height).toBeGreaterThan(
    Number.parseFloat(getComputedStyle(taskTitleEl!).lineHeight) * 1.5,
  );
  expect(taskCard!.scrollWidth).toBeLessThanOrEqual(taskCard!.clientWidth);

  // Opening Task Detail renders full resultSummary Markdown and links.
  await userEvent.click(screen.getByRole("button", { name: /RenderMarkdownInBoard_/ }));
  const taskDetail = screen.container.querySelector<HTMLElement>(
    '[data-board-task-detail="task-md-1"]',
  );
  expect(taskDetail).not.toBeNull();
  expect([...taskDetail!.querySelectorAll("strong")].map((el) => el.textContent)).toContain(
    "formatted result",
  );
  expect(
    [...taskDetail!.querySelectorAll(":not(pre) > code")].map((el) => el.textContent),
  ).toContain("ProjectHubBoardTab");
  expect(taskDetail!.textContent).not.toContain("**formatted result**");
  const taskSpecLink = taskDetail!.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/spec"]',
  );
  expect(taskSpecLink?.textContent).toContain("Spec");

  // Switch to the dedicated Posts view and verify compact Markdown, wrapping, and horizontal scrolling.
  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  const postCard = screen.container.querySelector<HTMLElement>('[data-board-post-id="post-md-1"]');
  expect(postCard).not.toBeNull();
  expect(getComputedStyle(postCard!).overflowX).toBe("visible");

  const postAuthorEl = [...postCard!.querySelectorAll<HTMLElement>("span")].find((el) =>
    el.textContent?.startsWith("CoordinatorAgent_"),
  );
  expect(postAuthorEl).not.toBeNull();
  expect(postAuthorEl!.getBoundingClientRect().right).toBeLessThanOrEqual(
    postCard!.getBoundingClientRect().right + 1,
  );

  // Board post body renders Markdown HTML and clickable thread links instead of raw syntax.
  const postStrongs = [...postCard!.querySelectorAll("strong")].map((el) => el.textContent);
  expect(postStrongs).toContain("strong text");

  const postInlineCodes = [...postCard!.querySelectorAll(":not(pre) > code")].map(
    (el) => el.textContent,
  );
  expect(postInlineCodes).toContain("inline_code");

  expect(postCard!.querySelectorAll("ul li").length).toBeGreaterThanOrEqual(1);
  expect(postCard!.textContent).not.toContain("**strong text**");
  expect(postCard!.textContent).not.toContain("t3-thread://");

  const postExternalLink = postCard!.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/notes"]',
  );
  expect(postExternalLink?.textContent).toContain("Release Notes");
  const postThreadLink = postCard!.querySelector<HTMLAnchorElement>(
    `a[href="/${ENV_ID}/${THREAD_ID}"]`,
  );
  expect(postThreadLink).not.toBeNull();
  expect(postThreadLink!.textContent).toContain("Fix markdown worker");

  // Wide tables and code blocks scroll horizontally inside the post card without overflowing it.
  expect(postCard!.scrollWidth).toBeLessThanOrEqual(postCard!.clientWidth);
  expect(postCard!.getBoundingClientRect().width).toBeGreaterThan(600);

  const postTable = postCard!.querySelector<HTMLTableElement>(".project-hub-board-markdown table");
  expect(postTable).not.toBeNull();
  expect(Number.parseFloat(getComputedStyle(postTable!).fontSize)).toBeLessThanOrEqual(12);

  const tableViewport = postCard!.querySelector<HTMLElement>(
    '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
  );
  expect(tableViewport).not.toBeNull();
  if (tableViewport!.scrollWidth > tableViewport!.clientWidth) {
    tableViewport!.scrollLeft = tableViewport!.scrollWidth;
    expect(tableViewport!.scrollLeft).toBeGreaterThan(0);
  }

  const tailCell = [...postTable!.querySelectorAll<HTMLElement>("td")].find(
    (cell) => cell.textContent?.trim() === "ReachableTailCell",
  );
  expect(tailCell).not.toBeNull();
  expect(tailCell!.getBoundingClientRect().right).toBeLessThanOrEqual(
    tableViewport!.getBoundingClientRect().right + 1,
  );

  const postCodeBlock = postCard!.querySelector<HTMLElement>(".chat-markdown-codeblock");
  expect(postCodeBlock).not.toBeNull();
  if (postCodeBlock!.getAttribute("data-wrap") === "true") {
    const disableWrapButton = postCodeBlock!.querySelector<HTMLButtonElement>(
      'button[aria-label="Disable line wrap"]',
    );
    expect(disableWrapButton).not.toBeNull();
    await userEvent.click(disableWrapButton!);
  }
  await vi.waitFor(() => {
    const postCodePre = postCodeBlock!.querySelector<HTMLElement>("pre");
    expect(postCodePre).not.toBeNull();
    expect(postCodePre!.scrollWidth).toBeGreaterThan(postCodePre!.clientWidth);
  });
  const postCodePre = postCodeBlock!.querySelector<HTMLElement>("pre")!;
  postCodePre.scrollLeft = postCodePre.scrollWidth;
  expect(postCodePre.scrollLeft).toBeGreaterThan(0);
  expect(postCard!.scrollWidth).toBeLessThanOrEqual(postCard!.clientWidth);

  // Clicking a rendered t3-thread:// link navigates to the target thread route.
  expect(screen.router?.state.location.pathname).toBe("/");
  await userEvent.click(postThreadLink!);
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${ENV_ID}/${THREAD_ID}`),
  );
});

function makeSearchSnapshot(): ProjectHubSnapshot {
  const base = makeSnapshot();
  const now = "2026-11-28T15:00:00.000Z";
  const channelId = "chan-general";
  return {
    ...base,
    tasks: [
      {
        id: "task-23",
        projectId: PROJECT_ID,
        channelId,
        seq: 23,
        title: "Board Search & Filter Bar",
        description: "Client-side filtering for tasks and posts.",
        status: "claimed",
        priority: 80,
        labels: ["area=web", "ux-polish"],
        dependsOn: [],
        claimedByThreadId: THREAD_ID,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: "task-24",
        projectId: PROJECT_ID,
        channelId,
        seq: 24,
        title: "OAuth PKCE Refresh",
        description: "Rotate refresh tokens cleanly.",
        status: "ready",
        priority: 50,
        labels: ["area=mobile", "auth"],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
    recentPosts: [
      {
        id: "post-23",
        projectId: PROJECT_ID,
        channelId,
        taskId: "task-23",
        authorKind: "worker",
        authorThreadId: THREAD_ID,
        authorLabel: "Frontend Worker",
        kind: "review",
        body: "Keyboard shortcuts and filter pills are ready.",
        artifactIds: [],
        mentions: [],
        createdAt: now,
      },
      {
        id: "post-24",
        projectId: PROJECT_ID,
        channelId,
        taskId: "task-24",
        authorKind: "coordinator",
        authorThreadId: null,
        authorLabel: "Security Coordinator",
        kind: "decision",
        body: "Keep refresh tokens encrypted at rest.",
        artifactIds: [],
        mentions: [],
        createdAt: now,
      },
    ],
  };
}

it("filters tasks and posts live across sub-tabs, supports / and Escape shortcuts, label: queries, faceted pills, and empty states", async () => {
  await page.viewport(1200, 800);
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={makeSearchSnapshot()}
    />,
    { container },
  );

  const searchInput = screen.getByRole("searchbox", { name: "Search board tasks and posts" });

  // Pressing '/' when no editable element is focused focuses the search input.
  await userEvent.keyboard("/");
  await expect.element(searchInput).toHaveFocus();

  // Multi-token search by worker thread title matches claimed task #23 and filters out #24.
  await userEvent.type(searchInput, "fix markdown");
  await expect.element(searchInput).toHaveValue("fix markdown");
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).toBeNull();
  expect(screen.container.textContent).toContain("Showing 1 of 2 tasks");

  // Pressing Escape clears the query and blurs the search input.
  await userEvent.keyboard("{Escape}");
  await expect.element(searchInput).toHaveValue("");
  await expect.element(searchInput).not.toHaveFocus();
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).not.toBeNull();

  // Switching to Posts view shows posts and composer; typing '/' inside textarea does NOT hijack focus.
  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  expect(screen.container.querySelector('[data-board-post-id="post-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-post-id="post-24"]')).not.toBeNull();

  const postTextarea = screen.getByRole("textbox", { name: "Board post body" });
  await userEvent.click(postTextarea);
  await userEvent.keyboard("/slash");
  await expect.element(postTextarea).toHaveFocus();
  await expect.element(postTextarea).toHaveValue("/slash");
  await expect.element(searchInput).not.toHaveFocus();

  // Filter by #seq matches both post #24 in Posts view and task #24 in Tasks view.
  await userEvent.click(searchInput);
  await userEvent.type(searchInput, "#24");
  expect(screen.container.querySelector('[data-board-post-id="post-23"]')).toBeNull();
  expect(screen.container.querySelector('[data-board-post-id="post-24"]')).not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: /^Tasks\b/ }));
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).not.toBeNull();

  // label:<name> facet in search bar filters tasks directly.
  await userEvent.clear(searchInput);
  await userEvent.type(searchInput, "label:area=web");
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).toBeNull();

  // Non-matching search shows empty states and Clear filters button restores everything.
  await userEvent.clear(searchInput);
  await userEvent.type(searchInput, "zzz-no-match");
  expect(screen.container.textContent).toContain("No tasks match your search.");

  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  expect(screen.container.textContent).toContain("No posts match your search.");

  const clearButtons = screen.getByRole("button", { name: "Clear filters" }).all();
  expect(clearButtons.length).toBeGreaterThanOrEqual(1);
  await userEvent.click(clearButtons[0]!);
  await expect.element(searchInput).toHaveValue("");
  expect(screen.container.querySelector('[data-board-post-id="post-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-post-id="post-24"]')).not.toBeNull();

  // Back to Tasks: picking a label from the Labels popover adds an active label pill and updates status counts.
  await userEvent.click(screen.getByRole("button", { name: /^Tasks\b/ }));
  await userEvent.click(screen.getByRole("button", { name: "Filter by labels" }));
  await userEvent.click(page.getByRole("checkbox", { name: /area=web/ }));
  await userEvent.keyboard("{Escape}");
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).toBeNull();
  expect(screen.container.querySelector("[data-board-active-labels]")).not.toBeNull();
  expect(screen.container.textContent).toContain("All (1)");
  expect(screen.container.textContent).toContain("Claimed (1)");
  expect(screen.container.textContent).toContain("Ready (0)");

  // Removing the active label pill restores all tasks.
  await userEvent.click(screen.getByRole("button", { name: "Remove label area=web" }));
  expect(screen.container.querySelector("[data-board-active-labels]")).toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).not.toBeNull();
  expect(screen.container.textContent).toContain("All (2)");
});

it("yields / to open dialogs, ignores Escape during IME composition, keeps 30+ labels inside faceted popover, and searches scoped channel history", async () => {
  await page.viewport(420, 640);
  const base = makeSearchSnapshot();
  const manyLabels = Array.from({ length: 30 }, (_, index) => `label-${index + 1}`);
  const snapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        ...base.tasks[0]!,
        labels: manyLabels,
      },
      ...base.tasks.slice(1),
    ],
  };

  mockScopedBoardListPosts.mockReset();
  mockScopedBoardListPosts.mockResolvedValue({
    _tag: "Success",
    value: {
      posts: [
        {
          id: "post-archived-channel",
          projectId: PROJECT_ID,
          channelId: "chan-general",
          taskId: null,
          authorKind: "coordinator",
          authorThreadId: null,
          authorLabel: "Archive Bot",
          kind: "decision",
          body: "ArchivedDecisionToken991 from older channel history.",
          artifactIds: [],
          mentions: [],
          createdAt: "2026-11-20T10:00:00.000Z",
        },
      ],
    },
  });

  const container = document.createElement("div");
  container.className = "flex h-[600px] w-[390px] flex-col overflow-hidden";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  const searchInput = screen.getByRole("searchbox", { name: "Search board tasks and posts" });

  // 1. No 30-chip wall in the filter bar; only the compact Labels popover trigger appears until selected.
  const filterToolbar = screen.container.querySelector<HTMLElement>("[data-board-filter-toolbar]");
  expect(filterToolbar).not.toBeNull();
  expect(filterToolbar!.querySelector("[data-board-active-labels]")).toBeNull();
  expect(filterToolbar!.textContent).not.toContain("label-27");
  expect(
    screen.container
      .querySelector<HTMLElement>('[data-board-task-id="task-23"]')!
      .getBoundingClientRect().height,
  ).toBeGreaterThan(0);

  // Opening the Labels popover lets the user search 30+ labels, see counts, and toggle one with keyboard semantics to show ONLY its active pill.
  const labelsTrigger = screen.getByRole("button", { name: "Filter by labels" });
  await userEvent.click(labelsTrigger);
  const labelSearch = page.getByRole("textbox", { name: "Filter labels" });
  await expect.element(labelSearch).toBeVisible();
  await userEvent.type(labelSearch, "label-27");
  const labelOption = page.getByRole("checkbox", { name: /label-27/ });
  await expect.element(labelOption).toBeVisible();
  await expect.element(labelOption).toHaveAttribute("aria-checked", "false");
  await userEvent.tab();
  await expect.element(labelOption).toHaveFocus();
  await userEvent.keyboard(" ");
  await expect.element(labelOption).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(labelSearch).not.toBeInTheDocument();

  expect(screen.container.querySelector("[data-board-active-labels]")).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Remove label label-27" }));
  expect(screen.container.querySelector("[data-board-active-labels]")).toBeNull();

  // 2. Pressing '/' while a non-editable control inside an open dialog is focused does NOT steal focus.
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const backButton = document.createElement("button");
  backButton.type = "button";
  backButton.textContent = "Back";
  dialog.appendChild(backButton);
  document.body.appendChild(dialog);
  try {
    backButton.focus();
    const slashEvent = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    backButton.dispatchEvent(slashEvent);
    expect(slashEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(backButton);
    await expect.element(searchInput).not.toHaveFocus();
  } finally {
    dialog.remove();
  }

  // 3. Pressing Escape during IME composition keeps the search query and focus intact.
  await userEvent.click(searchInput);
  await userEvent.type(searchInput, "archive");
  const searchInputEl = screen.container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const imeEscape = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    isComposing: true,
  });
  searchInputEl.dispatchEvent(imeEscape);
  await expect.element(searchInput).toHaveValue("archive");
  await expect.element(searchInput).toHaveFocus();

  // 4. Switching to Posts and selecting #general on an older server (no recentPostsTotalCount)
  // preserves limit: 500 so older hosts do not lose visible channel history.
  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  await userEvent.click(screen.getByRole("button", { name: "general" }));
  await vi.waitFor(() => {
    expect(mockScopedBoardListPosts).toHaveBeenCalledWith(
      {
        projectId: PROJECT_ID,
        channelId: "chan-general",
        limit: 500,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(
      screen.container.querySelector('[data-board-post-id="post-archived-channel"]'),
    ).not.toBeNull();
  });

  await userEvent.clear(searchInput);
  await userEvent.type(searchInput, "ArchivedDecisionToken991");
  expect(
    screen.container.querySelector('[data-board-post-id="post-archived-channel"]'),
  ).not.toBeNull();
  expect(screen.container.querySelector('[data-board-post-id="post-23"]')).toBeNull();
});

it("shows loading and retryable error states for scoped history without refetching on unrelated Hub revisions", async () => {
  await page.viewport(1200, 800);
  const snapshot = makeSearchSnapshot();
  const archivedPost: ProjectHubSnapshot["recentPosts"][number] = {
    id: "post-archived-retry",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: null,
    authorKind: "coordinator",
    authorThreadId: null,
    authorLabel: "Archive Bot",
    kind: "decision",
    body: "OlderRetryToken777 outside the snapshot 100.",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-20T09:00:00.000Z",
  };

  let resolveFirstAttempt!: (
    result:
      | {
          readonly _tag: "Success";
          readonly value: { readonly posts: ProjectHubSnapshot["recentPosts"] };
        }
      | { readonly _tag: "Failure"; readonly cause: unknown },
  ) => void;
  let capturedSignal: AbortSignal | undefined;

  mockScopedBoardListPosts.mockReset();
  mockScopedBoardListPosts.mockImplementationOnce((_input, options) => {
    capturedSignal = options?.signal;
    return new Promise((resolve) => {
      resolveFirstAttempt = resolve;
    });
  });

  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  const searchInput = screen.getByRole("searchbox", { name: "Search board tasks and posts" });
  await userEvent.type(searchInput, "OlderRetryToken777");
  await userEvent.click(screen.getByRole("button", { name: "general" }));

  // Pending scoped fetch shows Loading... instead of falsely claiming no posts match.
  expect(screen.container.textContent).toContain("Loading...");
  expect(screen.container.textContent).not.toContain("No posts match your search.");
  expect(capturedSignal?.aborted).toBe(false);

  // Failed scoped fetch offers Retry without clearing the search query or claiming no matches.
  const Cause = await import("effect/Cause");
  resolveFirstAttempt({ _tag: "Failure", cause: Cause.fail(new Error("RPC timeout")) });

  const retryButton = screen.getByRole("button", { name: "Retry" });
  await expect.element(retryButton).toBeVisible();
  await expect.element(searchInput).toHaveValue("OlderRetryToken777");
  expect(screen.container.textContent).not.toContain("No posts match your search.");

  // Clicking Retry loads scoped history and surfaces the matching archived post.
  mockScopedBoardListPosts.mockResolvedValueOnce({
    _tag: "Success",
    value: { posts: [archivedPost] },
  });
  await userEvent.click(retryButton);

  await vi.waitFor(() => {
    expect(
      screen.container.querySelector('[data-board-post-id="post-archived-retry"]'),
    ).not.toBeNull();
  });
  expect(mockScopedBoardListPosts).toHaveBeenCalledTimes(2);

  // Unrelated Hub snapshot revision updates (e.g., pinning an artifact or reading outbox) do NOT refetch scoped history.
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{ ...snapshot, revision: snapshot.revision + 1 }}
    />,
  );
  expect(mockScopedBoardListPosts).toHaveBeenCalledTimes(2);

  // A new live post in #general survives even after later posts in other channels evict it from snapshot.recentPosts.
  const liveChannelPost: ProjectHubSnapshot["recentPosts"][number] = {
    id: "post-live-general",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: null,
    authorKind: "worker",
    authorThreadId: null,
    authorLabel: "Live Worker",
    kind: "status",
    body: "LiveEvictedToken555 arrived while channel was open.",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-28T13:00:00.000Z",
  };
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{
        ...snapshot,
        recentPosts: [liveChannelPost, ...snapshot.recentPosts],
        revision: snapshot.revision + 2,
      }}
    />,
  );
  // Evict liveChannelPost from snapshot.recentPosts (simulating >100 posts in another channel).
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{
        ...snapshot,
        recentPosts: [
          {
            id: "post-other-channel-flood",
            projectId: PROJECT_ID,
            channelId: "chan-reviews",
            taskId: null,
            authorKind: "worker",
            authorThreadId: null,
            authorLabel: "Review Bot",
            kind: "review",
            body: "Other channel flood post.",
            artifactIds: [],
            mentions: [],
            createdAt: "2026-11-28T14:00:00.000Z",
          },
        ],
        revision: snapshot.revision + 3,
      }}
    />,
  );
  await userEvent.clear(searchInput);
  await userEvent.type(searchInput, "LiveEvictedToken555");
  expect(screen.container.querySelector('[data-board-post-id="post-live-general"]')).not.toBeNull();
  expect(mockScopedBoardListPosts).toHaveBeenCalledTimes(2);

  // Re-entering the same channel via All channels clears prior settled state so a pending fetch shows Loading...
  await userEvent.click(screen.getByRole("button", { name: "All channels" }));
  let resolveReentry!: (
    result:
      | {
          readonly _tag: "Success";
          readonly value: { readonly posts: ProjectHubSnapshot["recentPosts"] };
        }
      | { readonly _tag: "Failure"; readonly cause: unknown },
  ) => void;
  mockScopedBoardListPosts.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveReentry = resolve;
      }),
  );
  await userEvent.click(screen.getByRole("button", { name: "general" }));
  expect(screen.container.textContent).toContain("Loading...");
  expect(screen.container.textContent).not.toContain("No posts match your search.");
  resolveReentry({ _tag: "Success", value: { posts: [liveChannelPost] } });
  await vi.waitFor(() => {
    expect(
      screen.container.querySelector('[data-board-post-id="post-live-general"]'),
    ).not.toBeNull();
  });
});

it("shows a delivered branch as In review with review round, short headSha, landing and reopen actions, and lands that delivery", async () => {
  await page.viewport(1200, 800);
  const base = makeSearchSnapshot();
  const deliveryId = "b9f1c2d4-0000-4000-8000-000000000024";
  const snapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        ...base.tasks[1]!,
        status: "claimed",
        linkedBranch: "t3/oauth-pkce",
        reviewRound: 2,
        review: {
          deliveryId,
          branch: "t3/oauth-pkce",
          headSha: "abc1234def",
          deliveredAt: "2026-11-28T16:00:00.000Z",
        },
      },
    ],
  };
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  boardPermissions.allowed = true;
  await expect.element(screen.getByText("In review", { exact: true }).first()).toBeVisible();
  await expect.element(screen.getByText("Round 2/4", { exact: true }).first()).toBeVisible();
  // Commit SHA lives inside Task Detail rather than cluttering the list row.
  const taskRow = screen.container.querySelector('[data-board-task-id="task-24"]');
  expect(taskRow?.textContent).not.toContain("abc1234");
  expect(taskRow?.textContent).not.toContain("Unassign");

  // Overflow menu exposes Reopen and Cancel (and omits Unassign for in-review tasks).
  await userEvent.click(screen.getByRole("button", { name: "More actions for task #24" }));
  await expect.element(page.getByRole("menuitem", { name: "Reopen" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Cancel" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Unassign" }).query()).toBeNull();
  await userEvent.keyboard("{Escape}");

  // Opening task detail shows the review round, short headSha, and full action buttons.
  await userEvent.click(screen.getByRole("button", { name: /OAuth PKCE Refresh/ }));
  const detail = screen.container.querySelector('[data-board-task-detail="task-24"]');
  expect(detail).not.toBeNull();
  expect(detail?.textContent).toContain("Round 2");
  expect(detail?.textContent).toContain("abc1234");
  await expect.element(screen.getByRole("button", { name: "Reopen" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Mark Landed" }).first());
  await vi.waitFor(() =>
    expect(mockTaskCommand).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      taskId: "task-24",
      land: { deliveryId },
    }),
  );
});

it("hides Board task actions and post composers from a session without permissions", async () => {
  boardPermissions.allowed = false;
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  try {
    await using screen = await render(
      <ProjectHubBoardTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/project"
        snapshot={makeSearchSnapshot()}
      />,
      { container },
    );
    await expect.element(screen.getByText("OAuth PKCE Refresh").first()).toBeVisible();
    for (const label of ["Complete", "Fail", "Cancel", "Reopen", "Unassign"]) {
      expect(screen.getByRole("button", { name: label }).elements()).toHaveLength(0);
    }

    // Opening task detail hides the in-context post composer when post permission is denied.
    await userEvent.click(screen.getByRole("button", { name: /OAuth PKCE Refresh/ }));
    expect(screen.container.querySelector('[data-board-task-detail="task-24"]')).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Board post body" }).elements()).toHaveLength(0);

    // Switching to Posts view also hides the channel post composer when post permission is denied.
    await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
    expect(screen.getByRole("textbox", { name: "Board post body" }).elements()).toHaveLength(0);
  } finally {
    boardPermissions.allowed = true;
  }
});

it("opens task detail with both taskId-linked and task:#seq-mentioned posts and posts comments in context", async () => {
  await page.viewport(1200, 800);
  mockScopedBoardListPosts.mockReset();
  mockScopedBoardListPosts.mockResolvedValue({ _tag: "Success", value: { posts: [] } });
  mockPostCommand.mockReset();
  mockPostCommand.mockResolvedValue({ _tag: "Success", value: { id: "post-new-ctx" } });

  const base = makeSearchSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...base,
    recentPosts: [
      ...base.recentPosts,
      {
        id: "post-mention-23",
        projectId: PROJECT_ID,
        channelId: "chan-general",
        taskId: null,
        authorKind: "coordinator",
        authorThreadId: null,
        authorLabel: "Coordinator",
        kind: "handoff",
        body: "Reviewing task:#23 alongside mobile parity.",
        artifactIds: [],
        mentions: ["task:#23"],
        createdAt: "2026-11-28T16:00:00.000Z",
      },
    ],
  };

  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  // Task #23 should show count of 2 related posts (post-23 via taskId + post-mention-23 via task:#23).
  const task23Card = screen.container.querySelector<HTMLElement>('[data-board-task-id="task-23"]');
  expect(task23Card).not.toBeNull();
  expect(task23Card!.textContent).toContain("2 posts");

  // Opening Task #23 shows its detail pane and both related posts (and excludes post-24).
  await userEvent.click(screen.getByRole("button", { name: /Board Search & Filter Bar/ }));
  const detailPane = screen.container.querySelector<HTMLElement>(
    '[data-board-task-detail="task-23"]',
  );
  expect(detailPane).not.toBeNull();
  expect(detailPane!.querySelector('[data-board-post-id="post-23"]')).not.toBeNull();
  expect(detailPane!.querySelector('[data-board-post-id="post-mention-23"]')).not.toBeNull();
  expect(detailPane!.querySelector('[data-board-post-id="post-24"]')).toBeNull();

  // Posting a comment in task detail submits with taskId: "task-23".
  const composer = screen.getByRole("textbox", { name: "Board post body" });
  await userEvent.type(composer, "Shipped faceted labels @coordinator");
  await userEvent.click(screen.getByRole("button", { name: "Post" }));
  await vi.waitFor(() => {
    expect(mockPostCommand).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      channelId: "chan-general",
      taskId: "task-23",
      kind: "note",
      body: "Shipped faceted labels @coordinator",
      mentions: ["coordinator"],
    });
  });
  await expect.element(composer).toHaveValue("");

  // Closing task detail returns to full-width Tasks list; jumping from Posts #24 badge opens Task #24 detail.
  await userEvent.click(screen.getByRole("button", { name: "Close task details" }));
  expect(screen.container.querySelector('[data-board-task-detail="task-23"]')).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  await userEvent.click(screen.getByRole("button", { name: "Open task #24" }));
  expect(screen.container.querySelector('[data-board-task-detail="task-24"]')).not.toBeNull();
});

it("keys composer drafts by destination and keeps newer edits safe across deferred in-flight sends", async () => {
  await page.viewport(1200, 800);
  mockScopedBoardListPosts.mockReset();
  mockScopedBoardListPosts.mockResolvedValue({ _tag: "Success", value: { posts: [] } });
  mockPostCommand.mockReset();

  let resolveTaskASend!: (value: unknown) => void;
  let resolveTaskAEditedSend!: (value: unknown) => void;
  let resolveTaskAKindChangedSend!: (value: unknown) => void;
  mockPostCommand
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTaskASend = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTaskAEditedSend = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTaskAKindChangedSend = resolve;
        }),
    );

  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={makeSearchSnapshot()}
    />,
    { container },
  );

  // Open Task #23, select Review kind, and type a draft.
  await userEvent.click(screen.getByRole("button", { name: /Board Search & Filter Bar/ }));
  const kindTrigger = screen.getByRole("combobox", { name: "Post kind" });
  await userEvent.click(kindTrigger);
  await userEvent.click(page.getByRole("option", { name: "Review" }));
  const composer = screen.getByRole("textbox", { name: "Board post body" });
  await userEvent.type(composer, "Draft for task 23");
  await expect.element(composer).toHaveValue("Draft for task 23");

  // Switching to Task #24 starts clean (no text or kind bleed from #23).
  await userEvent.click(screen.getByRole("button", { name: /OAuth PKCE Refresh/ }));
  await expect.element(composer).toHaveValue("");
  await expect.element(kindTrigger).toHaveTextContent("Note");

  // Switching to Posts also starts clean without bleeding task drafts.
  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  await expect.element(composer).toHaveValue("");
  await userEvent.type(composer, "Channel announcement");

  // Return to Task #23: its draft and kind are preserved. Start a deferred send.
  await userEvent.click(screen.getByRole("button", { name: /^Tasks\b/ }));
  await userEvent.click(screen.getByRole("button", { name: /Board Search & Filter Bar/ }));
  await expect.element(composer).toHaveValue("Draft for task 23");
  await expect.element(kindTrigger).toHaveTextContent("Review");
  await userEvent.click(screen.getByRole("button", { name: "Post" }));

  // While Task #23 send is in flight, switch to Task #24 and type a new draft.
  await userEvent.click(screen.getByRole("button", { name: /OAuth PKCE Refresh/ }));
  await userEvent.type(composer, "Draft for task 24");

  // Resolving Task #23's send clears Task #23's draft without touching Task #24 or Posts drafts.
  resolveTaskASend({ _tag: "Success", value: { id: "post-task-23-sent" } });
  await vi.waitFor(() => {
    expect(mockPostCommand).toHaveBeenCalledTimes(1);
  });
  await expect.element(composer).toHaveValue("Draft for task 24");

  // Return to Task #23: body was cleared; start a second send and edit the draft while in flight.
  await userEvent.click(screen.getByRole("button", { name: /Board Search & Filter Bar/ }));
  await expect.element(composer).toHaveValue("");
  await userEvent.type(composer, "First pass");
  await userEvent.click(screen.getByRole("button", { name: "Post" }));
  await userEvent.type(composer, " + follow-up edit");
  resolveTaskAEditedSend({ _tag: "Success", value: { id: "post-task-23-second" } });
  await vi.waitFor(() => {
    expect(mockPostCommand).toHaveBeenCalledTimes(2);
  });
  await expect.element(composer).toHaveValue("First pass + follow-up edit");

  // Changing only the post kind while a send is in flight also preserves the draft on resolution.
  await userEvent.click(screen.getByRole("button", { name: "Post" }));
  await userEvent.click(kindTrigger);
  await userEvent.click(page.getByRole("option", { name: "Decision" }));
  resolveTaskAKindChangedSend({ _tag: "Success", value: { id: "post-task-23-third" } });
  await vi.waitFor(() => {
    expect(mockPostCommand).toHaveBeenCalledTimes(3);
  });
  await expect.element(composer).toHaveValue("First pass + follow-up edit");
  await expect.element(kindTrigger).toHaveTextContent("Decision");

  // Posts draft also survived untouched.
  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  await expect.element(composer).toHaveValue("Channel announcement");
});

it("loads aged-out mention-only related posts, keeps Posts filters & counts isolated, and renders P0 badges", async () => {
  await page.viewport(1200, 800);
  const base = makeSearchSnapshot();
  const reviewsChannel = {
    id: "chan-reviews",
    projectId: PROJECT_ID,
    name: "reviews",
    description: "Code reviews",
    createdAt: "2026-11-28T10:00:00.000Z",
  };
  const snapshot: ProjectHubSnapshot = {
    ...base,
    channels: [...base.channels, reviewsChannel],
    tasks: [
      {
        ...base.tasks[0]!,
        priority: 0,
      },
      base.tasks[1]!,
    ],
  };

  const agedOutMentionPost: ProjectHubSnapshot["recentPosts"][number] = {
    id: "post-aged-mention-23",
    projectId: PROJECT_ID,
    channelId: "chan-reviews",
    taskId: null,
    authorKind: "worker",
    authorThreadId: null,
    authorLabel: "Review Bot",
    kind: "review",
    body: "Aged-out review referencing task:#23 outside the recent 100 snapshot.",
    artifactIds: [],
    mentions: ["task:#23"],
    createdAt: "2026-11-15T09:00:00.000Z",
  };
  const historicalChannelPosts: ProjectHubSnapshot["recentPosts"] = Array.from(
    { length: 4 },
    (_, index) => ({
      id: `post-reviews-hist-${index + 1}`,
      projectId: PROJECT_ID,
      channelId: "chan-reviews",
      taskId: null,
      authorKind: "worker",
      authorThreadId: null,
      authorLabel: "Review Bot",
      kind: "review",
      body: `Historical review ${index + 1}`,
      artifactIds: [],
      mentions: [],
      createdAt: `2026-11-1${index}T09:00:00.000Z`,
    }),
  );

  mockScopedBoardListPosts.mockReset();
  mockScopedBoardListPosts.mockImplementation(async (input) => {
    if (input.taskId === "task-23") {
      return { _tag: "Success", value: { posts: [agedOutMentionPost] } };
    }
    if (input.channelId === "chan-reviews") {
      return { _tag: "Success", value: { posts: historicalChannelPosts } };
    }
    return { _tag: "Success", value: { posts: [] } };
  });

  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  // P0 badge renders visibly on both the task card and task detail header.
  const task23Card = screen.container.querySelector<HTMLElement>('[data-board-task-id="task-23"]');
  expect(task23Card?.textContent).toContain("P0");

  // Opening Task #23 fetches task-scoped history and surfaces the aged-out mention-only post from #reviews.
  await userEvent.click(screen.getByRole("button", { name: /Board Search & Filter Bar/ }));
  await vi.waitFor(() => {
    const detail = screen.container.querySelector<HTMLElement>(
      '[data-board-task-detail="task-23"]',
    );
    expect(detail).not.toBeNull();
    expect(detail!.textContent).toContain("P0");
    expect(detail!.querySelector('[data-board-post-id="post-aged-mention-23"]')).not.toBeNull();
  });
  await userEvent.click(screen.getByRole("button", { name: "Close task details" }));

  // Select task-only filters (status + picked label), then switch to Posts:
  // Posts must NOT show "Clear filters", "Showing X of X posts", or task label pills.
  await userEvent.click(screen.getByRole("button", { name: /^Claimed \(/ }));
  await userEvent.click(screen.getByRole("button", { name: "Filter by labels" }));
  await userEvent.click(page.getByRole("checkbox", { name: /area=web/ }));
  await userEvent.keyboard("{Escape}");
  expect(screen.container.querySelector("[data-board-active-labels]")).not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  expect(screen.container.querySelector("[data-board-active-labels]")).toBeNull();
  expect(screen.getByRole("button", { name: "Clear filters" }).elements()).toHaveLength(0);
  expect(screen.container.textContent).not.toContain("Showing 2 of 2 posts");

  // Select #reviews in Posts: the Posts tab omits the jumping count badge and stays consistent on Tasks <-> Posts.
  await userEvent.click(screen.getByRole("button", { name: "reviews" }));
  await vi.waitFor(() => {
    expect(
      screen.container.querySelector('[data-board-post-id="post-reviews-hist-1"]'),
    ).not.toBeNull();
  });
  const postsTab = screen.getByRole("button", { name: /^Posts\b/ });
  expect(postsTab.element().textContent?.trim()).toBe("Posts");
  await userEvent.click(screen.getByRole("button", { name: /^Tasks\b/ }));
  expect(postsTab.element().textContent?.trim()).toBe("Posts");

  // Return to Posts, clear Posts filters (#reviews channel), and verify task-only filters remain intact on Tasks!
  await userEvent.click(postsTab);
  await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await userEvent.click(screen.getByRole("button", { name: /^Tasks\b/ }));
  expect(screen.container.querySelector("[data-board-active-labels]")).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-23"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-board-task-id="task-24"]')).toBeNull();
});

it("sorts tasks by Priority (default), Recently updated, Newest, and Oldest", async () => {
  await page.viewport(1200, 800);
  const base = makeSearchSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        ...base.tasks[0]!,
        id: "task-completed-p1",
        seq: 10,
        title: "Completed P1 Task",
        status: "completed",
        priority: 1,
        updatedAt: "2026-11-30T10:00:00.000Z",
      },
      {
        ...base.tasks[1]!,
        id: "task-ready-p50",
        seq: 20,
        title: "Ready P50 Task",
        status: "ready",
        priority: 50,
        updatedAt: "2026-11-30T14:00:00.000Z",
      },
      {
        ...base.tasks[1]!,
        id: "task-ready-p2",
        seq: 30,
        title: "Ready P2 Task",
        status: "ready",
        priority: 2,
        updatedAt: "2026-11-30T12:00:00.000Z",
      },
    ],
  };

  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  const renderedTaskIds = () =>
    [...screen.container.querySelectorAll<HTMLElement>("[data-board-task-id]")].map((el) =>
      el.getAttribute("data-board-task-id"),
    );

  // Default: Priority (active P2 -> active P50 -> terminal P1).
  expect(renderedTaskIds()).toEqual(["task-ready-p2", "task-ready-p50", "task-completed-p1"]);

  // Recently updated.
  const sortTrigger = screen.getByRole("combobox", { name: "Sort tasks" });
  await userEvent.click(sortTrigger);
  await userEvent.click(page.getByRole("option", { name: "Recently updated" }));
  expect(renderedTaskIds()).toEqual(["task-ready-p50", "task-ready-p2", "task-completed-p1"]);

  // Newest.
  await userEvent.click(sortTrigger);
  await userEvent.click(page.getByRole("option", { name: "Newest" }));
  expect(renderedTaskIds()).toEqual(["task-ready-p2", "task-ready-p50", "task-completed-p1"]);

  // Oldest.
  await userEvent.click(sortTrigger);
  await userEvent.click(page.getByRole("option", { name: "Oldest" }));
  expect(renderedTaskIds()).toEqual(["task-completed-p1", "task-ready-p50", "task-ready-p2"]);
});

it("stacks the task detail pane under the tasks when the Workspace pane cannot fit both columns", async () => {
  await page.viewport(1440, 900);
  localStorage.removeItem("t3code.projectHub.boardTaskDetailWidth");
  const container = document.createElement("div");
  container.className = "flex h-[720px] flex-col";
  try {
    await using screen = await render(
      <ProjectHubBoardTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/project"
        snapshot={makeSnapshot()}
      />,
      { container },
    );

    // Open Task Detail to activate the resizable split pane.
    await userEvent.click(screen.getByRole("button", { name: /RenderMarkdownInBoard_/ }));
    const handle = screen.getByRole("separator", { name: "Resize task details" });
    // Splitting needs 280px of tasks, 300px of detail, and 48px for the divider to travel.
    for (const { width, split } of [
      { width: 768, split: true },
      { width: 512, split: false },
      { width: 591, split: false },
      { width: 627, split: false },
      { width: 640, split: true },
    ]) {
      container.style.width = `${width}px`;
      if (!split) {
        await expect.element(handle).not.toBeInTheDocument();
        continue;
      }
      await expect.element(handle).toBeInTheDocument();
      // The row re-measures in its next resize observation, before paint.
      await vi.waitFor(() => {
        const detail = handle.element().parentElement!;
        const detailWidth = detail.getBoundingClientRect().width;
        expect(detailWidth).toBeGreaterThanOrEqual(300);
        expect(detail.parentElement!.clientWidth - detailWidth).toBeGreaterThanOrEqual(280);
        expect(Number(handle.element().getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(348);
      });
    }
  } finally {
    localStorage.removeItem("t3code.projectHub.boardTaskDetailWidth");
  }
});

it("shows partial count indicators and paginates older posts in task detail, channel, and All posts views", async () => {
  await page.viewport(1200, 800);
  const base = makeSnapshot();
  const focusedTaskId = base.tasks[0]!.id;
  const taskNewPost: ProjectHubSnapshot["recentPosts"][number] = {
    id: "task-post-new",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: focusedTaskId,
    authorKind: "worker",
    authorThreadId: null,
    authorLabel: "Worker A",
    kind: "note",
    body: "Newest task discussion note",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-28T13:00:00.000Z",
  };
  const taskOldPost: ProjectHubSnapshot["recentPosts"][number] = {
    id: "task-post-old",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: focusedTaskId,
    authorKind: "coordinator",
    authorThreadId: null,
    authorLabel: "Coordinator",
    kind: "decision",
    body: "Older task decision from page 2",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-20T09:00:00.000Z",
  };
  const olderAllPost: ProjectHubSnapshot["recentPosts"][number] = {
    id: "all-post-old",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: null,
    authorKind: "worker",
    authorThreadId: null,
    authorLabel: "History Worker",
    kind: "status",
    body: "Older project-wide board post from cursor",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-15T08:00:00.000Z",
  };

  const snapshot: ProjectHubSnapshot = {
    ...base,
    recentPosts: [taskNewPost],
    recentPostsTotalCount: 2,
    recentPostsNextCursor: "cursor-all-1",
  };

  mockScopedBoardListPosts.mockReset();
  mockScopedBoardListPosts.mockImplementation(async (input) => {
    if (input.taskId === focusedTaskId && input.cursor === undefined) {
      return {
        _tag: "Success",
        value: {
          posts: [taskNewPost],
          nextCursor: "cursor-task-1",
          hasMore: true,
          totalCount: 2,
        },
      };
    }
    if (input.taskId === focusedTaskId && input.cursor === "cursor-task-1") {
      return {
        _tag: "Success",
        value: {
          posts: [taskOldPost],
          nextCursor: null,
          hasMore: false,
          totalCount: 2,
        },
      };
    }
    if (
      input.taskId === undefined &&
      input.channelId === undefined &&
      input.cursor === "cursor-all-1"
    ) {
      return {
        _tag: "Success",
        value: {
          posts: [olderAllPost],
          nextCursor: null,
          hasMore: false,
          totalCount: 2,
        },
      };
    }
    return {
      _tag: "Success",
      value: { posts: [], nextCursor: null, hasMore: false, totalCount: 0 },
    };
  });

  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  // 1. Task detail shows partial indicator "Showing 1 of 2", fetches with bounded limit 50 on upgraded servers, and loads page 2 on "Load older".
  await userEvent.click(screen.getByRole("button", { name: /RenderMarkdownInBoard_/ }));
  await vi.waitFor(() => {
    expect(screen.container.textContent).toContain("Showing 1 of 2");
  });
  expect(mockScopedBoardListPosts).toHaveBeenCalledWith(
    {
      projectId: PROJECT_ID,
      taskId: focusedTaskId,
      limit: 50,
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Load older" }));
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[data-board-post-id="task-post-old"]')).not.toBeNull();
  });
  expect(screen.container.querySelector('[data-board-post-id="task-post-new"]')).not.toBeNull();
  expect(screen.container.textContent).not.toContain("Load older");

  // 2. Switching to Posts ("All" channels) surfaces snapshot cursor pagination without eager fetch,
  // then loads older project-wide history when clicking "Load older".
  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  expect(screen.container.textContent).toContain("Showing 1 of 2");
  await userEvent.click(screen.getByRole("button", { name: "Load older" }));
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[data-board-post-id="all-post-old"]')).not.toBeNull();
  });
  expect(screen.container.textContent).not.toContain("Load older");
});

it("gates the Groom Board badge by suggestion count and permission, and previews checkboxes before applying only checked actions", async () => {
  const now = "2026-11-27T20:00:00.000Z";
  mockGroomPreview.mockReset();
  mockGroomApply.mockReset();
  boardPermissions.allowed = true;

  const baseSnapshot = makeSnapshot();

  // 1. Quiet when suggestionCount === 0: no badge rendered and no eager preview RPC fired.
  {
    const container = document.createElement("div");
    container.className = "flex h-[720px] w-[1080px] flex-col";
    await using screen = await render(
      <ProjectHubBoardTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/project"
        snapshot={{
          ...baseSnapshot,
          boardGroomingSummary: { suggestionCount: 0, detectedAt: now },
        }}
      />,
      { container },
    );
    expect(screen.container.querySelector("[data-board-groom-trigger]")).toBeNull();
    expect(mockGroomPreview).not.toHaveBeenCalled();
  }

  // 2. Hidden when operate permission is denied even when suggestions exist.
  boardPermissions.allowed = false;
  {
    const container = document.createElement("div");
    container.className = "flex h-[720px] w-[1080px] flex-col";
    await using screen = await render(
      <ProjectHubBoardTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/project"
        snapshot={{
          ...baseSnapshot,
          boardGroomingSummary: { suggestionCount: 2, detectedAt: now },
        }}
      />,
      { container },
    );
    expect(screen.container.querySelector("[data-board-groom-trigger]")).toBeNull();
  }

  // 3. Visible when permitted and suggestionCount > 0; preview -> fuzzy unchecked by default -> stale refresh preserves selection -> apply only checked.
  boardPermissions.allowed = true;
  const previewReport: ProjectBoardGroomingReport = {
    projectId: PROJECT_ID,
    detectedAt: now,
    suggestionCount: 3,
    suggestions: [
      {
        id: "close_stale_parent:task-52",
        category: "close_stale_parent",
        taskId: "task-52",
        taskSeq: 52,
        taskTitle: "Epic: Board hygiene",
        currentStatus: "ready",
        targetStatus: "completed",
        completedChildSeqs: [53, 54],
        expectedCompletedTaskIds: ["task-53", "task-54"],
        expectedUpdatedAt: now,
        reason: "raw server reason should not render directly",
      },
      {
        id: "merge_duplicate_label:Bug=>bug",
        category: "merge_duplicate_label",
        fromLabel: "Bug",
        toLabel: "bug",
        matchKind: "exact",
        tasks: [
          { taskId: "task-1", seq: 1, title: "Fix crash", expectedUpdatedAt: now },
          { taskId: "task-2", seq: 2, title: "Fix scroll", expectedUpdatedAt: now },
        ],
        canonicalUsageCount: 4,
        reason: "raw exact server reason",
      },
      {
        id: "merge_duplicate_label:dreamign=>dreaming",
        category: "merge_duplicate_label",
        fromLabel: "dreamign",
        toLabel: "dreaming",
        matchKind: "fuzzy",
        tasks: [{ taskId: "task-3", seq: 3, title: "Dream polish", expectedUpdatedAt: now }],
        canonicalUsageCount: 5,
        reason: "raw fuzzy server reason",
      },
    ],
  };
  const refreshedReport: ProjectBoardGroomingReport = {
    ...previewReport,
    detectedAt: "2026-11-27T20:05:00.000Z",
  };
  mockGroomPreview
    .mockResolvedValueOnce({ _tag: "Success", value: previewReport })
    .mockResolvedValueOnce({ _tag: "Success", value: refreshedReport });
  mockGroomApply.mockResolvedValue({
    _tag: "Success",
    value: {
      appliedCount: 1,
      skippedCount: 0,
      appliedSuggestionIds: ["close_stale_parent:task-52"],
      skipped: [],
      updatedTaskIds: ["task-52"],
    },
  });

  const initialGroomSnapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    boardGroomingSummary: { suggestionCount: 3, detectedAt: now },
  };
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={initialGroomSnapshot}
    />,
    { container },
  );

  const trigger = screen.container.querySelector("[data-board-groom-trigger]");
  expect(trigger).not.toBeNull();
  expect(trigger?.textContent).toContain("Groom Board");
  expect(trigger?.textContent).toContain("3");

  await userEvent.click(screen.getByRole("button", { name: /Groom Board/ }));
  await vi.waitFor(() => {
    expect(mockGroomPreview).toHaveBeenCalledWith({ projectId: PROJECT_ID });
    expect(document.body.textContent).toContain("Epic: Board hygiene");
    // Exact + close parent selected by default (2 of 3); fuzzy merge unchecked by default.
    expect(document.body.textContent).toContain("Apply selected (2)");
  });
  expect(document.body.textContent).toContain("All 2 child tasks (#53, #54) are completed.");
  expect(document.body.textContent).toContain("Fuzzy match");
  expect(document.body.textContent).not.toContain("raw server reason");
  await expect
    .element(page.getByRole("checkbox", { name: "Select #52: Close stale parent" }))
    .toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Select: Merge label Bug to bug" }))
    .toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Select: Merge label dreamign to dreaming" }))
    .not.toBeChecked();

  // Uncheck the exact label merge suggestion so only the stale parent close is selected.
  await userEvent.click(page.getByRole("checkbox", { name: "Select: Merge label Bug to bug" }));
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Apply selected (1)");
  });

  // Simulate a live Board task mutation while the preview dialog is open -> stale banner appears.
  const mutatedTasksSnapshot: ProjectHubSnapshot = {
    ...initialGroomSnapshot,
    revision: initialGroomSnapshot.revision + 1,
    tasks: [
      {
        ...initialGroomSnapshot.tasks[0]!,
        updatedAt: "2026-11-27T20:03:00.000Z",
      },
      ...initialGroomSnapshot.tasks.slice(1),
    ],
  };
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={mutatedTasksSnapshot}
    />,
  );
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "The Board changed since this preview was generated.",
    );
  });

  // Clicking Refresh preview reloads the preview while preserving the user's unchecked selection.
  await userEvent.click(page.getByRole("button", { name: "Refresh preview" }));
  await vi.waitFor(() => {
    expect(mockGroomPreview).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector("[data-grooming-stale-banner]")).toBeNull();
  });
  expect(document.body.textContent).toContain("Apply selected (1)");
  await expect
    .element(page.getByRole("checkbox", { name: "Select: Merge label Bug to bug" }))
    .not.toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Select: Merge label dreamign to dreaming" }))
    .not.toBeChecked();

  expect(mockGroomApply).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Apply selected (1)" }));
  await vi.waitFor(() => {
    expect(mockGroomApply).toHaveBeenCalledTimes(1);
  });
  expect(mockGroomApply).toHaveBeenCalledWith({
    projectId: PROJECT_ID,
    actions: [
      {
        suggestionId: "close_stale_parent:task-52",
        category: "close_stale_parent",
        taskId: "task-52",
        expectedStatus: "ready",
        expectedUpdatedAt: now,
        expectedCompletedTaskIds: ["task-53", "task-54"],
      },
    ],
  });
});

it("renders Round N/M badges and +1 round override button at review cap when host supports it", async () => {
  boardPermissions.allowed = true;
  mockGrantReviewRound.mockClear();
  const base = makeSearchSnapshot();
  const legacyAtCapSnapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
    },
    tasks: [
      {
        ...base.tasks[1]!,
        reviewRound: 2,
        reviewBonusRounds: 0,
      },
    ],
  };

  // Older host omitting supportsReviewRoundGrant still shows Round 2/2 but hides +1 round.
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={legacyAtCapSnapshot}
    />,
  );
  await expect.element(screen.getByText("Round 2/2", { exact: true }).first()).toBeVisible();
  expect(
    Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "+1 round",
    ),
  ).toBeUndefined();

  // Host advertising supportsReviewRoundGrant: true shows +1 round at cap.
  const atCapSnapshot: ProjectHubSnapshot = {
    ...legacyAtCapSnapshot,
    supportsReviewRoundGrant: true,
  };
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={atCapSnapshot}
    />,
  );

  const grantButton = screen.getByRole("button", { name: "+1 round" }).first();
  await expect.element(grantButton).toBeVisible();
  await userEvent.click(grantButton);

  await vi.waitFor(() => {
    expect(mockGrantReviewRound).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      taskId: "task-24",
      rounds: 1,
    });
  });

  // Once bonus round is applied, badge shows Round 2/3 and +1 round hides until cap is reached again.
  const grantedSnapshot: ProjectHubSnapshot = {
    ...atCapSnapshot,
    tasks: [
      {
        ...atCapSnapshot.tasks[0]!,
        reviewBonusRounds: 1,
      },
    ],
  };
  await screen.rerender(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={grantedSnapshot}
    />,
  );
  await expect.element(screen.getByText("Round 2/3", { exact: true }).first()).toBeVisible();
  expect(
    Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "+1 round",
    ),
  ).toBeUndefined();
});

it("uses Unassign, hides healthy leases, and omits raw authorKind and standard post kind pills", async () => {
  await page.viewport(1200, 800);
  using _timers = fakeTimers();
  vi.setSystemTime(new Date("2026-12-09T03:00:00.000Z"));
  const base = makeSearchSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        ...base.tasks[0]!,
        id: "task-healthy-lease",
        seq: 41,
        title: "Healthy Lease Task",
        status: "claimed",
        leaseExpiresAt: "2026-12-09T03:18:00.000Z",
      },
      {
        ...base.tasks[0]!,
        id: "task-expiring-lease",
        seq: 42,
        title: "Expiring Lease Task",
        status: "claimed",
        leaseExpiresAt: "2026-12-09T03:02:00.000Z",
      },
    ],
    recentPosts: [
      {
        ...base.recentPosts[0]!,
        id: "post-note-1",
        authorKind: "worker",
        authorLabel: "Builder",
        kind: "note",
        body: "Shipped the initial draft",
      },
      {
        ...base.recentPosts[0]!,
        id: "post-decision-1",
        authorKind: "coordinator",
        authorLabel: "Coordinator",
        kind: "decision",
        body: "Approved architecture",
      },
      {
        ...base.recentPosts[0]!,
        id: "post-sys-1",
        authorKind: "system",
        authorLabel: "System",
        kind: "system_event",
        body: "Task claimed automatically",
      },
    ],
  };

  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
  );

  const healthyCard = screen.container.querySelector('[data-board-task-id="task-healthy-lease"]');
  const expiringCard = screen.container.querySelector('[data-board-task-id="task-expiring-lease"]');
  expect(healthyCard?.textContent).not.toContain("Release Lease");
  expect(healthyCard?.textContent).not.toContain("lease");
  expect(healthyCard?.textContent).not.toContain("Expiring");
  expect(expiringCard?.textContent).toContain("Expiring");

  // Unassign action is cleanly accessible from the row's overflow menu (and not labeled "Release Lease").
  await userEvent.click(screen.getByRole("button", { name: "More actions for task #41" }));
  await expect.element(page.getByRole("menuitem", { name: "Unassign" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Release Lease" }).query()).toBeNull();
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByRole("button", { name: /^Posts\b/ }));
  const noteCard = screen.container.querySelector('[data-board-post-id="post-note-1"]');
  const decisionCard = screen.container.querySelector('[data-board-post-id="post-decision-1"]');
  const sysCard = screen.container.querySelector('[data-board-post-id="post-sys-1"]');
  expect(noteCard?.textContent).not.toContain("worker");
  expect(noteCard?.textContent).not.toContain("note");
  expect(decisionCard?.textContent).toContain("Decision");
  expect(decisionCard?.textContent).not.toContain("coordinator");
  expect(sysCard?.textContent).not.toContain("system_event");
});

it("reactively surfaces Expiring and Claim expired badges as a claimed task lease ages", async () => {
  await page.viewport(1200, 800);
  using _timers = fakeTimers({ now: Date.parse("2026-12-09T03:00:00.000Z") });
  const base = makeSearchSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...base,
    tasks: [
      {
        ...base.tasks[0]!,
        id: "task-aging-lease",
        seq: 43,
        title: "Aging Lease Task",
        status: "claimed",
        leaseExpiresAt: "2026-12-09T03:10:00.000Z",
      },
    ],
  };

  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
  );

  const taskCard = () => screen.container.querySelector('[data-board-task-id="task-aging-lease"]');
  expect(taskCard()?.textContent).not.toContain("Expiring");
  expect(taskCard()?.textContent).not.toContain("Claim expired");

  // Advance across the 5-minute threshold without changing snapshot props.
  await act(() => vi.advanceTimersByTime(5 * 60_000 + 1_000));
  expect(taskCard()?.textContent).toContain("Expiring");
  expect(taskCard()?.textContent).not.toContain("Claim expired");

  // Advance past lease expiry.
  await act(() => vi.advanceTimersByTime(5 * 60_000));
  expect(taskCard()?.textContent).toContain("Claim expired");
  expect(taskCard()?.textContent).not.toContain("Expiring");
});
