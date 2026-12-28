import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactMeta,
  ProjectArtifactVersion,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";
import { toastManager } from "../ui/toast";

const ENV_ID = EnvironmentId.make("env-artifacts");
const PROJECT_ID = ProjectId.make("proj-artifacts");
const WORKER_THREAD_ID = ThreadId.make("worker-thread-99");
const ARTIFACT_ID = "art-arch-1";

const V1_MARKDOWN = [
  "# Architecture Spec",
  "",
  "The worker pool uses SQLite WAL for crash recovery.",
  "",
  "Legacy polling loop wakes every 30 seconds.",
].join("\n");

const V2_MARKDOWN = [
  "# Architecture Spec",
  "",
  "Executive summary added at the top of version 2.",
  "",
  "The worker pool uses SQLite WAL for crash recovery.",
  "",
  "Event-driven push notifications replace polling.",
].join("\n");

const now = "2026-11-28T22:00:00.000Z";

function makeArtifactContent(version: 1 | 2): ProjectArtifactContent {
  const content = version === 1 ? V1_MARKDOWN : V2_MARKDOWN;
  return {
    artifact: {
      id: ARTIFACT_ID,
      projectId: PROJECT_ID,
      slug: "arch-spec",
      title: "Architecture Spec",
      kind: "markdown",
      mimeType: "text/markdown",
      summary: "Core architecture decisions",
      tags: ["spec"],
      pinned: true,
      currentVersion: 2,
      sourceThreadId: WORKER_THREAD_ID,
      sourceRunId: null,
      sourcePath: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    },
    version: {
      id: `ver-${version}`,
      artifactId: ARTIFACT_ID,
      version,
      sha256: `sha-${version}`,
      byteSize: content.length,
      changeNote: version === 2 ? "Replaced polling with push" : "Initial draft",
      createdByThreadId: WORKER_THREAD_ID,
      createdByRunId: null,
      createdAt: now,
    },
    content,
  };
}

const RUNBOOK_ARTIFACT_ID = "art-runbook-2";
const RUNBOOK_MARKDOWN = "# Deploy Runbook\n\nDrain workers before restarting the server.";

function makeRunbookContent(): ProjectArtifactContent {
  const base = makeArtifactContent(1);
  return {
    artifact: {
      ...base.artifact,
      id: RUNBOOK_ARTIFACT_ID,
      slug: "deploy-runbook",
      title: "Deploy Runbook",
      summary: "Release steps",
      pinned: false,
      currentVersion: 1,
    },
    version: {
      ...base.version,
      id: "ver-runbook-1",
      artifactId: RUNBOOK_ARTIFACT_ID,
      sha256: "sha-runbook-1",
      byteSize: RUNBOOK_MARKDOWN.length,
    },
    content: RUNBOOK_MARKDOWN,
  };
}

const VERSIONS: ReadonlyArray<ProjectArtifactVersion> = [
  makeArtifactContent(2).version,
  makeArtifactContent(1).version,
];

function makeInitialThreads(): Array<ProjectArtifactCommentThread> {
  const quote1 = "worker pool uses SQLite WAL";
  const quote2 = "Legacy polling loop";
  return [
    {
      anchor: {
        id: "anchor-open-1",
        projectId: PROJECT_ID,
        artifactId: ARTIFACT_ID,
        artifactVersion: 1,
        rootPostId: "post-root-1",
        quote: quote1,
        prefixContext: "The ",
        suffixContext: " for crash recovery.",
        startOffset: 22,
        endOffset: 22 + quote1.length,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: now,
        updatedAt: now,
      },
      rootPost: {
        id: "post-root-1",
        projectId: PROJECT_ID,
        channelId: "chan-reviews",
        taskId: null,
        authorKind: "user",
        authorThreadId: null,
        authorLabel: "You",
        kind: "review",
        body: "Should we document the 64MB WAL limit?",
        artifactIds: [ARTIFACT_ID],
        mentions: [],
        createdAt: now,
      },
      replies: [
        {
          id: "post-reply-1",
          projectId: PROJECT_ID,
          channelId: "chan-reviews",
          taskId: null,
          authorKind: "worker",
          authorThreadId: WORKER_THREAD_ID,
          authorLabel: "Arch Worker",
          kind: "review",
          body: `Yes — see [Arch Worker](t3-thread://v2/${ENV_ID}/${WORKER_THREAD_ID}) for WAL details.`,
          artifactIds: [ARTIFACT_ID],
          mentions: [],
          createdAt: "2026-11-28T22:02:00.000Z",
        },
      ],
    },
    {
      anchor: {
        id: "anchor-detached-2",
        projectId: PROJECT_ID,
        artifactId: ARTIFACT_ID,
        artifactVersion: 1,
        rootPostId: "post-root-2",
        quote: quote2,
        prefixContext: "",
        suffixContext: " wakes every 30 seconds.",
        startOffset: 69,
        endOffset: 69 + quote2.length,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: "2026-11-28T22:01:00.000Z",
        updatedAt: "2026-11-28T22:01:00.000Z",
      },
      rootPost: {
        id: "post-root-2",
        projectId: PROJECT_ID,
        channelId: "chan-reviews",
        taskId: null,
        authorKind: "user",
        authorThreadId: null,
        authorLabel: "You",
        kind: "review",
        body: "Can we replace polling with push notifications?",
        artifactIds: [ARTIFACT_ID],
        mentions: [],
        createdAt: "2026-11-28T22:01:00.000Z",
      },
      replies: [],
    },
    {
      anchor: {
        id: "anchor-resolved-3",
        projectId: PROJECT_ID,
        artifactId: ARTIFACT_ID,
        artifactVersion: 1,
        rootPostId: "post-root-3",
        quote: "Architecture Spec",
        prefixContext: "",
        suffixContext: "",
        startOffset: 0,
        endOffset: 17,
        resolvedAt: "2026-11-28T22:05:00.000Z",
        resolvedBy: "Coordinator",
        createdAt: "2026-11-28T21:55:00.000Z",
        updatedAt: "2026-11-28T22:05:00.000Z",
      },
      rootPost: {
        id: "post-root-3",
        projectId: PROJECT_ID,
        channelId: "chan-reviews",
        taskId: null,
        authorKind: "user",
        authorThreadId: null,
        authorLabel: "You",
        kind: "review",
        body: "Title looks crisp.",
        artifactIds: [ARTIFACT_ID],
        mentions: [],
        createdAt: "2026-11-28T21:55:00.000Z",
      },
      replies: [],
    },
  ];
}

let mockThreads: Array<ProjectArtifactCommentThread> = makeInitialThreads();
const mockCreateComment = vi.fn();
const mockReplyComment = vi.fn();
const mockResolveComment = vi.fn();
const mockListArtifacts = vi.fn();
const mockReadArtifact = vi.fn();
const mockArtifactHistory = vi.fn();
const mockArchiveArtifact = vi.fn();
const mockBrowserPreviewUrl = vi.fn();
const mockOpenExternal = vi.fn(async (_url: string) => undefined);
let mockEnvironmentHttpBaseUrl: string | null = "https://devbox.tailnet.ts.net:3773";
let mockUseLocalApi = true;
let mockBrowserPreviewGate: Promise<void> | null = null;
let mockBrowserPreviewPathOverride: string | null = null;

function setDesktopBridgeMock(enabled: boolean) {
  const win = window as unknown as { desktopBridge?: Record<string, unknown> };
  if (enabled) {
    win.desktopBridge = {};
  } else {
    delete win.desktopBridge;
  }
}
let mockArchivedArtifacts: Array<ProjectArtifactMeta> = [];
let mockShares: Array<ArtifactShareSummary> = [];
const mockListShares = vi.fn();
const mockGetShare = vi.fn();
const mockPublishShare = vi.fn();
const mockRevokeShare = vi.fn();
let mockListArtifactsError: Error | null = null;
let mockPrimaryArtifactContentOverride: ProjectArtifactContent | null = null;
let mockPrimaryArtifactVersionOverride:
  | ((version: number | undefined) => ProjectArtifactContent)
  | null = null;
let createCommentGate: Promise<void> | null = null;
let failListComments = false;
let runbookThreads: Array<ProjectArtifactCommentThread> = [];

const ARCHIVED_ARTIFACT_ID = "art-legacy-3";
const ARCHIVED_MARKDOWN = "# Legacy Migration Guide\n\nReplaced by the v2 sync protocol.";

function makeArchivedContent(): ProjectArtifactContent {
  const base = makeArtifactContent(1);
  return {
    artifact: {
      ...base.artifact,
      id: ARCHIVED_ARTIFACT_ID,
      slug: "legacy-migration-guide",
      title: "Legacy Migration Guide",
      summary: "Old v1 migration steps",
      pinned: false,
      currentVersion: 1,
      archivedAt: "2026-11-27T12:00:00.000Z",
    },
    version: {
      ...base.version,
      id: "ver-legacy-1",
      artifactId: ARCHIVED_ARTIFACT_ID,
      sha256: "sha-legacy-1",
      byteSize: ARCHIVED_MARKDOWN.length,
    },
    content: ARCHIVED_MARKDOWN,
  };
}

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
        mockListShares(input);
        return { _tag: "Success", value: { shares: [...mockShares], relayConnected: true } };
      }
      if (label.endsWith("artifact-list")) {
        mockListArtifacts(input);
        if (mockListArtifactsError !== null) {
          return { _tag: "Failure", cause: Cause.fail(mockListArtifactsError) };
        }
        return { _tag: "Success", value: { artifacts: [...mockArchivedArtifacts] } };
      }
      if (label.endsWith("artifact-read") && input.artifactIdOrSlug === ARCHIVED_ARTIFACT_ID) {
        mockReadArtifact(input);
        return { _tag: "Success", value: makeArchivedContent() };
      }
      if (label.endsWith("artifact-history") && input.artifactId === ARCHIVED_ARTIFACT_ID) {
        mockArtifactHistory(input);
        return { _tag: "Success", value: { versions: [makeArchivedContent().version] } };
      }
      if (label.endsWith("artifact-list-comments") && input.artifactId === ARCHIVED_ARTIFACT_ID) {
        return { _tag: "Success", value: { comments: [] } };
      }
      if (label.endsWith("artifact-read") && input.artifactIdOrSlug === RUNBOOK_ARTIFACT_ID) {
        mockReadArtifact(input);
        return { _tag: "Success", value: makeRunbookContent() };
      }
      if (label.endsWith("artifact-history") && input.artifactId === RUNBOOK_ARTIFACT_ID) {
        mockArtifactHistory(input);
        return { _tag: "Success", value: { versions: [makeRunbookContent().version] } };
      }
      if (label.endsWith("artifact-list-comments") && input.artifactId === RUNBOOK_ARTIFACT_ID) {
        return { _tag: "Success", value: { comments: [...runbookThreads] } };
      }
      if (label.endsWith("artifact-read")) {
        mockReadArtifact(input);
        if (mockPrimaryArtifactVersionOverride !== null) {
          return {
            _tag: "Success",
            value: mockPrimaryArtifactVersionOverride(
              typeof input.version === "number" ? input.version : undefined,
            ),
          };
        }
        if (mockPrimaryArtifactContentOverride !== null) {
          return { _tag: "Success", value: mockPrimaryArtifactContentOverride };
        }
        const version = input.version === 1 ? 1 : 2;
        return { _tag: "Success", value: makeArtifactContent(version) };
      }
      if (label.endsWith("artifact-history")) {
        mockArtifactHistory(input);
        return { _tag: "Success", value: { versions: VERSIONS } };
      }
      if (label.endsWith("artifact-list-comments")) {
        if (failListComments) return { _tag: "Failure", cause: new Error("list failed") };
        return { _tag: "Success", value: { comments: [...mockThreads] } };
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
  useAtomCommand: ((command: { readonly label?: string }) => {
    const label = command?.label ?? "";
    return async (payload: { readonly input: Record<string, unknown> }) => {
      const input = payload.input;
      if (label.endsWith("artifact-share-get")) {
        mockGetShare(input);
        const share = mockShares.find((s) => s.artifactId === input.artifactId) ?? null;
        return { _tag: "Success", value: { share, relayConnected: true } };
      }
      if (label.endsWith("artifact-share-publish")) {
        mockPublishShare(input);
        const created: ArtifactShareSummary = {
          shareId: "share-published-1",
          artifactId: String(input.artifactId),
          shareUrl: "https://app.b3hub.dev/s/PublishedToken123456",
          accessMode: (input.accessMode as "email_list" | "public") ?? "email_list",
          defaultRole: (input.defaultRole as "viewer" | "commenter") ?? "viewer",
          grants: (input.grants as ArtifactShareSummary["grants"]) ?? [],
          publishedVersion:
            typeof input.expectedArtifactVersion === "number" ? input.expectedArtifactVersion : 2,
          snapshotSeq: 1,
          notifyMode: "digest",
          showOwnerName: Boolean(input.showOwnerName),
          createdAt: now,
          updatedAt: now,
        };
        mockShares = [created, ...mockShares.filter((s) => s.artifactId !== created.artifactId)];
        return { _tag: "Success", value: { status: "published", share: created } };
      }
      if (label.endsWith("artifact-share-revoke")) {
        mockRevokeShare(input);
        mockShares = mockShares.filter((s) => s.artifactId !== input.artifactId);
        return { _tag: "Success", value: { revoked: true } };
      }
      if (label.endsWith("artifact-create-comment")) {
        mockCreateComment(input);
        if (createCommentGate !== null) await createCommentGate;
        const created: ProjectArtifactCommentThread = {
          anchor: {
            id: "anchor-new-4",
            projectId: PROJECT_ID,
            artifactId: ARTIFACT_ID,
            artifactVersion: Number(input.artifactVersion ?? 2),
            rootPostId: "post-new-4",
            quote: String(input.quote ?? ""),
            prefixContext: String(input.prefixContext ?? ""),
            suffixContext: String(input.suffixContext ?? ""),
            startOffset: Number(input.startOffset ?? 0),
            endOffset: Number(input.endOffset ?? 1),
            resolvedAt: null,
            resolvedBy: null,
            createdAt: "2026-11-28T22:10:00.000Z",
            updatedAt: "2026-11-28T22:10:00.000Z",
          },
          rootPost: {
            id: "post-new-4",
            projectId: PROJECT_ID,
            channelId: "chan-reviews",
            taskId: null,
            authorKind: "user",
            authorThreadId: null,
            authorLabel: "You",
            kind: "review",
            body: String(input.body ?? ""),
            artifactIds: [ARTIFACT_ID],
            mentions: [],
            createdAt: "2026-11-28T22:10:00.000Z",
          },
          replies: [],
        };
        mockThreads = [...mockThreads, created];
        return { _tag: "Success", value: created };
      }
      if (label.endsWith("artifact-reply-comment")) {
        mockReplyComment(input);
        const anchorId = String(input.anchorId);
        let updated: ProjectArtifactCommentThread | undefined;
        mockThreads = mockThreads.map((t) => {
          if (t.anchor.id !== anchorId) return t;
          updated = {
            ...t,
            replies: [
              ...t.replies,
              {
                id: `reply-${t.replies.length + 1}`,
                projectId: PROJECT_ID,
                channelId: "chan-reviews",
                taskId: null,
                authorKind: "user",
                authorThreadId: null,
                authorLabel: "You",
                kind: "review",
                body: String(input.body ?? ""),
                artifactIds: [ARTIFACT_ID],
                mentions: [],
                createdAt: "2026-11-28T22:11:00.000Z",
              },
            ],
          };
          return updated;
        });
        return { _tag: "Success", value: updated };
      }
      if (label.endsWith("artifact-resolve-comment")) {
        mockResolveComment(input);
        const anchorId = String(input.anchorId);
        const resolved = Boolean(input.resolved);
        let updated: ProjectArtifactCommentThread | undefined;
        mockThreads = mockThreads.map((t) => {
          if (t.anchor.id !== anchorId) return t;
          updated = {
            ...t,
            anchor: {
              ...t.anchor,
              resolvedAt: resolved ? "2026-11-28T22:12:00.000Z" : null,
              resolvedBy: resolved ? "You" : null,
            },
          };
          return updated;
        });
        return { _tag: "Success", value: updated };
      }
      if (label.endsWith("artifact-browser-preview-url")) {
        mockBrowserPreviewUrl(input);
        if (mockBrowserPreviewGate !== null) await mockBrowserPreviewGate;
        return {
          _tag: "Success",
          value: {
            path:
              mockBrowserPreviewPathOverride ??
              `/api/project-hub/artifacts/preview/signed-${String(input.artifactId)}-v${String(input.version ?? 1)}.sig`,
            expiresAt: "2026-11-28T23:30:00.000Z",
          },
        };
      }
      if (label.endsWith("artifact-archive")) {
        mockArchiveArtifact(input);
        const artifactId = String(input.artifactId);
        const archived = Boolean(input.archived);
        const base =
          artifactId === ARCHIVED_ARTIFACT_ID
            ? makeArchivedContent().artifact
            : artifactId === RUNBOOK_ARTIFACT_ID
              ? makeRunbookContent().artifact
              : makeArtifactContent(2).artifact;
        const updated: ProjectArtifactMeta = {
          ...base,
          archivedAt: archived ? "2026-11-28T23:00:00.000Z" : null,
          updatedAt: "2026-11-28T23:00:00.000Z",
        };
        mockArchivedArtifacts = archived
          ? [updated, ...mockArchivedArtifacts.filter((item) => item.id !== artifactId)]
          : mockArchivedArtifacts.filter((item) => item.id !== artifactId);
        return { _tag: "Success", value: updated };
      }
      return { _tag: "Success", value: makeArtifactContent(2) };
    };
  }) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => noConfig) as never,
      projectHubArtifactArchive: {
        ...actual.serverEnvironment.projectHubArtifactArchive,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactBrowserPreviewUrl: {
        ...actual.serverEnvironment.projectHubArtifactBrowserPreviewUrl,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactShareList: {
        ...actual.serverEnvironment.projectHubArtifactShareList,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactShareGet: {
        ...actual.serverEnvironment.projectHubArtifactShareGet,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactSharePublish: {
        ...actual.serverEnvironment.projectHubArtifactSharePublish,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactShareRevoke: {
        ...actual.serverEnvironment.projectHubArtifactShareRevoke,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactCreateComment: {
        ...actual.serverEnvironment.projectHubArtifactCreateComment,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactReplyComment: {
        ...actual.serverEnvironment.projectHubArtifactReplyComment,
        permissionAtom: (() => allow) as never,
      },
      projectHubArtifactResolveComment: {
        ...actual.serverEnvironment.projectHubArtifactResolveComment,
        permissionAtom: (() => allow) as never,
      },
    },
  };
});

vi.mock(import("../../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readLocalApi: () =>
      mockUseLocalApi
        ? ({
            shell: {
              openExternal: mockOpenExternal,
            },
          } as never)
        : undefined,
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

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    ref?.environmentId === ENV_ID && ref.threadId === WORKER_THREAD_ID
      ? ({
          environmentId: ENV_ID,
          id: WORKER_THREAD_ID,
          title: "Arch Worker",
          projectId: PROJECT_ID,
          lineage: {
            rootThreadId: WORKER_THREAD_ID,
            parentThreadId: null,
            relationshipToParent: null,
          },
        } as never)
      : null,
  readThreadShell: () => null,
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
  useEnvironmentHttpBaseUrl: () => mockEnvironmentHttpBaseUrl,
}));

vi.mock(import("../ThreadChipHoverCard"), () => ({
  ThreadChipHoverCard: () => <span />,
}));

vi.mock(import("../../remoteOpen"), () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
  resolveRemoteOpenState: () => ({ mode: "local-exec" }) as never,
}));

import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";

function makeSnapshot(options?: { readonly includeRunbook?: boolean }): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Inline artifact comments",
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
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: options?.includeRunbook
      ? [makeArtifactContent(2).artifact, makeRunbookContent().artifact]
      : [makeArtifactContent(2).artifact],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: {
      wakesInWindow: 0,
      maxWakesPerHour: 50,
      tripped: false,
      cooldownUntil: null,
      tripReason: null,
      consecutiveFailures: 0,
      rapidWakesInWindow: 0,
    },
    revision: 1,
  };
}

it("renders re-anchored highlights, detached v2 indicator, reply/resolve/reopen, and creates an inline comment from text selection", async () => {
  await page.viewport(1440, 900);
  mockThreads = makeInitialThreads();
  mockCreateComment.mockClear();
  mockReplyComment.mockClear();
  mockResolveComment.mockClear();

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/repo"
        snapshot={makeSnapshot()}
        requestedArtifactId={ARTIFACT_ID}
      />
    </div>,
  );

  // 1. Anchored open passage from v1 is re-anchored onto v2's shifted text via a non-mutating overlay rect.
  await expect
    .poll(() =>
      document.querySelector(
        '[data-artifact-comment-highlight="true"][data-artifact-comment-id="anchor-open-1"]',
      ),
    )
    .not.toBeNull();
  expect(document.querySelectorAll("mark[data-artifact-comment-highlight]").length).toBe(0);

  // Capture React-owned Text node identity before interactions & re-renders to prove highlights never replace DOM nodes.
  const walParagraph = Array.from(document.querySelectorAll("p")).find((el) =>
    el.textContent?.includes("The worker pool uses SQLite WAL for crash recovery."),
  );
  expect(walParagraph).toBeDefined();
  const initialWalTextNode = walParagraph!.firstChild;
  expect(initialWalTextNode?.nodeType).toBe(Node.TEXT_NODE);

  // 2. Rewritten passage from v1 stays visible in the margin rail with "Passage changed in v2".
  await expect.element(screen.getByText("Passage changed in v2")).toBeVisible();
  await expect
    .element(screen.getByText("Can we replace polling with push notifications?"))
    .toBeVisible();

  // 3. Resolved thread is hidden by default until "Show resolved (1)" is toggled, and can be reopened.
  await expect.element(screen.getByText("Title looks crisp.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /Show resolved \(1\)/i }));
  await expect.element(screen.getByText("Title looks crisp.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /^Reopen$/i }));
  expect(mockResolveComment).toHaveBeenCalledWith({
    projectId: PROJECT_ID,
    anchorId: "anchor-resolved-3",
    resolved: false,
  });

  // 4. Clicking the highlighted overlay rect focuses its margin thread card and shows reply composer
  //    while keeping React-owned Markdown text nodes completely untouched.
  const overlayEl = document.querySelector<HTMLElement>(
    '[data-artifact-comment-highlight="true"][data-artifact-comment-id="anchor-open-1"]',
  )!;
  expect(overlayEl.getAttribute("role")).toBe("button");
  expect(overlayEl.getAttribute("tabindex")).toBe("0");
  const overlayRect = overlayEl.getBoundingClientRect();
  expect(overlayRect.width).toBeGreaterThan(0);
  const overlayPoint = {
    x: overlayRect.left + overlayRect.width / 2,
    y: overlayRect.top + overlayRect.height / 2,
  };
  // Overlays are visual only; the click lands on the highlighted Markdown text beneath.
  const textUnderOverlay = document.elementFromPoint(overlayPoint.x, overlayPoint.y);
  expect(textUnderOverlay).toBe(walParagraph);
  textUnderOverlay!.dispatchEvent(
    new MouseEvent("click", { bubbles: true, clientX: overlayPoint.x, clientY: overlayPoint.y }),
  );

  expect(walParagraph!.firstChild).toBe(initialWalTextNode);
  expect(document.querySelectorAll("mark[data-artifact-comment-highlight]").length).toBe(0);

  const replyTextarea = screen.getByLabelText("Reply to comment thread");
  await expect.element(replyTextarea).toBeVisible();
  await userEvent.fill(replyTextarea, "Confirmed, thanks @coordinator!");
  const activeCard = page.elementLocator(
    document.querySelector('[data-artifact-comment-card="anchor-open-1"]')!,
  );
  await userEvent.click(activeCard.getByRole("button", { name: /^Reply$/i }));
  expect(mockReplyComment).toHaveBeenCalledWith({
    projectId: PROJECT_ID,
    anchorId: "anchor-open-1",
    body: "Confirmed, thanks @coordinator!",
  });

  // Clicking Reply on another thread focuses its new reply composer.
  const detachedCard = page.elementLocator(
    document.querySelector('[data-artifact-comment-card="anchor-detached-2"]')!,
  );
  await userEvent.click(detachedCard.getByRole("button", { name: /^Reply$/i }));
  await expect.element(detachedCard.getByLabelText("Reply to comment thread")).toHaveFocus();

  // 5. Selecting a passage in the rendered Markdown opens the floating Comment trigger and submits a new inline comment.
  const targetParagraph = Array.from(document.querySelectorAll("p")).find((el) =>
    el.textContent?.includes("Event-driven push notifications replace polling."),
  );
  expect(targetParagraph).toBeDefined();
  const textNode = targetParagraph!.firstChild as Text;
  const targetPhrase = "push notifications";
  const phraseStart = (textNode.nodeValue ?? "").indexOf(targetPhrase);
  expect(phraseStart).toBeGreaterThanOrEqual(0);

  const range = document.createRange();
  range.setStart(textNode, phraseStart);
  range.setEnd(textNode, phraseStart + targetPhrase.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  targetParagraph!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

  const floatingTrigger = screen.getByRole("button", {
    name: /Add inline comment on selection/i,
  });
  await expect.element(floatingTrigger).toBeVisible();
  await userEvent.click(floatingTrigger);

  const draftTextarea = screen.getByLabelText("Inline comment text");
  await expect.element(draftTextarea).toBeVisible();
  await expect.element(draftTextarea).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: /@coordinator/i }).first());
  await userEvent.type(draftTextarea, "Please add retry backoff notes here.");
  await userEvent.click(screen.getByRole("button", { name: /^Comment$/i }));

  expect(mockCreateComment).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      artifactVersion: 2,
      quote: "push notifications",
      body: "@coordinator Please add retry backoff notes here.",
    }),
  );
  await expect
    .element(screen.getByText("@coordinator Please add retry backoff notes here."))
    .toBeVisible();

  // React-owned text node identity remains unchanged even after creating a new highlight overlay.
  expect(walParagraph!.firstChild).toBe(initialWalTextNode);
  expect(targetParagraph!.firstChild).toBe(textNode);
});

it("R1-3: clears an open v1 draft when switching from v1 to v2 so it cannot be saved against the wrong version", async () => {
  await page.viewport(1440, 900);
  mockThreads = makeInitialThreads();
  mockCreateComment.mockClear();

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/repo"
        snapshot={makeSnapshot()}
        requestedArtifactId={ARTIFACT_ID}
      />
    </div>,
  );

  // Wait for initial v2 load, then switch to v1.
  await expect
    .element(screen.getByText("Event-driven push notifications replace polling."))
    .toBeVisible();
  await userEvent.click(screen.getByRole("combobox", { name: /Artifact version/i }));
  await userEvent.click(page.getByRole("option", { name: /^v1\b/i }));
  await expect
    .element(screen.getByText("Legacy polling loop wakes every 30 seconds."))
    .toBeVisible();

  // Select a v1-only passage and open the inline comment draft composer.
  const v1Paragraph = Array.from(document.querySelectorAll("p")).find((el) =>
    el.textContent?.includes("Legacy polling loop wakes every 30 seconds."),
  );
  expect(v1Paragraph).toBeDefined();
  const v1TextNode = v1Paragraph!.firstChild as Text;
  const v1Phrase = "Legacy polling loop";
  const phraseStart = (v1TextNode.nodeValue ?? "").indexOf(v1Phrase);
  const range = document.createRange();
  range.setStart(v1TextNode, phraseStart);
  range.setEnd(v1TextNode, phraseStart + v1Phrase.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  v1Paragraph!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

  await userEvent.click(screen.getByRole("button", { name: /Add inline comment on selection/i }));
  const draftTextarea = screen.getByLabelText("Inline comment text");
  await expect.element(draftTextarea).toBeVisible();
  await userEvent.type(draftTextarea, "Draft tied to v1 only");

  // Switch from v1 -> v2 while the draft is open: composer MUST close cleanly.
  await userEvent.click(screen.getByRole("combobox", { name: /Artifact version/i }));
  await userEvent.click(page.getByRole("option", { name: /^v2\b/i }));
  await expect
    .element(screen.getByText("Event-driven push notifications replace polling."))
    .toBeVisible();
  await expect.element(screen.getByLabelText("Inline comment text")).not.toBeInTheDocument();
  expect(mockCreateComment).not.toHaveBeenCalled();
});

it("R1-3: drops a delayed create response for artifact A after switching to artifact B, then merges it once on return", async () => {
  await page.viewport(1440, 900);
  mockThreads = makeInitialThreads();
  mockCreateComment.mockClear();
  let releaseCreate!: () => void;
  createCommentGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });

  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={makeSnapshot({ includeRunbook: true })}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );

    await expect
      .element(screen.getByText("Event-driven push notifications replace polling."))
      .toBeVisible();
    const paragraph = Array.from(document.querySelectorAll("p")).find((el) =>
      el.textContent?.includes("Event-driven push notifications replace polling."),
    )!;
    const textNode = paragraph.firstChild as Text;
    const phraseStart = (textNode.nodeValue ?? "").indexOf("push notifications");
    const range = document.createRange();
    range.setStart(textNode, phraseStart);
    range.setEnd(textNode, phraseStart + "push notifications".length);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

    await userEvent.click(screen.getByRole("button", { name: /Add inline comment on selection/i }));
    await userEvent.type(screen.getByLabelText("Inline comment text"), "Late comment for A");
    await userEvent.click(screen.getByRole("button", { name: /^Comment$/i }));
    expect(mockCreateComment).toHaveBeenCalledTimes(1);

    // Switch to artifact B while A's create is still in flight.
    await userEvent.click(screen.getByRole("button", { name: /^Deploy Runbook/i }));
    await expect
      .element(screen.getByText("Drain workers before restarting the server."))
      .toBeVisible();

    await act(async () => {
      releaseCreate();
      await createCommentGate;
    });

    expect(document.body.textContent).not.toContain("Late comment for A");
    expect(document.querySelector('[data-artifact-comment-id="anchor-new-4"]')).toBeNull();

    // Returning to A shows the server-created comment exactly once.
    await userEvent.click(screen.getByRole("button", { name: /^Architecture Spec/i }));
    await expect.element(screen.getByText("Late comment for A")).toBeVisible();
    expect(document.querySelectorAll('[data-artifact-comment-card="anchor-new-4"]')).toHaveLength(
      1,
    );
  } finally {
    createCommentGate = null;
  }
});

it("R3-1: keeps a successful create when the initial comment list failed", async () => {
  await page.viewport(1440, 900);
  mockThreads = [];
  mockCreateComment.mockClear();
  failListComments = true;

  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={makeSnapshot()}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );

    await expect
      .element(screen.getByText("Event-driven push notifications replace polling."))
      .toBeVisible();
    const paragraph = Array.from(document.querySelectorAll("p")).find((el) =>
      el.textContent?.includes("Event-driven push notifications replace polling."),
    )!;
    const textNode = paragraph.firstChild as Text;
    const phraseStart = (textNode.nodeValue ?? "").indexOf("push notifications");
    const range = document.createRange();
    range.setStart(textNode, phraseStart);
    range.setEnd(textNode, phraseStart + "push notifications".length);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

    await userEvent.click(screen.getByRole("button", { name: /Add inline comment on selection/i }));
    await userEvent.type(screen.getByLabelText("Inline comment text"), "Created while list failed");
    await userEvent.click(screen.getByRole("button", { name: /^Comment$/i }));
    expect(mockCreateComment).toHaveBeenCalledTimes(1);

    await expect.element(screen.getByText("Created while list failed")).toBeVisible();
    await expect
      .poll(() => document.querySelector('[data-artifact-comment-id="anchor-new-4"]'))
      .not.toBeNull();
  } finally {
    failListComments = false;
  }
});

const LAYOUT_STORAGE_KEYS = [
  "t3code.projectHub.artifactListWidth",
  "t3code.projectHub.artifactCommentsWidth",
];

it("collapses the comments rail for an uncommented artifact and remembers resized widths", async () => {
  await page.viewport(1440, 900);
  mockThreads = makeInitialThreads();
  for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  const renderTab = (artifactId: string) =>
    render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={makeSnapshot({ includeRunbook: true })}
          requestedArtifactId={artifactId}
        />
      </div>,
    );

  try {
    {
      await using screen = await renderTab(RUNBOOK_ARTIFACT_ID);
      await expect
        .element(screen.getByText("Drain workers before restarting the server."))
        .toBeVisible();
      const showComments = screen.getByRole("button", { name: "Show comments (0)" });
      await expect.element(showComments).toBeVisible();
      await expect
        .element(screen.getByRole("separator", { name: "Resize comments" }))
        .not.toBeInTheDocument();

      await userEvent.click(showComments);
      await expect
        .element(screen.getByRole("separator", { name: "Resize comments" }))
        .toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: /^Comments$/ }));
      await expect.element(showComments).toBeVisible();

      const listHandle = screen.getByRole("separator", { name: "Resize artifact list" });
      await expect.element(listHandle).toHaveAttribute("aria-valuenow", "288");
      await act(() => listHandle.element().focus());
      await userEvent.keyboard("{ArrowRight}{ArrowRight}");
      await expect.element(listHandle).toHaveAttribute("aria-valuenow", "320");
      expect(localStorage.getItem("t3code.projectHub.artifactListWidth")).toBe("320");
    }

    {
      await using screen = await renderTab(ARTIFACT_ID);
      await expect
        .element(screen.getByRole("separator", { name: "Resize artifact list" }))
        .toHaveAttribute("aria-valuenow", "320");
      // An artifact with comment threads opens the rail without a click.
      const commentsHandle = screen.getByRole("separator", { name: "Resize comments" });
      await expect.element(commentsHandle).toHaveAttribute("aria-valuenow", "340");
      await act(() => commentsHandle.element().focus());
      await userEvent.keyboard("{ArrowLeft}");
      await expect.element(commentsHandle).toHaveAttribute("aria-valuenow", "356");
      expect(localStorage.getItem("t3code.projectHub.artifactCommentsWidth")).toBe("356");

      // Too narrow for both columns: the rail swaps with the document instead of squeezing it.
      await page.viewport(900, 900);
      await expect.element(commentsHandle).not.toBeInTheDocument();
      const documentView = screen.getByRole("button", { name: /^Document$/ });
      await expect.element(documentView).toBeVisible();
      await userEvent.click(documentView);
      await expect.element(documentView).toHaveAttribute("aria-pressed", "true");
      const commentsView = screen.getByRole("button", {
        name: /^Comments \(\d+\)$/,
        pressed: false,
      });
      await expect.element(commentsView).toHaveAttribute("aria-pressed", "false");
    }
  } finally {
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
    await page.viewport(1440, 900);
  }
});

it("moves keyboard focus to the thread when activating a highlight hides the document", async () => {
  await page.viewport(900, 900);
  mockThreads = makeInitialThreads();
  for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={makeSnapshot()}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: /^Document$/ }));
    const highlight = await vi.waitFor(() => {
      const overlay = document.querySelector<HTMLElement>(
        '[data-artifact-comment-highlight="true"][data-artifact-comment-id="anchor-open-1"][tabindex="0"]',
      );
      expect(overlay).not.toBeNull();
      return overlay!;
    });
    await act(() => highlight.focus());
    await userEvent.keyboard("{Enter}");

    await expect.element(screen.getByRole("region", { name: "Artifact comments" })).toBeVisible();
    const card = document.querySelector('[data-artifact-comment-card="anchor-open-1"]')!;
    expect(document.activeElement).toBe(card.querySelector("button"));
  } finally {
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
    await page.viewport(1440, 900);
  }
});

it("scopes an opened or closed comments rail to its artifact and focuses the rail opened from the strip", async () => {
  await page.viewport(1440, 900);
  for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  // Neither artifact has comments yet.
  mockThreads = [];
  runbookThreads = [];
  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={makeSnapshot({ includeRunbook: true })}
          requestedArtifactId={RUNBOOK_ARTIFACT_ID}
        />
      </div>,
    );
    const commentsRail = screen.getByRole("region", { name: "Artifact comments" });

    await userEvent.click(screen.getByRole("button", { name: "Show comments (0)" }));
    await expect.element(commentsRail).toBeVisible();
    await expect.element(commentsRail).toHaveFocus();

    // Opening the rail on the runbook does not open it for the next uncommented artifact.
    await userEvent.click(screen.getByRole("button", { name: /^Architecture Spec/i }));
    await expect
      .element(screen.getByText("The worker pool uses SQLite WAL for crash recovery."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Show comments (0)" })).toBeVisible();
    await expect.element(commentsRail).not.toBeInTheDocument();

    // Closing the rail on a commented artifact does not suppress it on the next one.
    mockThreads = makeInitialThreads();
    runbookThreads = makeInitialThreads().slice(0, 1);
    await userEvent.click(screen.getByRole("button", { name: /^Deploy Runbook/i }));
    await expect.element(commentsRail).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: /^Comments \(\d+\)$/, pressed: true }),
    );
    await expect.element(commentsRail).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Architecture Spec/i }));
    await expect.element(commentsRail).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^Comments \(\d+\)$/ }))
      .toHaveAttribute("aria-pressed", "true");
  } finally {
    mockThreads = makeInitialThreads();
    runbookThreads = [];
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("lists archived artifacts in the Archived collection and archives/restores them", async () => {
  await page.viewport(1440, 900);
  mockListArtifacts.mockReset();
  mockArchiveArtifact.mockReset();
  mockArchivedArtifacts = [makeArchivedContent().artifact];
  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={makeSnapshot()}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );

    // Default Active view does not call artifactList and exposes Archive actions via both the list row and viewer header overflow menus.
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(mockListArtifacts).not.toHaveBeenCalled();

    // Archive the active artifact from the Active list row overflow menu -> detail header shows the Archived badge + Restore action in its overflow menu.
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Architecture Spec" }),
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Archive" }));
    expect(mockArchiveArtifact).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      archived: true,
    });
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Restore" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Switch to the Archived collection -> queries archivedOnly: true and shows archived artifacts.
    await userEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await vi.waitFor(() => {
      expect(mockListArtifacts).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        archivedOnly: true,
      });
    });

    await expect.element(screen.getByText("Legacy Migration Guide")).toBeVisible();

    // Inspect archived artifact content before restoring.
    await userEvent.click(screen.getByRole("button", { name: /^Legacy Migration Guide/i }));
    await expect.element(screen.getByText("Replaced by the v2 sync protocol.")).toBeVisible();

    // Restore directly from the Archived list row overflow menu.
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Legacy Migration Guide" }),
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Restore" }));
    expect(mockArchiveArtifact).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      artifactId: ARCHIVED_ARTIFACT_ID,
      archived: false,
    });
    expect(document.querySelector(`[data-artifact-id="${ARCHIVED_ARTIFACT_ID}"]`)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
  } finally {
    mockArchivedArtifacts = [];
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("refreshes open artifact detail when archived externally and handles Archived re-click + refresh errors", async () => {
  await page.viewport(1440, 900);
  mockListArtifacts.mockReset();
  mockReadArtifact.mockReset();
  mockArtifactHistory.mockReset();
  mockArchiveArtifact.mockReset();
  mockListArtifactsError = null;
  mockPrimaryArtifactContentOverride = null;
  mockArchivedArtifacts = [makeArchivedContent().artifact];
  try {
    const initialSnapshot = makeSnapshot();
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={initialSnapshot}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );

    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    const readsBeforeExternalArchive = mockReadArtifact.mock.calls.length;
    const historyBeforeExternalArchive = mockArtifactHistory.mock.calls.length;

    // Another client archives the open artifact: snapshot drops it and bumps revision -> metadata refreshes via lightweight list without re-downloading content.
    const baseContent = makeArtifactContent(2);
    const externallyArchivedMeta: ProjectArtifactMeta = {
      ...baseContent.artifact,
      archivedAt: "2026-11-28T23:05:00.000Z",
      updatedAt: "2026-11-28T23:05:00.000Z",
    };
    mockArchivedArtifacts = [externallyArchivedMeta, makeArchivedContent().artifact];
    const afterExternalArchive: ProjectHubSnapshot = {
      ...initialSnapshot,
      artifacts: [],
      revision: initialSnapshot.revision + 1,
    };
    await screen.rerender(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={afterExternalArchive}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );
    await vi.waitFor(() => {
      expect(mockListArtifacts.mock.calls.length).toBeGreaterThan(0);
    });
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Restore" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(mockReadArtifact.mock.calls.length).toBe(readsBeforeExternalArchive);
    expect(mockArtifactHistory.mock.calls.length).toBe(historyBeforeExternalArchive);

    // Unrelated Hub snapshot revisions while viewing an archived artifact must NOT re-download content or history.
    const listCallsBeforeUnrelated = mockListArtifacts.mock.calls.length;
    await screen.rerender(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={{ ...afterExternalArchive, revision: afterExternalArchive.revision + 1 }}
          requestedArtifactId={ARTIFACT_ID}
        />
      </div>,
    );
    await vi.waitFor(() => {
      expect(mockListArtifacts.mock.calls.length).toBeGreaterThan(listCallsBeforeUnrelated);
    });
    expect(mockReadArtifact.mock.calls.length).toBe(readsBeforeExternalArchive);
    expect(mockArtifactHistory.mock.calls.length).toBe(historyBeforeExternalArchive);

    // Switch to Archived, then click Archived again -> refreshes cleanly instead of leaving a permanent spinner.
    await userEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await expect.element(screen.getByText("Legacy Migration Guide")).toBeVisible();
    const callsAfterFirstSwitch = mockListArtifacts.mock.calls.length;

    await userEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await vi.waitFor(() => {
      expect(mockListArtifacts.mock.calls.length).toBeGreaterThan(callsAfterFirstSwitch);
    });
    await expect.element(screen.getByText("Legacy Migration Guide")).toBeVisible();

    // Refresh error surfaces an alert + Retry button even while cached archived rows remain visible.
    mockListArtifactsError = new Error("Archive list unavailable");
    await userEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    await expect.element(screen.getByText("Legacy Migration Guide")).toBeVisible();

    // Clicking Retry recovers and clears the error banner.
    mockListArtifactsError = null;
    await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Legacy Migration Guide")).toBeVisible();
  } finally {
    mockArchivedArtifacts = [];
    mockListArtifactsError = null;
    mockPrimaryArtifactContentOverride = null;
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("expands HTML artifacts to full height, steps prev/next, exits via Esc/Collapse, and opens in browser", async () => {
  await page.viewport(1440, 900);
  mockBrowserPreviewUrl.mockReset();
  mockOpenExternal.mockReset();
  mockOpenExternal.mockResolvedValue(undefined);
  mockEnvironmentHttpBaseUrl = "https://devbox.tailnet.ts.net:3773";
  mockUseLocalApi = true;
  setDesktopBridgeMock(true);

  const htmlArtifactId = "art-html-dashboard";
  const htmlContent: ProjectArtifactContent = {
    artifact: {
      ...makeArtifactContent(1).artifact,
      id: htmlArtifactId,
      slug: "interactive-dashboard",
      title: "Interactive Dashboard",
      kind: "html",
      mimeType: "text/html",
      summary: "Interactive report",
      pinned: true,
      currentVersion: 1,
    },
    version: {
      ...makeArtifactContent(1).version,
      id: "ver-html-1",
      artifactId: htmlArtifactId,
      version: 1,
      sha256: "sha-html-1",
    },
    content: "<!doctype html><html><body><h1>Interactive Chart</h1></body></html>",
  };
  mockPrimaryArtifactContentOverride = htmlContent;
  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(),
    artifacts: [htmlContent.artifact, makeRunbookContent().artifact],
  };

  using windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={snapshot}
          requestedArtifactId={htmlArtifactId}
        />
      </div>,
    );

    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Open in browser" })).toBeVisible();
    await userEvent.click(page.getByRole("menuitem", { name: "Open in browser" }));
    await vi.waitFor(() => {
      expect(mockBrowserPreviewUrl).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        artifactId: htmlArtifactId,
        version: 1,
      });
      expect(mockOpenExternal).toHaveBeenCalledWith(
        `https://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/signed-${htmlArtifactId}-v1.sig`,
      );
    });

    // Without Electron (web), synchronously opens about:blank during click, severs opener, and
    // shows a clickable fallback link when the browser blocks popups (window.open === null).
    setDesktopBridgeMock(false);
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Open in browser" }));
    await vi.waitFor(() => {
      expect(windowOpenSpy).toHaveBeenCalledWith("about:blank", "_blank");
    });
    const fallbackLink = screen.getByRole("link", { name: /Open preview/i });
    await expect.element(fallbackLink).toBeVisible();
    expect(fallbackLink.element().getAttribute("href")).toBe(
      `https://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/signed-${htmlArtifactId}-v1.sig`,
    );
    expect(fallbackLink.element().getAttribute("target")).toBe("_blank");
    expect(fallbackLink.element().getAttribute("rel")).toBe("noopener noreferrer");

    // Expand hides filter toolbar + list sidebar and removes the hardcoded 560px iframe cap.
    await userEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
    await expect.element(screen.getByRole("button", { name: "Exit expanded view" })).toBeVisible();
    expect(screen.container.querySelector('[data-artifact-expanded="true"]')).not.toBeNull();
    expect(screen.container.querySelector('input[aria-label="Filter artifacts"]')).toBeNull();
    expect(screen.container.querySelector('aside[aria-label="Artifacts"]')).toBeNull();
    const iframe = screen.container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.className).not.toContain("h-[560px]");
    expect(iframe?.className).toContain("h-full");

    // Step through listed artifacts without leaving expanded view.
    await expect.element(screen.getByText("1 of 2")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Next artifact" }));
    await expect.element(screen.getByText("2 of 2")).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { level: 2, name: "Deploy Runbook" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Previous artifact" }));
    await expect.element(screen.getByText("1 of 2")).toBeVisible();

    // Pressing Escape exits expanded view, restores focus to Expand, and restores the outer toolbar & list.
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toHaveFocus();
    expect(screen.container.querySelector('[data-artifact-expanded="false"]')).not.toBeNull();
    expect(screen.container.querySelector('aside[aria-label="Artifacts"]')).not.toBeNull();

    // Re-expanding and clicking Collapse also exits cleanly and restores focus to Expand.
    await userEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
    await userEvent.click(screen.getByRole("button", { name: "Exit expanded view" }));
    await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toHaveFocus();
  } finally {
    mockPrimaryArtifactContentOverride = null;
    mockUseLocalApi = true;
    setDesktopBridgeMock(false);
    mockBrowserPreviewGate = null;
    mockBrowserPreviewPathOverride = null;
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("P1-4 + P2-6: opens about:blank synchronously before delayed web mint, replaces location on success, closes on invalid URL, and falls back on Electron openExternal failure", async () => {
  await page.viewport(1280, 800);
  mockBrowserPreviewUrl.mockReset();
  mockOpenExternal.mockReset();
  mockEnvironmentHttpBaseUrl = "https://devbox.tailnet.ts.net:3773";
  mockUseLocalApi = true;
  setDesktopBridgeMock(false);

  const htmlArtifactId = "art-html-delayed";
  const htmlContent: ProjectArtifactContent = {
    artifact: {
      ...makeArtifactContent(1).artifact,
      id: htmlArtifactId,
      slug: "delayed-dashboard",
      title: "Delayed Dashboard",
      kind: "html",
      mimeType: "text/html",
      currentVersion: 1,
    },
    version: {
      ...makeArtifactContent(1).version,
      id: "ver-delayed-1",
      artifactId: htmlArtifactId,
      version: 1,
      sha256: "sha-delayed-1",
    },
    content: "<!doctype html><html><body><h1>Delayed</h1></body></html>",
  };
  mockPrimaryArtifactContentOverride = htmlContent;
  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(),
    artifacts: [htmlContent.artifact],
  };

  let releaseMint!: () => void;
  mockBrowserPreviewGate = new Promise<void>((resolve) => {
    releaseMint = resolve;
  });

  const mockReplace = vi.fn();
  const mockClose = vi.fn();
  const fakeTab = {
    opener: window as Window | null,
    closed: false,
    location: { replace: mockReplace },
    close: mockClose,
  };
  using windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(fakeTab as unknown as Window);

  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={snapshot}
          requestedArtifactId={htmlArtifactId}
        />
      </div>,
    );

    // 1. Click Open in browser on web while mint RPC is still pending:
    //    window.open("about:blank", "_blank") MUST fire synchronously before mint completes.
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Open in browser" }));
    expect(windowOpenSpy).toHaveBeenCalledWith("about:blank", "_blank");
    expect(fakeTab.opener).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled();

    releaseMint();
    await vi.waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith(
        `https://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/signed-${htmlArtifactId}-v1.sig`,
      );
    });
    expect(mockClose).not.toHaveBeenCalled();

    // 2. Spoofed cross-origin path from RPC closes the pending tab and never navigates to it.
    mockBrowserPreviewGate = null;
    mockBrowserPreviewPathOverride = "https://evil.example/api/project-hub/artifacts/preview/a.b";
    mockReplace.mockClear();
    mockClose.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Open in browser" }));
    await vi.waitFor(() => {
      expect(mockClose).toHaveBeenCalledTimes(1);
    });
    expect(mockReplace).not.toHaveBeenCalled();

    // 3. In Electron, shell.openExternal rejection renders Copy preview link (not <a target="_blank">)
    //    and copies the signed URL instead of retrying the failing OS opener.
    mockBrowserPreviewPathOverride = null;
    setDesktopBridgeMock(true);
    mockOpenExternal.mockRejectedValueOnce(new Error("xdg-open unavailable"));
    const writeTextSpy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValueOnce(undefined);
    try {
      await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Open in browser" }));
      const copyButton = screen.getByRole("button", { name: /Copy preview link/i });
      await expect.element(copyButton).toBeVisible();
      expect(screen.container.querySelector('a[target="_blank"]')).toBeNull();
      await userEvent.click(copyButton);
      await vi.waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith(
          `https://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/signed-${htmlArtifactId}-v1.sig`,
        );
      });
    } finally {
      writeTextSpy.mockRestore();
    }

    // 4. On Web, when window.open is popup-blocked (returns null), keep the clickable <a href> fallback.
    setDesktopBridgeMock(false);
    windowOpenSpy.mockReturnValueOnce(null);
    await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Open in browser" }));
    const webFallbackLink = screen.getByRole("link", { name: /Open preview/i });
    await expect.element(webFallbackLink).toBeVisible();
    expect(webFallbackLink.element().getAttribute("target")).toBe("_blank");
    expect(webFallbackLink.element().getAttribute("href")).toBe(
      `https://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/signed-${htmlArtifactId}-v1.sig`,
    );
  } finally {
    mockPrimaryArtifactContentOverride = null;
    mockUseLocalApi = true;
    setDesktopBridgeMock(false);
    mockBrowserPreviewGate = null;
    mockBrowserPreviewPathOverride = null;
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("P2-7: wraps expanded toolbar controls cleanly at 420px stage width without clipping or overlap", async () => {
  await page.viewport(1024, 800);
  const htmlArtifactId = "art-html-narrow";
  const htmlContent: ProjectArtifactContent = {
    artifact: {
      ...makeArtifactContent(2).artifact,
      id: htmlArtifactId,
      slug: "narrow-dashboard",
      title: "Very Long Versioned Interactive Telemetry Dashboard Report",
      kind: "html",
      mimeType: "text/html",
      currentVersion: 2,
    },
    version: makeArtifactContent(2).version,
    content: "<!doctype html><html><body><h1>Narrow Stage</h1></body></html>",
  };
  mockPrimaryArtifactContentOverride = htmlContent;
  const neighbors: Array<ProjectArtifactMeta> = Array.from({ length: 17 }, (_, index) => ({
    ...makeRunbookContent().artifact,
    id: `art-neighbor-${index + 2}`,
    slug: `neighbor-${index + 2}`,
    title: `Neighbor ${index + 2}`,
  }));
  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(),
    artifacts: [htmlContent.artifact, ...neighbors],
  };

  try {
    await using screen = await render(
      <div className="flex h-[700px] w-[420px] flex-col overflow-hidden">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={snapshot}
          requestedArtifactId={htmlArtifactId}
          expanded={true}
          canToggleCoordinatorInExpanded={true}
          showCoordinatorInExpanded={true}
          onToggleCoordinatorInExpanded={vi.fn()}
        />
      </div>,
    );

    await expect.element(screen.getByText("1 of 18")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Open in browser" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Hide Coordinator" })).toBeVisible();

    const bar = screen.container.querySelector<HTMLElement>('[data-expanded-artifact-bar="true"]')!;
    expect(bar).not.toBeNull();
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth + 1);

    const barRect = bar.getBoundingClientRect();
    const controls = Array.from(bar.querySelectorAll<HTMLElement>("button, [role='combobox']"));
    expect(controls.length).toBeGreaterThanOrEqual(7);
    const rects = controls.map((el) => el.getBoundingClientRect());
    for (const rect of rects) {
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);
      expect(rect.left).toBeGreaterThanOrEqual(barRect.left - 1);
      expect(rect.right).toBeLessThanOrEqual(barRect.right + 1);
    }
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!;
        const b = rects[j]!;
        const overlapsX = a.left < b.right - 1 && b.left < a.right - 1;
        const overlapsY = a.top < b.bottom - 1 && b.top < a.bottom - 1;
        expect(overlapsX && overlapsY).toBe(false);
      }
    }
  } finally {
    mockPrimaryArtifactContentOverride = null;
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("P2-8 + P2-9: collapses only on trusted Escape from inside the HTML iframe (ignoring synthetic events, inputs, and wrong tokens), restores focus, and avoids normal-mode clipping on short windows", async () => {
  await page.viewport(1280, 500);
  const htmlArtifactId = "art-html-escape";
  const htmlContent: ProjectArtifactContent = {
    artifact: {
      ...makeArtifactContent(1).artifact,
      id: htmlArtifactId,
      slug: "escape-dashboard",
      title: "Escape Dashboard",
      kind: "html",
      mimeType: "text/html",
      currentVersion: 1,
    },
    version: {
      ...makeArtifactContent(1).version,
      id: "ver-escape-1",
      artifactId: htmlArtifactId,
      version: 1,
      sha256: "sha-escape-1",
    },
    content: [
      "<!doctype html><html><body style='margin:0;padding:0'>",
      '<input id="field" aria-label="Artifact field" type="text" style="position:fixed;top:10px;left:10px;width:160px;height:40px;" />',
      '<button id="panel" type="button" style="position:fixed;top:70px;left:10px;width:160px;height:40px;">Panel</button>',
      "<script>",
      '  window.addEventListener("message", function (event) {',
      '    if (event.data === "fire-synthetic-panel-escape") {',
      '      var btn = document.getElementById("panel");',
      "      btn.focus();",
      '      btn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));',
      '      event.source.postMessage("test-synthetic-escape-done", "*");',
      "    }",
      "  });",
      '  document.addEventListener("focusin", function (event) {',
      "    if (event.target && event.target.id) {",
      '      window.parent.parent.postMessage({ type: "test-inner-focused", id: event.target.id }, "*");',
      "    }",
      "  });",
      "</script>",
      "</body></html>",
    ].join("\n"),
  };
  mockPrimaryArtifactContentOverride = htmlContent;
  const snapshot: ProjectHubSnapshot = {
    ...makeSnapshot(),
    artifacts: [htmlContent.artifact],
  };

  try {
    await using screen = await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={snapshot}
          requestedArtifactId={htmlArtifactId}
        />
      </div>,
    );

    // P2-9: In a 500px short window, the normal-mode HTML iframe fits without bottom clipping.
    const normalIframe = screen.container.querySelector<HTMLIFrameElement>("iframe");
    expect(normalIframe).not.toBeNull();
    expect(normalIframe!.className).not.toContain("min-h-[520px]");
    const normalRect = normalIframe!.getBoundingClientRect();
    expect(normalRect.height).toBeGreaterThanOrEqual(200);
    expect(normalRect.bottom).toBeLessThanOrEqual(501);

    // Expand and verify wrong-token forged escape message is ignored.
    await userEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
    await expect.element(screen.getByRole("button", { name: "Exit expanded view" })).toBeVisible();
    const expandedIframe = screen.container.querySelector<HTMLIFrameElement>("iframe")!;
    expect(expandedIframe).not.toBeNull();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "t3:artifact-frame-escape", token: "forged-wrong-token" },
        origin: "null",
        source: expandedIframe.contentWindow,
      }),
    );
    await expect.element(screen.getByRole("button", { name: "Exit expanded view" })).toBeVisible();

    // Wait for the nested inner artifact iframe inside artifact-frame.html to mount.
    await vi.waitFor(() => {
      const wrapperWin = expandedIframe.contentWindow;
      expect(wrapperWin).not.toBeNull();
      expect(wrapperWin!.frames.length).toBeGreaterThanOrEqual(1);
    });
    const innerWin = expandedIframe.contentWindow!.frames[0]!;

    // 1. A synthetic untrusted KeyboardEvent("keydown", { key: "Escape" }) dispatched by artifact
    //    script must NOT collapse expanded mode.
    let syntheticEscapeAcked = false;
    const onAck = (event: MessageEvent) => {
      if (event.data === "test-synthetic-escape-done") {
        syntheticEscapeAcked = true;
      }
    };
    window.addEventListener("message", onAck);
    try {
      innerWin.postMessage("fire-synthetic-panel-escape", "*");
      await vi.waitFor(() => {
        expect(syntheticEscapeAcked).toBe(true);
      });
    } finally {
      window.removeEventListener("message", onAck);
    }
    await expect.element(screen.getByRole("button", { name: "Exit expanded view" })).toBeVisible();

    // 2. A real trusted Escape keypress while focused in an <input> inside the artifact does NOT collapse.
    let lastFocusedId: string | null = null;
    const onFocusMsg = (event: MessageEvent) => {
      if (event.data?.type === "test-inner-focused") {
        lastFocusedId = String(event.data.id);
      }
    };
    window.addEventListener("message", onFocusMsg);
    try {
      await userEvent.click(expandedIframe, { position: { x: 80, y: 30 } });
      await vi.waitFor(() => {
        expect(lastFocusedId).toBe("field");
      });
      await userEvent.keyboard("{Escape}");
      await expect
        .element(screen.getByRole("button", { name: "Exit expanded view" }))
        .toBeVisible();

      // 3. A real trusted Escape keypress while focused on a non-editable button inside the artifact
      //    DOES collapse expanded mode and restores focus to Expand!
      await userEvent.click(expandedIframe, { position: { x: 80, y: 90 } });
      await vi.waitFor(() => {
        expect(lastFocusedId).toBe("panel");
      });
      await userEvent.keyboard("{Escape}");
      await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toHaveFocus();
    } finally {
      window.removeEventListener("message", onFocusMsg);
    }
  } finally {
    mockPrimaryArtifactContentOverride = null;
    for (const key of LAYOUT_STORAGE_KEYS) localStorage.removeItem(key);
  }
});

it("filters Active Shares via the Shared collection chip with count badge and quick revoke", async () => {
  mockShares = [
    {
      shareId: "share-arch-1",
      artifactId: ARTIFACT_ID,
      shareUrl: "https://app.b3hub.dev/s/ArchShareToken123456",
      accessMode: "email_list",
      defaultRole: "commenter",
      grants: [{ grantType: "email", principal: "alice@acme.com", role: "commenter" }],
      publishedVersion: 1,
      snapshotSeq: 1,
      notifyMode: "digest",
      showOwnerName: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
  mockRevokeShare.mockClear();
  try {
    await using screen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/workspace"
        snapshot={makeSnapshot()}
      />,
    );

    const sharedChip = screen
      .getByRole("group", { name: "Artifact collection" })
      .getByRole("button", { name: /Shared/ });
    await expect.element(sharedChip).toBeVisible();
    await vi.waitFor(() => {
      expect(sharedChip.element().textContent).toContain("1");
    });

    await userEvent.click(sharedChip);
    await expect
      .element(screen.getByRole("button", { name: "Copy share link for Architecture Spec" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Revoke share link for Architecture Spec" }))
      .toBeVisible();
    // Unshared artifact (Deploy Runbook) is filtered out.
    expect(document.querySelector(`[data-artifact-id="${RUNBOOK_ARTIFACT_ID}"]`)).toBeNull();

    // Quick revoke removes the share from the Shared list immediately.
    await userEvent.click(
      screen.getByRole("button", { name: "Revoke share link for Architecture Spec" }),
    );
    expect(mockRevokeShare).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID, artifactId: ARTIFACT_ID }),
    );
    await expect.element(screen.getByText("No shared artifacts yet.")).toBeVisible();
  } finally {
    mockShares = [];
  }
});

it("refreshes the Shared list when switching into the Shared collection filter", async () => {
  mockShares = [];
  mockListShares.mockClear();
  try {
    await using screen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/workspace"
        snapshot={makeSnapshot()}
      />,
    );

    await vi.waitFor(() => {
      expect(mockListShares).toHaveBeenCalledTimes(1);
    });

    // Simulate a share published externally by another client or MCP after initial mount.
    mockShares = [
      {
        shareId: "share-external-1",
        artifactId: ARTIFACT_ID,
        shareUrl: "https://app.b3hub.dev/s/ExternalShare123456",
        accessMode: "email_list",
        defaultRole: "viewer",
        grants: [],
        publishedVersion: 2,
        snapshotSeq: 1,
        notifyMode: "digest",
        showOwnerName: false,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const sharedChip = screen
      .getByRole("group", { name: "Artifact collection" })
      .getByRole("button", { name: /Shared/ });
    await userEvent.click(sharedChip);

    await vi.waitFor(() => {
      expect(mockListShares).toHaveBeenCalledTimes(2);
    });
    await expect
      .element(screen.getByRole("button", { name: "Copy share link for Architecture Spec" }))
      .toBeVisible();
  } finally {
    mockShares = [];
  }
});

it("consumes openShareRequest once without reopening on artifact switch and handles empty lists", async () => {
  mockShares = [];
  const onConsume = vi.fn();
  const baseSnap = makeSnapshot();
  await using screen = await render(
    <ProjectHubArtifactsTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/workspace"
      snapshot={{
        ...baseSnap,
        artifacts: [makeArtifactContent(2).artifact, makeRunbookContent().artifact],
      }}
      openShareRequest={true}
      onConsumeOpenShareRequest={onConsume}
    />,
  );

  await expect.element(page.getByRole("button", { name: "Create share link" })).toBeVisible();
  await vi.waitFor(() => {
    expect(onConsume).toHaveBeenCalledTimes(1);
  });

  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: /^Deploy Runbook/ }));
  await expect
    .element(screen.getByRole("heading", { name: "Deploy Runbook", level: 2 }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Create share link" }))
    .not.toBeInTheDocument();

  const onConsumeEmpty = vi.fn();
  await using _emptyScreen = await render(
    <ProjectHubArtifactsTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/workspace"
      snapshot={{ ...makeSnapshot(), artifacts: [] }}
      openShareRequest={true}
      onConsumeOpenShareRequest={onConsumeEmpty}
    />,
  );
  await vi.waitFor(() => {
    expect(onConsumeEmpty).toHaveBeenCalledTimes(1);
  });
});

it("disables Studio dataset freeze when viewing an older history version", async () => {
  mockShares = [];
  const baseSnap = makeSnapshot();
  const studioMeta: ProjectArtifactMeta = {
    ...baseSnap.artifacts[0]!,
    kind: "html",
    mimeType: "text/html",
    title: "Studio History Test",
    currentVersion: 2,
  };
  mockPrimaryArtifactVersionOverride = (version) => {
    const resolvedVersion = version === 1 ? 1 : 2;
    return {
      artifact: studioMeta,
      version: VERSIONS.find((v) => v.version === resolvedVersion) ?? VERSIONS[0]!,
      content: `<!doctype html><html><head><!-- t3-studio-sources: ${resolvedVersion === 1 ? "old-v1-data" : "latest-v2-data"} --></head><body><script>window.__T3_ARTIFACT_STUDIO__.getData();</script></body></html>`,
    };
  };

  try {
    await using screen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/workspace"
        snapshot={{ ...baseSnap, artifacts: [studioMeta] }}
      />,
    );

    await userEvent.click(screen.getByRole("combobox", { name: "Artifact version" }));
    await userEvent.click(page.getByRole("option", { name: /^v1 / }));
    await userEvent.click(screen.getByRole("button", { name: "Share" }));

    await expect
      .element(page.getByText(/Viewing v1; sharing publishes the latest version \(v2\)\./i))
      .toBeVisible();
    await expect
      .element(
        page.getByText(/Switch to the latest version \(v2\) to freeze declared JSON datasets\./i),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: /Freeze declared JSON datasets/i }))
      .toBeDisabled();
    expect(document.body.textContent).not.toContain("old-v1-data");
  } finally {
    mockPrimaryArtifactVersionOverride = null;
    mockShares = [];
  }
});

it("resolves live share URL on quick Copy (copying rotated URL and refusing revoked shares)", async () => {
  const initialShare: ArtifactShareSummary = {
    shareId: "share-copy-1",
    artifactId: ARTIFACT_ID,
    shareUrl: "https://app.b3hub.dev/s/StaleToken123456",
    accessMode: "email_list",
    defaultRole: "viewer",
    grants: [],
    publishedVersion: 2,
    snapshotSeq: 1,
    notifyMode: "digest",
    showOwnerName: false,
    createdAt: now,
    updatedAt: now,
  };
  mockShares = [initialShare];
  mockGetShare.mockClear();

  const writeTextSpy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const toastSpy = vi.spyOn(toastManager, "add");
  try {
    await using screen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/tmp/workspace"
        snapshot={makeSnapshot()}
      />,
    );

    const sharedChip = screen
      .getByRole("group", { name: "Artifact collection" })
      .getByRole("button", { name: /Shared/ });
    await vi.waitFor(() => {
      expect(sharedChip.element().textContent).toContain("1");
    });
    await userEvent.click(sharedChip);

    const copyBtn = screen.getByRole("button", { name: "Copy share link for Architecture Spec" });
    await expect.element(copyBtn).toBeVisible();

    // Another client rotates the share token while this view is open.
    mockShares = [
      {
        ...initialShare,
        shareUrl: "https://app.b3hub.dev/s/RotatedToken789012",
        updatedAt: "2026-11-28T22:30:00.000Z",
      },
    ];

    await userEvent.click(copyBtn);
    await vi.waitFor(() => {
      expect(mockGetShare).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, artifactId: ARTIFACT_ID }),
      );
      expect(writeTextSpy).toHaveBeenCalledWith("https://app.b3hub.dev/s/RotatedToken789012");
    });
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Share link copied" }),
    );

    // Another client revokes the share while this view is still open.
    writeTextSpy.mockClear();
    toastSpy.mockClear();
    mockGetShare.mockClear();
    mockShares = [];

    await userEvent.click(copyBtn);
    await vi.waitFor(() => {
      expect(mockGetShare).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, artifactId: ARTIFACT_ID }),
      );
    });
    expect(writeTextSpy).not.toHaveBeenCalled();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "info",
        title: "Share link is no longer active",
      }),
    );
    await expect.element(screen.getByText("No shared artifacts yet.")).toBeVisible();
  } finally {
    writeTextSpy.mockRestore();
    toastSpy.mockRestore();
    mockShares = [];
  }
});
