import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  type ProjectArtifactCommentThread,
  type ProjectArtifactContent,
  type ProjectArtifactMeta,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-expanded-picker");
const PROJECT_ID = ProjectId.make("proj-expanded-picker");
const COORD_THREAD_ID = ThreadId.make("thread-coordinator-picker");
const AUTHOR_THREAD_ID = ThreadId.make("thread-worker-author");
const OTHER_WORKER_ID = ThreadId.make("thread-worker-other");
const SECOND_AUTHOR_ID = ThreadId.make("thread-worker-second");
const NOW = "2026-12-09T12:00:00.000Z";

const mockState = vi.hoisted(() => ({
  projectThreads: [] as Array<EnvironmentThreadShell>,
  artifactsById: {} as Record<string, ProjectArtifactContent>,
  commentsByArtifactId: {} as Record<string, Array<ProjectArtifactCommentThread>>,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
  Link: (({
    children,
    to,
    params,
    ...rest
  }: {
    readonly children?: ReactNode;
    readonly to?: string;
    readonly params?: Record<string, string>;
    readonly [key: string]: unknown;
  }) => (
    <a
      {...rest}
      href={to && params ? `${to}:${JSON.stringify(params)}` : "#"}
      data-to={to}
      data-params={params ? JSON.stringify(params) : undefined}
    >
      {children}
    </a>
  )) as never,
}));

vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => vi.fn(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({})) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (() => null) as never,
  useProjects: () => [],
  useQuietThreadShell: () => null,
  useServerConfigs: (() => new Map()) as never,
  useThreadShellsForProjectRefs: () => mockState.projectThreads,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => [ENV_ID],
  useEnvironmentIdentities: () => [{ environmentId: ENV_ID, label: "Local" }],
  useEnvironmentHttpBaseUrl: () => "http://127.0.0.1:3773",
  useEnvironmentProviders: () => new Map(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const proxy = new Proxy(actual.serverEnvironment, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (value && typeof value === "object" && "permissionAtom" in value) {
        return { ...value, permissionAtom: () => allow };
      }
      return value;
    },
  });
  return {
    ...actual,
    serverEnvironment: proxy,
  };
});

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      registry: unknown,
      command: { readonly label?: string },
      payload: { readonly input?: Record<string, unknown> },
      options: unknown,
    ) => {
      const label = command?.label ?? "";
      const input = payload?.input ?? {};
      if (label.endsWith("artifact-share-list")) {
        return { _tag: "Success", value: { shares: [], relayConnected: true } };
      }
      if (label.endsWith("artifact-list")) {
        return { _tag: "Success", value: { artifacts: [] } };
      }
      if (label.endsWith("artifact-read")) {
        const key = String(input.artifactIdOrSlug ?? "");
        const content = mockState.artifactsById[key];
        if (content !== undefined) {
          return { _tag: "Success", value: content };
        }
      }
      if (label.endsWith("artifact-history")) {
        const key = String(input.artifactId ?? "");
        const content = mockState.artifactsById[key];
        return {
          _tag: "Success",
          value: { versions: content ? [content.version] : [] },
        };
      }
      if (label.endsWith("artifact-list-comments")) {
        const key = String(input.artifactId ?? "");
        return {
          _tag: "Success",
          value: { comments: mockState.commentsByArtifactId[key] ?? [] },
        };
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

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({
    _tag: "Success" as const,
    value: {
      wasSuppressed: false,
      dndPaused: false,
      pausedUntil: null,
      lastUserVisitAt: NOW,
      previousVisitAt: null,
      brief: null,
      config: null,
      share: null,
      shares: [],
      relayConnected: true,
    },
  })) as never,
}));

vi.mock(import("./ProjectHubEmbeddedThread"), () => ({
  ProjectHubEmbeddedThread: ({
    threadId,
    isCoordinatorThread,
  }: {
    readonly threadId: ThreadId;
    readonly isCoordinatorThread?: boolean | undefined;
  }) => (
    <div
      data-testid="embedded-thread"
      data-thread-id={threadId}
      data-coordinator-thread={String(isCoordinatorThread === true)}
    >
      Embedded Thread: {threadId}
    </div>
  ),
}));

import { ProjectHubSplitWorkspace } from "./ProjectHubPage";

function makeThread(
  overrides: Partial<EnvironmentThreadShell> & { readonly id: ThreadId; readonly title: string },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null,
    remoteWorking: false,
    pendingSubagentRequest: null,
    error: null,
    createdAt: "2026-12-09T08:00:00.000Z",
    updatedAt: "2026-12-09T11:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    pendingToolCallCount: 0,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

function makeMarkdownArtifact(overrides: {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly sourceThreadId: ThreadId | null;
  readonly updatedAt: string;
}): { readonly meta: ProjectArtifactMeta; readonly content: ProjectArtifactContent } {
  const longBody = [
    `# ${overrides.title}`,
    "",
    "Key section to annotate in the expanded artifact stage.",
    "",
    ...Array.from(
      { length: 40 },
      (_, idx) =>
        `Paragraph ${idx + 1}: Detailed design notes ensuring the expanded markdown viewer has plenty of vertical scroll height for scroll-preservation checks.`,
    ),
  ].join("\n\n");
  const meta: ProjectArtifactMeta = {
    id: overrides.id,
    projectId: PROJECT_ID,
    slug: overrides.slug,
    title: overrides.title,
    kind: "markdown",
    mimeType: "text/markdown",
    summary: `Summary for ${overrides.title}`,
    tags: ["design"],
    pinned: false,
    currentVersion: 2,
    sourceThreadId: overrides.sourceThreadId,
    sourceRunId: null,
    sourcePath: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: overrides.updatedAt,
    archivedAt: null,
  };
  return {
    meta,
    content: {
      artifact: meta,
      version: {
        id: `ver-${overrides.id}-2`,
        artifactId: overrides.id,
        version: 2,
        sha256: `sha-${overrides.id}-2`,
        byteSize: longBody.length,
        changeNote: "Updated draft",
        createdByThreadId: overrides.sourceThreadId,
        createdByRunId: null,
        createdAt: overrides.updatedAt,
      },
      content: longBody,
    },
  };
}

function makeSnapshot(artifacts: ReadonlyArray<ProjectArtifactMeta>): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Test expanded artifact thread picker",
      coordinatorThreadId: COORD_THREAD_ID,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: null,
      },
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
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      inboxCoalesceMs: 1000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [...artifacts],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    inboxCounts: { ...DEFAULT_PROJECT_INBOX_STATUS_COUNTS },
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("defaults expanded Artifact split view to Coordinator, swaps to producing/worker threads without losing artifact scroll or active comment, switches back, and falls back when a selected thread is deleted", async () => {
  await page.viewport(1440, 900);

  const firstArtifact = makeMarkdownArtifact({
    id: "art-1",
    slug: "spec-v2",
    title: "Architecture Spec",
    sourceThreadId: AUTHOR_THREAD_ID,
    updatedAt: "2026-12-09T11:55:00.000Z",
  });
  const secondArtifact = makeMarkdownArtifact({
    id: "art-2",
    slug: "rollout-plan",
    title: "Rollout Plan",
    sourceThreadId: SECOND_AUTHOR_ID,
    updatedAt: "2026-12-09T11:40:00.000Z",
  });

  const commentThread: ProjectArtifactCommentThread = {
    anchor: {
      id: "anchor-spec-1",
      projectId: PROJECT_ID,
      artifactId: firstArtifact.meta.id,
      artifactVersion: 2,
      rootPostId: "post-spec-1",
      quote: "Key section to annotate in the expanded artifact stage.",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 55,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
    rootPost: {
      id: "post-spec-1",
      projectId: PROJECT_ID,
      channelId: "chan-reviews",
      taskId: null,
      authorKind: "user",
      authorThreadId: null,
      authorLabel: "Elyas",
      kind: "review",
      body: "Double check the worker thread logs here.",
      artifactIds: [firstArtifact.meta.id],
      mentions: [],
      createdAt: NOW,
    },
    replies: [],
  };

  const coordShell = makeThread({
    id: COORD_THREAD_ID,
    title: "Coordinator",
    updatedAt: "2026-12-09T11:59:00.000Z",
  });
  const authorShell = makeThread({
    id: AUTHOR_THREAD_ID,
    title: "Implement Spec Draft",
    settledAt: "2026-12-09T11:50:00.000Z",
    updatedAt: "2026-12-09T11:50:00.000Z",
  });
  const otherWorkerShell = makeThread({
    id: OTHER_WORKER_ID,
    title: "Investigate Perf Spike",
    remoteWorking: true,
    updatedAt: "2026-12-09T11:58:00.000Z",
  });
  const secondAuthorShell = makeThread({
    id: SECOND_AUTHOR_ID,
    title: "Draft Rollout Checklist",
    updatedAt: "2026-12-09T11:45:00.000Z",
  });
  const archivedShell = makeThread({
    id: ThreadId.make("thread-archived"),
    title: "Old Archived Worker",
    archivedAt: "2026-12-09T09:00:00.000Z",
    updatedAt: "2026-12-09T09:00:00.000Z",
  });

  mockState.projectThreads = [
    coordShell,
    authorShell,
    otherWorkerShell,
    secondAuthorShell,
    archivedShell,
  ];
  mockState.artifactsById = {
    [firstArtifact.meta.id]: firstArtifact.content,
    [secondArtifact.meta.id]: secondArtifact.content,
  };
  mockState.commentsByArtifactId = {
    [firstArtifact.meta.id]: [commentThread],
    [secondArtifact.meta.id]: [],
  };

  const snapshot = makeSnapshot([firstArtifact.meta, secondArtifact.meta]);

  const renderWorkspace = (snap: ProjectHubSnapshot) => (
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubSplitWorkspace
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="t3code"
        workspaceRoot="/workspace/t3code"
        snapshot={snap}
        requestedTab="artifacts"
        navigationKey="expanded-picker-test"
        focusRequest={null}
        environmentOptions={[]}
        onSelectEnvironment={vi.fn()}
      />
    </div>
  );

  await using screen = await render(renderWorkspace(snapshot));

  // Wait for artifact content to load before expanding.
  await expect.element(screen.getByText(/Paragraph 1: Detailed design notes/)).toBeVisible();

  // Normal view does not show the expanded thread picker dropdown.
  await expect
    .element(screen.getByRole("button", { name: /Switch chat thread/ }))
    .not.toBeInTheDocument();

  // Enter Expanded Artifact split view -> defaults to Coordinator and shows the comment rail beside the document.
  await userEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
  await expect.element(screen.getByRole("button", { name: "Exit expanded view" })).toBeVisible();
  await expect.element(screen.getByText("Double check the worker thread logs here.")).toBeVisible();

  const embeddedThread = screen.getByTestId("embedded-thread");
  await expect.element(embeddedThread).toHaveAttribute("data-thread-id", COORD_THREAD_ID);
  await expect.element(embeddedThread).toHaveAttribute("data-coordinator-thread", "true");
  await expect.element(screen.getByTestId("coordinator-view-filter")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Wake Coordinator" })).toBeVisible();

  // Select the comment card and scroll the artifact canvas so we can verify both survive thread switches.
  const commentCard = screen.container.querySelector<HTMLElement>(
    '[data-artifact-comment-card="anchor-spec-1"]',
  );
  expect(commentCard).not.toBeNull();
  const commentSelectButton = commentCard!.querySelector<HTMLButtonElement>("button");
  expect(commentSelectButton).not.toBeNull();
  await userEvent.click(commentSelectButton!);
  await expect.element(commentCard!).toHaveClass(/bg-accent/);

  const scrollViewport = screen.container.querySelector<HTMLElement>(
    '[data-expanded-artifact-stage="true"] aside [data-slot="scroll-area-viewport"]',
  );
  expect(scrollViewport).not.toBeNull();
  scrollViewport!.scrollTop = 240;
  expect(scrollViewport!.scrollTop).toBeGreaterThan(0);
  const savedScrollTop = scrollViewport!.scrollTop;

  // Open the thread picker dropdown -> Coordinator + producing thread badged "Artifact author" at top + active workers (no archived).
  const pickerButton = screen.getByRole("button", { name: "Switch chat thread (Coordinator)" });
  await expect.element(pickerButton).toBeVisible();
  await userEvent.click(pickerButton);

  const menuItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  expect(menuItems.length).toBeGreaterThanOrEqual(4);
  expect(menuItems[0]?.textContent).toContain("Coordinator");
  expect(menuItems[1]?.textContent).toContain("Implement Spec Draft");
  expect(menuItems[1]?.textContent).toContain("Artifact author");
  expect(menuItems.some((item) => item.textContent?.includes("Old Archived Worker"))).toBe(false);

  // Pick the artifact's producing thread -> chat pane swaps while artifact, scrollTop, and active comment remain intact.
  await userEvent.click(page.getByRole("menuitem", { name: /Implement Spec Draft/ }));

  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", AUTHOR_THREAD_ID);
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-coordinator-thread", "false");
  await expect
    .element(screen.getByRole("button", { name: "Switch chat thread (Implement Spec Draft)" }))
    .toBeVisible();
  await expect.element(screen.getByTestId("coordinator-view-filter")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Wake Coordinator" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Hide thread" })).toBeVisible();

  const fullScreenLink = screen.container.querySelector<HTMLAnchorElement>(
    'a[aria-label="Open thread full screen"]',
  );
  expect(fullScreenLink?.getAttribute("data-params")).toBe(
    JSON.stringify({ environmentId: ENV_ID, threadId: AUTHOR_THREAD_ID }),
  );

  // Artifact pane stayed mounted with exact same scrollTop and active comment selection.
  expect(screen.container.querySelector('[data-expanded-artifact-stage="true"]')).not.toBeNull();
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Architecture Spec" }))
    .toBeVisible();
  expect(scrollViewport!.scrollTop).toBe(savedScrollTop);
  await expect.element(commentCard!).toHaveClass(/bg-accent/);

  // Switch to another active project worker thread.
  await userEvent.click(
    screen.getByRole("button", { name: "Switch chat thread (Implement Spec Draft)" }),
  );
  await userEvent.click(page.getByRole("menuitem", { name: /Investigate Perf Spike/ }));
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", OTHER_WORKER_ID);

  // Navigating to Next artifact keeps the user's selected chat thread and updates the Artifact author badge.
  await userEvent.click(screen.getByRole("button", { name: "Next artifact" }));
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Rollout Plan" }))
    .toBeVisible();
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", OTHER_WORKER_ID);

  await userEvent.click(
    screen.getByRole("button", { name: "Switch chat thread (Investigate Perf Spike)" }),
  );
  const nextMenuItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  expect(nextMenuItems[1]?.textContent).toContain("Draft Rollout Checklist");
  expect(nextMenuItems[1]?.textContent).toContain("Artifact author");

  // Switch back to Coordinator cleanly.
  await userEvent.click(page.getByRole("menuitem", { name: /^Coordinator/ }));
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", COORD_THREAD_ID);
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-coordinator-thread", "true");
  await expect.element(screen.getByRole("button", { name: "Hide Coordinator" })).toBeVisible();

  // Pick a worker thread, then simulate it being deleted -> falls back cleanly to Coordinator.
  await userEvent.click(screen.getByRole("button", { name: "Switch chat thread (Coordinator)" }));
  await userEvent.click(page.getByRole("menuitem", { name: /Investigate Perf Spike/ }));
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", OTHER_WORKER_ID);

  mockState.projectThreads = [
    coordShell,
    authorShell,
    { ...otherWorkerShell, deletedAt: "2026-12-09T12:05:00.000Z" },
    secondAuthorShell,
    archivedShell,
  ];
  await screen.rerender(renderWorkspace({ ...snapshot, revision: 2 }));

  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", COORD_THREAD_ID);
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-coordinator-thread", "true");
  await expect
    .element(screen.getByRole("button", { name: "Switch chat thread (Coordinator)" }))
    .toBeVisible();
});

it("focuses the filter input on open with 6+ worker threads, keeps focus while typing spaces or hovering rows, and switches to the filtered thread", async () => {
  await page.viewport(1440, 900);

  const artifact = makeMarkdownArtifact({
    id: "art-filter-1",
    slug: "filter-spec",
    title: "Filterable Spec",
    sourceThreadId: AUTHOR_THREAD_ID,
    updatedAt: "2026-12-09T11:55:00.000Z",
  });

  const targetThreadId = ThreadId.make("thread-worker-release-notes");
  const coordShell = makeThread({
    id: COORD_THREAD_ID,
    title: "Coordinator",
    updatedAt: "2026-12-09T11:59:00.000Z",
  });
  const workers = [
    makeThread({
      id: AUTHOR_THREAD_ID,
      title: "Implement Spec Draft",
      updatedAt: "2026-12-09T11:50:00.000Z",
    }),
    makeThread({
      id: OTHER_WORKER_ID,
      title: "Investigate Perf Spike",
      remoteWorking: true,
      updatedAt: "2026-12-09T11:58:00.000Z",
    }),
    makeThread({
      id: SECOND_AUTHOR_ID,
      title: "Draft Rollout Checklist",
      updatedAt: "2026-12-09T11:45:00.000Z",
    }),
    makeThread({
      id: targetThreadId,
      title: "Release Notes Polish",
      updatedAt: "2026-12-09T11:40:00.000Z",
    }),
    makeThread({
      id: ThreadId.make("thread-worker-sidebar"),
      title: "Fix Sidebar Layout",
      updatedAt: "2026-12-09T11:35:00.000Z",
    }),
    makeThread({
      id: ThreadId.make("thread-worker-settled"),
      title: "Refactor Board Sync",
      settledAt: "2026-12-09T11:30:00.000Z",
      updatedAt: "2026-12-09T11:30:00.000Z",
    }),
  ];

  mockState.projectThreads = [coordShell, ...workers];
  mockState.artifactsById = {
    [artifact.meta.id]: artifact.content,
  };
  mockState.commentsByArtifactId = {
    [artifact.meta.id]: [],
  };

  const snapshot = makeSnapshot([artifact.meta]);

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubSplitWorkspace
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        projectName="t3code"
        workspaceRoot="/workspace/t3code"
        snapshot={snapshot}
        requestedTab="artifacts"
        navigationKey="expanded-picker-filter-test"
        focusRequest={null}
        environmentOptions={[]}
        onSelectEnvironment={vi.fn()}
      />
    </div>,
  );

  await expect.element(screen.getByText(/Paragraph 1: Detailed design notes/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", COORD_THREAD_ID);

  await userEvent.click(screen.getByRole("button", { name: "Switch chat thread (Coordinator)" }));

  const filterInput = page.getByRole("searchbox", { name: "Filter project threads" });
  await expect.element(filterInput).toBeVisible();
  await expect.element(filterInput).toHaveFocus();

  // Pointer hover across menu rows must not steal focus from the filter input.
  await userEvent.hover(page.getByRole("menuitem", { name: /Investigate Perf Spike/ }));
  await expect.element(filterInput).toHaveFocus();

  // Typing a query with spaces across pointer hovers and pressing Enter with no highlighted item
  // keeps focus in the filter and does not accidentally switch threads.
  await userEvent.keyboard("Release ");
  await expect.element(filterInput).toHaveFocus();
  await expect.element(filterInput).toHaveValue("Release ");
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", COORD_THREAD_ID);

  await userEvent.hover(page.getByRole("menuitem", { name: /Release Notes Polish/ }));
  await expect.element(filterInput).toHaveFocus();

  await userEvent.keyboard("Notes{Enter}");
  await expect.element(filterInput).toHaveFocus();
  await expect.element(filterInput).toHaveValue("Release Notes");
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", COORD_THREAD_ID);

  await expect
    .element(page.getByRole("menuitem", { name: /Investigate Perf Spike/ }))
    .not.toBeInTheDocument();
  const matchedItem = page.getByRole("menuitem", { name: /Release Notes Polish/ });
  await expect.element(matchedItem).toBeVisible();

  await userEvent.click(matchedItem);

  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-thread-id", targetThreadId);
  await expect
    .element(screen.getByTestId("embedded-thread"))
    .toHaveAttribute("data-coordinator-thread", "false");
  await expect
    .element(screen.getByRole("button", { name: "Switch chat thread (Release Notes Polish)" }))
    .toBeVisible();
});
