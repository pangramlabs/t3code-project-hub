import { TurnItemId, MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGuestMessage } from "@t3tools/contracts/guestShare";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import type {
  ThreadFeedEntry,
  ThreadFeedMessage,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  applyCoordinatorFilterToThreadFeed,
  coordinatorAutomatedPromptRowIdForMessage,
  findMobileCoordinatorBackgroundGroupIdForMessage,
} from "./coordinatorThreadFeedFilter";
import type { ThreadFeedRow } from "./pending-thread-feed";

const THREAD_ID = ThreadId.make("thread-coord");
const SERVER_SYSTEM = { createdBy: "system" as const, creationSource: "server" as const };

function userEntry(
  id: string,
  text: string,
  extras?: Partial<ThreadFeedMessage>,
  createdAt = "2026-12-04T12:00:00Z",
): ThreadFeedEntry {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      attachments: [],
      runId: null,
      streaming: false,
      visibility: "local",
      sourceThreadId: THREAD_ID,
      createdAt,
      updatedAt: createdAt,
      ...extras,
    },
  };
}

function assistantEntry(
  id: string,
  text: string,
  extras?: Partial<ThreadFeedMessage>,
  createdAt = "2026-12-04T12:00:05Z",
): ThreadFeedEntry {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text,
      attachments: [],
      runId: RunId.make(`run-${id}`),
      streaming: false,
      visibility: "local",
      sourceThreadId: THREAD_ID,
      createdAt,
      updatedAt: createdAt,
      ...extras,
    },
  };
}

function notifyUserActivityEntry(id: string): ThreadFeedEntry {
  const item = {
    type: "dynamic_tool",
    toolName: "project_hub",
    input: { action: "notify_user", title: "Ready", body: "Needs approval" },
  } as unknown as OrchestrationV2TurnItem;
  return {
    type: "activity-group",
    id,
    createdAt: "2026-12-04T12:01:02Z",
    runId: RunId.make("run-notify"),
    activities: [
      {
        id,
        createdAt: "2026-12-04T12:01:02Z",
        runId: RunId.make("run-notify"),
        attemptId: null,
        summary: "project_hub",
        detail: null,
        canExpand: false,
        fetchesDetail: false,
        getFullDetail: () => null,
        getCopyText: () => "",
        icon: "wrench",
        logo: null,
        toolLike: true,
        prominent: false,
        status: "success",
        lifecycleStatus: "completed",
        workEntry: {
          id,
          createdAt: "2026-12-04T12:01:02Z",
          label: "project_hub",
          tone: "tool",
          structuredPayload: item,
        },
        projectedItem: {
          position: 1,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: id as never,
          item,
        },
      },
    ],
  };
}

describe("coordinatorThreadFeedFilter", () => {
  const bgInbox = (kind: string, payload: string) =>
    `<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [${kind}] (source=board:1, at=2026-12-04T12:00:00Z): ${payload}\n</project_inbox_batch>`;

  it("keeps all rows unchanged in All activity mode and collapses consecutive background turns in For me mode", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Ship #140", { runId: RunId.make("r-human") }),
      assistantEntry("a-human", "On it!", { runId: RunId.make("r-human") }),
      userEntry("u-bg-1", bgInbox("task_completed", '{"seq":1,"title":"A"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-bg-1"),
      }),
      assistantEntry("a-bg-1", "Noted.", { runId: RunId.make("r-bg-1") }),
      userEntry("u-bg-2", bgInbox("timer_fired", '{"title":"Tick"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-bg-2"),
      }),
      assistantEntry("a-bg-2", "No-op.", { runId: RunId.make("r-bg-2") }),
      userEntry("u-notified", bgInbox("task_failed", '{"seq":2,"title":"B"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("run-notify"),
      }),
      notifyUserActivityEntry("w-notify"),
      assistantEntry("a-notified", "Alerted you in Outbox.", { runId: RunId.make("run-notify") }),
    ];
    const guestPending: ThreadFeedRow = {
      type: "guest-pending",
      id: "guest-pending:g-1",
      createdAt: "2026-12-04T12:10:00Z",
      guestName: "Sam",
      message: { id: "g-1" } as ThreadGuestMessage,
    };
    const presentedFeed: ReadonlyArray<ThreadFeedRow> = [
      rawFeed[0]!,
      rawFeed[1]!,
      rawFeed[2]!,
      rawFeed[3]!,
      rawFeed[4]!,
      rawFeed[5]!,
      rawFeed[6]!,
      rawFeed[8]!,
      guestPending,
    ];

    expect(
      applyCoordinatorFilterToThreadFeed({
        rawFeed,
        presentedFeed,
        viewMode: "all",
        expandedGroupIds: new Set(),
      }),
    ).toBe(presentedFeed);

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-2",
      "u-notified",
      "a-notified",
      "guest-pending:g-1",
    ]);

    const groupRow = filtered[2];
    expect(groupRow?.type).toBe("coordinator-background-group");
    if (groupRow?.type === "coordinator-background-group") {
      expect(groupRow.turnCount).toBe(2);
      expect(groupRow.expanded).toBe(false);
      expect(groupRow.memberTurnIds).toEqual(["u-bg-1", "u-bg-2"]);
    }

    expect(findMobileCoordinatorBackgroundGroupIdForMessage(rawFeed, "a-bg-2")).toBe(
      "coordinator-bg-group:u-bg-2",
    );

    const expanded = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(["coordinator-bg-group:u-bg-2"]),
    });
    expect(expanded.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-2",
      "u-bg-1",
      "a-bg-1",
      "u-bg-2",
      "a-bg-2",
      "u-notified",
      "a-notified",
      "guest-pending:g-1",
    ]);

    // Prepending an older background turn preserves group ID and open state.
    const olderRawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-bg-0", bgInbox("timer_fired", '{"title":"Older tick"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-bg-0"),
      }),
      assistantEntry("a-bg-0", "Earlier.", { runId: RunId.make("r-bg-0") }),
      ...rawFeed.slice(2),
    ];
    const olderPresented: ReadonlyArray<ThreadFeedRow> = [
      olderRawFeed[0]!,
      olderRawFeed[1]!,
      ...presentedFeed.slice(2),
    ];
    const prepended = applyCoordinatorFilterToThreadFeed({
      rawFeed: olderRawFeed,
      presentedFeed: olderPresented,
      viewMode: "for_me",
      expandedGroupIds: new Set(["coordinator-bg-group:u-bg-2"]),
    });
    expect(prepended[0]).toMatchObject({
      type: "coordinator-background-group",
      groupId: "coordinator-bg-group:u-bg-2",
      turnCount: 3,
      expanded: true,
    });
    expect(prepended.map((row) => row.id)).toContain("u-bg-0");
    expect(prepended.map((row) => row.id)).toContain("u-bg-2");
  });

  it("keeps an active/streaming background turn visible in For me mode until it settles", () => {
    const liveRunId = RunId.make("run-bg-live");
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Keep going", { runId: RunId.make("r-human") }),
      assistantEntry("a-human", "On it.", { runId: RunId.make("r-human") }),
      userEntry("u-bg-live", bgInbox("timer_fired", '{"title":"Heartbeat"}'), {
        ...SERVER_SYSTEM,
        runId: liveRunId,
      }),
      assistantEntry("a-bg-live", "Working...", { runId: liveRunId, streaming: true }),
    ];

    const whileActive = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
      unsettledRunId: liveRunId,
    });
    expect(whileActive.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "u-bg-live",
      "a-bg-live",
    ]);

    const settledFeed = rawFeed.map((entry) =>
      entry.type === "message" && entry.id === "a-bg-live"
        ? { ...entry, message: { ...entry.message, streaming: false } }
        : entry,
    );
    const onceSettled = applyCoordinatorFilterToThreadFeed({
      rawFeed: settledFeed,
      presentedFeed: settledFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
      unsettledRunId: null,
    });
    expect(onceSettled.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-live",
    ]);
  });

  it("never hides a human turn's reply when a quiet inbox batch steers the same run", () => {
    const humanRunId = RunId.make("run-human-steer");
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Ship the mobile release", {
        createdBy: "user",
        creationSource: "mobile",
        runId: humanRunId,
      }),
      userEntry("u-inbox-steer", bgInbox("timer_fired", '{"title":"Heartbeat"}'), {
        ...SERVER_SYSTEM,
        runId: humanRunId,
        inputIntent: "steer",
      }),
      assistantEntry("a-human-reply", "Mobile release shipped!", { runId: humanRunId }),
    ];

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual(["u-human", "u-inbox-steer", "a-human-reply"]);
  });

  it("never collapses a human message that pastes <project_inbox_batch> tags", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-paste", bgInbox("timer_fired", '{"title":"Pasted"}'), {
        createdBy: "user",
        creationSource: "mobile",
        runId: RunId.make("r-paste"),
      }),
      assistantEntry("a-paste", "Got it.", { runId: RunId.make("r-paste") }),
    ];
    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual(["u-paste", "a-paste"]);
  });

  it("keeps the collapsed pill visible when every turn is background", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-bg-only", bgInbox("dream_completed", '{"summary":"Merged notes"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-dream"),
      }),
      assistantEntry("a-bg-only", "Done.", { runId: RunId.make("r-dream") }),
    ];
    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe("coordinator-bg-group:u-bg-only");
  });

  it("collapses quiet structured delegated_task notification runs while preserving active, steered, notify_user, and send_to_user runs", () => {
    const delegatedNotificationEntry = (
      id: string,
      runId: RunId,
      taskIds: ReadonlyArray<NodeId>,
      summary: string,
      createdAt: string,
    ): ThreadFeedEntry => {
      const item = {
        type: "notification",
        id,
        runId,
        source: { kind: "delegated_task", taskIds },
        outcome: "completed",
        summary,
      } as unknown as OrchestrationV2TurnItem;
      return {
        type: "activity-group",
        id,
        createdAt,
        runId,
        activities: [
          {
            id,
            createdAt,
            runId,
            attemptId: null,
            summary,
            detail: null,
            canExpand: false,
            fetchesDetail: false,
            getFullDetail: () => null,
            getCopyText: () => summary,
            icon: "agent",
            logo: null,
            toolLike: false,
            prominent: false,
            status: "success",
            lifecycleStatus: "completed",
            workEntry: {
              id,
              createdAt,
              label: summary,
              tone: "info",
              itemType: "notification",
              structuredPayload: item,
            },
            projectedItem: {
              position: 1,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: id as never,
              item,
            },
          },
        ],
      };
    };

    const humanRunId = RunId.make("run-mobile-human");
    const quietWakeRunId = RunId.make("run-mobile-wake-quiet");
    const notifyWakeRunId = RunId.make("run-mobile-wake-notify");
    const sentWakeRunId = RunId.make("run-mobile-wake-sent");
    const activeWakeRunId = RunId.make("run-mobile-wake-active");

    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Kick off checks", {
        createdBy: "user",
        creationSource: "mobile",
        runId: humanRunId,
      }),
      assistantEntry("a-human", "Started workers.", { runId: humanRunId }),
      // Steered into the human run -> stays visible.
      delegatedNotificationEntry(
        "notif-steered",
        humanRunId,
        [NodeId.make("node:delegated-task:steer")],
        'Delegated task "Lint" finished',
        "2026-12-04T12:00:10Z",
      ),
      assistantEntry("a-steered", "Lint passed.", { runId: humanRunId }),
      // Quiet delegated completion in its own run -> collapses in For me.
      delegatedNotificationEntry(
        "notif-quiet",
        quietWakeRunId,
        [NodeId.make("node:delegated-task:1"), NodeId.make("node:delegated-task:2")],
        "2 delegated tasks finished: Build web, Build mobile",
        "2026-12-04T12:02:00Z",
      ),
      assistantEntry("a-quiet", "Logged silently.", { runId: quietWakeRunId }),
      // Delegated completion calling notify_user -> stays visible.
      delegatedNotificationEntry(
        "notif-notify",
        notifyWakeRunId,
        [NodeId.make("node:delegated-task:3")],
        'Delegated task "Audit" finished',
        "2026-12-04T12:03:00Z",
      ),
      notifyUserActivityEntry("w-notify"),
      assistantEntry("a-notify", "Alerted in Outbox.", { runId: notifyWakeRunId }),
      // Delegated completion using send_to_user -> stays visible.
      delegatedNotificationEntry(
        "notif-sent",
        sentWakeRunId,
        [NodeId.make("node:delegated-task:4")],
        'Delegated task "Draft notes" finished',
        "2026-12-04T12:04:00Z",
      ),
      {
        type: "sent-message",
        id: "sent-msg-1",
        itemId: TurnItemId.make("sent-msg-1"),
        createdAt: "2026-12-04T12:04:02Z",
        runId: sentWakeRunId,
        text: "Release notes draft ready.",
      },
      assistantEntry("a-sent", "Sent above.", { runId: sentWakeRunId }),
      // Active delegated completion -> stays visible while running.
      delegatedNotificationEntry(
        "notif-active",
        activeWakeRunId,
        [NodeId.make("node:delegated-task:5")],
        'Delegated task "E2E" finished',
        "2026-12-04T12:05:00Z",
      ),
      assistantEntry("a-active", "Checking E2E...", { runId: activeWakeRunId, streaming: true }),
    ];

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
      unsettledRunId: activeWakeRunId,
    });

    const ids = filtered.map((row) => row.id);
    expect(ids).toContain("u-human");
    expect(ids).toContain("notif-steered");
    expect(ids).toContain("a-steered");
    expect(ids).toContain("coordinator-bg-group:notif-quiet");
    expect(ids).not.toContain("notif-quiet");
    expect(ids).not.toContain("a-quiet");
    expect(ids).toContain("notif-notify");
    expect(ids).toContain("a-notify");
    expect(ids).toContain("notif-sent");
    expect(ids).toContain("sent-msg-1");
    expect(ids).toContain("a-sent");
    expect(ids).toContain("notif-active");
    expect(ids).toContain("a-active");

    const groupRow = filtered.find((row) => row.type === "coordinator-background-group");
    expect(groupRow).toMatchObject({
      groupId: "coordinator-bg-group:notif-quiet",
      turnCount: 1,
      eventCount: 2,
      breakdown: [{ category: "delegated_wake", count: 2 }],
    });
  });

  it("preserves quiet inbox runs in For me mode when they emit a sent-message row", () => {
    const sentRunId = RunId.make("run-mobile-inbox-sent");
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-inbox-sent", bgInbox("timer_fired", '{"title":"Digest"}'), {
        ...SERVER_SYSTEM,
        runId: sentRunId,
      }),
      {
        type: "sent-message",
        id: "sent-digest-1",
        itemId: TurnItemId.make("sent-digest-1"),
        createdAt: "2026-12-04T12:00:02Z",
        runId: sentRunId,
        text: "Morning digest ready.",
      },
      assistantEntry("a-inbox-sent", "Sent digest.", { runId: sentRunId }),
    ];

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual([
      "u-inbox-sent",
      "sent-digest-1",
      "a-inbox-sent",
    ]);
  });

  it("preserves quiet inbox and delegated wake runs in For me mode when they emit an html-render row, while collapsing artifact-only and failed render runs", () => {
    const artifactRunId = RunId.make("run-mobile-artifact");
    const failedRenderRunId = RunId.make("run-mobile-render-fail");
    const inboxRenderRunId = RunId.make("run-mobile-inbox-render");
    const wakeRenderRunId = RunId.make("run-mobile-wake-render");
    const wakeNotifItem = {
      type: "notification",
      id: "notif-mobile-wake-render",
      runId: wakeRenderRunId,
      source: { kind: "delegated_task", taskIds: [NodeId.make("node:delegated-task:m-1")] },
      outcome: "completed",
      summary: 'Delegated task "Render chart" finished',
    } as unknown as OrchestrationV2TurnItem;
    const failedRenderItem = {
      type: "dynamic_tool",
      status: "failed",
      toolName: "mcp__t3-code__html_render",
      input: { title: "Broken" },
      output: { isError: true, error: "Bad HTML" },
    } as unknown as OrchestrationV2TurnItem;
    const artifactItem = {
      type: "dynamic_tool",
      status: "completed",
      toolName: "project_artifact",
      input: { action: "publish", slug: "notes" },
    } as unknown as OrchestrationV2TurnItem;

    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-artifact", bgInbox("task_completed", '{"seq":1,"title":"Notes"}'), {
        ...SERVER_SYSTEM,
        runId: artifactRunId,
      }),
      {
        type: "activity-group",
        id: "w-artifact",
        createdAt: "2026-12-04T12:00:01Z",
        runId: artifactRunId,
        activities: [
          {
            id: "w-artifact",
            createdAt: "2026-12-04T12:00:01Z",
            runId: artifactRunId,
            attemptId: null,
            summary: "project_artifact",
            detail: null,
            canExpand: false,
            fetchesDetail: false,
            getFullDetail: () => null,
            getCopyText: () => "",
            icon: "wrench",
            logo: null,
            toolLike: true,
            prominent: false,
            status: "success",
            lifecycleStatus: "completed",
            workEntry: {
              id: "w-artifact",
              createdAt: "2026-12-04T12:00:01Z",
              label: "project_artifact",
              tone: "tool",
              structuredPayload: artifactItem,
            },
            projectedItem: {
              position: 1,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: "w-artifact" as never,
              item: artifactItem,
            },
          },
        ],
      },
      assistantEntry("a-artifact", "Saved artifact.", { runId: artifactRunId }),
      userEntry("u-failed-render", bgInbox("timer_fired", '{"title":"Retry"}'), {
        ...SERVER_SYSTEM,
        runId: failedRenderRunId,
      }),
      {
        type: "activity-group",
        id: "w-failed-render",
        createdAt: "2026-12-04T12:01:01Z",
        runId: failedRenderRunId,
        activities: [
          {
            id: "w-failed-render",
            createdAt: "2026-12-04T12:01:01Z",
            runId: failedRenderRunId,
            attemptId: null,
            summary: "html_render",
            detail: null,
            canExpand: false,
            fetchesDetail: false,
            getFullDetail: () => null,
            getCopyText: () => "",
            icon: "wrench",
            logo: null,
            toolLike: true,
            prominent: false,
            status: "failure",
            lifecycleStatus: "failed",
            workEntry: {
              id: "w-failed-render",
              createdAt: "2026-12-04T12:01:01Z",
              label: "html_render",
              tone: "error",
              structuredPayload: failedRenderItem,
            },
            projectedItem: {
              position: 2,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: "w-failed-render" as never,
              item: failedRenderItem,
            },
          },
        ],
      },
      assistantEntry("a-failed-render", "Render failed.", { runId: failedRenderRunId }),
      userEntry("u-inbox-render", bgInbox("task_completed", '{"seq":2,"title":"Chart"}'), {
        ...SERVER_SYSTEM,
        runId: inboxRenderRunId,
      }),
      {
        type: "html-render",
        itemId: "html-render-mobile-1" as never,
        id: "html-render-mobile-1",
        createdAt: "2026-12-04T12:02:02Z",
        runId: inboxRenderRunId,
        render: { attachmentId: "att-mobile-1", title: "Dashboard", height: 320 },
      },
      assistantEntry("a-inbox-render", "Chart shown above.", { runId: inboxRenderRunId }),
      {
        type: "activity-group",
        id: "notif-mobile-wake-render",
        createdAt: "2026-12-04T12:03:00Z",
        runId: wakeRenderRunId,
        activities: [
          {
            id: "notif-mobile-wake-render",
            createdAt: "2026-12-04T12:03:00Z",
            runId: wakeRenderRunId,
            attemptId: null,
            summary: 'Delegated task "Render chart" finished',
            detail: null,
            canExpand: false,
            fetchesDetail: false,
            getFullDetail: () => null,
            getCopyText: () => 'Delegated task "Render chart" finished',
            icon: "agent",
            logo: null,
            toolLike: false,
            prominent: false,
            status: "success",
            lifecycleStatus: "completed",
            workEntry: {
              id: "notif-mobile-wake-render",
              createdAt: "2026-12-04T12:03:00Z",
              label: 'Delegated task "Render chart" finished',
              tone: "info",
              itemType: "notification",
              structuredPayload: wakeNotifItem,
            },
            projectedItem: {
              position: 3,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: "notif-mobile-wake-render" as never,
              item: wakeNotifItem,
            },
          },
        ],
      },
      {
        type: "html-render",
        itemId: "html-render-mobile-2" as never,
        id: "html-render-mobile-2",
        createdAt: "2026-12-04T12:03:02Z",
        runId: wakeRenderRunId,
        render: { attachmentId: "att-mobile-2", title: "Worker Dashboard", height: 360 },
      },
      assistantEntry("a-wake-render", "Worker visual ready.", { runId: wakeRenderRunId }),
    ];

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual([
      "coordinator-bg-group:u-failed-render",
      "u-inbox-render",
      "html-render-mobile-1",
      "a-inbox-render",
      "notif-mobile-wake-render",
      "html-render-mobile-2",
      "a-wake-render",
    ]);
  });

  it("resolves folded Coordinator automated prompt row IDs for jump-to-message expansion", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Hello", { createdBy: "user", creationSource: "mobile" }),
      userEntry("u-inbox", bgInbox("timer_fired", '{"title":"Heartbeat"}'), {
        ...SERVER_SYSTEM,
      }),
    ];
    expect(coordinatorAutomatedPromptRowIdForMessage(rawFeed, "u-inbox")).toBe(
      "coordinator-prompt:u-inbox",
    );
    expect(coordinatorAutomatedPromptRowIdForMessage(rawFeed, "u-human")).toBeNull();
    expect(coordinatorAutomatedPromptRowIdForMessage(rawFeed, "missing")).toBeNull();
  });

  it("keeps a separate non-delegated notification run visible after a quiet delegated wake", () => {
    const quietWakeRunId = RunId.make("run-mobile-quiet-wake");
    const prWatchRunId = RunId.make("run-mobile-pr-watch");
    const makeNotificationGroup = (
      id: string,
      runId: RunId,
      source: Record<string, unknown>,
      summary: string,
      createdAt: string,
    ): ThreadFeedEntry => {
      const item = {
        type: "notification",
        id,
        runId,
        source,
        outcome: "completed",
        summary,
      } as unknown as OrchestrationV2TurnItem;
      return {
        type: "activity-group",
        id,
        createdAt,
        runId,
        activities: [
          {
            id,
            createdAt,
            runId,
            attemptId: null,
            summary,
            detail: null,
            canExpand: false,
            fetchesDetail: false,
            getFullDetail: () => null,
            getCopyText: () => summary,
            icon: "agent",
            logo: null,
            toolLike: false,
            prominent: false,
            status: "success",
            lifecycleStatus: "completed",
            workEntry: {
              id,
              createdAt,
              label: summary,
              tone: "info",
              itemType: "notification",
              structuredPayload: item,
            },
            projectedItem: {
              position: 1,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: id as never,
              item,
            },
          },
        ],
      };
    };

    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      makeNotificationGroup(
        "notif-wake",
        quietWakeRunId,
        { kind: "delegated_task", taskIds: [NodeId.make("task-1")] },
        'Delegated task "Lint" finished',
        "2026-12-04T12:00:00Z",
      ),
      assistantEntry("a-wake", "Logged quietly.", {
        runId: quietWakeRunId,
        createdAt: "2026-12-04T12:00:01Z",
      }),
      makeNotificationGroup(
        "notif-pr",
        prWatchRunId,
        { kind: "pull_request_watch", prNumber: 42 },
        "PR watch stopped",
        "2026-12-04T12:01:00Z",
      ),
      assistantEntry("a-pr", "PR #42 watch stopped because it merged.", {
        runId: prWatchRunId,
        createdAt: "2026-12-04T12:01:01Z",
      }),
    ];

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual([
      "coordinator-bg-group:notif-wake",
      "notif-pr",
      "a-pr",
    ]);
  });
});
