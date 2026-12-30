import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSnapshot, ProjectHubSummary } from "@t3tools/contracts/projectHub";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  mode: "notifications" as "off" | "notifications" | "sound" | "notifications-and-sound",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  navigate: vi.fn(),
  sound: vi.fn(),
  hubSnapshot: null as ProjectHubSnapshot | null,
  settingsListeners: new Set<() => void>(),
  routeListeners: new Set<() => void>(),
  badgeClearListeners: new Set<() => void>(),
}));

vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSummariesLive: (({ environmentId }: { environmentId: string }) =>
        summariesAtom(environmentId)) as never,
      projectHubLive: (() => ({ _tag: "projectHubLive" })) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
      get connectedEnvironmentIdsAtom() {
        return connectedEnvironmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (() => ({
    id: ProjectId.make("proj-hub"),
    environmentId: EnvironmentId.make("environment:local:mac"),
    title: "T3 Hub",
    workspaceRoot: "/tmp/repo",
  })) as never,
  useServerConfigs: (() => new Map()) as never,
  useQuietThreadShell: (() => null) as never,
  // A settled worker shell, so it passes the inspect allowlist without adding a Threads badge.
  useThreadShellsForProjectRefs: ((
    refs: ReadonlyArray<{ environmentId: string; projectId: string }>,
  ) =>
    refs.map((ref) => ({
      id: "worker-1",
      environmentId: ref.environmentId,
      projectId: ref.projectId,
      deletedAt: null,
      archivedAt: null,
      settledOverride: null,
      settledAt: "2026-01-01T00:00:00.000Z",
    }))) as never,
}));
vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: state.hubSnapshot ? { status: "supported", snapshot: state.hubSnapshot } : undefined,
    error: null,
  })) as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => vi.fn(async () => ({ _tag: "Success" }))) as never,
}));
vi.mock(import("../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => vi.fn(),
}));
vi.mock(import("./projectHub/ProjectHubEmbeddedThread"), () => ({
  ProjectHubEmbeddedThread: ({ threadId }: { readonly threadId: string }) => (
    <div data-testid={`embedded-thread-${threadId}`}>{threadId}</div>
  ),
}));
vi.mock(import("./projectHub/ProjectHubThreadsTab"), () => ({
  ProjectHubThreadsTab: ({
    environmentId,
    onSelectThread,
  }: {
    readonly environmentId: EnvironmentId;
    readonly onSelectThread: (ref: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }) => void;
  }) => (
    <div data-testid="hub-tab-threads">
      <button
        type="button"
        onClick={() => onSelectThread({ environmentId, threadId: ThreadId.make("worker-1") })}
      >
        Inspect worker
      </button>
    </div>
  ),
}));
vi.mock(import("./projectHub/ProjectHubBoardTab"), () => ({
  ProjectHubBoardTab: () => <div data-testid="hub-tab-board">Board</div>,
}));
vi.mock(import("./projectHub/ProjectHubMemoryTab"), () => ({
  ProjectHubMemoryTab: () => <div data-testid="hub-tab-memory">Memory</div>,
}));
vi.mock(import("./projectHub/ProjectHubArtifactsTab"), () => ({
  ProjectHubArtifactsTab: () => <div data-testid="hub-tab-artifacts">Artifacts</div>,
}));
vi.mock(import("./projectHub/ProjectHubOverviewTab"), () => ({
  ProjectHubOverviewTab: () => <div data-testid="hub-tab-overview">Overview</div>,
}));
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
}));

import { startProjectHubNotifications } from "./ProjectHubNotificationCoordinator";
import { ProjectHubPage } from "./projectHub/ProjectHubPage";
import { parseProjectHubTab } from "./projectHub/projectHubUtils";

const shellAtom = Atom.family((_id: string) => Atom.make<unknown>({ status: "idle" }));
const summariesAtom = Atom.family((_id: string) =>
  Atom.make<AsyncResult.AsyncResult<{ readonly summaries: ReadonlyArray<ProjectHubSummary> }>>(
    AsyncResult.initial(),
  ),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const makeSummary = (
  projectId: ProjectId,
  alerts: ProjectHubSummary["unreadUrgentOutbox"],
): ProjectHubSummary => ({
  projectId,
  enabled: true,
  goal: "Ship Hub",
  coordinatorThreadId: null,
  unreadOutboxCount: alerts.length,
  urgentUnreadCount: alerts.length,
  unreadUrgentOutbox: alerts,
  readyTaskCount: 0,
  claimedTaskCount: 0,
  blockedTaskCount: 0,
  pendingInboxCount: 0,
});

function createTestRouter(initialMatches: ReadonlyArray<Record<string, unknown>> = []) {
  const routerState = { matches: [...initialMatches] };
  const router = {
    state: routerState,
    navigate: state.navigate,
    subscribe: (event: string, listener: () => void) => {
      if (event === "onResolved") state.routeListeners.add(listener);
      return () => {
        state.routeListeners.delete(listener);
      };
    },
  } as unknown as AnyRouter;
  return {
    router,
    setMatches: (matches: ReadonlyArray<Record<string, unknown>>) => {
      routerState.matches = [...matches];
      for (const listener of state.routeListeners) listener();
    },
  };
}

it("focuses the desktop window and opens the Project Hub overview/outbox tab when an urgent notification is clicked", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = false;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.closeToast.mockReset();
  state.sound.mockReset();
  state.badgeClearListeners.clear();

  const revealWindow = vi.fn(() => Promise.resolve());
  const windowFocus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => {
    windowFocus.mockRestore();
    hasFocus.mockRestore();
  });

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow,
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const remoteEnvId = EnvironmentId.make("environment:devbox:prod-1");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(remoteEnvId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "Devbox Hub" }],
    }),
  });
  registry.set(environmentIdsAtom, [remoteEnvId]);
  registry.set(connectedEnvironmentIdsAtom, [remoteEnvId]);
  // Initial snapshot seeds the watermark without firing.
  registry.set(
    summariesAtom(remoteEnvId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  // Deliver a fresh urgent outbox alert from the remote Devbox environment.
  registry.set(
    summariesAtom(remoteEnvId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-1",
            seq: 1,
            title: "Production deploy blocked",
            body: "Approval needed on release PR",
            createdAt: "2026-11-28T13:00:00.000Z",
            deliveredAt: "2026-11-28T13:00:00.000Z",
          },
        ]),
      ],
    }),
  );

  expect(TestNotification.sent).toHaveLength(1);
  const sent = TestNotification.sent[0]!;
  expect(sent.title).toBe("Devbox Hub: Production deploy blocked");
  expect(sent.options.body).toBe("Approval needed on release PR");

  // Click the OS notification -> closes it, focuses window, reveals Electron window, opens Overview tab.
  sent.dispatchEvent(new Event("click"));

  expect(sent.close).toHaveBeenCalledTimes(1);
  expect(windowFocus).toHaveBeenCalledTimes(1);
  expect(revealWindow).toHaveBeenCalledTimes(1);
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: { environmentId: remoteEnvId, projectId },
    search: { tab: "inbox" },
  });
});

it("closes open Project Hub desktop notifications on window focus and closes toasts on navigation or disconnect", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = true;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.toast.mockReturnValue("toast-1");
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow: vi.fn(() => Promise.resolve()),
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("environment:local:mac");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(envId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "T3 Code" }],
    }),
  });
  registry.set(environmentIdsAtom, [envId]);
  registry.set(connectedEnvironmentIdsAtom, [envId]);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router, setMatches } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  // Unfocused urgent alert -> desktop notification.
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-focus",
            seq: 1,
            title: "Build failed",
            body: "Check DMG build logs",
            createdAt: "2026-11-28T13:01:00.000Z",
            deliveredAt: "2026-11-28T13:01:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);
  window.dispatchEvent(new Event("focus"));
  expect(TestNotification.sent[0]!.close).toHaveBeenCalledTimes(1);

  // Focused urgent alert (while not viewing hub) -> in-app toast; opening hub closes toast.
  hasFocus.mockReturnValue(true);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-toast",
            seq: 2,
            title: "Coordinator waiting",
            body: "Decision required",
            createdAt: "2026-11-28T13:02:00.000Z",
            deliveredAt: "2026-11-28T13:02:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);

  const toastArg = state.toast.mock.calls[0]![0] as {
    actionProps: { onClick: () => void };
  };
  toastArg.actionProps.onClick();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: { environmentId: envId, projectId },
    search: { tab: "inbox" },
  });

  // Navigating to the hub closes any remaining toast for that hub.
  state.toast.mockReturnValue("toast-2");
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-toast-2",
            seq: 3,
            title: "Second alert",
            body: "Still waiting",
            createdAt: "2026-11-28T13:03:00.000Z",
            deliveredAt: "2026-11-28T13:03:00.000Z",
          },
        ]),
      ],
    }),
  );
  setMatches([
    {
      routeId: "/_chat/project-hub/$environmentId/$projectId",
      params: { environmentId: envId, projectId },
    },
  ]);
  expect(state.closeToast).toHaveBeenCalledWith("toast-2");
});

it("presents attention alerts as desktop notifications and warning toasts", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = true;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.toast.mockReturnValue("toast-attention");
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());
  stack.use(stubGlobal("Notification", TestNotification));

  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("environment:local:mac");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(envId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "T3 Code" }],
    }),
  });
  registry.set(environmentIdsAtom, [envId]);
  registry.set(connectedEnvironmentIdsAtom, [envId]);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  const attentionSummary = (
    alerts: ProjectHubSummary["unreadUrgentOutbox"],
  ): ProjectHubSummary => ({ ...makeSummary(projectId, []), unreadAttentionOutbox: alerts });

  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        attentionSummary([
          {
            id: "attention-desktop",
            seq: 1,
            title: "Which region?",
            body: "",
            createdAt: "2026-11-28T13:01:00.000Z",
            deliveredAt: "2026-11-28T13:01:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);
  expect(TestNotification.sent[0]!.title).toBe("T3 Code: Which region?");
  expect(TestNotification.sent[0]!.options.body).toBe("Needs attention");

  hasFocus.mockReturnValue(true);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        attentionSummary([
          {
            id: "attention-toast",
            seq: 2,
            title: "Pick a name",
            body: "Two options are ready",
            createdAt: "2026-11-28T13:02:00.000Z",
            deliveredAt: "2026-11-28T13:02:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);
  expect(state.toast.mock.calls[0]![0]).toMatchObject({
    type: "warning",
    title: "T3 Code: Pick a name",
    description: "Two options are ready",
  });
});

it("closes an alert once another device reads or answers its message, leaving other unread alerts open", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = true;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.toast.mockReturnValue("toast-answered");
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());
  stack.use(stubGlobal("Notification", TestNotification));

  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("environment:local:mac");
  const projectId = ProjectId.make("proj-hub");
  registry.set(environmentIdsAtom, [envId]);
  registry.set(connectedEnvironmentIdsAtom, [envId]);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  const question = (id: string, minute: number) => ({
    id,
    seq: minute,
    title: `Question ${id}`,
    body: "Pick one",
    createdAt: `2026-11-28T13:0${minute}:00.000Z`,
    deliveredAt: `2026-11-28T13:0${minute}:00.000Z`,
  });
  const publish = (alerts: ProjectHubSummary["unreadUrgentOutbox"]) =>
    registry.set(
      summariesAtom(envId),
      AsyncResult.success({
        summaries: [{ ...makeSummary(projectId, []), unreadAttentionOutbox: alerts }],
      }),
    );

  publish([question("q1", 1), question("q2", 2)]);
  expect(TestNotification.sent).toHaveLength(2);
  const [first, second] = TestNotification.sent;

  // q1 is answered on the phone, so the next summary drops it.
  publish([question("q2", 2)]);
  expect(first!.close).toHaveBeenCalledTimes(1);
  expect(second!.close).not.toHaveBeenCalled();

  hasFocus.mockReturnValue(true);
  publish([question("q2", 2), question("q3", 3)]);
  expect(state.toast).toHaveBeenCalledTimes(1);

  // q3 is marked read elsewhere while its toast is still up.
  publish([question("q2", 2)]);
  expect(state.closeToast).toHaveBeenCalledWith("toast-answered");
  expect(second!.close).not.toHaveBeenCalled();

  // A release past the preview cap pushes q2 out and adds one overflow notification for the rest.
  hasFocus.mockReturnValue(false);
  TestNotification.sent = [];
  const released = Array.from({ length: 10 }, (_, idx) => ({
    ...question(`r${idx}`, 9),
    seq: 10 + idx,
  }));
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        {
          ...makeSummary(projectId, []),
          attentionUnreadCount: 12,
          unreadAttentionOutbox: released,
        },
      ],
    }),
  );
  expect(second!.close).toHaveBeenCalledTimes(1);
  expect(TestNotification.sent).toHaveLength(11);
  expect(TestNotification.sent.at(-1)).toMatchObject({
    title: "proj-hub",
    options: { body: "Needs attention" },
  });
});

it("closes active notifications and toasts when a saved environment transitions to disconnected while keeping its catalog ID", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = true;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.toast.mockReturnValue("toast-saved");
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow: vi.fn(() => Promise.resolve()),
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const savedEnvId = EnvironmentId.make("environment:devbox:saved-1");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(savedEnvId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "Saved Devbox" }],
    }),
  });
  registry.set(environmentIdsAtom, [savedEnvId]);
  registry.set(connectedEnvironmentIdsAtom, [savedEnvId]);
  registry.set(
    summariesAtom(savedEnvId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  // Unfocused urgent alert -> open desktop notification.
  registry.set(
    summariesAtom(savedEnvId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-disc-1",
            seq: 1,
            title: "Worker stalled",
            body: "Needs input",
            createdAt: "2026-11-28T13:10:00.000Z",
            deliveredAt: "2026-11-28T13:10:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);

  // Focused urgent alert -> open in-app toast.
  hasFocus.mockReturnValue(true);
  registry.set(
    summariesAtom(savedEnvId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-disc-2",
            seq: 2,
            title: "Approval requested",
            body: "Review diff",
            createdAt: "2026-11-28T13:11:00.000Z",
            deliveredAt: "2026-11-28T13:11:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);

  // Saved environment drops connection: catalog ID remains in environmentIdsAtom,
  // but connectedEnvironmentIdsAtom no longer contains savedEnvId.
  registry.set(connectedEnvironmentIdsAtom, []);

  expect(TestNotification.sent[0]!.close).toHaveBeenCalledTimes(1);
  expect(state.closeToast).toHaveBeenCalledWith("toast-saved");
});

it("routes urgent notifications through the real TanStack Router, closes inspected workers, and resets to Inbox on browser Back to a no-tab Hub URL", async () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = false;
  state.toast.mockReset();
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow: vi.fn(() => Promise.resolve()),
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("environment:local:mac");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(envId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "T3 Hub" }],
    }),
  });
  registry.set(environmentIdsAtom, [envId]);
  registry.set(connectedEnvironmentIdsAtom, [envId]);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const now = "2026-11-28T13:00:00.000Z";
  state.hubSnapshot = {
    projectId,
    config: {
      projectId,
      enabled: true,
      goal: "Ship Hub",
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
    recentPosts: [],
    tasks: [],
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
  stack.defer(() => {
    state.hubSnapshot = null;
  });

  const rootRoute = createRootRoute({ component: Outlet });
  const chatLayoutRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_chat",
    component: Outlet,
  });
  const hubRoute = createRoute({
    getParentRoute: () => chatLayoutRoute,
    path: "/project-hub/$environmentId/$projectId",
    validateSearch: (raw: Record<string, unknown>) => ({
      tab: parseProjectHubTab(raw.tab),
    }),
    component: ProjectHubPage,
  });
  const routeTree = rootRoute.addChildren([chatLayoutRoute.addChildren([hubRoute])]);
  const initialPath = `/project-hub/${encodeURIComponent(envId)}/${encodeURIComponent(projectId)}`;
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    disableGlobalCatchBoundary: true,
  });
  stack.defer(startProjectHubNotifications(registry, router as unknown as AnyRouter));

  // (a) Start on a no-tab Hub URL -> defaults to Inbox in the workspace.
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  if (page.getByRole("button", { name: "Workspace", exact: true }).query())
    await userEvent.click(page.getByRole("button", { name: "Workspace", exact: true }));
  await expect.element(page.getByTestId("hub-tab-overview")).toBeVisible();
  expect(router.state.location.search.tab).toBeUndefined();

  // (b) Urgent notification arrives and is clicked -> navigates to ?tab=overview and shows Overview.
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-real-1",
            seq: 1,
            title: "First urgent alert",
            body: "Open overview",
            createdAt: "2026-11-28T13:15:00.000Z",
            deliveredAt: "2026-11-28T13:15:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);
  await act(async () => {
    TestNotification.sent[0]!.dispatchEvent(new Event("click"));
    await router.load();
  });
  await expect.element(page.getByTestId("hub-tab-overview")).toBeVisible();
  expect(router.state.location.search.tab).toBe("inbox");

  // (d) Browser Back to the original no-tab URL resets the active tab to Inbox.
  await act(async () => {
    history.back();
    await router.load();
  });
  if (page.getByRole("button", { name: "Workspace", exact: true }).query())
    await userEvent.click(page.getByRole("button", { name: "Workspace", exact: true }));
  await expect.element(page.getByTestId("hub-tab-overview")).toBeVisible();
  expect(router.state.location.search.tab).toBeUndefined();

  // (c) Switch to Board, switch to Threads & inspect worker, then click a second urgent notification
  // -> returns to Overview and closes the worker pane.
  await userEvent.click(page.getByRole("button", { name: "Board" }));
  await expect.element(page.getByTestId("hub-tab-board")).toBeVisible();
  expect(router.state.location.search.tab).toBe("board");

  await userEvent.click(page.getByRole("button", { name: "Threads" }));
  await expect.element(page.getByTestId("hub-tab-threads")).toBeVisible();
  expect(router.state.location.search.tab).toBe("threads");

  await userEvent.click(page.getByRole("button", { name: "Inspect worker" }));
  await expect.element(page.getByTestId("embedded-thread-worker-1")).toBeVisible();

  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-real-2",
            seq: 2,
            title: "Second urgent alert",
            body: "Close worker and return to overview",
            createdAt: "2026-11-28T13:20:00.000Z",
            deliveredAt: "2026-11-28T13:20:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(2);
  await act(async () => {
    TestNotification.sent[1]!.dispatchEvent(new Event("click"));
    await router.load();
  });
  await expect.element(page.getByTestId("hub-tab-overview")).toBeVisible();
  await expect.element(page.getByTestId("embedded-thread-worker-1")).not.toBeInTheDocument();
  expect(router.state.location.search.tab).toBe("inbox");
});
