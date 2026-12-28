import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as FcmDeliveries from "./FcmDeliveries.ts";
import { androidActivityData, fitFcmData } from "./fcmPayloads.ts";
import { makeAggregateState } from "./agentActivityAggregate.ts";

const aggregateFor = (states: ReadonlyArray<RelayAgentActivityState>) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Fix notifications",
  phase: "running",
  headline: "Working",
  modelTitle: "Codex",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

it("emits structured activity_children fields and shrinks titles within the FCM 3800-byte budget without corrupting counts", () => {
  const withChildren: RelayAgentActivityState = {
    ...state,
    threadTitle: "Coordinator · Project",
    children: {
      activeCount: 3,
      titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
      waitingCount: 1,
      waitingRequestIds: ["req-1"],
    },
  };
  const payload = androidActivityData(aggregateFor([withChildren]));
  expect(payload).toMatchObject({
    activity_children_active_0: "3",
    activity_children_waiting_0: "1",
    activity_children_titles_0: "#72 (desktop self-update)\t#65 (i18n regen)",
  });
  expect(payload).not.toHaveProperty("activity_children_0");
  const fitted = fitFcmData({
    ...payload,
    device_id: "x".repeat(3300),
    activity_children_titles_0: `${"🚀".repeat(120)}\t${"界".repeat(120)}`,
  });
  expect(new TextEncoder().encode(encodeJson(fitted)).length).toBeLessThanOrEqual(3800);
  expect(fitted.activity_children_active_0).toBe("3");
  expect(fitted.activity_children_waiting_0).toBe("1");
  expect(fitted.activity_children_titles_0?.split("\t")).toHaveLength(2);
});

it("alerts Android when a newly waiting child appears under an already-waiting coordinator", () => {
  const coordinatorWaiting: RelayAgentActivityState = {
    ...state,
    phase: "waiting_for_input",
    threadTitle: "Coordinator · Project",
    children: {
      activeCount: 2,
      titles: ["Worker A", "Worker B"],
      waitingCount: 0,
    },
  };
  const childWaiting: RelayAgentActivityState = {
    ...coordinatorWaiting,
    children: {
      activeCount: 2,
      titles: ["Worker A", "Worker B"],
      waitingCount: 1,
      waitingRequestIds: ["req-worker-a"],
    },
  };
  const alert = FcmDeliveries.androidAlertForAggregate({
    previousAggregate: aggregateFor([coordinatorWaiting]),
    nextAggregate: aggregateFor([childWaiting]),
    preferences,
    nowMs: 0,
  });
  expect(alert).not.toBeNull();
  expect(alert?.alert_id).toContain("req-worker-a");

  // An 11th waiting worker whose ID sorts past the 10-ID cap bumps waitingCount 10 -> 11:
  // both aggregate transition alerts and notification-only state alerts get a fresh alert_id.
  const tenIds = Array.from({ length: 10 }, (_, i) => `req-${String(i).padStart(2, "0")}`);
  const tenWaiting: RelayAgentActivityState = {
    ...coordinatorWaiting,
    children: {
      activeCount: 10,
      titles: ["Worker 0", "Worker 1", "Worker 2"],
      waitingCount: 10,
      waitingRequestIds: tenIds,
    },
  };
  const elevenWaiting: RelayAgentActivityState = {
    ...coordinatorWaiting,
    children: {
      activeCount: 11,
      titles: ["Worker 0", "Worker 1", "Worker 2"],
      waitingCount: 11,
      waitingRequestIds: tenIds,
    },
  };
  const eleventhAggAlert = FcmDeliveries.androidAlertForAggregate({
    previousAggregate: aggregateFor([tenWaiting]),
    nextAggregate: aggregateFor([elevenWaiting]),
    preferences,
    nowMs: 0,
  });
  expect(eleventhAggAlert).not.toBeNull();
  const tenthStateAlert = FcmDeliveries.androidAlertForState(tenWaiting, preferences, 0);
  const eleventhStateAlert = FcmDeliveries.androidAlertForState(elevenWaiting, preferences, 0);
  expect(eleventhStateAlert?.alert_id).not.toBe(tenthStateAlert?.alert_id);
  expect(
    FcmDeliveries.androidAlertForAggregate({
      previousAggregate: aggregateFor([childWaiting]),
      nextAggregate: aggregateFor([childWaiting]),
      preferences,
      nowMs: 0,
    }),
  ).toBeNull();
});

it("surfaces rich summaries in Android alerts and ongoing activity_summary fields within FCM budget", () => {
  const completed: RelayAgentActivityState = {
    ...state,
    phase: "completed",
    headline: "Agent finished",
    detail: "Auth middleware refactored; 14/14 tests pass",
  };
  const stateAlert = FcmDeliveries.androidAlertForState(completed, preferences, 0);
  expect(stateAlert?.alert_title).toBe("Fix notifications");
  expect(stateAlert?.alert_body).toBe("Project · Auth middleware refactored; 14/14 tests pass");

  const payload = androidActivityData(aggregateFor([completed]));
  expect(payload).toMatchObject({
    activity_line_0: "Done\tFix notifications\tProject",
    activity_summary_0: "Auth middleware refactored; 14/14 tests pass",
    activity_body: "Done: Fix notifications · Auth middleware refactored; 14/14 tests pass",
  });

  const fitted = fitFcmData({
    ...payload,
    device_id: "x".repeat(3300),
    activity_summary_0: "界".repeat(200),
  });
  expect(new TextEncoder().encode(encodeJson(fitted)).length).toBeLessThanOrEqual(3800);
});
