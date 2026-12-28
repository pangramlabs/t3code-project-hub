import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  type ProjectArtifactCommentThread,
  type ProjectArtifactContent,
  type ProjectArtifactMeta,
  type ProjectHubSlackStatus,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-batch4");
const PROJECT_ID = ProjectId.make("proj-batch4");
const WORKER_THREAD_ID = ThreadId.make("thread-worker-batch4");
const NOW = "2026-12-09T11:50:00.000Z";

const mockState = vi.hoisted(() => ({
  canPin: true,
  canArchive: true,
  canOpenInBrowser: true,
  shares: [] as Array<ArtifactShareSummary>,
  commentsByArtifactId: {} as Record<string, Array<ProjectArtifactCommentThread>>,
  pinArtifact: vi.fn(),
  archiveArtifact: vi.fn(),
  slackStatus: null as ProjectHubSlackStatus | null,
  slackUpdateUsers: vi.fn(),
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
    <a {...rest} href={to && params ? `${to}:${JSON.stringify(params)}` : "#"} data-to={to}>
      {children}
    </a>
  )) as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_SERVER_SETTINGS) as never,
}));

vi.mock(import("../settings/SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: { environmentId: ENV_ID, label: "Local" },
    connectedEnvironments: [{ environmentId: ENV_ID }],
    environments: [{ environmentId: ENV_ID }],
    search: {},
    scope: { kind: "environment", label: "Local" },
    singleEnvironment: true,
    groups: [],
    selectScope: () => undefined,
  })) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useThreadShell: () => null,
  readThreadShell: () => null,
  useThreadRefs: () => [],
  useProject: () => null,
  useThreadShellsForProjectRefs: () => [],
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  usePrimaryEnvironmentId: (() => ENV_ID) as never,
  useEnvironmentIdentities: () => [{ environmentId: ENV_ID, label: "Local" }],
  useConnectedEnvironmentIds: () => [ENV_ID] as never,
  useEnvironmentHttpBaseUrl: () => "https://devbox.tailnet.ts.net:3773",
  useEnvironmentProviders: () => new Map(),
}));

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

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  const permMarker = (key: "pin" | "archive" | "browser" | "allow") =>
    ({ __batch4PermKey: key }) as never;

  const proxy = new Proxy(actual.serverEnvironment, {
    get(target, prop, receiver) {
      if (prop === "configValueAtom") return () => noConfig;
      const value = Reflect.get(target, prop, receiver);
      if (value && typeof value === "object" && "permissionAtom" in value) {
        if (prop === "projectHubArtifactPin") {
          return { ...value, permissionAtom: () => permMarker("pin") };
        }
        if (prop === "projectHubArtifactArchive") {
          return { ...value, permissionAtom: () => permMarker("archive") };
        }
        if (prop === "projectHubArtifactBrowserPreviewUrl") {
          return { ...value, permissionAtom: () => permMarker("browser") };
        }
        return { ...value, permissionAtom: () => permMarker("allow") };
      }
      return value;
    },
  });

  return {
    ...actual,
    serverEnvironment: proxy,
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      if (atom !== null && typeof atom === "object" && "__batch4PermKey" in atom) {
        const key = (atom as { readonly __batch4PermKey: string }).__batch4PermKey;
        if (key === "pin") return mockState.canPin;
        if (key === "archive") return mockState.canArchive;
        if (key === "browser") return mockState.canOpenInBrowser;
        return true;
      }
      return actual.useAtomValue(atom as never);
    }) as typeof actual.useAtomValue,
  };
});

function makeStudioArtifact(): ProjectArtifactMeta {
  return {
    id: "art-studio-1",
    projectId: PROJECT_ID,
    slug: "ui-smells-audit-mockups",
    title: "UI Smells Audit Studio",
    kind: "html",
    mimeType: "text/html",
    summary: "Interactive audit of web and mobile surfaces",
    tags: ["ui-audit", "design", "batch-4"],
    pinned: true,
    currentVersion: 3,
    sourceThreadId: WORKER_THREAD_ID,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

function makeMarkdownArtifact(): ProjectArtifactMeta {
  return {
    id: "art-doc-2",
    projectId: PROJECT_ID,
    slug: "upstream-sync-design",
    title: "Upstream Sync Design",
    kind: "markdown",
    mimeType: "text/markdown",
    summary: "Zero-force-push merge design",
    tags: ["architecture", "sync"],
    pinned: false,
    currentVersion: 2,
    sourceThreadId: WORKER_THREAD_ID,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

function makeContent(meta: ProjectArtifactMeta): ProjectArtifactContent {
  const content =
    meta.kind === "html"
      ? "<!doctype html><html><body><h1>Studio Mockup</h1></body></html>"
      : "# Upstream Sync Design\n\nMerge upstream cleanly without force-pushing.";
  return {
    artifact: meta,
    version: {
      id: `ver-${meta.id}-${meta.currentVersion}`,
      artifactId: meta.id,
      version: meta.currentVersion,
      sha256: `sha-${meta.id}-${meta.currentVersion}`,
      byteSize: content.length,
      changeNote: "Updated layout",
      createdByThreadId: WORKER_THREAD_ID,
      createdByRunId: null,
      createdAt: NOW,
    },
    content,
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
        return { _tag: "Success", value: { shares: [...mockState.shares], relayConnected: true } };
      }
      if (label.endsWith("artifact-list")) {
        return { _tag: "Success", value: { artifacts: [] } };
      }
      if (label.endsWith("artifact-read")) {
        const meta =
          input.artifactIdOrSlug === "art-doc-2" ? makeMarkdownArtifact() : makeStudioArtifact();
        return { _tag: "Success", value: makeContent(meta) };
      }
      if (label.endsWith("artifact-history")) {
        const meta =
          input.artifactId === "art-doc-2" ? makeMarkdownArtifact() : makeStudioArtifact();
        return { _tag: "Success", value: { versions: [makeContent(meta).version] } };
      }
      if (label.endsWith("artifact-list-comments")) {
        const artifactId = String(input.artifactId ?? "");
        return {
          _tag: "Success",
          value: { comments: mockState.commentsByArtifactId[artifactId] ?? [] },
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

vi.mock(import("../../state/use-atom-command"), () => {
  const commandFns = new Map<
    string,
    (payload: { readonly input: Record<string, unknown> }) => Promise<unknown>
  >();
  return {
    useAtomCommand: ((command: { readonly label?: string }) => {
      const label = command?.label ?? "";
      let fn = commandFns.get(label);
      if (!fn) {
        fn = async (payload: { readonly input: Record<string, unknown> }) => {
          const input = payload.input;
          if (label.endsWith("artifact-pin")) {
            mockState.pinArtifact(input);
            const base =
              input.artifactId === "art-doc-2" ? makeMarkdownArtifact() : makeStudioArtifact();
            return {
              _tag: "Success",
              value: {
                ...base,
                pinned: Boolean(input.pinned),
                updatedAt: "2026-12-09T11:55:00.000Z",
              },
            };
          }
          if (label.endsWith("artifact-archive")) {
            mockState.archiveArtifact(input);
            const base =
              input.artifactId === "art-doc-2" ? makeMarkdownArtifact() : makeStudioArtifact();
            return {
              _tag: "Success",
              value: {
                ...base,
                archivedAt: input.archived ? "2026-12-09T11:55:00.000Z" : null,
                updatedAt: "2026-12-09T11:55:00.000Z",
              },
            };
          }
          if (label.endsWith("slack-get-status")) {
            return { _tag: "Success", value: mockState.slackStatus };
          }
          if (label.endsWith("slack-update-users")) {
            mockState.slackUpdateUsers(input);
            const current = mockState.slackStatus!;
            const action = input.action as "add" | "remove" | undefined;
            const userId = String(input.userId ?? "");
            const displayName = typeof input.displayName === "string" ? input.displayName : "";
            const nextUsers =
              action === "remove"
                ? current.users.filter((u) => u.userId !== userId)
                : action === "add"
                  ? [
                      ...current.users,
                      {
                        userId,
                        displayName,
                        addedBy: "manual",
                        addedAt: NOW,
                      },
                    ]
                  : current.users;
            mockState.slackStatus = { ...current, users: nextUsers };
            return { _tag: "Success", value: mockState.slackStatus };
          }
          return { _tag: "Success", value: {} };
        };
        commandFns.set(label, fn);
      }
      return fn;
    }) as never,
  };
});

import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { ProjectHubAutomationTab } from "./ProjectHubAutomationTab";
import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";
import { ProjectHubSlackSettings } from "../settings/ProjectHubSlackSettings";

function makeSnapshot(overrides?: Partial<ProjectHubSnapshot>): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Batch 4 polish verification",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: true,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: NOW,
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
    artifacts: [makeStudioArtifact(), makeMarkdownArtifact()],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
    ...overrides,
  };
}

it("renders 2-line Artifact sidebar rows with attention-only badges, tags in viewer header, and grouped overflow actions", async () => {
  await page.viewport(1440, 900);
  mockState.canPin = true;
  mockState.canArchive = true;
  mockState.canOpenInBrowser = true;
  mockState.pinArtifact.mockReset();
  mockState.archiveArtifact.mockReset();
  mockState.shares = [
    {
      shareId: "share-studio-1",
      artifactId: "art-studio-1",
      shareUrl: "https://app.b3hub.dev/s/StudioShareToken",
      accessMode: "email_list",
      defaultRole: "viewer",
      grants: [],
      publishedVersion: 2,
      snapshotSeq: 1,
      notifyMode: "digest",
      showOwnerName: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  mockState.commentsByArtifactId = {
    "art-doc-2": [],
    "art-studio-1": [],
  };

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/repo"
        snapshot={makeSnapshot()}
        requestedArtifactId="art-studio-1"
      />
    </div>,
  );

  await expect
    .element(screen.getByRole("heading", { name: "UI Smells Audit Studio" }))
    .toBeVisible();

  // Sidebar row for shared outdated HTML artifact: quiet inline metadata + single Outdated attention badge (no kind/version/shared/tag badge stack, no permanent Archive button).
  const studioRow = screen.container.querySelector<HTMLElement>(
    '[data-artifact-id="art-studio-1"]',
  )!;
  expect(studioRow).not.toBeNull();
  await vi.waitFor(() => {
    expect(studioRow.textContent).toContain("HTML · v3 · Shared");
  });
  const studioRowBadges = Array.from(studioRow.querySelectorAll('[data-slot="badge"]')).map((el) =>
    el.textContent?.trim(),
  );
  expect(studioRowBadges).toEqual(["Outdated"]);
  expect(studioRow.textContent).not.toContain("ui-audit");

  // Clean unshared Markdown sidebar row has ZERO badges and keeps full tags in the viewer header instead.
  const docRow = screen.container.querySelector<HTMLElement>('[data-artifact-id="art-doc-2"]')!;
  expect(docRow.textContent).toContain("Markdown · v2");
  expect(docRow.querySelectorAll('[data-slot="badge"]').length).toBe(0);

  // Full tags remain visible in the viewer header.
  await expect.element(screen.getByText("ui-audit")).toBeVisible();
  await expect.element(screen.getByText("design")).toBeVisible();
  await expect.element(screen.getByText("batch-4")).toBeVisible();

  // Viewer header promotes Share, Version, Expand (and Comments for markdown/shared) and moves Raw, Open in browser, Pin/Unpin, Archive into the overflow menu.
  expect(screen.getByRole("button", { name: "Raw", exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Pin", exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Pinned", exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Archive", exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Open in browser", exact: true }).query()).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Comments", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Expand artifact" })).toBeVisible();
  await expect.element(screen.getByRole("combobox", { name: "Artifact version" })).toBeVisible();

  // Viewer header overflow menu houses Raw -> Preview toggle, Open in browser, Unpin, and Archive.
  await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
  await expect.element(page.getByRole("menuitem", { name: "Raw" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Open in browser" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Unpin" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();

  // Toggling Raw -> Preview works from the overflow menu.
  await userEvent.click(page.getByRole("menuitem", { name: "Raw" }));
  await expect.element(screen.getByText(/<h1>Studio Mockup<\/h1>/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "More artifact actions" }));
  await expect.element(page.getByRole("menuitem", { name: "Preview" })).toBeVisible();
  await userEvent.click(page.getByRole("menuitem", { name: "Preview" }));

  // Sidebar row overflow menu supports Pin/Unpin directly on another row.
  await userEvent.click(
    screen.getByRole("button", { name: "More actions for Upstream Sync Design" }),
  );
  await userEvent.click(page.getByRole("menuitem", { name: "Pin" }));
  expect(mockState.pinArtifact).toHaveBeenCalledWith({
    projectId: PROJECT_ID,
    artifactId: "art-doc-2",
    pinned: true,
  });

  // Permission gating: disabling canPin and canArchive hides the sidebar overflow menu trigger.
  mockState.canPin = false;
  mockState.canArchive = false;
  await screen.rerender(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/repo"
        snapshot={makeSnapshot()}
        requestedArtifactId="art-studio-1"
      />
    </div>,
  );
  expect(
    screen.getByRole("button", { name: "More actions for Upstream Sync Design" }).query(),
  ).toBeNull();
});

it("flattens Threads tab artifact cards into single-surface thumbnails without tracked uppercase eyebrows", async () => {
  await page.viewport(1280, 800);
  const onOpenArtifact = vi.fn();

  await using screen = await render(
    <div className="flex h-screen w-screen flex-col">
      <ProjectHubThreadsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot()}
        onSelectThread={vi.fn()}
        onOpenArtifact={onOpenArtifact}
        onSwitchToAutomation={vi.fn()}
      />
    </div>,
  );

  const card = screen.container.querySelector<HTMLButtonElement>(
    '[data-threads-artifact-card="art-studio-1"]',
  )!;
  expect(card).not.toBeNull();
  // No nested inner bordered card inside the button.
  expect(card.querySelector(".border")).toBeNull();
  // No tracked uppercase eyebrow inside the card.
  expect(card.querySelector(".uppercase")).toBeNull();
  expect(card.querySelector(".tracking-wide")).toBeNull();
  expect(card.textContent).toContain("UI Smells Audit Studio");
  expect(card.textContent).toContain("HTML");
  expect(card.textContent).toContain("Pinned");

  await userEvent.click(card);
  expect(onOpenArtifact).toHaveBeenCalledWith("art-studio-1");
});

it("flattens Slack Settings operator allowlist rows directly inside the SettingsSection without an inner bordered box", async () => {
  await page.viewport(1280, 900);
  mockState.slackUpdateUsers.mockReset();
  mockState.slackStatus = {
    configured: true,
    enabled: true,
    transportMode: "relay",
    relayAvailable: true,
    tunnelReachable: true,
    connectionState: "connected",
    copiedStateBlocked: false,
    policyDeniedBy: null,
    teamId: "T05PANGRAM",
    teamName: "Pangram Labs",
    appId: "A05B3HUB",
    botUserId: "U05BOT",
    installedByUserId: "U05BEN",
    reauthReason: null,
    appTokenLast4: null,
    botTokenLast4: null,
    numConnections: 1,
    multiConnectionWarning: false,
    lastError: null,
    lastConnectedAt: NOW,
    users: [
      {
        userId: "U05BEN",
        displayName: "Ben Glick",
        addedBy: "slack_oauth",
        addedAt: NOW,
      },
      {
        userId: "U08ALEX",
        displayName: "Alex Rivera",
        addedBy: "manual",
        addedAt: NOW,
      },
    ],
    hubs: [],
    pendingLinkCode: null,
    manifestYaml: "display_information:\n  name: B3 Project Hub\n",
    createAppUrl: "https://api.slack.com/apps?new_app=1",
  };

  await using screen = await render(<ProjectHubSlackSettings />);

  const benRow = screen.container.querySelector<HTMLElement>('[data-slack-operator-id="U05BEN"]')!;
  const alexRow = screen.container.querySelector<HTMLElement>(
    '[data-slack-operator-id="U08ALEX"]',
  )!;
  expect(benRow).not.toBeNull();
  expect(alexRow).not.toBeNull();

  // Operator rows sit directly inside the section's SettingsGroup with no inner rounded bordered container.
  expect(benRow.parentElement?.getAttribute("data-slot")).toBe("settings-group");
  expect(alexRow.parentElement?.getAttribute("data-slot")).toBe("settings-group");
  expect(benRow.parentElement?.querySelector("div.rounded-lg.border")).toBeNull();

  // Adding and removing operators stays fully functional.
  await userEvent.type(screen.getByLabelText("Slack User ID"), "U09JANE");
  await userEvent.type(screen.getByLabelText("Operator display name"), "Jane Doe");
  await userEvent.click(screen.getByRole("button", { name: "Add operator" }));
  await expect.element(screen.getByText("Jane Doe")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Remove Slack operator U08ALEX" }));
  expect(mockState.slackUpdateUsers).toHaveBeenLastCalledWith({
    action: "remove",
    userId: "U08ALEX",
  });
  expect(screen.container.querySelector('[data-slack-operator-id="U08ALEX"]')).toBeNull();
});

it("renders healthy Dream Runs as a single-line muted metadata summary with zero badges and surfaces pills only on failures or drift", async () => {
  await page.viewport(1280, 900);
  const snapshot = makeSnapshot({
    recentDreamRuns: [
      {
        id: "dream-healthy-1",
        projectId: PROJECT_ID,
        trigger: "scheduled",
        status: "completed",
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        summary: "Consolidated recent board activity and episodic notes.",
        changedPaths: ["MEMORY.md", "decisions.md"],
        revisionIds: ["rev-2"],
        revisions: [],
        errorMessage: null,
        diagnostics: {
          codeDriftCount: 0,
          codeDriftPaths: [],
          weeklyRollupPaths: ["episodic/weekly/2026-W50.md"],
          proposedTaskCount: 1,
          preservedOpenUserRequests: true,
          briefOutboxMessageId: null,
          error: null,
        },
        startedAt: NOW,
        completedAt: NOW,
        revertedAt: null,
      },
      {
        id: "dream-drift-2",
        projectId: PROJECT_ID,
        trigger: "manual",
        status: "failed",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        summary: "",
        changedPaths: [],
        revisionIds: [],
        revisions: [],
        errorMessage: "Provider timeout",
        diagnostics: {
          codeDriftCount: 2,
          codeDriftPaths: ["apps/web/src/old.ts", "docs/old.md"],
          weeklyRollupPaths: [],
          proposedTaskCount: 0,
          preservedOpenUserRequests: false,
          briefOutboxMessageId: null,
          error: null,
        },
        startedAt: NOW,
        completedAt: NOW,
        revertedAt: null,
      },
    ],
  });

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/repo"
      snapshot={snapshot}
    />,
  );

  // Healthy completed Dream Run has ZERO Badge pills and clean single-line muted metadata.
  const healthyCard = screen.container.querySelector<HTMLElement>(
    '[data-dream-run-id="dream-healthy-1"]',
  )!;
  expect(healthyCard).not.toBeNull();
  expect(healthyCard.querySelectorAll('[data-slot="badge"]').length).toBe(0);
  const metaLine = healthyCard.querySelector<HTMLElement>('[data-dream-run-meta="true"]')!;
  expect(metaLine.textContent).toContain("Scheduled");
  expect(metaLine.textContent).toContain("gemini-4-neon");
  expect(metaLine.textContent).toContain("2 files consolidated");
  expect(metaLine.textContent).toContain("1 weekly rollup");
  expect(metaLine.textContent).toContain("1 proposed task");
  expect(healthyCard.textContent).toContain("MEMORY.md");
  expect(healthyCard.textContent).toContain("decisions.md");

  // Failed run with drift surfaces ONLY attention badges (Failed + 2 stale paths + stale path pills).
  const failedCard = screen.container.querySelector<HTMLElement>(
    '[data-dream-run-id="dream-drift-2"]',
  )!;
  const headerBadges = Array.from(failedCard.querySelectorAll('[data-slot="badge"]')).map((el) =>
    el.textContent?.trim(),
  );
  expect(headerBadges).toContain("Failed");
  expect(headerBadges).toContain("2 stale paths");
  expect(headerBadges).not.toContain("manual");
  expect(headerBadges).not.toContain("gpt-5.4");
});
