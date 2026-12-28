import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";

import { agentActivityWidgetTimeline } from "./agentActivityWidgetTimeline";

const now = Date.parse("2026-10-18T10:00:00.000Z");

type Row = RelayAgentActivityAggregateState["activities"][number];

function row(phase: Row["phase"], status: string): Row {
  return {
    environmentId: "env-1" as EnvironmentId,
    threadId: `thread-${phase}` as ThreadId,
    projectTitle: "t3code",
    threadTitle: `Thread ${phase}`,
    modelTitle: "GPT-5.5",
    phase,
    status,
    updatedAt: "2026-10-18T09:59:00.000Z",
    deepLink: `/threads/env-1/thread-${phase}`,
  };
}

function aggregate(activities: ReadonlyArray<Row>): RelayAgentActivityAggregateState {
  return {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activities.length,
    updatedAt: "2026-10-18T09:59:00.000Z",
    activities,
  };
}

describe("agentActivityWidgetTimeline", () => {
  it("populates translated childrenLabels and clears children on the stale entry", () => {
    const withChildren: Row = {
      ...row("running", "Working"),
      children: {
        activeCount: 3,
        titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
        waitingCount: 1,
      },
    };
    const timeline = agentActivityWidgetTimeline(
      { kind: "snapshot", aggregate: aggregate([withChildren]) },
      now,
    );
    expect(timeline).toHaveLength(2);
    expect(timeline[0]?.props.text?.childrenLabels).toEqual({
      "3:1": "3 agents · 1 waiting",
    });
    expect(timeline[0]?.props.text?.childrenTemplates).toMatchObject({
      locale: "en",
      working: {
        one: "{count} agent working",
        other: "{count} agents working",
      },
      waiting: {
        one: "{count} agent waiting",
        other: "{count} agents waiting",
      },
      mixed: {
        "other:one": "{activeCount} agents · {waitingCount} waiting",
      },
    });
    expect(timeline[0]?.props.activities[0]?.children).toEqual(withChildren.children);
    expect(timeline[1]?.props.activities[0]?.children).toBeUndefined();
  });

  it("passes row.summary through to live timeline entries and strips it only on stale in-flight rows", () => {
    const runningRow: Row = {
      ...row("running", "Working"),
      summary: "Running step 2/4",
    };
    const completedRow: Row = {
      ...row("completed", "Done"),
      summary: "Auth middleware refactored; 14/14 tests pass",
    };
    const timeline = agentActivityWidgetTimeline(
      { kind: "snapshot", aggregate: aggregate([runningRow, completedRow]) },
      now,
    );
    expect(timeline).toHaveLength(2);
    expect(timeline[0]?.props.activities[0]?.summary).toBe("Running step 2/4");
    expect(timeline[0]?.props.activities[1]?.summary).toBe(
      "Auth middleware refactored; 14/14 tests pass",
    );
    expect(timeline[1]?.props.activities[0]?.summary).toBeUndefined();
    expect(timeline[1]?.props.activities[1]?.summary).toBe(
      "Auth middleware refactored; 14/14 tests pass",
    );
  });
});
