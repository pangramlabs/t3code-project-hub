import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  ProjectHubRequestError,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
  type ProjectHubTimer,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import {
  buildOutboxSnapshotSignature,
  compareOutboxMessagesDesc,
  findReviewCappedTaskForOutboxMessage,
  isCustomOutboxAnswer,
  isLongCoordinatorQuestionBody,
  isLongOutboxBody,
  isProjectHubOutboxFilterTruncated,
  matchesProjectHubOutboxFilter,
  mergePagedOutboxMessages,
  openOutboxQuestions,
  outboxAnswerStaleCode,
  outboxMessageAnswerRevision,
  outboxQuestionChoices,
  overlayLocalOutboxUpdates,
  refreshPagedOutboxWindow,
  resolveProjectHubOutboxCounts,
  selectInMotionTasks,
  selectNextScheduledTimer,
  selectRecentlyHandledOutbox,
  summarizeOutboxBodyPreview,
} from "./projectHubOutboxQuestions.ts";

const message = (overrides: Partial<ProjectOutboxMessage>): ProjectOutboxMessage => ({
  id: "m1",
  projectId: "p1" as ProjectId,
  level: "attention",
  title: "Ship now?",
  body: "",
  dedupeKey: null,
  sourceRunId: null,
  relatedTaskId: null,
  relatedArtifactId: null,
  status: "delivered",
  createdAt: "2026-11-29T10:00:00.000Z",
  deliveredAt: "2026-11-29T10:00:00.000Z",
  readAt: null,
  ...overrides,
});

const options = [
  { id: "now", label: "Ship now", recommended: true },
  { id: "later", label: "Later" },
];

describe("outboxQuestionChoices", () => {
  it("marks the answered option and keeps the others selectable", () => {
    const choices = outboxQuestionChoices(
      message({
        options,
        answer: { optionId: "later", label: "Later", answeredAt: "2026-11-29T10:05:00.000Z" },
      }),
    );
    expect(choices.map((choice) => [choice.id, choice.selected])).toEqual([
      ["now", false],
      ["later", true],
    ]);
  });

  it("returns no choices for a plain notification", () => {
    expect(outboxQuestionChoices(message({}))).toEqual([]);
  });

  it("leaves canned choices unselected when answered via free-form Other reply", () => {
    const answer = {
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      label: "Let's discuss tradeoffs first",
      answeredAt: "2026-11-29T10:05:00.000Z",
    };
    const choices = outboxQuestionChoices(message({ options, answer }));
    expect(choices.every((choice) => !choice.selected)).toBe(true);
    expect(isCustomOutboxAnswer(answer)).toBe(true);
    expect(isCustomOutboxAnswer({ optionId: "now" })).toBe(false);
    expect(isCustomOutboxAnswer(null)).toBe(false);
  });

  it("uses explicit isCustom to distinguish a legacy __other__ canned option from a custom reply", () => {
    const legacyOptions = [
      { id: PROJECT_OUTBOX_OTHER_OPTION_ID, label: "Legacy other option" },
      { id: "keep", label: "Keep" },
    ];
    const cannedAnswer = {
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      label: "Legacy other option",
      answeredAt: "2026-11-29T10:05:00.000Z",
      isCustom: false,
    };
    expect(isCustomOutboxAnswer(cannedAnswer)).toBe(false);
    expect(
      outboxQuestionChoices(message({ options: legacyOptions, answer: cannedAnswer })).map(
        (choice) => [choice.id, choice.selected],
      ),
    ).toEqual([
      [PROJECT_OUTBOX_OTHER_OPTION_ID, true],
      ["keep", false],
    ]);

    const customAnswer = {
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      label: "Write a custom reply instead",
      answeredAt: "2026-11-29T10:06:00.000Z",
      isCustom: true,
    };
    expect(isCustomOutboxAnswer(customAnswer)).toBe(true);
    expect(
      outboxQuestionChoices(message({ options: legacyOptions, answer: customAnswer })).every(
        (choice) => !choice.selected,
      ),
    ).toBe(true);
  });
});

describe("openOutboxQuestions", () => {
  it("keeps unanswered, undismissed questions, newest first", () => {
    const open = openOutboxQuestions([
      message({ id: "old", options, createdAt: "2026-11-29T09:00:00.000Z" }),
      message({ id: "plain" }),
      message({
        id: "answered",
        options,
        answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:01:00.000Z" },
      }),
      message({
        id: "answered-other",
        options,
        answer: {
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          label: "Hold until we talk",
          answeredAt: "2026-11-29T10:02:00.000Z",
        },
      }),
      message({ id: "dismissed", options, status: "dismissed" }),
      message({ id: "new", options, createdAt: "2026-11-29T11:00:00.000Z" }),
    ]);
    expect(open.map((item) => item.id)).toEqual(["new", "old"]);
  });

  it("retains answered or dismissed questions when their id is in retainedMessageIds", () => {
    const retained = openOutboxQuestions(
      [
        message({
          id: "answered",
          options,
          createdAt: "2026-11-29T10:01:00.000Z",
          answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:02:00.000Z" },
        }),
        message({
          id: "dismissed",
          options,
          createdAt: "2026-11-29T10:03:00.000Z",
          status: "dismissed",
        }),
        message({ id: "plain", createdAt: "2026-11-29T10:04:00.000Z" }),
      ],
      new Set(["answered", "dismissed", "plain"]),
    );
    expect(retained.map((item) => item.id)).toEqual(["dismissed", "answered"]);
  });
});

describe("outbox body length heuristics", () => {
  it("flags long Overview briefs by character length or line count", () => {
    expect(isLongOutboxBody("Short update.")).toBe(false);
    expect(isLongOutboxBody("a".repeat(281))).toBe(true);
    expect(isLongOutboxBody("1\n2\n3\n4\n5\n6")).toBe(true);
    expect(isLongOutboxBody("1\n2\n3\n4")).toBe(false);
  });

  it("flags long Coordinator banner question bodies", () => {
    expect(isLongCoordinatorQuestionBody("Two options here.")).toBe(false);
    expect(isLongCoordinatorQuestionBody("b".repeat(181))).toBe(true);
    expect(isLongCoordinatorQuestionBody("line1\nline2\nline3\nline4")).toBe(true);
  });
});

describe("outbox optimistic revision helpers", () => {
  it("resolves answerRevision explicitly and defaults unanswered legacy messages to 0", () => {
    expect(outboxMessageAnswerRevision({ answer: null, answerRevision: 0 })).toBe(0);
    expect(
      outboxMessageAnswerRevision({
        answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:05:00.000Z" },
        answerRevision: 3,
      }),
    ).toBe(3);
    expect(outboxMessageAnswerRevision({ answer: null })).toBe(0);
    expect(
      outboxMessageAnswerRevision({
        answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:05:00.000Z" },
      }),
    ).toBeUndefined();
  });

  it("extracts conflict and not_found codes from ProjectHubRequestError causes", () => {
    expect(
      outboxAnswerStaleCode(
        Cause.fail(new ProjectHubRequestError({ code: "conflict", message: "already answered" })),
      ),
    ).toBe("conflict");
    expect(
      outboxAnswerStaleCode(
        Cause.fail(new ProjectHubRequestError({ code: "not_found", message: "dismissed" })),
      ),
    ).toBe("not_found");
    expect(
      outboxAnswerStaleCode(
        Cause.fail(new ProjectHubRequestError({ code: "internal", message: "boom" })),
      ),
    ).toBeNull();
    expect(outboxAnswerStaleCode(Cause.fail(new Error("network")))).toBeNull();
  });
});

describe("outbox exact counts and paged merge helpers", () => {
  it("prefers authoritative server outboxCounts and falls back to snapshot.outbox on older hosts", () => {
    const serverCounts = {
      total: 180,
      unread: 115,
      urgentUnread: 4,
      pending: 2,
      delivered: 115,
      read: 50,
      dismissed: 10,
      suppressed: 3,
    };
    expect(
      resolveProjectHubOutboxCounts({
        outbox: [message({ id: "m1", status: "delivered", level: "attention" })],
        outboxCounts: serverCounts,
      }),
    ).toEqual(serverCounts);

    expect(
      resolveProjectHubOutboxCounts({
        outbox: [
          message({ id: "m1", status: "delivered", level: "urgent" }),
          message({ id: "m2", status: "delivered", level: "attention" }),
          message({ id: "m3", status: "pending", level: "digest" }),
          message({ id: "m4", status: "read", level: "attention" }),
          message({ id: "m5", status: "dismissed", level: "attention" }),
          message({ id: "m6", status: "suppressed", level: "silent" }),
        ],
      }),
    ).toEqual({
      total: 6,
      unread: 2,
      urgentUnread: 1,
      pending: 1,
      delivered: 2,
      read: 1,
      dismissed: 1,
      suppressed: 1,
    });
  });

  it("detects when the active outbox filter is truncated beyond snapshot.outbox", () => {
    const boundedSnapshot = {
      outbox: [
        message({ id: "m1", status: "delivered", level: "attention" }),
        message({ id: "m2", status: "read", level: "attention" }),
      ],
      outboxCounts: {
        total: 120,
        unread: 110,
        urgentUnread: 0,
        pending: 0,
        delivered: 110,
        read: 10,
        dismissed: 0,
        suppressed: 0,
      },
    };
    expect(isProjectHubOutboxFilterTruncated(boundedSnapshot, "all")).toBe(true);
    expect(isProjectHubOutboxFilterTruncated(boundedSnapshot, "unread")).toBe(true);
    expect(isProjectHubOutboxFilterTruncated(boundedSnapshot, "urgent")).toBe(true);

    // Unread is NOT truncated when all delivered non-silent items fit in snapshot.outbox, even if pending or All exceed it.
    const onlyAllTruncated = {
      outbox: [
        message({ id: "m1", status: "delivered", level: "attention" }),
        message({ id: "m2", status: "read", level: "attention" }),
      ],
      outboxCounts: {
        total: 82,
        unread: 1,
        urgentUnread: 0,
        pending: 2,
        delivered: 1,
        read: 79,
        dismissed: 0,
        suppressed: 0,
      },
    };
    expect(isProjectHubOutboxFilterTruncated(onlyAllTruncated, "unread")).toBe(false);
    expect(isProjectHubOutboxFilterTruncated(onlyAllTruncated, "all")).toBe(true);

    // Unread filter predicate matches counts.unread: delivered + non-silent only (excludes pending and silent).
    expect(
      matchesProjectHubOutboxFilter({ status: "delivered", level: "attention" }, "unread"),
    ).toBe(true);
    expect(matchesProjectHubOutboxFilter({ status: "delivered", level: "digest" }, "unread")).toBe(
      true,
    );
    expect(matchesProjectHubOutboxFilter({ status: "delivered", level: "urgent" }, "unread")).toBe(
      true,
    );
    expect(matchesProjectHubOutboxFilter({ status: "delivered", level: "silent" }, "unread")).toBe(
      false,
    );
    expect(matchesProjectHubOutboxFilter({ status: "pending", level: "digest" }, "unread")).toBe(
      false,
    );
    expect(matchesProjectHubOutboxFilter({ status: "pending", level: "digest" }, "all")).toBe(true);

    // Older servers without outboxCounts never trigger unexpected paging fetches.
    expect(isProjectHubOutboxFilterTruncated({ outbox: boundedSnapshot.outbox }, "all")).toBe(
      false,
    );
  });

  it("merges live snapshot updates without pulling older priority-union items into an earlier page", () => {
    const page1 = [
      message({ id: "m10", status: "delivered", createdAt: "2026-11-29T10:10:00.000Z" }),
      message({ id: "m09", status: "delivered", createdAt: "2026-11-29T10:09:00.000Z" }),
    ];
    const snapshotOutbox = [
      message({ id: "m11", status: "delivered", createdAt: "2026-11-29T10:11:00.000Z" }),
      message({ id: "m10", status: "read", createdAt: "2026-11-29T10:10:00.000Z" }),
      // Old urgent item included by listForSnapshot union that belongs to a later page.
      message({
        id: "m01",
        status: "delivered",
        level: "urgent",
        createdAt: "2026-11-29T01:00:00.000Z",
      }),
    ];

    const unreadMerged = mergePagedOutboxMessages({
      pagedMessages: page1,
      snapshotMessages: snapshotOutbox,
      filter: "unread",
      hasMore: true,
    });
    expect(unreadMerged.messages.map((item) => item.id)).toEqual(["m11", "m09"]);
    expect(unreadMerged.addedCount).toBe(1);
    expect(unreadMerged.removedCount).toBe(1);
    expect(unreadMerged.changed).toBe(true);

    // Persisting the merged result keeps live item m11 visible and ordered even after it ages out of snapshot.outbox!
    const afterM11AgesOut = mergePagedOutboxMessages({
      pagedMessages: unreadMerged.messages,
      snapshotMessages: [
        message({ id: "m12", status: "delivered", createdAt: "2026-11-29T10:12:00.000Z" }),
      ],
      filter: "unread",
      hasMore: true,
    });
    expect(afterM11AgesOut.messages.map((item) => item.id)).toEqual(["m12", "m11", "m09"]);
    expect(afterM11AgesOut.changed).toBe(true);

    const allMerged = mergePagedOutboxMessages({
      pagedMessages: page1,
      snapshotMessages: snapshotOutbox,
      filter: "all",
      hasMore: true,
    });
    expect(allMerged.messages.map((item) => [item.id, item.status])).toEqual([
      ["m11", "delivered"],
      ["m10", "read"],
      ["m09", "delivered"],
    ]);
  });

  it("orders Outbox messages by UTC epoch with binary id DESC tie-breaker across mixed timezone offsets", () => {
    const offsetOlder = message({
      id: "m-offset-old",
      createdAt: "2026-12-01T13:00:00.000+02:00", // 11:00Z
    });
    const tiedUpper = message({
      id: "m-B",
      createdAt: "2026-12-01T14:00:00.000+02:00", // 12:00Z
    });
    const tiedLower = message({
      id: "m-a",
      createdAt: "2026-12-01T12:00:00.000Z", // 12:00Z
    });
    const newest = message({
      id: "m-new",
      createdAt: "2026-12-01T12:30:00.000Z", // 12:30Z
    });

    const sorted = [offsetOlder, tiedUpper, tiedLower, newest].sort(compareOutboxMessagesDesc);
    expect(sorted.map((item) => item.id)).toEqual(["m-new", "m-a", "m-B", "m-offset-old"]);

    // Boundary check in mergePagedOutboxMessages also uses UTC epoch: 13:00+02:00 (11:00Z) is OLDER than 12:00Z!
    const merged = mergePagedOutboxMessages({
      pagedMessages: [tiedLower],
      snapshotMessages: [offsetOlder, newest],
      filter: "unread",
      hasMore: true,
    });
    expect(merged.messages.map((item) => item.id)).toEqual(["m-new", "m-a"]);
  });

  it("reconciles loaded Outbox windows and preserves newer local confirmed updates", async () => {
    const m1 = message({ id: "m1", status: "delivered", createdAt: "2026-12-01T12:00:00.000Z" });
    const m2 = message({ id: "m2", status: "delivered", createdAt: "2026-12-01T11:00:00.000Z" });
    const m3 = message({ id: "m3", status: "delivered", createdAt: "2026-12-01T10:00:00.000Z" });

    const calls: Array<{ readonly cursor?: string; readonly limit: number }> = [];
    const refreshed = await refreshPagedOutboxWindow({
      loadedCount: 2,
      loadedPages: 2,
      fetchPage: async (query) => {
        calls.push(query);
        if (query.cursor === undefined) {
          return {
            _tag: "Success" as const,
            value: { messages: [m1], nextCursor: "c1", hasMore: true, totalCount: 3 },
          };
        }
        return {
          _tag: "Success" as const,
          value: { messages: [m2], nextCursor: "c2", hasMore: true, totalCount: 3 },
        };
      },
      isCancelled: () => false,
    });
    expect(refreshed._tag).toBe("Success");
    if (refreshed._tag === "Success") {
      expect(refreshed.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
      expect(refreshed.pagesFetched).toBe(2);
      expect(refreshed.nextCursor).toBe("c2");
    }
    expect(calls).toHaveLength(2);

    // Overlaying a newer local Mark Read removes m1 from Unread even if the server refresh predated it.
    const overlaid = overlayLocalOutboxUpdates({
      messages: [m1, m2, m3],
      localUpdates: [{ ...m1, status: "read", readAt: "2026-12-01T12:05:00.000Z" }],
      filter: "unread",
    });
    expect(overlaid.messages.map((m) => m.id)).toEqual(["m2", "m3"]);
    expect(overlaid.removedCount).toBe(1);

    // Signature changes when outboxCounts drop even if snapshot.outbox stays identical.
    const sig1 = buildOutboxSnapshotSignature({
      outbox: [m1],
      outboxCounts: {
        total: 120,
        unread: 110,
        urgentUnread: 0,
        pending: 0,
        delivered: 110,
        read: 10,
        dismissed: 0,
        suppressed: 0,
      },
    });
    const sig2 = buildOutboxSnapshotSignature({
      outbox: [m1],
      outboxCounts: {
        total: 120,
        unread: 109,
        urgentUnread: 0,
        pending: 0,
        delivered: 109,
        read: 11,
        dismissed: 0,
        suppressed: 0,
      },
    });
    expect(sig1).not.toBe(sig2);
  });

  it("selects in-motion tasks prioritizing in-review then priority and caps at limit", () => {
    const projectId = "p1" as ProjectId;
    const baseTask = (overrides: Partial<ProjectBoardTask>): ProjectBoardTask => ({
      id: "t-default",
      projectId,
      channelId: "ch-1",
      seq: 1,
      title: "Task",
      description: "",
      status: "ready",
      priority: 10,
      labels: [],
      dependsOn: [],
      claimedByThreadId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultArtifactIds: [],
      linkedPrUrl: null,
      linkedBranch: null,
      reviewRound: 0,
      reviewBonusRounds: 0,
      createdByThreadId: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      completedAt: null,
      ...overrides,
    });

    const tasks: ProjectBoardTask[] = [
      baseTask({ id: "ready-1", seq: 1, status: "ready", priority: 0 }),
      baseTask({ id: "done-1", seq: 2, status: "completed", priority: 0 }),
      baseTask({ id: "blocked-1", seq: 3, status: "blocked", priority: 0 }),
      baseTask({ id: "claimed-low", seq: 4, status: "claimed", priority: 50 }),
      baseTask({ id: "claimed-high", seq: 5, status: "claimed", priority: 1 }),
      baseTask({
        id: "review-low",
        seq: 6,
        status: "claimed",
        priority: 20,
        review: {
          deliveryId: "d1",
          branch: "b1",
          headSha: "abc",
          deliveredAt: "2026-12-01T11:00:00.000Z",
        },
      }),
      baseTask({
        id: "review-high",
        seq: 7,
        status: "claimed",
        priority: 1,
        review: {
          deliveryId: "d2",
          branch: "b2",
          headSha: "def",
          deliveredAt: "2026-12-01T12:00:00.000Z",
        },
      }),
      baseTask({ id: "claimed-mid-a", seq: 8, status: "claimed", priority: 10 }),
      baseTask({ id: "claimed-mid-b", seq: 9, status: "claimed", priority: 10 }),
    ];

    expect(selectInMotionTasks(tasks).map((t) => t.id)).toEqual([
      "review-high",
      "review-low",
      "claimed-high",
      "claimed-mid-a",
      "claimed-mid-b",
    ]);
    expect(selectInMotionTasks(tasks, 2).map((t) => t.id)).toEqual(["review-high", "review-low"]);
  });

  it("selects the soonest enabled scheduled timer with a valid nextFireAt", () => {
    const projectId = "p1" as ProjectId;
    const baseTimer = (overrides: Partial<ProjectHubTimer>): ProjectHubTimer => ({
      id: "timer-default",
      projectId,
      kind: "interval",
      title: "Timer",
      promptHint: "",
      schedule: { type: "interval", everyMs: 60_000 },
      cancelOnEventKey: null,
      enabled: true,
      nextFireAt: "2026-12-01T12:00:00.000Z",
      lastFiredAt: null,
      createdByThreadId: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      ...overrides,
    });

    const timers: ProjectHubTimer[] = [
      baseTimer({ id: "disabled-soon", enabled: false, nextFireAt: "2026-12-01T10:05:00.000Z" }),
      baseTimer({ id: "null-next", enabled: true, nextFireAt: null }),
      baseTimer({ id: "later", enabled: true, nextFireAt: "2026-12-01T14:00:00.000Z" }),
      baseTimer({ id: "soonest", enabled: true, nextFireAt: "2026-12-01T11:30:00.000Z" }),
    ];

    expect(selectNextScheduledTimer(timers)?.id).toBe("soonest");
    expect(selectNextScheduledTimer([timers[0]!, timers[1]!])).toBeNull();
  });

  it("selects recently handled read/answered non-silent outbox messages newest first and strips markdown preview", () => {
    const items: ProjectOutboxMessage[] = [
      message({ id: "unread", status: "delivered", createdAt: "2026-12-01T15:00:00.000Z" }),
      message({
        id: "silent-read",
        level: "silent",
        status: "read",
        readAt: "2026-12-01T14:30:00.000Z",
      }),
      message({ id: "dismissed", status: "dismissed", createdAt: "2026-12-01T14:20:00.000Z" }),
      message({
        id: "read-unanswered-question",
        status: "read",
        readAt: "2026-12-01T14:10:00.000Z",
        options: [{ id: "a", label: "Yes" }],
        answer: null,
      }),
      message({
        id: "answered-old-created",
        status: "read",
        createdAt: "2026-12-01T08:00:00.000Z",
        readAt: "2026-12-01T08:05:00.000Z",
        options: [{ id: "ship", label: "Ship it" }],
        answer: { optionId: "ship", label: "Ship it", answeredAt: "2026-12-01T14:00:00.000Z" },
      }),
      message({
        id: "read-1",
        status: "read",
        createdAt: "2026-12-01T12:00:00.000Z",
        readAt: "2026-12-01T13:00:00.000Z",
      }),
      message({
        id: "read-2",
        status: "read",
        createdAt: "2026-12-01T11:00:00.000Z",
        readAt: "2026-12-01T12:30:00.000Z",
      }),
      message({
        id: "read-3",
        status: "read",
        createdAt: "2026-12-01T10:00:00.000Z",
        readAt: "2026-12-01T12:00:00.000Z",
      }),
      message({
        id: "read-4",
        status: "read",
        createdAt: "2026-12-01T09:00:00.000Z",
        readAt: "2026-12-01T11:30:00.000Z",
      }),
      message({
        id: "read-5-cutoff",
        status: "read",
        createdAt: "2026-12-01T07:00:00.000Z",
        readAt: "2026-12-01T10:00:00.000Z",
      }),
    ];

    expect(selectRecentlyHandledOutbox(items).map((item) => item.id)).toEqual([
      "answered-old-created",
      "read-1",
      "read-2",
      "read-3",
      "read-4",
    ]);
    expect(
      summarizeOutboxBodyPreview("\n## **Ship** `v1` [notes](https://example.com)\nSecond"),
    ).toBe("Ship v1 notes");
  });

  it("identifies review-capped non-terminal tasks for outbox messages", () => {
    const projectId = "proj-1" as ProjectId;
    const baseTask = (overrides: Partial<ProjectBoardTask> = {}): ProjectBoardTask => ({
      id: "task-1",
      projectId,
      channelId: "chan-1",
      seq: 241,
      title: "Fix review cap",
      description: "",
      status: "claimed",
      priority: 1,
      labels: [],
      dependsOn: [],
      claimedByThreadId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultArtifactIds: [],
      linkedPrUrl: null,
      linkedBranch: null,
      targetEnvironmentId: null,
      reviewRound: 2,
      reviewBonusRounds: 0,
      createdByThreadId: null,
      createdAt: "2026-12-11T10:00:00.000Z",
      updatedAt: "2026-12-11T10:00:00.000Z",
      completedAt: null,
      ...overrides,
    });
    const configWithCap = (maxRounds: number) =>
      ({
        reviewPolicy: { maxRounds, escalateUnresolvedP1: true },
      }) as unknown as ProjectHubSnapshot["config"];

    // Capped at default maxRounds (2) when config is null.
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "task-1" },
        { config: null, tasks: [baseTask({ reviewRound: 2 })] },
      ),
    ).toEqual({
      task: expect.objectContaining({ id: "task-1" }),
      reviewRound: 2,
      effectiveCap: 2,
    });

    // Bonus rounds raise effectiveCap above reviewRound -> uncapped (null).
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "task-1" },
        {
          config: configWithCap(2),
          tasks: [baseTask({ reviewRound: 2, reviewBonusRounds: 1 })],
        },
      ),
    ).toBeNull();

    // Below custom cap -> null.
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "task-1" },
        { config: configWithCap(4), tasks: [baseTask({ reviewRound: 3 })] },
      ),
    ).toBeNull();

    // Completed, canceled, or failed tasks -> null even if at cap.
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "task-1" },
        { config: configWithCap(2), tasks: [baseTask({ status: "completed", reviewRound: 2 })] },
      ),
    ).toBeNull();
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "task-1" },
        { config: configWithCap(2), tasks: [baseTask({ status: "canceled", reviewRound: 2 })] },
      ),
    ).toBeNull();
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "task-1" },
        { config: configWithCap(2), tasks: [baseTask({ status: "failed", reviewRound: 2 })] },
      ),
    ).toBeNull();

    // Missing relatedTaskId or unknown task -> null.
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: null },
        { config: configWithCap(2), tasks: [baseTask({ reviewRound: 2 })] },
      ),
    ).toBeNull();
    expect(
      findReviewCappedTaskForOutboxMessage(
        { relatedTaskId: "missing" },
        { config: configWithCap(2), tasks: [baseTask({ reviewRound: 2 })] },
      ),
    ).toBeNull();
  });
});
