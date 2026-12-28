import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildProjectHubUrgentNotificationContent,
  createExpoLocalNotificationAdapter,
  createMobileProjectHubNotificationGate,
  projectHubNotificationIdentifier,
  resolveSupportedConnectedProjectHubEnvironments,
  startProjectHubNotificationCoordinator,
  type MobileProjectHubOutboxAlert,
} from "./projectHubNotifications.logic";

const ENV_A = EnvironmentId.make("env-devbox");
const ENV_B = EnvironmentId.make("env-nightly");
const PROJ_1 = ProjectId.make("proj-1");
const PROJ_2 = ProjectId.make("proj-2");

function makeAlert(
  id: string,
  overrides: Partial<MobileProjectHubOutboxAlert> = {},
): MobileProjectHubOutboxAlert {
  return {
    id,
    seq: 1,
    title: `Alert ${id}`,
    body: `Details for ${id}`,
    createdAt: "2026-11-28T10:00:00.000Z",
    deliveredAt: "2026-11-28T10:00:01.000Z",
    ...overrides,
  };
}

function makeSummary(
  projectId: ProjectId,
  alerts: ReadonlyArray<MobileProjectHubOutboxAlert>,
  enabled = true,
): ProjectHubSummary {
  return {
    projectId,
    enabled,
    goal: "Ship Project Hub",
    coordinatorThreadId: null,
    unreadOutboxCount: alerts.length,
    urgentUnreadCount: alerts.length,
    unreadUrgentOutbox: [...alerts],
    readyTaskCount: 0,
    claimedTaskCount: 0,
    blockedTaskCount: 0,
    pendingInboxCount: 0,
  };
}

function makeServerConfig(projectHub: boolean): ServerConfig {
  return {
    environment: {
      capabilities: {
        projectHub,
      },
    },
  } as unknown as ServerConfig;
}

describe("createMobileProjectHubNotificationGate", () => {
  it("seeds the initial snapshot without spamming historic alerts, then notifies only newly arrived alerts", () => {
    const gate = createMobileProjectHubNotificationGate();

    const initial = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [makeAlert("a1", { seq: 1, deliveredAt: "2026-11-28T10:00:01.000Z" })]),
    ]);
    expect(initial.toNotify).toEqual([]);
    expect(initial.toDismissIdentifiers).toEqual([]);

    const second = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [
        makeAlert("a1", { seq: 1, deliveredAt: "2026-11-28T10:00:01.000Z" }),
        makeAlert("a2", { seq: 2, deliveredAt: "2026-11-28T10:01:00.000Z" }),
      ]),
    ]);
    expect(second.toNotify.map((entry) => entry.alert.id)).toEqual(["a2"]);
    expect(second.toDismissIdentifiers).toEqual([]);

    const repeat = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [
        makeAlert("a1", { seq: 1, deliveredAt: "2026-11-28T10:00:01.000Z" }),
        makeAlert("a2", { seq: 2, deliveredAt: "2026-11-28T10:01:00.000Z" }),
      ]),
    ]);
    expect(repeat.toNotify).toEqual([]);
    expect(repeat.toDismissIdentifiers).toEqual([]);
  });

  it("triggers on urgent and attention levels while skipping digest and silent levels", () => {
    const gate = createMobileProjectHubNotificationGate();
    gate.observe(ENV_A, [makeSummary(PROJ_1, [])]);

    const next = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [
        makeAlert("u1", { seq: 1, level: "urgent", deliveredAt: "2026-11-28T10:01:00.000Z" }),
        makeAlert("att1", { seq: 2, level: "attention", deliveredAt: "2026-11-28T10:02:00.000Z" }),
        makeAlert("dig1", { seq: 3, level: "digest", deliveredAt: "2026-11-28T10:03:00.000Z" }),
        makeAlert("sil1", { seq: 4, level: "silent", deliveredAt: "2026-11-28T10:04:00.000Z" }),
      ]),
    ]);

    expect(next.toNotify.map((entry) => entry.alert.id)).toEqual(["u1", "att1"]);
  });

  it("notifies attention alerts from unreadAttentionOutbox and dismisses them once read", () => {
    const gate = createMobileProjectHubNotificationGate();
    gate.observe(ENV_A, [makeSummary(PROJ_1, [])]);

    const arrived = gate.observe(ENV_A, [
      {
        ...makeSummary(PROJ_1, [makeAlert("u1", { deliveredAt: "2026-11-28T10:01:00.000Z" })]),
        unreadAttentionOutbox: [
          makeAlert("q1", { seq: 2, deliveredAt: "2026-11-28T10:02:00.000Z" }),
        ],
      },
    ]);
    expect(arrived.toNotify.map((entry) => [entry.alert.id, entry.alert.level])).toEqual([
      ["u1", undefined],
      ["q1", "attention"],
    ]);

    const read = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [makeAlert("u1", { deliveredAt: "2026-11-28T10:01:00.000Z" })]),
    ]);
    expect(read.toDismissIdentifiers).toEqual([
      projectHubNotificationIdentifier(ENV_A, PROJ_1, "q1"),
    ]);
  });

  it("emits dismiss identifiers when alerts are acknowledged, disabled, or the environment disconnects", () => {
    const gate = createMobileProjectHubNotificationGate();
    gate.observe(ENV_A, [makeSummary(PROJ_1, [])]);

    const arrived = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [
        makeAlert("a1", { seq: 1, deliveredAt: "2026-11-28T10:01:00.000Z" }),
        makeAlert("a2", { seq: 2, deliveredAt: "2026-11-28T10:02:00.000Z" }),
      ]),
      makeSummary(PROJ_2, [makeAlert("b1", { seq: 3, deliveredAt: "2026-11-28T10:03:00.000Z" })]),
    ]);
    expect(arrived.toNotify).toHaveLength(3);

    const acked = gate.observe(ENV_A, [
      makeSummary(PROJ_1, [makeAlert("a2", { seq: 2, deliveredAt: "2026-11-28T10:02:00.000Z" })]),
      makeSummary(
        PROJ_2,
        [makeAlert("b1", { seq: 3, deliveredAt: "2026-11-28T10:03:00.000Z" })],
        false,
      ),
    ]);
    expect(acked.toDismissIdentifiers).toEqual([
      projectHubNotificationIdentifier(ENV_A, PROJ_1, "a1"),
      projectHubNotificationIdentifier(ENV_A, PROJ_2, "b1"),
    ]);

    const disconnected = gate.disconnectEnvironment(ENV_A);
    expect(disconnected).toEqual([projectHubNotificationIdentifier(ENV_A, PROJ_1, "a2")]);
  });

  it("notifies alerts delivered while disconnected, but not ones it already showed", () => {
    const gate = createMobileProjectHubNotificationGate();
    const seen = makeAlert("a1", { seq: 1, deliveredAt: "2026-11-28T10:01:00.000Z" });
    gate.observe(ENV_A, [makeSummary(PROJ_1, [])]);
    expect(gate.observe(ENV_A, [makeSummary(PROJ_1, [seen])]).toNotify).toHaveLength(1);

    gate.disconnectEnvironment(ENV_A);
    const afterReconnect = gate.observe(ENV_A, [
      {
        ...makeSummary(PROJ_1, [seen]),
        unreadAttentionOutbox: [
          makeAlert("q1", { seq: 2, deliveredAt: "2026-11-28T10:04:00.000Z" }),
        ],
      },
    ]);
    expect(afterReconnect.toNotify.map((entry) => entry.alert.id)).toEqual(["q1"]);
    expect(afterReconnect.toDismissIdentifiers).toEqual([]);
  });

  it("notifies a quiet-hours release that shares its delivery time with an urgent alert already seen", () => {
    const gate = createMobileProjectHubNotificationGate();
    const releasedAt = "2026-11-28T07:00:00.000Z";
    const urgent = makeAlert("u2", { seq: 2, deliveredAt: releasedAt });
    gate.observe(ENV_A, [makeSummary(PROJ_1, [])]);
    expect(gate.observe(ENV_A, [makeSummary(PROJ_1, [urgent])]).toNotify).toHaveLength(1);

    const released = gate.observe(ENV_A, [
      {
        ...makeSummary(PROJ_1, [urgent]),
        unreadAttentionOutbox: [makeAlert("q1", { seq: 1, deliveredAt: releasedAt })],
      },
    ]);
    expect(released.toNotify.map((entry) => entry.alert.id)).toEqual(["q1"]);
  });

  it("dismisses a notification it can no longer confirm unread, and covers hidden alerts with one overflow notification", () => {
    const gate = createMobileProjectHubNotificationGate();
    const question = (n: number) =>
      makeAlert(`q${n}`, {
        seq: n,
        deliveredAt: `2026-11-28T10:${String(n).padStart(2, "0")}:00.000Z`,
      });
    const attention = (alerts: ReadonlyArray<MobileProjectHubOutboxAlert>, count: number) => ({
      ...makeSummary(PROJ_1, []),
      attentionUnreadCount: count,
      unreadAttentionOutbox: alerts,
    });
    gate.observe(ENV_A, [attention([], 0)]);
    gate.observe(ENV_A, [attention([question(1)], 1)]);

    // A reconnect or release delivers ten at once, pushing q1 out of the preview.
    const newer = Array.from({ length: 10 }, (_, idx) => question(idx + 2));
    const pushed = gate.observe(ENV_A, [attention(newer, 11)]);
    expect(pushed.toNotify.filter((d) => !d.overflow)).toHaveLength(10);
    expect(pushed.toNotify.filter((d) => d.overflow).map((d) => d.projectId)).toEqual([PROJ_1]);
    expect(pushed.toDismissIdentifiers).toEqual([
      projectHubNotificationIdentifier(ENV_A, PROJ_1, "q1"),
    ]);
    expect(gate.isAlertActive(ENV_A, `${PROJ_1}:q1`)).toBe(false);

    const overflow = pushed.toNotify.find((d) => d.overflow)!;
    const payload = buildProjectHubUrgentNotificationContent({
      environmentId: ENV_A,
      projectId: PROJ_1,
      projectTitle: "Devbox Hub",
      alert: overflow.alert,
      overflow: true,
    });
    expect([payload.title, payload.body]).toEqual(["Devbox Hub", "Attention"]);
    expect(payload.identifier).toBe(overflow.identifier);
  });

  it("formats local notification payloads pointing to Project Hub Overview tab", () => {
    const payload = buildProjectHubUrgentNotificationContent({
      environmentId: ENV_A,
      projectId: PROJ_1,
      projectTitle: "Devbox Hub",
      alert: makeAlert("a9", { title: "Build blocked", body: "   " }),
    });

    expect(payload.identifier).toBe(projectHubNotificationIdentifier(ENV_A, PROJ_1, "a9"));
    expect(payload.title).toBe("Devbox Hub: Build blocked");
    expect(payload.body).toBe("Urgent project alert");
    expect(payload.data).toEqual({
      kind: "project-hub-outbox",
      environmentId: "env-devbox",
      projectId: "proj-1",
      alertId: "a9",
      tab: "inbox",
      deepLink: "/project-hub/env-devbox/proj-1/inbox",
    });
  });
});

describe("buildProjectHubUrgentNotificationContent", () => {
  it("falls back to the attention label for an empty attention alert body", () => {
    const payload = buildProjectHubUrgentNotificationContent({
      environmentId: ENV_A,
      projectId: PROJ_1,
      projectTitle: "Devbox Hub",
      alert: makeAlert("q2", { title: "Which region?", body: "", level: "attention" }),
    });

    expect(payload.body).toBe("Attention");
  });
});

describe("startProjectHubNotificationCoordinator", () => {
  it("only subscribes to connected environments with capabilities.projectHub, schedules permitted alerts, and dismisses on acknowledge/disconnect", async () => {
    let connectedIds: ReadonlyArray<EnvironmentId> = [ENV_A, ENV_B];
    const configs = new Map<EnvironmentId, ServerConfig>([
      [ENV_A, makeServerConfig(true)],
      [ENV_B, makeServerConfig(false)],
    ]);
    const topologyListeners = new Set<() => void>();
    const summaryListeners = new Map<
      EnvironmentId,
      (summaries: ReadonlyArray<ProjectHubSummary>) => void
    >();
    const subscribedEnvs: Array<EnvironmentId> = [];
    const schedule = vi.fn(() => Promise.resolve());
    const dismiss = vi.fn(() => Promise.resolve());

    const dispose = startProjectHubNotificationCoordinator({
      getConnectedEnvironmentIds: () => connectedIds,
      getServerConfigs: () => configs,
      subscribeTopology: (onChange) => {
        topologyListeners.add(onChange);
        return () => {
          topologyListeners.delete(onChange);
        };
      },
      subscribeSummaries: (environmentId, onSummaries) => {
        subscribedEnvs.push(environmentId);
        summaryListeners.set(environmentId, onSummaries);
        return () => {
          summaryListeners.delete(environmentId);
        };
      },
      resolveProjectTitle: () => "T3 Code",
      adapter: {
        isSupportedPlatform: () => true,
        hasPermission: () => Promise.resolve(true),
        schedule,
        dismiss,
      },
    });

    // Never subscribes to unsupported Nightly environment ENV_B.
    expect(subscribedEnvs).toEqual([ENV_A]);

    const emitA = summaryListeners.get(ENV_A)!;
    emitA([makeSummary(PROJ_1, [])]);
    emitA([
      makeSummary(PROJ_1, [
        makeAlert("u1", { seq: 1, title: "Review needed", body: "PR ready for approval" }),
      ]),
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith({
      identifier: projectHubNotificationIdentifier(ENV_A, PROJ_1, "u1"),
      title: "T3 Code: Review needed",
      body: "PR ready for approval",
      data: {
        kind: "project-hub-outbox",
        environmentId: "env-devbox",
        projectId: "proj-1",
        alertId: "u1",
        tab: "inbox",
        deepLink: "/project-hub/env-devbox/proj-1/inbox",
      },
    });

    // Disconnecting ENV_A unsubscribes and dismisses the delivered alert.
    connectedIds = [ENV_B];
    for (const listener of topologyListeners) {
      listener();
    }
    expect(summaryListeners.has(ENV_A)).toBe(false);
    expect(dismiss).toHaveBeenCalledWith(projectHubNotificationIdentifier(ENV_A, PROJ_1, "u1"));

    dispose();
  });

  it("gracefully no-ops when notification permission is denied or native module is unavailable", async () => {
    const schedule = vi.fn(() => Promise.resolve());
    const dismiss = vi.fn(() => Promise.resolve());
    const configs = new Map<EnvironmentId, ServerConfig>([[ENV_A, makeServerConfig(true)]]);

    const unsupportedDispose = startProjectHubNotificationCoordinator({
      getConnectedEnvironmentIds: () => [ENV_A],
      getServerConfigs: () => configs,
      subscribeTopology: () => () => {},
      subscribeSummaries: () => () => {},
      resolveProjectTitle: () => "T3 Code",
      adapter: {
        isSupportedPlatform: () => false,
        hasPermission: () => Promise.resolve(true),
        schedule,
        dismiss,
      },
    });
    unsupportedDispose();
    expect(schedule).not.toHaveBeenCalled();

    let emitA: ((summaries: ReadonlyArray<ProjectHubSummary>) => void) | undefined;
    const deniedDispose = startProjectHubNotificationCoordinator({
      getConnectedEnvironmentIds: () => [ENV_A],
      getServerConfigs: () => configs,
      subscribeTopology: () => () => {},
      subscribeSummaries: (_envId, onSummaries) => {
        emitA = onSummaries;
        return () => {};
      },
      resolveProjectTitle: () => "T3 Code",
      adapter: {
        isSupportedPlatform: () => true,
        hasPermission: () => Promise.resolve(false),
        schedule,
        dismiss,
      },
    });

    emitA?.([makeSummary(PROJ_1, [])]);
    emitA?.([makeSummary(PROJ_1, [makeAlert("u2", { seq: 2 })])]);
    await Promise.resolve();
    await Promise.resolve();

    expect(schedule).not.toHaveBeenCalled();
    deniedDispose();
  });

  it("filters supported connected environments cleanly", () => {
    const configs = new Map<EnvironmentId, ServerConfig>([
      [ENV_A, makeServerConfig(true)],
      [ENV_B, makeServerConfig(false)],
    ]);
    expect(resolveSupportedConnectedProjectHubEnvironments([ENV_A, ENV_B], configs)).toEqual([
      ENV_A,
    ]);
    expect(resolveSupportedConnectedProjectHubEnvironments([ENV_B], configs)).toEqual([]);
  });

  it("skips scheduling if an alert is acknowledged while permission lookup is pending", async () => {
    const configs = new Map<EnvironmentId, ServerConfig>([[ENV_A, makeServerConfig(true)]]);
    let emitA: ((summaries: ReadonlyArray<ProjectHubSummary>) => void) | undefined;
    let resolvePermission: ((granted: boolean) => void) | undefined;
    const schedule = vi.fn(() => Promise.resolve());
    const dismiss = vi.fn(() => Promise.resolve());

    const dispose = startProjectHubNotificationCoordinator({
      getConnectedEnvironmentIds: () => [ENV_A],
      getServerConfigs: () => configs,
      subscribeTopology: () => () => {},
      subscribeSummaries: (_envId, onSummaries) => {
        emitA = onSummaries;
        return () => {};
      },
      resolveProjectTitle: () => "Devbox",
      adapter: {
        isSupportedPlatform: () => true,
        hasPermission: () =>
          new Promise<boolean>((resolve) => {
            resolvePermission = resolve;
          }),
        schedule,
        dismiss,
      },
    });

    emitA?.([makeSummary(PROJ_1, [])]);
    emitA?.([makeSummary(PROJ_1, [makeAlert("race-perm", { seq: 1 })])]);

    // Acknowledge before permission check resolves.
    emitA?.([makeSummary(PROJ_1, [])]);
    resolvePermission?.(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(schedule).not.toHaveBeenCalled();
    dispose();
  });

  it("immediately dismisses if an alert is acknowledged while native scheduleNotificationAsync is in flight", async () => {
    const configs = new Map<EnvironmentId, ServerConfig>([[ENV_A, makeServerConfig(true)]]);
    let emitA: ((summaries: ReadonlyArray<ProjectHubSummary>) => void) | undefined;
    let resolveSchedule: (() => void) | undefined;
    const schedule = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSchedule = resolve;
        }),
    );
    const dismiss = vi.fn(() => Promise.resolve());

    const dispose = startProjectHubNotificationCoordinator({
      getConnectedEnvironmentIds: () => [ENV_A],
      getServerConfigs: () => configs,
      subscribeTopology: () => () => {},
      subscribeSummaries: (_envId, onSummaries) => {
        emitA = onSummaries;
        return () => {};
      },
      resolveProjectTitle: () => "Devbox",
      adapter: {
        isSupportedPlatform: () => true,
        hasPermission: () => Promise.resolve(true),
        schedule,
        dismiss,
      },
    });

    const expectedId = projectHubNotificationIdentifier(ENV_A, PROJ_1, "race-ack");
    emitA?.([makeSummary(PROJ_1, [])]);
    emitA?.([makeSummary(PROJ_1, [makeAlert("race-ack", { seq: 1 })])]);
    await Promise.resolve();
    expect(schedule).toHaveBeenCalledTimes(1);

    // Alert is acknowledged while native schedule() is still pending.
    emitA?.([makeSummary(PROJ_1, [])]);
    const dismissCallsBeforeScheduleResolves = dismiss.mock.calls.length;
    expect(dismissCallsBeforeScheduleResolves).toBe(1);

    // Once schedule() resolves, coordinator must dismiss again to remove the late-scheduled notification.
    resolveSchedule?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(dismiss).toHaveBeenCalledTimes(2);
    expect(dismiss).toHaveBeenLastCalledWith(expectedId);
    dispose();
  });

  it("immediately dismisses if the environment disconnects while native scheduleNotificationAsync is in flight", async () => {
    let connectedIds: ReadonlyArray<EnvironmentId> = [ENV_A];
    const configs = new Map<EnvironmentId, ServerConfig>([[ENV_A, makeServerConfig(true)]]);
    const topologyListeners = new Set<() => void>();
    let emitA: ((summaries: ReadonlyArray<ProjectHubSummary>) => void) | undefined;
    let resolveSchedule: (() => void) | undefined;
    const schedule = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSchedule = resolve;
        }),
    );
    const dismiss = vi.fn(() => Promise.resolve());

    const dispose = startProjectHubNotificationCoordinator({
      getConnectedEnvironmentIds: () => connectedIds,
      getServerConfigs: () => configs,
      subscribeTopology: (onChange) => {
        topologyListeners.add(onChange);
        return () => {
          topologyListeners.delete(onChange);
        };
      },
      subscribeSummaries: (_envId, onSummaries) => {
        emitA = onSummaries;
        return () => {};
      },
      resolveProjectTitle: () => "Devbox",
      adapter: {
        isSupportedPlatform: () => true,
        hasPermission: () => Promise.resolve(true),
        schedule,
        dismiss,
      },
    });

    const expectedId = projectHubNotificationIdentifier(ENV_A, PROJ_1, "race-disconnect");
    emitA?.([makeSummary(PROJ_1, [])]);
    emitA?.([makeSummary(PROJ_1, [makeAlert("race-disconnect", { seq: 1 })])]);
    await Promise.resolve();
    expect(schedule).toHaveBeenCalledTimes(1);

    // Disconnect ENV_A while schedule() is in flight.
    connectedIds = [];
    for (const listener of topologyListeners) {
      listener();
    }
    expect(dismiss).toHaveBeenCalledTimes(1);

    // Even if ENV_A reconnects before schedule() finishes, generation mismatch triggers cleanup.
    connectedIds = [ENV_A];
    for (const listener of topologyListeners) {
      listener();
    }

    resolveSchedule?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(dismiss).toHaveBeenCalledTimes(2);
    expect(dismiss).toHaveBeenLastCalledWith(expectedId);
    dispose();
  });
});

describe("createExpoLocalNotificationAdapter", () => {
  it("cancels pending scheduled requests AND dismisses delivered notifications, isolating failures cleanly", async () => {
    const cancelScheduledNotificationAsync = vi.fn(() => Promise.resolve());
    const dismissNotificationAsync = vi.fn(() => Promise.resolve());
    const scheduleNotificationAsync = vi.fn(() => Promise.resolve("notif-1"));
    const getPermissionsAsync = vi.fn(() => Promise.resolve({ granted: true } as never));

    const adapter = createExpoLocalNotificationAdapter({
      platformOs: "ios",
      notifications: {
        getPermissionsAsync,
        scheduleNotificationAsync,
        cancelScheduledNotificationAsync,
        dismissNotificationAsync,
      },
    });

    expect(adapter.isSupportedPlatform()).toBe(true);
    expect(await adapter.hasPermission()).toBe(true);

    await adapter.schedule({
      identifier: "project-hub-outbox-1",
      title: "Hub: Build failed",
      body: "CI failed on main",
      data: { kind: "project-hub-outbox" },
    });
    expect(scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: "project-hub-outbox-1",
      content: {
        title: "Hub: Build failed",
        body: "CI failed on main",
        data: { kind: "project-hub-outbox" },
        sound: "default",
      },
      trigger: null,
    });

    await adapter.dismiss("project-hub-outbox-1");
    expect(cancelScheduledNotificationAsync).toHaveBeenCalledWith("project-hub-outbox-1");
    expect(dismissNotificationAsync).toHaveBeenCalledWith("project-hub-outbox-1");

    // Failure in cancelScheduledNotificationAsync must not prevent dismissNotificationAsync.
    cancelScheduledNotificationAsync.mockRejectedValueOnce(new Error("not scheduled"));
    await adapter.dismiss("project-hub-outbox-2");
    expect(dismissNotificationAsync).toHaveBeenCalledWith("project-hub-outbox-2");

    // Failure in dismissNotificationAsync must not prevent cancelScheduledNotificationAsync.
    dismissNotificationAsync.mockRejectedValueOnce(new Error("already dismissed"));
    await adapter.dismiss("project-hub-outbox-3");
    expect(cancelScheduledNotificationAsync).toHaveBeenCalledWith("project-hub-outbox-3");

    // Partial runtime with only cancelScheduledNotificationAsync still works cleanly.
    const cancelOnly = vi.fn(() => Promise.resolve());
    const partialAdapter = createExpoLocalNotificationAdapter({
      platformOs: "android",
      notifications: {
        getPermissionsAsync,
        scheduleNotificationAsync,
        cancelScheduledNotificationAsync: cancelOnly,
      },
    });
    await partialAdapter.schedule({
      identifier: "project-hub-outbox-4",
      title: "Hub: Ready",
      body: "Done",
      data: {},
    });
    expect(scheduleNotificationAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        identifier: "project-hub-outbox-4",
        trigger: { channelId: "agent-alerts" },
      }),
    );
    await partialAdapter.dismiss("project-hub-outbox-4");
    expect(cancelOnly).toHaveBeenCalledWith("project-hub-outbox-4");
  });
});
