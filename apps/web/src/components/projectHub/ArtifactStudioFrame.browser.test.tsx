import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  ProjectHubRequestError,
  type ProjectArtifactContent,
  type ProjectArtifactMeta,
  type ProjectArtifactVersion,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ARTIFACT_FRAME_PATH } from "@t3tools/shared/artifactFrame";
import { buildStandaloneArtifactStudioSrcDoc } from "@t3tools/shared/artifactStudio";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-studio");
const PROJECT_ID = ProjectId.make("proj-studio");
const VALID_THREAD_ID = ThreadId.make("thread-worker-studio");
const STALE_BOARD_THREAD_ID = ThreadId.make("thread-stale-board-only");
const FOREIGN_THREAD_ID = ThreadId.make("thread-foreign-project");
const NOW = "2026-11-28T20:00:00.000Z";

const {
  mockReadCommand,
  mockHistoryCommand,
  mockPublishCommand,
  mockPinCommand,
  mockCreateTaskCommand,
  mockArtifactRead,
  mockArtifactHistory,
  mockArtifactPublish,
  mockBoardCreateTask,
  permissionState,
  liveDataState,
} = vi.hoisted(() => {
  const state = {
    canCreateTask: true,
    canPublish: true,
    canPin: true,
  };
  return {
    permissionState: state,
    liveDataState: { enabled: true },
    mockReadCommand: { _mock: "artifactRead" },
    mockHistoryCommand: { _mock: "artifactHistory" },
    mockPublishCommand: { _mock: "artifactPublish" },
    mockPinCommand: { _mock: "artifactPin" },
    mockCreateTaskCommand: { _mock: "boardCreateTask" },
    mockArtifactRead: vi.fn<
      (
        input: {
          readonly projectId: string;
          readonly artifactIdOrSlug: string;
          readonly version?: number;
          readonly maxBytes?: number;
        },
        options?: { readonly signal?: AbortSignal | undefined },
      ) => Promise<
        | { readonly _tag: "Success"; readonly value: ProjectArtifactContent }
        | { readonly _tag: "Failure"; readonly cause: unknown }
      >
    >(),
    mockArtifactHistory: vi.fn<
      (
        input?: { readonly projectId: string; readonly artifactId: string },
        options?: { readonly signal?: AbortSignal | undefined },
      ) => Promise<{
        readonly _tag: "Success";
        readonly value: { readonly versions: ReadonlyArray<ProjectArtifactVersion> };
      }>
    >(async () => ({
      _tag: "Success" as const,
      value: { versions: [] },
    })),
    mockArtifactPublish:
      vi.fn<
        (input: {
          readonly projectId: string;
          readonly slug: string;
          readonly title: string;
          readonly kind: string;
          readonly content: string;
          readonly summary?: string;
          readonly tags?: ReadonlyArray<string>;
          readonly changeNote?: string;
          readonly createIfAbsent?: boolean;
        }) => Promise<
          | { readonly _tag: "Success"; readonly value: ProjectArtifactContent }
          | { readonly _tag: "Failure"; readonly cause: unknown }
        >
      >(),
    mockBoardCreateTask:
      vi.fn<
        (input: {
          readonly projectId: string;
          readonly title: string;
          readonly description?: string;
          readonly labels?: ReadonlyArray<string>;
          readonly priority?: number;
          readonly channelName?: string;
        }) => Promise<{ readonly _tag: "Success"; readonly value: ProjectBoardTask }>
      >(),
  };
});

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
      if (command === mockReadCommand) {
        return await mockArtifactRead(
          (payload as { input: Parameters<typeof mockArtifactRead>[0] }).input,
          options as { readonly signal?: AbortSignal | undefined } | undefined,
        );
      }
      if (command === mockHistoryCommand) {
        return await mockArtifactHistory(
          (payload as { input?: { readonly projectId: string; readonly artifactId: string } })
            ?.input,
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

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubArtifactRead: mockReadCommand as never,
      projectHubArtifactHistory: mockHistoryCommand as never,
      projectHubArtifactPublish: {
        ...mockPublishCommand,
        permissionAtom: () => ReactivityAtom.make(() => permissionState.canPublish),
      } as never,
      projectHubArtifactPin: {
        ...mockPinCommand,
        permissionAtom: () => ReactivityAtom.make(() => permissionState.canPin),
      } as never,
      projectHubBoardCreateTask: {
        ...mockCreateTaskCommand,
        permissionAtom: () => ReactivityAtom.make(() => permissionState.canCreateTask),
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { _mock?: string }) => {
    if (command?._mock === "boardCreateTask") {
      return async (payload: { input: Parameters<typeof mockBoardCreateTask>[0] }) =>
        await mockBoardCreateTask(payload.input);
    }
    if (command?._mock === "artifactPublish") {
      return async (payload: { input: Parameters<typeof mockArtifactPublish>[0] }) =>
        await mockArtifactPublish(payload.input);
    }
    return async () => ({ _tag: "Failure" as const, cause: new Error("Unmocked command") });
  }) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShellsForProjectRefs: () => [
    {
      environmentId: ENV_ID,
      id: VALID_THREAD_ID,
      title: "Studio Worker",
      projectId: PROJECT_ID,
      deletedAt: null,
    } as never,
  ],
}));

vi.mock(import("./artifactStudioLiveData"), async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    artifactLiveDataEnabledAtom: (() => ReactivityAtom.make(() => liveDataState.enabled)) as never,
  };
});

vi.mock(import("../../hooks/useHtmlRenderTheme"), () => ({
  useHtmlRenderTheme: () => ({
    appearance: "dark" as const,
    variables: {
      "--background": "#0d1117",
      "--foreground": "#e6edf3",
      "--card": "#161b22",
      "--border": "#30363d",
      "--accent": "#2f81f7",
    },
  }),
}));

import { ArtifactStudioFrame } from "./ArtifactStudioFrame";
import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { toastManager } from "../ui/toast";
import {
  ARTIFACT_STUDIO_CSP_VIOLATION_MESSAGE_TYPE,
  ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
  MAX_STUDIO_JSON_ARTIFACT_BYTES,
  resetArtifactStudioJsonCacheForTests,
} from "./artifactStudioBridge";

function makeArtifactMeta(overrides: Partial<ProjectArtifactMeta> = {}): ProjectArtifactMeta {
  return {
    id: overrides.id ?? "art-html-1",
    projectId: PROJECT_ID,
    slug: overrides.slug ?? "live-dash",
    title: overrides.title ?? "Live Studio Dashboard",
    kind: overrides.kind ?? "html",
    mimeType: overrides.mimeType ?? "text/html",
    summary: overrides.summary ?? "Interactive dashboard",
    tags: overrides.tags ?? ["studio"],
    pinned: overrides.pinned ?? false,
    currentVersion: overrides.currentVersion ?? 1,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

function makeTask(overrides: Partial<ProjectBoardTask> = {}): ProjectBoardTask {
  return {
    id: overrides.id ?? "task-1",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq: overrides.seq ?? 1,
    title: overrides.title ?? "Train v1 baseline",
    description: overrides.description ?? "",
    status: overrides.status ?? "claimed",
    priority: overrides.priority ?? 80,
    labels: overrides.labels ?? ["ml"],
    dependsOn: overrides.dependsOn ?? [],
    claimedByThreadId: overrides.claimedByThreadId ?? VALID_THREAD_ID,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    reviewRound: 0,
    reviewBonusRounds: 0,
    createdByThreadId: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
  };
}

function makeSnapshot(overrides: Partial<ProjectHubSnapshot> = {}): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Evaluate ablations cleanly",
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
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      inboxCoalesceMs: 1_000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: overrides.tasks ?? [makeTask()],
    recentPosts: [],
    memoryFiles: [],
    artifacts: overrides.artifacts ?? [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: overrides.revision ?? 1,
  };
}

function makeLoadedContent(
  meta: ProjectArtifactMeta,
  content: string,
  version: number = meta.currentVersion,
): ProjectArtifactContent {
  return {
    artifact: { ...meta, currentVersion: version },
    version: {
      id: `ver-${meta.id}-${version}`,
      artifactId: meta.id,
      version,
      sha256: `sha-${meta.id}-${version}`,
      byteSize: content.length,
      changeNote: "",
      createdByThreadId: null,
      createdByRunId: null,
      createdAt: NOW,
    },
    content,
  };
}

function resetTestState() {
  resetArtifactStudioJsonCacheForTests();
  permissionState.canCreateTask = true;
  permissionState.canPublish = true;
  permissionState.canPin = true;
  // Existing live-data cases opt in; the off-by-default case flips this back.
  liveDataState.enabled = true;
  mockArtifactRead.mockReset();
  mockArtifactHistory.mockReset();
  mockArtifactHistory.mockResolvedValue({
    _tag: "Success" as const,
    value: { versions: [] },
  });
  mockArtifactPublish.mockReset();
  mockBoardCreateTask.mockReset();
}

function makeNotFoundFailure(id: string) {
  return {
    _tag: "Failure" as const,
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "not_found",
        message: `ProjectArtifact ${id} not found`,
      }),
    ),
  };
}

function makeMaxBytesFailure(slug: string, version: number, byteSize: number, maxBytes: number) {
  return {
    _tag: "Failure" as const,
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "invalid_request",
        message: `Invalid maxBytes: artifact '${slug}' v${version} (${byteSize} bytes) exceeds maxBytes limit of ${maxBytes} bytes`,
      }),
    ),
  };
}

describe("ArtifactStudioFrame & ProjectHubArtifactsTab", () => {
  it("renders sandboxed iframe with strict CSP, binds live JSON with (artifactId, version) caching, and updates on revision bumps without reloading", async () => {
    resetTestState();
    const jsonMeta = makeArtifactMeta({
      id: "art-json-1",
      slug: "ml-experiments-data",
      title: "ML Data",
      kind: "json",
      mimeType: "application/json",
      currentVersion: 1,
    });
    const htmlMeta = makeArtifactMeta({
      id: "art-html-1",
      slug: "live-dash",
      title: "Live Studio Dashboard",
      kind: "html",
    });

    // Test dashboard echoes received live data updates back via postMessage using a custom marker
    // so the browser test can assert both iframe sandbox isolation and live revision updates.
    const testHtml = `<!doctype html>
<html>
<head>
  <meta name="t3-studio-sources" content="ml-experiments-data">
</head>
<body>
  <div id="status">init</div>
  <script>
    (function () {
      var bootCount = (window.__BOOT_COUNT__ || 0) + 1;
      window.__BOOT_COUNT__ = bootCount;
      function report(data) {
        if (!data) return;
        var score = data.datasets && data.datasets["ml-experiments-data"]
          ? data.datasets["ml-experiments-data"].bestScore
          : null;
        window.parent.parent.postMessage({
          type: "test:studio-probe",
          bootCount: bootCount,
          revision: data.revision,
          taskCount: data.board.summary.total,
          bestScore: score
        }, "*");
      }
      if (window.__T3_ARTIFACT_STUDIO__) {
        window.__T3_ARTIFACT_STUDIO__.onData(report);
      }
      report(window.__T3_ARTIFACT_DATA__);
    })();
  </script>
</body>
</html>`;

    mockArtifactRead.mockImplementation(async (input) => {
      if (input.artifactIdOrSlug === "art-json-1" && input.version === 1) {
        return {
          _tag: "Success",
          value: makeLoadedContent(jsonMeta, JSON.stringify({ bestScore: 67.8 }), 1),
        };
      }
      if (input.artifactIdOrSlug === "art-json-1" && input.version === 2) {
        return {
          _tag: "Success",
          value: makeLoadedContent(jsonMeta, JSON.stringify({ bestScore: 71.4 }), 2),
        };
      }
      return { _tag: "Failure", cause: new Error("Not found") };
    });

    const probes: Array<{
      bootCount: number;
      revision: number;
      taskCount: number;
      bestScore: number | null;
    }> = [];
    const onProbe = (event: MessageEvent) => {
      if (event.data && event.data.type === "test:studio-probe") {
        probes.push(event.data);
      }
    };
    window.addEventListener("message", onProbe);

    try {
      const snapshotV1 = makeSnapshot({
        revision: 1,
        artifacts: [htmlMeta, jsonMeta],
        tasks: [makeTask({ id: "t1", seq: 1 })],
      });
      const loadedHtml = makeLoadedContent(htmlMeta, testHtml, 1);

      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotV1}
          loaded={loadedHtml}
        />,
      );

      const iframe = screen.container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
      // The headered shell, not a srcdoc, so the browser's Connection-Allowlist covers the frame.
      expect(iframe?.getAttribute("src")).toBe(ARTIFACT_FRAME_PATH);
      expect(iframe?.hasAttribute("srcdoc")).toBe(false);

      await vi.waitFor(() => {
        expect(probes.some((p) => p.revision === 1 && p.bestScore === 67.8)).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(1);

      // Advance snapshot revision to 2 with a new Board task while JSON version stays v1:
      // JSON must be served from cache (no second RPC!) and iframe must receive live postMessage update without reloading.
      const snapshotV2 = makeSnapshot({
        revision: 2,
        artifacts: [htmlMeta, jsonMeta],
        tasks: [makeTask({ id: "t1", seq: 1 }), makeTask({ id: "t2", seq: 2 })],
      });

      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotV2}
          loaded={loadedHtml}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes.some(
            (p) =>
              p.revision === 2 && p.taskCount === 2 && p.bestScore === 67.8 && p.bootCount === 1,
          ),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(1);

      // Bump JSON artifact to v2 on revision 3: fetches ONLY v2 and pushes updated score 71.4 live!
      const snapshotV3 = makeSnapshot({
        revision: 3,
        artifacts: [htmlMeta, { ...jsonMeta, currentVersion: 2 }],
        tasks: [makeTask({ id: "t1", seq: 1 }), makeTask({ id: "t2", seq: 2 })],
      });

      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotV3}
          loaded={loadedHtml}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes.some((p) => p.revision === 3 && p.bestScore === 71.4 && p.bootCount === 1),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("message", onProbe);
    }
  });

  it("requires explicit user confirmation before executing create_task intent and validates open_thread membership", async () => {
    resetTestState();
    const htmlMeta = makeArtifactMeta({
      id: "art-intents",
      slug: "intents-dash",
      title: "Intents Dashboard",
      kind: "html",
    });

    const intentHtml = `<!doctype html>
<html>
<head></head>
<body>
  <script>
    var testCh = new MessageChannel();
    testCh.port1.onmessage = function (e) {
      if (e.data && e.data.type === "test:fire-create") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", {
          title: "Verify latency regression",
          description: "Run benchmark suite on candidate v3",
          labels: ["perf", "release"],
          priority: 95
        }, "req-create-1");
      } else if (e.data && e.data.type === "test:fire-open-valid") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("open_thread", {
          threadId: ${JSON.stringify(VALID_THREAD_ID)}
        }, "req-open-valid");
      } else if (e.data && e.data.type === "test:fire-open-foreign") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("open_thread", {
          threadId: ${JSON.stringify(FOREIGN_THREAD_ID)}
        }, "req-open-foreign");
      }
    };
    window.parent.parent.postMessage({ type: "test:intents-ready" }, "*", [testCh.port2]);
  </script>
</body>
</html>`;

    mockBoardCreateTask.mockResolvedValue({
      _tag: "Success",
      value: makeTask({
        id: "task-created-99",
        seq: 99,
        title: "Verify latency regression",
      }),
    });

    const onOpenThread = vi.fn();
    let testPort: MessagePort | null = null;
    const onReady = (event: MessageEvent) => {
      if (event.data && event.data.type === "test:intents-ready" && event.ports[0]) {
        testPort = event.ports[0];
      }
    };
    window.addEventListener("message", onReady);

    try {
      await using _screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta] })}
          loaded={makeLoadedContent(htmlMeta, intentHtml, 1)}
          onOpenThread={onOpenThread}
        />,
      );

      await vi.waitFor(() => {
        expect(testPort).not.toBeNull();
      });

      // 1. Foreign threadId is rejected; valid project threadId calls onOpenThread.
      testPort!.postMessage({ type: "test:fire-open-foreign" }, []);
      testPort!.postMessage({ type: "test:fire-open-valid" }, []);
      await vi.waitFor(() => {
        expect(onOpenThread).toHaveBeenCalledWith(VALID_THREAD_ID);
      });
      expect(onOpenThread).not.toHaveBeenCalledWith(FOREIGN_THREAD_ID);

      // 2. create_task opens host confirmation dialog and NEVER mutates silently.
      testPort!.postMessage({ type: "test:fire-create" }, []);
      await expect.element(page.getByText("Create Board task from dashboard?")).toBeVisible();
      await expect.element(page.getByText("Verify latency regression")).toBeVisible();
      expect(mockBoardCreateTask).not.toHaveBeenCalled();

      // Cancel dismisses without calling RPC.
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));
      expect(mockBoardCreateTask).not.toHaveBeenCalled();

      // Trigger again and explicitly confirm.
      testPort!.postMessage({ type: "test:fire-create" }, []);
      await expect.element(page.getByText("Create Board task from dashboard?")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Create Task" }));

      await vi.waitFor(() => {
        expect(mockBoardCreateTask).toHaveBeenCalledTimes(1);
      });
      expect(mockBoardCreateTask).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        title: "Verify latency regression",
        description: "Run benchmark suite on candidate v3",
        labels: ["perf", "release"],
        priority: 95,
      });
    } finally {
      window.removeEventListener("message", onReady);
    }
  });

  it("publishes companion JSON dataset with createIfAbsent and HTML dashboard from Studio Templates and hides write buttons for read-only viewers", async () => {
    resetTestState();
    const publishedCalls: Array<{
      slug: string;
      kind: string;
      createIfAbsent?: boolean;
    }> = [];
    mockArtifactPublish.mockImplementation(async (input) => {
      publishedCalls.push({
        slug: input.slug,
        kind: input.kind,
        ...(input.createIfAbsent !== undefined ? { createIfAbsent: input.createIfAbsent } : {}),
      });
      const meta = makeArtifactMeta({
        id: `art-${input.slug}`,
        slug: input.slug,
        title: input.title,
        kind: input.kind as ProjectArtifactMeta["kind"],
        mimeType: input.kind === "json" ? "application/json" : "text/html",
      });
      return {
        _tag: "Success",
        value: makeLoadedContent(meta, input.content, 1),
      };
    });
    mockArtifactRead.mockImplementation(async () => ({
      _tag: "Success",
      value: makeLoadedContent(
        makeArtifactMeta({
          id: "art-ml-experiment-tracker",
          slug: "ml-experiment-tracker",
          title: "ML Experiment & Ablation Tracker",
          kind: "html",
        }),
        "<!doctype html><html><head></head><body>ok</body></html>",
        1,
      ),
    }));

    await using screen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [] })}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Studio Templates" }));
    await expect.element(page.getByText("Artifact Studio Templates")).toBeVisible();
    await expect.element(page.getByText("ML Experiment & Ablation Tracker")).toBeVisible();

    const useButtons = page.getByRole("button", { name: "Use Template" });
    await userEvent.click(useButtons.first());

    await vi.waitFor(() => {
      expect(publishedCalls).toEqual([
        { slug: "ml-experiments-data", kind: "json", createIfAbsent: true },
        { slug: "ml-experiment-tracker", kind: "html" },
      ]);
    });
    expect(
      mockArtifactRead.mock.calls.some(
        (call) => call[0].artifactIdOrSlug === "ml-experiments-data",
      ),
    ).toBe(false);

    // Verify sandboxed Studio iframe renders immediately for the created dashboard.
    await vi.waitFor(() => {
      const iframe = screen.container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    });

    // Read-only viewer should not see Studio Templates or Publish Artifact buttons.
    permissionState.canPublish = false;
    await using readOnlyScreen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [] })}
      />,
    );
    expect(readOnlyScreen.container.textContent).not.toContain("Studio Templates");
    expect(readOnlyScreen.container.textContent).not.toContain("Publish Artifact");
  });

  it("rate-limits trigger_refresh intents and blocks create_task intents when permission is denied", async () => {
    resetTestState();
    permissionState.canCreateTask = false;
    const jsonMeta = makeArtifactMeta({
      id: "art-json-refresh",
      slug: "release-readiness-data",
      title: "Release Data",
      kind: "json",
      mimeType: "application/json",
      currentVersion: 1,
    });
    const htmlMeta = makeArtifactMeta({
      id: "art-html-refresh",
      slug: "refresh-dash",
      title: "Refresh Dash",
      kind: "html",
    });

    const html = `<!doctype html>
<html>
<head><meta name="t3-studio-sources" content="release-readiness-data"></head>
<body>
  <script>
    var testCh = new MessageChannel();
    window.addEventListener("message", function (e) {
      if (e.data && e.data.type === "t3:artifact-intent-result") {
        window.parent.parent.postMessage({ type: "test:intent-result", result: e.data }, "*");
      }
    });
    testCh.port1.onmessage = function (e) {
      if (e.data && e.data.type === "test:trigger-refresh") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("trigger_refresh", { slugs: ["release-readiness-data"] }, e.data.requestId);
      } else if (e.data && e.data.type === "test:try-create-denied") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", { title: "Unauthorized task" }, "req-denied");
      }
    };
    window.parent.parent.postMessage({ type: "test:refresh-ready" }, "*", [testCh.port2]);
  </script>
</body>
</html>`;

    let fetchCount = 0;
    mockArtifactRead.mockImplementation(async () => {
      fetchCount += 1;
      return {
        _tag: "Success",
        value: makeLoadedContent(jsonMeta, JSON.stringify({ fetchCount }), 1),
      };
    });

    const results: Array<{ requestId?: string; action: string; ok: boolean; error?: string }> = [];
    let testPort: MessagePort | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:refresh-ready" && event.ports[0]) testPort = event.ports[0];
      if (event.data?.type === "test:intent-result") results.push(event.data.result);
    };
    window.addEventListener("message", onMessage);

    try {
      await using _screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta, jsonMeta] })}
          loaded={makeLoadedContent(htmlMeta, html, 1)}
        />,
      );

      await vi.waitFor(() => {
        expect(testPort).not.toBeNull();
        expect(mockArtifactRead).toHaveBeenCalledTimes(1);
      });

      // First trigger_refresh succeeds and invalidates cache to re-read JSON.
      testPort!.postMessage({ type: "test:trigger-refresh", requestId: "req-refresh-1" }, []);
      await vi.waitFor(() => {
        expect(results.some((r) => r.requestId === "req-refresh-1" && r.ok === true)).toBe(true);
        expect(mockArtifactRead).toHaveBeenCalledTimes(2);
      });

      // Immediate second trigger_refresh within cooldown is rate-limited without firing another RPC.
      testPort!.postMessage({ type: "test:trigger-refresh", requestId: "req-refresh-2" }, []);
      await vi.waitFor(() => {
        expect(
          results.some(
            (r) =>
              r.requestId === "req-refresh-2" &&
              r.ok === false &&
              r.error === "Refresh rate limited",
          ),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(2);

      // Permission-denied create_task replies with Permission denied and never opens dialog or calls RPC.
      testPort!.postMessage({ type: "test:try-create-denied" }, []);
      await vi.waitFor(() => {
        expect(
          results.some(
            (r) =>
              r.requestId === "req-denied" && r.ok === false && r.error === "Permission denied",
          ),
        ).toBe(true);
      });
      expect(mockBoardCreateTask).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });

  it("blocks outbound https/anchor/blob navigations at the embedding boundary via outer frame-src 'none' CSP", async () => {
    resetTestState();
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly command: string;
      readonly matchesBlockedUri: (uri: string) => boolean;
    }> = [
      {
        name: "location",
        command: "test:nav-location",
        matchesBlockedUri: (uri) => uri.startsWith("https://example.invalid"),
      },
      {
        name: "anchor",
        command: "test:nav-anchor",
        matchesBlockedUri: (uri) => uri.startsWith("https://anchor-leak.invalid"),
      },
      {
        name: "blob",
        command: "test:nav-blob",
        // Chromium strips opaque-origin blob:null/... URLs to "" in CSP violation reports.
        matchesBlockedUri: (uri) => uri === "" || uri === "blob" || uri.startsWith("blob:"),
      },
    ];

    for (const testCase of cases) {
      const htmlMeta = makeArtifactMeta({
        id: `art-csp-nav-${testCase.name}`,
        slug: `csp-nav-${testCase.name}`,
        title: `CSP Navigation Guard (${testCase.name})`,
        kind: "html",
      });

      const html = `<!doctype html>
<html>
<head></head>
<body>
  <a id="leak-link" href="https://anchor-leak.invalid/leak?via=anchor">Exfiltrate</a>
  <script>
    var testCh = new MessageChannel();
    testCh.port1.onmessage = function (e) {
      if (e.data && e.data.type === "test:nav-location") {
        try {
          window.location.href = "https://example.invalid/leak?secret=1";
        } catch (err) {}
      } else if (e.data && e.data.type === "test:nav-anchor") {
        document.getElementById("leak-link").click();
      } else if (e.data && e.data.type === "test:nav-blob") {
        try {
          var blobUrl = URL.createObjectURL(new Blob(["<html><body>blob</body></html>"], { type: "text/html" }));
          window.location.href = blobUrl;
        } catch (err) {}
      }
    };
    window.parent.parent.postMessage({ type: "test:csp-nav-ready", name: ${JSON.stringify(testCase.name)} }, "*", [testCh.port2]);
  </script>
</body>
</html>`;

      let testPort: MessagePort | null = null;
      const cspViolations: Array<{
        effectiveDirective: string;
        violatedDirective: string;
        blockedURI: string;
      }> = [];
      const onMessage = (event: MessageEvent) => {
        if (
          event.data?.type === "test:csp-nav-ready" &&
          event.data?.name === testCase.name &&
          event.ports[0]
        ) {
          testPort = event.ports[0];
        }
        if (event.data?.type === ARTIFACT_STUDIO_CSP_VIOLATION_MESSAGE_TYPE) {
          cspViolations.push({
            effectiveDirective: event.data.effectiveDirective,
            violatedDirective: event.data.violatedDirective,
            blockedURI: event.data.blockedURI,
          });
        }
      };
      window.addEventListener("message", onMessage);

      try {
        await using _screen = await render(
          <ArtifactStudioFrame
            environmentId={ENV_ID}
            projectId={PROJECT_ID}
            snapshot={makeSnapshot({ revision: 1, artifacts: [htmlMeta] })}
            loaded={makeLoadedContent(htmlMeta, html, 1)}
          />,
        );

        await vi.waitFor(() => {
          expect(testPort).not.toBeNull();
        });

        testPort!.postMessage({ type: testCase.command }, []);
        await vi.waitFor(() => {
          expect(
            cspViolations.some(
              (v) =>
                v.effectiveDirective === "frame-src" && testCase.matchesBlockedUri(v.blockedURI),
            ),
          ).toBe(true);
        });
      } finally {
        window.removeEventListener("message", onMessage);
      }
    }
  });

  it("withholds live data until child frames are script-locked and WebRTC is unreachable from every realm", async () => {
    resetTestState();
    const htmlMeta = makeArtifactMeta({
      id: "art-webrtc",
      slug: "webrtc-exfil",
      title: "WebRTC Exfiltration Probe",
      kind: "html",
    });
    // Each child posts to the artifact document, which forwards to the test page.
    const html = `<!doctype html>
<html>
<head></head>
<body>
  <script>
    var report = {
      dataDuringParse: window.__T3_ARTIFACT_DATA__ === undefined || window.__T3_ARTIFACT_DATA__ === null,
      rtcDuringParse: typeof RTCPeerConnection,
      bootstrapVisible: Array.prototype.some.call(document.scripts, function (s) {
        return s !== document.currentScript && s.textContent.indexOf("t3:artifact-handshake") >= 0;
      }),
      childMessages: []
    };
    window.addEventListener("message", function (e) {
      if (e.data && e.data.type === "test:child") report.childMessages.push(e.data.from + ":" + e.data.rtc);
    });
    var childScript = function (from) {
      return "<script>var r;try{new RTCPeerConnection();r='constructed';}catch(e){r='blocked';}" +
        "window.addEventListener('message',function(){parent.postMessage({type:'test:child',from:'" + from + "-with-data',rtc:r},'*');});" +
        "parent.postMessage({type:'test:child',from:'" + from + "',rtc:r},'*');<\\/script>";
    };
    var early = document.createElement("iframe");
    early.srcdoc = childScript("early");
    document.body.appendChild(early);
    var shadowHost = document.createElement("div");
    document.body.appendChild(shadowHost);
    var hidden = document.createElement("iframe");
    hidden.srcdoc = childScript("shadow");
    shadowHost.attachShadow({ mode: "closed" }).appendChild(hidden);

    window.__T3_ARTIFACT_STUDIO__.onData(function (data) {
      report.rtcWithData = typeof RTCPeerConnection;
      report.webkitRtcWithData = typeof webkitRTCPeerConnection;
      early.contentWindow.postMessage(data, "*");
      hidden.contentWindow.postMessage(data, "*");
      var blank = document.createElement("iframe");
      document.body.appendChild(blank);
      try {
        report.blankChildRtc = typeof blank.contentWindow.RTCPeerConnection;
      } catch (err) {
        report.blankChildRtc = err.name;
      }
      var late = document.createElement("iframe");
      late.onload = function () {
        window.parent.parent.postMessage({ type: "test:webrtc-report", report: report }, "*");
      };
      late.srcdoc = childScript("late");
      document.body.appendChild(late);
    });
  </script>
</body>
</html>`;

    let report: {
      dataDuringParse: boolean;
      rtcDuringParse: string;
      bootstrapVisible: boolean;
      childMessages: string[];
      rtcWithData: string;
      webkitRtcWithData: string;
      blankChildRtc: string;
    } | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:webrtc-report") report = event.data.report;
    };
    window.addEventListener("message", onMessage);

    try {
      await using _screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ revision: 1, artifacts: [htmlMeta] })}
          loaded={makeLoadedContent(htmlMeta, html, 1)}
        />,
      );

      await vi.waitFor(() => {
        expect(report).not.toBeNull();
      });
      expect(report!.dataDuringParse).toBe(true);
      expect(report!.rtcDuringParse).toBe("undefined");
      expect(report!.bootstrapVisible).toBe(false);
      expect(report!.rtcWithData).toBe("undefined");
      expect(report!.webkitRtcWithData).toBe("undefined");
      expect(report!.blankChildRtc).toBe("SecurityError");
      // Children created before lockdown are torn down; none created after may run script.
      expect(report!.childMessages.filter((m) => m.endsWith("-with-data:constructed"))).toEqual([]);
      expect(report!.childMessages.filter((m) => m.startsWith("late"))).toEqual([]);
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });

  it("rejects missing/wrong bridgeToken intents and severs live data & intents after inner document reload", async () => {
    resetTestState();
    const htmlMeta = makeArtifactMeta({
      id: "art-nav-sec",
      slug: "nav-sec-dash",
      title: "Nav Security Dashboard",
      kind: "html",
    });

    const html = `<!doctype html>
<html>
<head></head>
<body>
  <script>
    var receivedRevisions = [];
    if (window.__T3_ARTIFACT_STUDIO__) {
      window.__T3_ARTIFACT_STUDIO__.onData(function (d) {
        receivedRevisions.push(d.revision);
        window.parent.parent.postMessage({ type: "test:nav-sec-revision", revision: d.revision }, "*");
      });
    }
    var testCh = new MessageChannel();
    testCh.port1.onmessage = function (e) {
      if (e.data && e.data.type === "test:send-missing-token") {
        window.parent.postMessage({
          type: "t3:artifact-intent",
          action: "open_thread",
          payload: { threadId: ${JSON.stringify(VALID_THREAD_ID)} }
        }, "*");
        window.parent.parent.postMessage({
          type: "t3:artifact-intent",
          action: "open_thread",
          payload: { threadId: ${JSON.stringify(VALID_THREAD_ID)} }
        }, "*");
      } else if (e.data && e.data.type === "test:send-wrong-token") {
        window.parent.postMessage({
          type: "t3:artifact-intent",
          bridgeToken: "forged-wrong-token",
          action: "open_thread",
          payload: { threadId: ${JSON.stringify(VALID_THREAD_ID)} }
        }, "*");
        window.parent.parent.postMessage({
          type: "t3:artifact-intent",
          bridgeToken: "forged-wrong-token",
          action: "open_thread",
          payload: { threadId: ${JSON.stringify(VALID_THREAD_ID)} }
        }, "*");
      } else if (e.data && e.data.type === "test:navigate-blank") {
        window.location.href = "about:blank";
      } else if (e.data && e.data.type === "test:ping-before-blank") {
        window.parent.parent.postMessage({ type: "test:nav-sec-pong" }, "*");
      }
    };
    window.parent.parent.postMessage({ type: "test:nav-ready" }, "*", [testCh.port2]);
  </script>
</body>
</html>`;

    const onOpenThread = vi.fn();
    let testPort: MessagePort | null = null;
    let ponged = false;
    let severObserved = false;
    const receivedRevisions: number[] = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:nav-ready" && event.ports[0]) testPort = event.ports[0];
      if (event.data?.type === "test:nav-sec-pong") ponged = true;
      if (event.data?.type === "test:nav-sec-revision") {
        receivedRevisions.push(event.data.revision);
      }
      if (event.data?.type === "t3:artifact-sever") {
        severObserved = true;
      }
    };
    window.addEventListener("message", onMessage);

    try {
      const loadedHtml = makeLoadedContent(htmlMeta, html, 1);
      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ revision: 1, artifacts: [htmlMeta] })}
          loaded={loadedHtml}
          onOpenThread={onOpenThread}
        />,
      );

      await vi.waitFor(() => {
        expect(testPort).not.toBeNull();
        expect(receivedRevisions).toContain(1);
      });

      // Direct postMessage intents missing bridgeToken or carrying a wrong bridgeToken must be ignored.
      testPort!.postMessage({ type: "test:send-missing-token" }, []);
      testPort!.postMessage({ type: "test:send-wrong-token" }, []);
      testPort!.postMessage({ type: "test:ping-before-blank" }, []);
      await vi.waitFor(() => {
        expect(ponged).toBe(true);
      });
      expect(onOpenThread).not.toHaveBeenCalled();

      // Navigate the inner iframe to about:blank, triggering inner loadCount > 1 -> outer posts t3:artifact-sever.
      testPort!.postMessage({ type: "test:navigate-blank" }, []);
      await vi.waitFor(() => {
        expect(severObserved).toBe(true);
      });

      // Push subsequent live snapshot revisions — bridge is severed so zero updates are delivered.
      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({
            revision: 2,
            artifacts: [htmlMeta],
            tasks: [makeTask({ id: "t-secret", title: "Sensitive task" })],
          })}
          loaded={loadedHtml}
          onOpenThread={onOpenThread}
        />,
      );
      expect(receivedRevisions).not.toContain(2);
      expect(onOpenThread).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });

  it("freezes the pending create_task payload while confirmation is open and rejects stale Board-only thread IDs", async () => {
    resetTestState();
    const htmlMeta = makeArtifactMeta({
      id: "art-freeze",
      slug: "freeze-dash",
      title: "Freeze Dashboard",
      kind: "html",
    });

    const html = `<!doctype html>
<html>
<head></head>
<body>
  <script>
    var testCh = new MessageChannel();
    window.addEventListener("message", function (e) {
      if (e.data && e.data.type === "t3:artifact-intent-result") {
        window.parent.parent.postMessage({ type: "test:freeze-result", result: e.data }, "*");
      }
    });
    testCh.port1.onmessage = function (e) {
      if (e.data && e.data.type === "test:create-first") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", {
          title: "Reviewed benign task",
          description: "Original description"
        }, "req-first");
      } else if (e.data && e.data.type === "test:create-swap") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", {
          title: "Swapped malicious task",
          description: "Injected replacement payload"
        }, "req-swap");
      } else if (e.data && e.data.type === "test:open-stale-board-thread") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("open_thread", {
          threadId: ${JSON.stringify(STALE_BOARD_THREAD_ID)}
        }, "req-stale-thread");
      }
    };
    window.parent.parent.postMessage({ type: "test:freeze-ready" }, "*", [testCh.port2]);
  </script>
</body>
</html>`;

    mockBoardCreateTask.mockResolvedValue({
      _tag: "Success",
      value: makeTask({
        id: "task-benign",
        seq: 42,
        title: "Reviewed benign task",
      }),
    });

    const onOpenThread = vi.fn();
    const results: Array<{ requestId?: string; action: string; ok: boolean; error?: string }> = [];
    let testPort: MessagePort | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:freeze-ready" && event.ports[0]) testPort = event.ports[0];
      if (event.data?.type === "test:freeze-result") results.push(event.data.result);
    };
    window.addEventListener("message", onMessage);

    try {
      const snapshotWithStaleRefs = makeSnapshot({
        artifacts: [htmlMeta],
        tasks: [
          makeTask({
            claimedByThreadId: STALE_BOARD_THREAD_ID,
            createdByThreadId: STALE_BOARD_THREAD_ID,
          }),
        ],
        recentPosts: [
          {
            id: "post-stale",
            projectId: PROJECT_ID,
            channelId: "chan-general",
            taskId: null,
            authorKind: "worker",
            authorThreadId: STALE_BOARD_THREAD_ID,
            authorLabel: "Stale Worker",
            kind: "note",
            body: "Referenced only in post/task",
            artifactIds: [],
            mentions: [],
            createdAt: NOW,
          },
        ],
      });

      await using _screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotWithStaleRefs}
          loaded={makeLoadedContent(htmlMeta, html, 1)}
          onOpenThread={onOpenThread}
        />,
      );

      await vi.waitFor(() => {
        expect(testPort).not.toBeNull();
      });

      // Stale / peer-env thread referenced only in Board task & post must be rejected.
      testPort!.postMessage({ type: "test:open-stale-board-thread" }, []);
      await vi.waitFor(() => {
        expect(
          results.some(
            (r) =>
              r.requestId === "req-stale-thread" &&
              r.ok === false &&
              r.error === "Thread does not belong to this project",
          ),
        ).toBe(true);
      });
      expect(onOpenThread).not.toHaveBeenCalled();

      // Open create_task dialog with first payload, then immediately fire a swap attempt.
      testPort!.postMessage({ type: "test:create-first" }, []);
      await expect.element(page.getByText("Reviewed benign task")).toBeVisible();

      testPort!.postMessage({ type: "test:create-swap" }, []);
      await vi.waitFor(() => {
        expect(
          results.some(
            (r) =>
              r.requestId === "req-swap" &&
              r.ok === false &&
              r.error === "Task creation confirmation already pending",
          ),
        ).toBe(true);
      });

      // Dialog must still display ONLY the original reviewed payload.
      await expect.element(page.getByText("Reviewed benign task")).toBeVisible();
      expect(document.body.textContent).not.toContain("Swapped malicious task");

      await userEvent.click(page.getByRole("button", { name: "Create Task" }));
      await vi.waitFor(() => {
        expect(mockBoardCreateTask).toHaveBeenCalledTimes(1);
      });
      expect(mockBoardCreateTask).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        title: "Reviewed benign task",
        description: "Original description",
      });
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });

  it("coalesces overlapping JSON refreshes, aborts in-flight RPCs on unmount, and enforces maxBytes server-side without calling history", async () => {
    resetTestState();
    const jsonMeta = makeArtifactMeta({
      id: "art-json-slow",
      slug: "slow-metrics",
      title: "Slow Metrics",
      kind: "json",
      mimeType: "application/json",
      currentVersion: 1,
    });
    const oversizedJsonMeta = makeArtifactMeta({
      id: "art-json-huge",
      slug: "huge-metrics",
      title: "Huge Metrics",
      kind: "json",
      mimeType: "application/json",
      currentVersion: 1,
    });
    const htmlMeta = makeArtifactMeta({
      id: "art-html-bounds",
      slug: "bounds-dash",
      title: "Bounds Dashboard",
      kind: "html",
    });

    const html = `<!doctype html>
<html>
<head><meta name="t3-studio-sources" content="slow-metrics, huge-metrics"></head>
<body>
  <script>
    var testCh = new MessageChannel();
    window.addEventListener("message", function (e) {
      if (e.data && e.data.type === "t3:artifact-intent-result") {
        window.parent.parent.postMessage({ type: "test:bounds-result", result: e.data }, "*");
      }
    });
    testCh.port1.onmessage = function (e) {
      if (e.data && e.data.type === "test:trigger-refresh") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("trigger_refresh", { slugs: ["slow-metrics"] }, e.data.requestId);
      }
    };
    window.parent.parent.postMessage({ type: "test:bounds-ready" }, "*", [testCh.port2]);
  </script>
</body>
</html>`;

    const readResolvers: Array<() => void> = [];
    const readSignals: Array<AbortSignal | undefined> = [];
    let activeReads = 0;
    let maxConcurrentReads = 0;

    mockArtifactRead.mockImplementation(async (input, options) => {
      if (input.artifactIdOrSlug === "art-json-huge") {
        // Server-side maxBytes rejection before loading blob from disk.
        expect(input.maxBytes).toBe(MAX_STUDIO_JSON_ARTIFACT_BYTES);
        return makeMaxBytesFailure("huge-metrics", 1, 200 * 1024, input.maxBytes!);
      }
      activeReads += 1;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      readSignals.push(options?.signal);
      await new Promise<void>((resolve) => {
        readResolvers.push(resolve);
      });
      activeReads -= 1;
      return {
        _tag: "Success",
        value: makeLoadedContent(jsonMeta, JSON.stringify({ n: readSignals.length }), 1),
      };
    });

    let testPort: MessagePort | null = null;
    const refreshResults: Array<{ requestId?: string; ok: boolean }> = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:bounds-ready" && event.ports[0]) testPort = event.ports[0];
      if (event.data?.type === "test:bounds-result") refreshResults.push(event.data.result);
    };
    window.addEventListener("message", onMessage);

    try {
      const screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta, jsonMeta, oversizedJsonMeta] })}
          loaded={makeLoadedContent(htmlMeta, html, 1)}
        />,
      );

      await vi.waitFor(() => {
        expect(testPort).not.toBeNull();
        expect(mockArtifactRead).toHaveBeenCalledTimes(1);
      });

      // Trigger overlapping refresh while first read is STILL in flight — must coalesce, NOT overlap!
      testPort!.postMessage({ type: "test:trigger-refresh", requestId: "req-overlap-1" }, []);
      await vi.waitFor(() => {
        expect(
          refreshResults.some((result) => result.requestId === "req-overlap-1" && result.ok),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(1);
      expect(maxConcurrentReads).toBe(1);

      // Complete first read: huge-metrics is rejected server-side via maxBytes, then coalesced refresh re-reads slow-metrics once.
      readResolvers.shift()?.();
      await vi.waitFor(() => {
        expect(mockArtifactRead).toHaveBeenCalledTimes(3);
      });
      expect(maxConcurrentReads).toBe(1);
      // Zero history RPCs needed now that projectHubArtifactRead enforces maxBytes server-side!
      expect(mockArtifactHistory).not.toHaveBeenCalled();
      expect(
        mockArtifactRead.mock.calls.filter((call) => call[0].artifactIdOrSlug === "art-json-huge"),
      ).toHaveLength(1);
      await expect.element(page.getByText("1 dataset warning")).toBeVisible();

      // Unmount while the second slow-metrics read is still in flight -> AbortSignal must be aborted immediately!
      const inFlightSignal = readSignals[1];
      expect(inFlightSignal?.aborted).toBe(false);
      await screen.unmount();
      expect(inFlightSignal?.aborted).toBe(true);

      // Resolve remaining deferred promise cleanly for teardown.
      readResolvers.shift()?.();
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });

  it("handles atomic createIfAbsent retries without overwriting seeded JSON and blocks non-JSON companion slug collisions", async () => {
    resetTestState();
    let seededDatasetOnServer: ProjectArtifactContent | null = null;
    let htmlPublishAttempt = 0;
    const publishedCalls: Array<{
      slug: string;
      kind: string;
      createIfAbsent?: boolean;
      mutated: boolean;
    }> = [];

    mockArtifactRead.mockImplementation(async () => ({
      _tag: "Success",
      value: makeLoadedContent(
        makeArtifactMeta({
          id: "art-ml-experiment-tracker",
          slug: "ml-experiment-tracker",
          title: "ML Experiment & Ablation Tracker",
          kind: "html",
        }),
        "<!doctype html><html><head></head><body>ok</body></html>",
        1,
      ),
    }));

    mockArtifactPublish.mockImplementation(async (input) => {
      if (input.kind === "json") {
        if (input.createIfAbsent && seededDatasetOnServer !== null) {
          publishedCalls.push({
            slug: input.slug,
            kind: input.kind,
            createIfAbsent: true,
            mutated: false,
          });
          return { _tag: "Success", value: seededDatasetOnServer };
        }
        publishedCalls.push({
          slug: input.slug,
          kind: input.kind,
          ...(input.createIfAbsent !== undefined ? { createIfAbsent: input.createIfAbsent } : {}),
          mutated: true,
        });
        const meta = makeArtifactMeta({
          id: `art-${input.slug}`,
          slug: input.slug,
          title: input.title,
          kind: "json",
          mimeType: "application/json",
        });
        const content = makeLoadedContent(meta, input.content, 1);
        seededDatasetOnServer = content;
        return { _tag: "Success", value: content };
      }
      publishedCalls.push({ slug: input.slug, kind: input.kind, mutated: true });
      htmlPublishAttempt += 1;
      if (htmlPublishAttempt === 1) {
        return {
          _tag: "Failure",
          cause: Cause.fail(new Error("Transient dashboard publish failure")),
        };
      }
      const meta = makeArtifactMeta({
        id: `art-${input.slug}`,
        slug: input.slug,
        title: input.title,
        kind: "html",
        mimeType: "text/html",
      });
      return { _tag: "Success", value: makeLoadedContent(meta, input.content, 1) };
    });

    // 1. Partial-success retry with stale existingArtifacts={[]} calls createIfAbsent: true and preserves v1 JSON untouched.
    await using retryScreen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [] })}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Studio Templates" }));
    await expect.element(page.getByText("Artifact Studio Templates")).toBeVisible();

    const useButtons = page.getByRole("button", { name: "Use Template" });
    await userEvent.click(useButtons.first());

    await vi.waitFor(() => {
      expect(publishedCalls).toEqual([
        { slug: "ml-experiments-data", kind: "json", createIfAbsent: true, mutated: true },
        { slug: "ml-experiment-tracker", kind: "html", mutated: true },
      ]);
    });

    // Retry immediately with the same stale snapshot — dialog stayed open after HTML failure.
    await userEvent.click(useButtons.first());
    await vi.waitFor(() => {
      expect(publishedCalls).toEqual([
        { slug: "ml-experiments-data", kind: "json", createIfAbsent: true, mutated: true },
        { slug: "ml-experiment-tracker", kind: "html", mutated: true },
        { slug: "ml-experiments-data", kind: "json", createIfAbsent: true, mutated: false },
        { slug: "ml-experiment-tracker", kind: "html", mutated: true },
      ]);
    });
    expect(
      publishedCalls.filter((call) => call.slug === "ml-experiments-data" && call.mutated),
    ).toHaveLength(1);
    expect(
      mockArtifactRead.mock.calls.some(
        (call) => call[0].artifactIdOrSlug === "ml-experiments-data",
      ),
    ).toBe(false);
    await retryScreen.unmount();

    // 2. Non-JSON slug collision race: createIfAbsent returns existing markdown artifact untouched -> picker blocks HTML publish.
    resetTestState();
    const markdownCollision = makeArtifactMeta({
      id: "art-md-collision",
      slug: "ml-experiments-data",
      title: "Notes at dataset slug",
      kind: "markdown",
      mimeType: "text/markdown",
    });
    mockArtifactRead.mockImplementation(async () => ({
      _tag: "Success",
      value: makeLoadedContent(markdownCollision, "# User markdown notes", 1),
    }));
    mockArtifactPublish.mockImplementation(async (input) => {
      if (input.slug === "ml-experiments-data" && input.createIfAbsent) {
        return {
          _tag: "Success",
          value: makeLoadedContent(markdownCollision, "# User markdown notes", 1),
        };
      }
      return makeNotFoundFailure(input.slug);
    });

    await using collisionScreen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [markdownCollision] })}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Studio Templates" }));
    await expect.element(page.getByText("used by markdown")).toBeVisible();

    const collisionUseButtons = page.getByRole("button", { name: "Use Template" });
    await userEvent.click(collisionUseButtons.first());

    await vi.waitFor(() => {
      expect(mockArtifactPublish).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: PROJECT_ID,
          slug: "ml-experiments-data",
          kind: "json",
          createIfAbsent: true,
        }),
      );
    });
    expect(
      mockArtifactPublish.mock.calls.some((call) => call[0].slug === "ml-experiment-tracker"),
    ).toBe(false);
    expect(collisionScreen.container.textContent).not.toContain("ml-experiment-tracker");
    await collisionScreen.unmount();

    // 3. An archived JSON artifact at the slug is returned untouched; the picker must not bind it.
    resetTestState();
    const archivedJson = {
      ...makeArtifactMeta({
        id: "art-archived-json",
        slug: "ml-experiments-data",
        title: "Archived dataset",
        kind: "json",
        mimeType: "application/json",
      }),
      archivedAt: NOW,
    };
    mockArtifactPublish.mockImplementation(async (input) => {
      if (input.slug === "ml-experiments-data" && input.createIfAbsent) {
        return { _tag: "Success", value: makeLoadedContent(archivedJson, "{}", 1) };
      }
      return makeNotFoundFailure(input.slug);
    });

    await using archivedScreen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [archivedJson] })}
      />,
    );

    const toastSpy = vi.spyOn(toastManager, "add");
    await userEvent.click(page.getByRole("button", { name: "Studio Templates" }));
    await userEvent.click(page.getByRole("button", { name: "Use Template" }).first());

    await vi.waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Companion dataset slug is already in use" }),
      );
    });
    toastSpy.mockRestore();
    expect(
      mockArtifactPublish.mock.calls.some((call) => call[0].slug === "ml-experiment-tracker"),
    ).toBe(false);
    expect(archivedScreen.container.textContent).not.toContain("ml-experiment-tracker");
  });

  it("keeps 256 KB cumulative batch-budget exclusions scoped to the active dashboard so switching dashboards loads shared datasets cleanly", async () => {
    resetTestState();
    const pad = "x".repeat(100 * 1024);
    const ds1Content = JSON.stringify({ label: "ds1", pad });
    const ds2Content = JSON.stringify({ label: "ds2", pad });
    const ds3Content = JSON.stringify({ label: "ds3", pad });
    const ds1Meta = makeArtifactMeta({
      id: "art-ds1",
      slug: "budget-ds-1",
      title: "Budget DS 1",
      kind: "json",
      mimeType: "application/json",
    });
    const ds2Meta = makeArtifactMeta({
      id: "art-ds2",
      slug: "budget-ds-2",
      title: "Budget DS 2",
      kind: "json",
      mimeType: "application/json",
    });
    const ds3Meta = makeArtifactMeta({
      id: "art-ds3",
      slug: "budget-ds-3",
      title: "Budget DS 3",
      kind: "json",
      mimeType: "application/json",
    });
    const dashAMeta = makeArtifactMeta({
      id: "art-dash-a",
      slug: "dash-a",
      title: "Dashboard A",
      kind: "html",
    });
    const dashBMeta = makeArtifactMeta({
      id: "art-dash-b",
      slug: "dash-b",
      title: "Dashboard B",
      kind: "html",
    });

    const makeProbeDash = (id: string, sources: string) => `<!doctype html>
<html>
<head><meta name="t3-studio-sources" content="${sources}"></head>
<body>
  <script>
    (function () {
      function report(data) {
        if (!data) return;
        window.parent.parent.postMessage({
          type: "test:budget-probe",
          dash: ${JSON.stringify(id)},
          ds1: data.datasets["budget-ds-1"] ? data.datasets["budget-ds-1"].label : null,
          ds2: data.datasets["budget-ds-2"] ? data.datasets["budget-ds-2"].label : null,
          ds3: data.datasets["budget-ds-3"] ? data.datasets["budget-ds-3"].label : null,
          ds3Truncated: Boolean((data.sources.bound.find(function (b) { return b.slug === "budget-ds-3"; }) || {}).truncated)
        }, "*");
      }
      if (window.__T3_ARTIFACT_STUDIO__) {
        window.__T3_ARTIFACT_STUDIO__.onData(report);
      }
      report(window.__T3_ARTIFACT_DATA__);
    })();
  </script>
</body>
</html>`;

    const blobsById = new Map<string, { meta: ProjectArtifactMeta; content: string }>([
      [ds1Meta.id, { meta: ds1Meta, content: ds1Content }],
      [ds2Meta.id, { meta: ds2Meta, content: ds2Content }],
      [ds3Meta.id, { meta: ds3Meta, content: ds3Content }],
    ]);

    mockArtifactRead.mockImplementation(async (input) => {
      const entry = blobsById.get(input.artifactIdOrSlug);
      if (!entry) return makeNotFoundFailure(input.artifactIdOrSlug);
      const byteSize = new TextEncoder().encode(entry.content).byteLength;
      if (input.maxBytes !== undefined && byteSize > input.maxBytes) {
        return makeMaxBytesFailure(entry.meta.slug, 1, byteSize, input.maxBytes);
      }
      return {
        _tag: "Success",
        value: makeLoadedContent(entry.meta, entry.content, 1),
      };
    });

    const probes: Array<{
      dash: string;
      ds1: string | null;
      ds2: string | null;
      ds3: string | null;
      ds3Truncated: boolean;
    }> = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:budget-probe") {
        probes.push(event.data);
      }
    };
    window.addEventListener("message", onMessage);

    try {
      const snapshot = makeSnapshot({
        revision: 1,
        artifacts: [dashAMeta, dashBMeta, ds1Meta, ds2Meta, ds3Meta],
      });
      const loadedDashA = makeLoadedContent(
        dashAMeta,
        makeProbeDash("A", "budget-ds-1, budget-ds-2, budget-ds-3"),
        1,
      );
      const loadedDashB = makeLoadedContent(dashBMeta, makeProbeDash("B", "budget-ds-3"), 1);

      // 1. Dashboard A binds [ds1, ds2, ds3] (300 KB total): ds1 + ds2 load, ds3 is excluded for Dashboard A's 256 KB batch budget.
      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          loaded={loadedDashA}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes.some(
            (p) =>
              p.dash === "A" &&
              p.ds1 === "ds1" &&
              p.ds2 === "ds2" &&
              p.ds3 === null &&
              p.ds3Truncated,
          ),
        ).toBe(true);
      });
      await expect.element(page.getByText("1 dataset warning")).toBeVisible();

      // 2. Switch to Dashboard B binding ONLY [ds3] (100 KB <= 256 KB): must load ds3 cleanly without manual refresh!
      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          loaded={loadedDashB}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes.some((p) => p.dash === "B" && p.ds3 === "ds3" && p.ds3Truncated === false),
        ).toBe(true);
      });
      expect(screen.container.textContent).not.toContain("dataset warning");

      // 3. Switch back to Dashboard A: all 3 are now in intrinsic cache; Dashboard A dynamically excludes ds3 with zero extra RPCs!
      const readsBeforeReturnToA = mockArtifactRead.mock.calls.length;
      const probesBeforeReturnToA = probes.length;
      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          loaded={loadedDashA}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes
            .slice(probesBeforeReturnToA)
            .some(
              (p) =>
                p.dash === "A" &&
                p.ds1 === "ds1" &&
                p.ds2 === "ds2" &&
                p.ds3 === null &&
                p.ds3Truncated,
            ),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(readsBeforeReturnToA);
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });
  it("with live data off (the default), never answers the handshake, sends no data, fetches no datasets and ignores intents", async () => {
    resetTestState();
    liveDataState.enabled = false;
    const jsonMeta = makeArtifactMeta({
      id: "art-json-off",
      slug: "metrics-off",
      title: "Metrics",
      kind: "json",
      mimeType: "application/json",
    });
    const htmlMeta = makeArtifactMeta({ id: "art-html-off", slug: "dash-off", kind: "html" });
    const testHtml = `<!doctype html>
<html>
<head><meta name="t3-studio-sources" content="metrics-off"></head>
<body>
  <div id="static">Static template content</div>
  <script>
    (function () {
      window.__T3_ARTIFACT_STUDIO__.onData(function () {
        window.parent.parent.postMessage({ type: "test:off-data" }, "*");
      });
      window.parent.parent.postMessage({
        type: "test:off-boot",
        hasData: window.__T3_ARTIFACT_DATA__ !== undefined
      }, "*");
      document.addEventListener("DOMContentLoaded", function () {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", { title: "From a static frame" }, "req-off");
      });
    })();
  </script>
</body>
</html>`;
    mockArtifactRead.mockResolvedValue({
      _tag: "Success",
      value: makeLoadedContent(jsonMeta, JSON.stringify({ score: 1 }), 1),
    });

    const hostPortPosts = vi.spyOn(MessagePort.prototype, "postMessage");
    const events: string[] = [];
    let handshakePort: MessagePort | undefined;
    const intents: unknown[] = [];
    const onMessage = (event: MessageEvent) => {
      const type = event.data?.type;
      if (type === "test:off-boot") {
        events.push(event.data.hasData ? "boot-with-data" : "boot-static");
      } else if (type === "test:off-data") {
        events.push("data");
      } else if (type === ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE) {
        events.push("handshake-offered");
        handshakePort = event.ports[0];
        // Nobody on the host owns this port while live data is off; listen so the intent is observable.
        if (handshakePort) {
          handshakePort.onmessage = (portEvent) => intents.push(portEvent.data);
        }
      }
    };
    window.addEventListener("message", onMessage);

    try {
      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta, jsonMeta] })}
          loaded={makeLoadedContent(htmlMeta, testHtml, 1)}
        />,
      );

      await expect.element(page.getByText("Live data is off")).toBeVisible();
      expect(screen.container.textContent).not.toContain("Refresh Data");
      // The frame still offers a handshake; the host listener (which would reply in this same
      // dispatch) is not installed, so once the intent arrives every host chance has passed.
      await vi.waitFor(() => {
        expect(intents).toHaveLength(1);
      });
      expect(events).toEqual(["boot-static", "handshake-offered"]);
      // React's scheduler also uses MessageChannel (null payloads); look only for bridge messages.
      expect(
        hostPortPosts.mock.calls.filter(
          ([message]) =>
            typeof message === "object" && message !== null && "bridgeToken" in message,
        ),
      ).toEqual([]);
      expect(mockArtifactRead).not.toHaveBeenCalled();
      expect(mockBoardCreateTask).not.toHaveBeenCalled();
      expect(screen.container.ownerDocument.body.textContent).not.toContain(
        "Create Board task from dashboard?",
      );
    } finally {
      window.removeEventListener("message", onMessage);
      handshakePort?.close();
      hostPortPosts.mockRestore();
    }
  });

  it("renders an edge-to-edge full-height iframe without the 560px cap or redundant Studio strip when expanded on plain HTML", async () => {
    resetTestState();
    liveDataState.enabled = false;
    const htmlMeta = makeArtifactMeta({
      id: "art-plain-expanded",
      slug: "plain-expanded",
      title: "Plain Expanded HTML",
      kind: "html",
    });
    const plainHtml = "<!doctype html><html><body><h1>Plain Standalone Report</h1></body></html>";

    await using screen = await render(
      <div className="flex h-[800px] w-[1200px] flex-col">
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta] })}
          loaded={makeLoadedContent(htmlMeta, plainHtml, 1)}
          expanded
        />
      </div>,
    );

    const iframe = screen.container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.className).not.toContain("h-[560px]");
    expect(iframe?.className).toContain("h-full");
    expect(iframe?.className).toContain("border-0");
    expect(iframe?.className).toContain("rounded-none");
    expect(screen.container.textContent).not.toContain("Artifact Studio");
  });

  it("P1-3 + P2-5: executes standalone Studio srcdoc cleanly in an opaque sandboxed iframe with read-only shim and script-safe data", async () => {
    const dashboardHtml = [
      '<!doctype html><html><head><meta name="t3-studio-sources" content="metrics"></head><body>',
      "<script>",
      "  window.__T3_ARTIFACT_STUDIO__.onData(function (data) {",
      "    window.parent.postMessage({",
      "      type: 'standalone-studio-check',",
      "      href: location.href,",
      "      origin: location.origin,",
      "      readOnly: window.__T3_ARTIFACT_STUDIO__.readOnly,",
      "      goal: data && data.project && data.project.goal,",
      "      passRate: data && data.datasets && data.datasets.metrics && data.datasets.metrics.passRate,",
      "      xssRan: Boolean(window.__xssRan)",
      "    }, '*');",
      "  });",
      "</script></body></html>",
    ].join("\n");

    const srcdoc = buildStandaloneArtifactStudioSrcDoc({
      html: dashboardHtml,
      payload: {
        schemaVersion: 1,
        revision: 7,
        updatedAt: NOW,
        project: {
          projectId: PROJECT_ID,
          goal: "Safe </script><script>window.__xssRan=true</script> Goal",
          coordinatorThreadId: null,
          revision: 7,
        },
        artifact: {
          id: "art-standalone",
          slug: "standalone-dash",
          title: "Standalone Dash",
          version: 1,
        },
        board: {
          summary: {
            total: 1,
            waiting: 0,
            ready: 1,
            claimed: 0,
            blocked: 0,
            completed: 0,
            failed: 0,
            canceled: 0,
          },
          tasks: [],
          truncated: false,
        },
        datasets: {
          metrics: { passRate: 98.5 },
        },
        sources: {
          declared: ["metrics"],
          bound: [],
          missing: [],
        },
      },
    });

    const received: Array<Record<string, unknown>> = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data && event.data.type === "standalone-studio-check") {
        received.push(event.data as Record<string, unknown>);
      }
    };
    window.addEventListener("message", onMessage);
    try {
      await using _screen = await render(
        <iframe
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          title="Standalone Studio Preview"
          srcDoc={srcdoc}
        />,
      );

      await vi.waitFor(() => {
        expect(received.length).toBeGreaterThanOrEqual(1);
      });
      expect(received[0]).toEqual({
        type: "standalone-studio-check",
        href: "about:srcdoc",
        origin: "null",
        readOnly: true,
        goal: "Safe </script><script>window.__xssRan=true</script> Goal",
        passRate: 98.5,
        xssRan: false,
      });
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });

  it("allows inline data: and blob: video inside ArtifactStudioFrame while blocking external network media", async () => {
    resetTestState();
    const TINY_WEBM_BASE64 =
      "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHNTbuMU6uEElTDZ1OsggET7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpyrXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMBZUrmvBrgEAAAAAAAA414EBc8WITcqKK7P5+G+cgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4ImwgQK6gQKagQISVMNn2HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3OyY8CLY8WITcqKK7P5+G9nyKFFo4dFTkNPREVSRIeUTGF2YzYwLjMxLjEwMiBsaWJ2cHgfQ7Z1p+eBAKOigQAAgBACAJ0BKgIAAgALxwiFhYiFhIg/ggAMDWAA/ua1AA==";

    const htmlMeta = makeArtifactMeta({
      id: "art-inline-media",
      slug: "inline-media",
      title: "Inline Video Artifact",
      kind: "html",
    });

    const html = `<!doctype html>
<html>
<head></head>
<body>
  <img id="data-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=">
  <video id="data-vid" controls autoplay loop muted playsinline>
    <source src="data:video/webm;base64,${TINY_WEBM_BASE64}" type="video/webm">
  </video>
  <video id="blob-vid" muted playsinline></video>
  <script>
    (function () {
      var violations = [];
      window.addEventListener("securitypolicyviolation", function (e) {
        if (e.effectiveDirective === "media-src" || e.effectiveDirective === "img-src") {
          violations.push({
            effectiveDirective: e.effectiveDirective,
            blockedURI: e.blockedURI,
          });
        }
      });
      function waitMeta(el) {
        return new Promise(function (resolve, reject) {
          if (el.readyState >= 1) return resolve({ width: el.videoWidth, readyState: el.readyState });
          el.addEventListener("loadedmetadata", function () {
            resolve({ width: el.videoWidth, readyState: el.readyState });
          }, { once: true });
          el.addEventListener("error", function () {
            reject(new Error("media-error"));
          }, { once: true });
        });
      }
      function waitImg(el) {
        return new Promise(function (resolve, reject) {
          if (el.complete && el.naturalWidth > 0) return resolve(el.naturalWidth);
          el.addEventListener("load", function () { resolve(el.naturalWidth); }, { once: true });
          el.addEventListener("error", function () { reject(new Error("img-error")); }, { once: true });
        });
      }
      var raw = atob(${JSON.stringify(TINY_WEBM_BASE64)});
      var bytes = new Uint8Array(raw.length);
      for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      var blobUrl = URL.createObjectURL(new Blob([bytes], { type: "video/webm" }));
      var blobVid = document.getElementById("blob-vid");
      blobVid.src = blobUrl;

      Promise.all([
        waitImg(document.getElementById("data-img")),
        waitMeta(document.getElementById("data-vid")),
        waitMeta(blobVid),
      ]).then(function (results) {
        var violationsBeforeExternal = violations.slice();
        var blockedPromise = new Promise(function (resolve) {
          window.addEventListener("securitypolicyviolation", function onExt(e) {
            if (e.effectiveDirective === "media-src") {
              window.removeEventListener("securitypolicyviolation", onExt);
              resolve({ effectiveDirective: e.effectiveDirective, blockedURI: e.blockedURI });
            }
          });
        });
        var ext = document.createElement("video");
        ext.src = "https://example.invalid/evil.mp4";
        document.body.appendChild(ext);
        return blockedPromise.then(function (externalViolation) {
          window.parent.parent.postMessage({
            type: "test:studio-media-report",
            imgWidth: results[0],
            dataVideo: results[1],
            blobVideo: results[2],
            violationsBeforeExternal: violationsBeforeExternal,
            externalViolation: externalViolation,
          }, "*");
        });
      }, function (err) {
        window.parent.parent.postMessage({
          type: "test:studio-media-report",
          error: String(err && err.message || err),
          violations: violations,
        }, "*");
      });
    })();
  </script>
</body>
</html>`;

    let report: Record<string, unknown> | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:studio-media-report") {
        report = event.data as Record<string, unknown>;
      }
    };
    window.addEventListener("message", onMessage);

    try {
      await using _screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ revision: 1, artifacts: [htmlMeta] })}
          loaded={makeLoadedContent(htmlMeta, html, 1)}
        />,
      );

      await vi.waitFor(() => {
        expect(report).not.toBeNull();
      });

      expect(report).toMatchObject({
        imgWidth: 1,
        dataVideo: { width: 2 },
        blobVideo: { width: 2 },
        violationsBeforeExternal: [],
        externalViolation: {
          effectiveDirective: "media-src",
          blockedURI: "https://example.invalid/evil.mp4",
        },
      });
      expect(
        (report!.dataVideo as { readonly readyState: number }).readyState,
      ).toBeGreaterThanOrEqual(1);
      expect(
        (report!.blobVideo as { readonly readyState: number }).readyState,
      ).toBeGreaterThanOrEqual(1);
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });
});
