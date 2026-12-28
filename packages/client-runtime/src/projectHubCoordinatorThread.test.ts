import { GuestMessageId, NodeId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyCoordinatorTurn,
  classifyCoordinatorTurns,
  collapseCoordinatorBackgroundRows,
  coordinatorBackgroundGroupId,
  DEFAULT_COORDINATOR_THREAD_VIEW_MODE,
  extractCoordinatorBackgroundGroups,
  findCoordinatorBackgroundGroupIdForEntry,
  formatCoordinatorBackgroundGroupBreakdown,
  formatCoordinatorBackgroundGroupLabel,
  formatCoordinatorPromptCardLabel,
  formatCoordinatorPromptCardSummary,
  groupCoordinatorTurnsForFilter,
  isCoordinatorBackgroundGroupExpanded,
  isCoordinatorThreadViewMode,
  parseCoordinatorAutomatedPrompt,
  parseDelegatedTaskNotification,
  toggleCoordinatorBackgroundGroupExpansion,
  workItemNotifiesUser,
  workItemRendersHtml,
  type CoordinatorWorkItemLike,
} from "./projectHubCoordinatorThread.ts";

const SYSTEM_SERVER_PROVENANCE = {
  createdBy: "system" as const,
  creationSource: "server" as const,
};

const AGENT_SERVER_PROVENANCE = {
  createdBy: "agent" as const,
  creationSource: "server" as const,
};

describe("projectHubCoordinatorThread", () => {
  it("defaults to For me and validates view modes", () => {
    expect(DEFAULT_COORDINATOR_THREAD_VIEW_MODE).toBe("for_me");
    expect(isCoordinatorThreadViewMode("all")).toBe(true);
    expect(isCoordinatorThreadViewMode("for_me")).toBe(true);
    expect(isCoordinatorThreadViewMode("other")).toBe(false);
    expect(isCoordinatorThreadViewMode(null)).toBe(false);
  });

  describe("parseCoordinatorAutomatedPrompt", () => {
    it("parses multi-event <project_inbox_batch> payloads with human and background events", () => {
      const prompt = [
        "<project_inbox_batch>",
        "You have 5 coalesced project events to process:",
        "Priority: handle direct human messages and `@coordinator` user posts listed first before background updates.",
        "",
        '- [user_message] (source=user, at=2026-12-04T12:00:00Z): Outbox answer for messageId=msg-1: the user chose "Option A: default to All activity" (optionId=opt_a). Question: "Which default view?"',
        '- [board_mention] (source=board:post-1, at=2026-12-04T12:01:00Z): {"postId":"post-1","authorKind":"user","authorLabel":"Ben","body":"@coordinator please prioritize #140"}',
        '- [task_completed] (source=board:task-138, at=2026-12-04T12:02:00Z): {"taskId":"task-138","seq":138,"title":"Mobile coordinator scroll stability"}',
        '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:03:00Z): {"timerId":"t-1","title":"Daily PR triage"}',
        '- [cross_project_message] (eventId=ev-9, fromProjectId=p-2, fromProjectTitle="Infra Hub", hopCount=1, maxHops=3, at=2026-12-04T12:04:00Z): subject="Release cut" | Ready when you are',
        "- ... (2 more lower-priority events omitted to stay within batch prompt budget; deferred to next batch)",
        "",
        "Review these updates and call `project_hub` `notify_user` only if needed.",
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: prompt,
      });
      expect(parsed).not.toBeNull();
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;

      expect(parsed.eventCount).toBe(7);
      expect(parsed.omittedCount).toBe(2);
      expect(parsed.hasHumanInput).toBe(true);
      expect(parsed.events.map((event) => event.category)).toEqual([
        "outbox_answer",
        "human_board_mention",
        "task_completed",
        "timer_fired",
        "cross_project_message",
      ]);
      expect(parsed.events.map((event) => event.isHumanInput)).toEqual([
        true,
        true,
        false,
        false,
        false,
      ]);
      expect(parsed.summaryLines).toEqual([
        "Option A: default to All activity · Which default view?",
        "Ben: @coordinator please prioritize #140",
        "#138 Mobile coordinator scroll stability",
        "Daily PR triage",
        "Infra Hub: Release cut",
      ]);
      expect(parsed.rawBody).toBe(prompt);
      expect(formatCoordinatorPromptCardLabel(parsed)).toBe("Project inbox");
      expect(formatCoordinatorPromptCardSummary(parsed)).toContain("7 updates");
    });

    it("detects artifact comments and background-only inbox batches", () => {
      const prompt = [
        "<project_inbox_batch>",
        "You have 2 coalesced project events to process:",
        "",
        '- [board_comment] (source=board:post-2, at=2026-12-04T12:00:00Z): {"postId":"post-2","authorKind":"agent","body":"Updated the diagram","artifactComment":{"artifactSlug":"arch-doc","anchorId":"a-1"}}',
        '- [dream_completed] (source=system, at=2026-12-04T12:05:00Z): {"summary":"Compacted 4 memory notes"}',
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: prompt,
      });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;

      expect(parsed.hasHumanInput).toBe(false);
      expect(parsed.eventCount).toBe(2);
      expect(parsed.events.map((event) => event.category)).toEqual([
        "artifact_comment",
        "dream_completed",
      ]);
      expect(parsed.summaryLines).toEqual([
        "arch-doc: Updated the diagram",
        "Compacted 4 memory notes",
      ]);
    });

    it("parses and formats thread_awaiting_input inbox events with user-facing copy", () => {
      const prompt = [
        "<project_inbox_batch>",
        "You have 1 coalesced project event to process:",
        "",
        '- [thread_awaiting_input] (source=thread:thread-4, at=2026-12-22T21:00:00Z): {"threadId":"thread-4","threadTitle":"Thread #4: Auth cleanup","requestId":"req-1","requestKind":"command","summary":"Approve running migration?"}',
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: prompt,
      });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;

      expect(parsed.events.map((event) => event.category)).toEqual(["thread_awaiting_input"]);
      expect(parsed.summaryLines).toEqual(["Thread #4: Auth cleanup: Approve running migration?"]);
      expect(formatCoordinatorPromptCardSummary(parsed)).toBe(
        "1 thread waiting for input · Thread #4: Auth cleanup: Approve running migration?",
      );
    });

    it("handles header-only <project_inbox_batch> payloads gracefully", () => {
      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: "<project_inbox_batch>\nYou have 4 coalesced project events.\n</project_inbox_batch>",
      });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;
      expect(parsed.eventCount).toBe(4);
      expect(parsed.hasHumanInput).toBe(false);
      expect(formatCoordinatorPromptCardSummary(parsed)).toBe("4 updates");
    });

    it("preserves periods inside JSON-quoted Outbox answers and retains the Question preview", () => {
      const prompt = [
        "<project_inbox_batch>",
        "You have 2 coalesced project events to process:",
        "",
        '- [user_message] (source=user, at=2026-12-04T12:00:00Z): Outbox answer for messageId=msg-custom: the user chose Other (custom reply): "Ship v2.1. Hold v2.2". Question: "Release plan?"',
        '- [user_message] (source=user, at=2026-12-04T12:01:00Z): Outbox answer for messageId=msg-opt: the user chose "v2.1 (Recommended). Fast path" (optionId=opt_v21). Question: "Which build?" Details: "Ignore older note."',
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: prompt,
      });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;
      expect(parsed.summaryLines).toEqual([
        "Ship v2.1. Hold v2.2 · Release plan?",
        "v2.1 (Recommended). Fast path · Which build?",
      ]);
    });

    it("keeps the user's Outbox answer intact at the front when the question exceeds the preview budget", () => {
      const longQuestion =
        "Before we cut the v2.4 release candidate and publish the signed desktop, web, and mobile binaries to production channels, which rollout strategy should we use?";
      expect(longQuestion.length).toBeGreaterThan(120);
      const prompt = [
        "<project_inbox_batch>",
        "You have 1 coalesced project event to process:",
        "",
        `- [user_message] (source=user, at=2026-12-04T12:00:00Z): Outbox answer for messageId=msg-long: the user chose "Canary 10% first" (optionId=opt_canary). Question: ${JSON.stringify(longQuestion)}`,
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: prompt,
      });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;
      expect(parsed.summaryLines[0]).toMatch(/^Canary 10% first · Before we cut/);
      expect(parsed.summaryLines[0]!.length).toBeLessThanOrEqual(120);
    });

    it("parses <project_coordinator_session_rotation> prompts", () => {
      const prompt = [
        "<project_coordinator_session_rotation>",
        "Your Coordinator session has rotated to a fresh context boundary (rotation #3, trigger: threshold, reason: turn limit reached).",
        "Pre-rotation checkpoint saved to `memory/checkpoints/r3.md`.",
        "Re-anchor from `<t3_project_context>`, `MEMORY.md`, and the active Project Board (1 ready, 2 claimed, 0 blocked).",
        'Coordinator charter (overrides generic "Ordinary coding tasks need no T3 tools" guidance): track multi-step work, spikes, and investigations as `project_board` tasks and delegate to worktree workers via `delegate_task` rather than running them inline.',
        "2 pending inbox events remain queued and will be delivered into this fresh session next.",
        "</project_coordinator_session_rotation>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: prompt,
      });
      expect(parsed).toEqual({
        kind: "session_rotation",
        rotationNumber: 3,
        trigger: "threshold",
        reason: "turn limit reached",
        pendingInboxCount: 2,
        hasHumanInput: false,
        summaryLines: ["turn limit reached"],
        rawBody: prompt,
      });
      expect(formatCoordinatorPromptCardLabel(parsed!)).toBe("Session rotation");
      expect(formatCoordinatorPromptCardSummary(parsed!)).toBe("Rotation #3 · turn limit reached");
    });

    it("parses structured Delegated task wakeup prompts including multi-worker batches, parenthesized titles, and task_status fallbacks", () => {
      const wake = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...AGENT_SERVER_PROVENANCE,
        text: "Delegated task task-1 (Implement #140) in child thread thread-9 [completed]:\nDone.",
      });
      expect(wake?.kind).toBe("delegated_task_wake");
      if (wake?.kind === "delegated_task_wake") {
        expect(wake.taskCount).toBe(1);
        expect(wake.statuses).toEqual(["completed"]);
        expect(wake.summaryLines).toEqual(["Implement #140 [completed]"]);
        expect(formatCoordinatorPromptCardLabel(wake)).toBe("Worker wakeup");
        expect(formatCoordinatorPromptCardSummary(wake)).toBe("Implement #140 [completed]");
      }

      const multiWorkerBatch = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...AGENT_SERVER_PROVENANCE,
        text: [
          "Delegated task task-1 (Implement (web)) in child thread thread-1 [completed]:",
          "Implemented the web changes and ran browser tests.",
          "",
          "Delegated task task-2 (Verify (mobile) build) in child thread thread-2 [cancelled]. Use task_status with taskId task-2 to read the result.",
        ].join("\n"),
      });
      expect(multiWorkerBatch?.kind).toBe("delegated_task_wake");
      if (multiWorkerBatch?.kind === "delegated_task_wake") {
        expect(multiWorkerBatch.taskCount).toBe(2);
        expect(multiWorkerBatch.statuses).toEqual(["completed", "cancelled"]);
        expect(multiWorkerBatch.summaryLines).toEqual([
          "Implement (web) [completed]",
          "Verify (mobile) build [cancelled]",
        ]);
        expect(formatCoordinatorPromptCardSummary(multiWorkerBatch)).toBe("2 delegated tasks");
      }

      const fallbackStatuses = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...AGENT_SERVER_PROVENANCE,
        text: [
          "Delegated task t-fail (Build (iOS)) [failed]. Use task_status with taskId t-fail to read the result.",
          "",
          "Delegated task t-int [interrupted]. Use task_status with taskId t-int to read the result.",
          "",
          "Delegated task t-term reached a terminal state. Use task_status with taskId t-term to read the result.",
        ].join("\n"),
      });
      expect(fallbackStatuses?.kind).toBe("delegated_task_wake");
      if (fallbackStatuses?.kind === "delegated_task_wake") {
        expect(fallbackStatuses.taskCount).toBe(3);
        expect(fallbackStatuses.statuses).toEqual(["failed", "interrupted", "terminal"]);
        expect(fallbackStatuses.summaryLines).toEqual([
          "Build (iOS) [failed]",
          "t-int [interrupted]",
          "t-term reached a terminal state",
        ]);
      }

      const pluralTerminal = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...AGENT_SERVER_PROVENANCE,
        text: "Delegated tasks t-1, t-2 reached terminal states. Use task_status with each taskId to read the results.",
      });
      expect(pluralTerminal?.kind).toBe("delegated_task_wake");
      if (pluralTerminal?.kind === "delegated_task_wake") {
        expect(pluralTerminal.taskCount).toBe(2);
      }

      // Quoted, indented, fenced, or inline-body headings must NOT inflate delegated task count.
      const quotedBodyBatch = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...AGENT_SERVER_PROVENANCE,
        text: [
          "Delegated task task-1 (Audit parser) in child thread thread-1 [completed]:",
          "Found examples in the logs:",
          "Delegated task task-no-blank [completed]:",
          "  Delegated task task-indented [completed]:",
          "> Delegated task task-blockquote [completed]:",
          "",
          "```",
          "Delegated task task-fenced [completed]:",
          "```",
          "",
          "Delegated task task-inline-text [completed]: should not count as a header",
          "",
          "Delegated task task-2 (Run verification) in child thread thread-2 [completed]:",
          "All green.",
        ].join("\n"),
      });
      expect(quotedBodyBatch?.kind).toBe("delegated_task_wake");
      if (quotedBodyBatch?.kind === "delegated_task_wake") {
        expect(quotedBodyBatch.taskCount).toBe(2);
        expect(quotedBodyBatch.summaryLines).toEqual([
          "Audit parser [completed]",
          "Run verification [completed]",
        ]);
      }

      // A human talking about a failed delegated task must NOT be treated as an automated wakeup.
      const humanProse = parseCoordinatorAutomatedPrompt({
        role: "user",
        createdBy: "user",
        creationSource: "web",
        text: "Delegated task #20 failed. Retry it with the original settings.",
      });
      expect(humanProse).toBeNull();

      // A human mentioning <project_inbox_batch> mid-sentence must NOT be treated as a batch.
      const humanMention = parseCoordinatorAutomatedPrompt({
        role: "user",
        createdBy: "user",
        creationSource: "web",
        text: "Why did <project_inbox_batch> fire twice this morning?",
      });
      expect(humanMention).toBeNull();
    });

    it("rejects human/guest pastes of prompt tags, unclosed tags, and messages with attachments", () => {
      const closedInbox =
        "<project_inbox_batch>\nYou have 1 coalesced project event.\n</project_inbox_batch>";
      const unclosedInbox = "<project_inbox_batch>\nYou have 1 coalesced project event.";
      const closedRotation =
        "<project_coordinator_session_rotation>\nRotated.\n</project_coordinator_session_rotation>";
      const unclosedRotation = "<project_coordinator_session_rotation>\nRotated.";

      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: closedInbox,
        }),
      ).toBeNull();
      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          createdBy: "user",
          creationSource: "mobile",
          text: unclosedInbox,
        }),
      ).toBeNull();
      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          text: closedInbox,
        }),
      ).toBeNull();
      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          createdBy: "user",
          text: closedRotation,
        }),
      ).toBeNull();
      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          createdBy: "user",
          text: unclosedRotation,
        }),
      ).toBeNull();

      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: closedInbox,
          context: {
            guest: {
              guestMessageId: GuestMessageId.make("guest-paste"),
              name: "Sam",
              text: closedInbox,
            },
          },
        }),
      ).toBeNull();

      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: unclosedInbox,
        }),
      ).toBeNull();
      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: unclosedRotation,
        }),
      ).toBeNull();

      expect(
        parseCoordinatorAutomatedPrompt({
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: closedInbox,
          attachments: [{ type: "image", id: "img-1" }],
        }),
      ).toBeNull();

      const nestedFenceWake = parseCoordinatorAutomatedPrompt({
        role: "user",
        ...SYSTEM_SERVER_PROVENANCE,
        text: [
          "Delegated task task-a (Review) [completed]:",
          "````markdown",
          "```text",
          "",
          "Delegated task task-fake (Quoted inside 4-backtick example) [completed]:",
          "not a real worker",
          "```",
          "````",
          "",
          "Delegated task task-b (Tests) [completed]:",
          "All green.",
        ].join("\n"),
      });
      expect(nestedFenceWake?.kind).toBe("delegated_task_wake");
      if (nestedFenceWake?.kind === "delegated_task_wake") {
        expect(nestedFenceWake.taskCount).toBe(2);
      }

      const humanPasteTurn = classifyCoordinatorTurn({
        id: "m-human-paste",
        userMessage: {
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: closedInbox,
        },
      });
      expect(humanPasteTurn.visibility).toBe("for_me");
      expect(humanPasteTurn.reason).toBe("human_message");
      expect(humanPasteTurn.parsedPrompt).toBeNull();
    });
  });

  describe("workItemNotifiesUser", () => {
    it("detects direct, MCP-prefixed, and deferred tool_call project_hub notify_user calls", () => {
      const cases: ReadonlyArray<[string, CoordinatorWorkItemLike, boolean]> = [
        [
          "direct dynamic_tool",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "project_hub",
              input: { action: "notify_user", title: "Ready", body: "PR is up" },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "mcp__t3-code__project_hub",
          {
            projectedItem: {
              item: {
                type: "dynamic_tool",
                toolName: "mcp__t3-code__project_hub",
                input: { action: "notify_user", title: "Check", body: "Needs approval" },
              } as NonNullable<CoordinatorWorkItemLike["structuredPayload"]>,
            },
          },
          true,
        ],
        [
          "deferred tool_call wrapper with JSON string input",
          {
            toolTitle: "t3-code.tool_call",
            toolData: {
              toolName: "t3-code.tool_call",
              arguments: JSON.stringify({
                name: "project_hub",
                arguments: { action: "notify_user", title: "Done", body: "Shipped" },
              }),
            },
          },
          true,
        ],
        [
          "project_hub non-notify action",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "project_hub",
              input: { action: "status" },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "user_input_request item",
          {
            itemType: "user_input_request",
          },
          true,
        ],
        [
          "approval_request item",
          {
            itemType: "approval_request",
          },
          true,
        ],
        [
          "wire-compacted outboxMessage from execute wrapper",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "execute",
              input: { code: "await project_hub({ action: 'notify_user' })" },
              output: { outboxMessage: { id: "outbox-exec-1", level: "attention" } },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "truncated >16 KB project_hub notify_user input with compacted outboxMessage output",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "project_hub",
              input: { summary: '{"body":"AAAA…', truncated: true },
              output: { outboxMessage: { id: "outbox-large-1", level: "urgent" } },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "failed notify_user output with isError does not match",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "execute",
              input: { code: "run()" },
              output: { isError: true, outboxMessage: { id: "outbox-failed-1" } },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "unrelated command execution",
          {
            itemType: "command_execution",
            toolTitle: "bash",
            toolData: { command: "git status" },
          },
          false,
        ],
      ];

      for (const [_name, item, expected] of cases) {
        expect(workItemNotifiesUser(item)).toBe(expected);
      }
    });
  });

  describe("workItemRendersHtml", () => {
    const validHtmlRender = {
      attachmentId: "att-html-1",
      title: "Metrics Dashboard",
      height: 360,
    };

    it("detects successful direct, MCP-prefixed, and tool_call html_render calls while rejecting failures and non-render tools", () => {
      const cases: ReadonlyArray<[string, CoordinatorWorkItemLike, boolean]> = [
        [
          "direct dynamic_tool html_render with valid output",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "html_render",
              input: { title: "Metrics Dashboard", html: "<div>ok</div>" },
              output: { htmlRender: validHtmlRender },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "mcp__t3-code__html_render in projectedItem with MCP text content block",
          {
            projectedItem: {
              item: {
                type: "dynamic_tool",
                status: "completed",
                toolName: "mcp__t3-code__html_render",
                input: { title: "Metrics Dashboard" },
                output: {
                  content: [
                    { type: "text", text: JSON.stringify({ htmlRender: validHtmlRender }) },
                  ],
                },
              } as NonNullable<CoordinatorWorkItemLike["structuredPayload"]>,
            },
          },
          true,
        ],
        [
          "t3-code.html_render completed with omitted output",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "t3-code.html_render",
              input: { title: "Metrics Dashboard" },
              outputOmitted: true,
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "deferred tool_call wrapper invoking html_render with valid output",
          {
            toolTitle: "t3-code.tool_call",
            toolLifecycleStatus: "completed",
            toolData: {
              toolName: "t3-code.tool_call",
              arguments: JSON.stringify({
                name: "html_render",
                arguments: { title: "Metrics Dashboard", html: "<div>ok</div>" },
              }),
              output: { htmlRender: validHtmlRender },
            },
          },
          true,
        ],
        [
          "deferred tool_call wrapper invoking html_render with completed status and no output",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "tool_call",
              input: { name: "html_render", arguments: { title: "Chart", html: "<svg/>" } },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "OpenCode execute wrapper returning htmlRender output",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "execute",
              input: { code: "await html_render({ html: '<div/>' })" },
              output: { htmlRender: validHtmlRender },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "failed html_render with isError: true output",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "html_render",
              input: { title: "Broken" },
              output: { isError: true, error: "Page too large" },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "failed html_render with isError: true even if htmlRender present",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "mcp__t3-code__html_render",
              input: { title: "Broken" },
              output: { isError: true, htmlRender: validHtmlRender },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "failed html_render with status: failed",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "failed",
              toolName: "t3-code.html_render",
              input: { title: "Broken" },
              output: { htmlRender: validHtmlRender },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "failed html_render via toolLifecycleStatus: failed",
          {
            toolLifecycleStatus: "failed",
            toolData: {
              toolName: "t3-code.html_render",
              arguments: { title: "Broken" },
            },
          },
          false,
        ],
        [
          "failed html_render via tone: error",
          {
            tone: "error",
            toolLifecycleStatus: "completed",
            toolData: {
              toolName: "t3-code.html_render",
              arguments: { title: "Broken" },
            },
          },
          false,
        ],
        [
          "in-progress html_render without completion",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "running",
              toolName: "html_render",
              input: { title: "Loading" },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "html_preview is agent-only and does not promote turn",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "html_preview",
              input: { html: "<div>preview</div>" },
              output: { width: 728, contentHeight: 300 },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "project_artifact publish alone stays background",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "project_artifact",
              input: { action: "publish", slug: "report", title: "Report" },
              output: { artifact: { id: "art-1", slug: "report" } },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "tool_call wrapping project_artifact stays background",
          {
            structuredPayload: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "tool_call",
              input: { name: "project_artifact", arguments: { action: "publish" } },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
      ];

      for (const [name, item, expected] of cases) {
        expect(workItemRendersHtml(item), name).toBe(expected);
      }
    });
  });

  describe("classifyCoordinatorTurn & grouping", () => {
    it("classifies human, guest, human-inbox, notify_user, and quiet background turns accurately", () => {
      const human = classifyCoordinatorTurn({
        id: "m-human",
        userMessage: { role: "user", text: "What's the status of #140?" },
      });
      expect(human.visibility).toBe("for_me");
      expect(human.reason).toBe("human_message");

      const guest = classifyCoordinatorTurn({
        id: "m-guest",
        userMessage: {
          role: "user",
          text: "[Guest Sam]: Can we ship today?",
          context: {
            guest: {
              guestMessageId: GuestMessageId.make("guest-msg-1"),
              name: "Sam",
              text: "Can we ship today?",
            },
          },
        },
      });
      expect(guest.visibility).toBe("for_me");
      expect(guest.reason).toBe("guest_message");

      const humanInbox = classifyCoordinatorTurn({
        id: "m-inbox-human",
        userMessage: {
          role: "user",
          createdBy: "agent",
          creationSource: "server",
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [user_message] (source=user, at=2026-12-04T12:00:00Z): {"body":"Please pause worker #2"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
      });
      expect(humanInbox.visibility).toBe("for_me");
      expect(humanInbox.reason).toBe("inbox_human_input");

      const automatedNotified = classifyCoordinatorTurn({
        id: "m-inbox-notified",
        userMessage: {
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [task_failed] (source=board:t-1, at=2026-12-04T12:00:00Z): {"seq":140,"title":"Build failed"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
        workItems: [
          {
            toolData: {
              server: "t3-code",
              tool: "project_hub",
              arguments: { action: "notify_user", title: "Task #140 failed", body: "Needs look" },
            },
          },
        ],
      });
      expect(automatedNotified.visibility).toBe("for_me");
      expect(automatedNotified.reason).toBe("coordinator_notified_user");
      expect(automatedNotified.notifiedUser).toBe(true);

      const automatedQuiet = classifyCoordinatorTurn({
        id: "m-inbox-quiet",
        userMessage: {
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:00:00Z): {"title":"Heartbeat"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
      });
      expect(automatedQuiet.visibility).toBe("background");
      expect(automatedQuiet.reason).toBe("inbox_background");

      const activeQuiet = classifyCoordinatorTurn({
        id: "m-inbox-active",
        userMessage: {
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:00:00Z): {"title":"Heartbeat"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
        isActive: true,
      });
      expect(activeQuiet.visibility).toBe("for_me");
      expect(activeQuiet.reason).toBe("active_turn");

      const scheduled = classifyCoordinatorTurn({
        id: "m-sched",
        userMessage: {
          role: "user",
          text: "Run nightly triage",
          scheduledTaskId: ScheduledTaskId.make("sched-1"),
        },
      });
      expect(scheduled.visibility).toBe("background");
      expect(scheduled.reason).toBe("scheduled_automation");

      const sentUserMessageQuietInbox = classifyCoordinatorTurn({
        id: "m-inbox-sent-msg",
        userMessage: {
          role: "user",
          ...SYSTEM_SERVER_PROVENANCE,
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:00:00Z): {"title":"Heartbeat"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
        hasSentUserMessage: true,
      });
      expect(sentUserMessageQuietInbox.visibility).toBe("for_me");
      expect(sentUserMessageQuietInbox.reason).toBe("sent_user_message");
    });

    it("classifies structured delegated_task notifications and accounts for them in background breakdowns", () => {
      const delegatedNotification = {
        source: {
          kind: "delegated_task" as const,
          taskIds: [NodeId.make("node:delegated-task:1"), NodeId.make("node:delegated-task:2")],
        },
        outcome: "completed" as const,
        summary: "2 delegated tasks finished: Build web, Build mobile",
      };
      const parsed = parseDelegatedTaskNotification(delegatedNotification);
      expect(parsed?.kind).toBe("delegated_task_wake");
      expect(parsed?.taskCount).toBe(2);
      expect(parsed?.summaryLines).toEqual(["2 delegated tasks finished: Build web, Build mobile"]);

      const turns = classifyCoordinatorTurns([
        {
          id: "u-human",
          runId: "run-human",
          userMessage: { role: "user", createdBy: "user", text: "Kick off builds" },
          entryIds: ["u-human", "a-human"],
        },
        {
          id: "notif-steered",
          runId: "run-human",
          delegatedNotification,
          entryIds: ["notif-steered", "a-steered"],
        },
        {
          id: "notif-quiet",
          runId: "run-bg-wake",
          delegatedNotification,
          entryIds: ["notif-quiet", "a-bg-wake"],
        },
        {
          id: "notif-sent-msg",
          runId: "run-sent-msg",
          delegatedNotification,
          hasSentUserMessage: true,
          entryIds: ["notif-sent-msg", "sent-1", "a-sent-msg"],
        },
      ]);

      expect(turns.map((turn) => [turn.id, turn.visibility, turn.reason])).toEqual([
        ["u-human", "for_me", "human_message"],
        ["notif-steered", "for_me", "steered_for_me_run"],
        ["notif-quiet", "background", "delegated_task_wake"],
        ["notif-sent-msg", "for_me", "sent_user_message"],
      ]);

      const groups = extractCoordinatorBackgroundGroups(turns);
      expect(groups).toHaveLength(1);
      expect(groups[0]!.eventCount).toBe(2);
      expect(groups[0]!.breakdown).toEqual([{ category: "delegated_wake", count: 2 }]);
      expect(formatCoordinatorBackgroundGroupBreakdown(groups[0]!.breakdown)).toBe(
        "2 worker wakeups",
      );
    });

    it("carries For me visibility across steered quiet inbox batches in the same human run", () => {
      const quietInbox =
        '<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [timer_fired] (source=timer:t-1, at=2026-12-04T12:00:00Z): {"title":"Heartbeat"}\n</project_inbox_batch>';
      const turns = classifyCoordinatorTurns([
        {
          id: "u-human",
          runId: "run-human",
          userMessage: { role: "user", createdBy: "user", text: "Deploy to staging" },
          entryIds: ["u-human"],
        },
        {
          id: "u-inbox-steer",
          runId: "run-human",
          isSteer: true,
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: quietInbox },
          entryIds: ["u-inbox-steer", "a-human-reply"],
        },
        {
          id: "u-inbox-next-run",
          runId: "run-bg-2",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: quietInbox },
          entryIds: ["u-inbox-next-run", "a-bg-2"],
        },
      ]);

      expect(turns.map((turn) => [turn.id, turn.visibility, turn.reason])).toEqual([
        ["u-human", "for_me", "human_message"],
        ["u-inbox-steer", "for_me", "steered_for_me_run"],
        ["u-inbox-next-run", "background", "inbox_background"],
      ]);
    });

    it("groups consecutive background turns with stable IDs and collapses/expands rows cleanly", () => {
      const makeInbox = (kind: string, payload: string) =>
        `<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [${kind}] (source=board:1, at=2026-12-04T12:00:00Z): ${payload}\n</project_inbox_batch>`;

      const turns = classifyCoordinatorTurns([
        {
          id: "u1",
          createdAt: "2026-12-04T10:00:00Z",
          userMessage: { role: "user", text: "Kick off the sprint" },
          entryIds: ["u1", "a1"],
        },
        {
          id: "u2",
          createdAt: "2026-12-04T10:05:00Z",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: makeInbox("task_completed", '{"seq":1,"title":"A"}'),
          },
          entryIds: ["u2", "w2", "a2"],
        },
        {
          id: "u3",
          createdAt: "2026-12-04T10:10:00Z",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: makeInbox("timer_fired", '{"title":"Tick"}'),
          },
          entryIds: ["u3", "a3"],
        },
        {
          id: "u4",
          createdAt: "2026-12-04T10:15:00Z",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: "<project_coordinator_session_rotation>\nYour Coordinator session has rotated to a fresh context boundary (rotation #2, trigger: idle, reason: idle window).\n</project_coordinator_session_rotation>",
          },
          entryIds: ["u4", "a4"],
        },
        {
          id: "u5",
          createdAt: "2026-12-04T10:20:00Z",
          userMessage: { role: "user", text: "Thanks, how did it go?" },
          entryIds: ["u5", "a5"],
        },
      ]);

      const segments = groupCoordinatorTurnsForFilter(turns);
      expect(segments.map((segment) => segment.kind)).toEqual(["turn", "background_group", "turn"]);

      const groups = extractCoordinatorBackgroundGroups(turns);
      expect(groups).toHaveLength(1);
      const group = groups[0]!;
      expect(group.id).toBe("coordinator-bg-group:u4");
      expect(group.turnCount).toBe(3);
      expect(group.turnIds).toEqual(["u2", "u3", "u4"]);
      expect(formatCoordinatorBackgroundGroupLabel(group.turnCount)).toBe("3 background updates");
      expect(formatCoordinatorBackgroundGroupBreakdown(group.breakdown)).toBe(
        "1 task update, 1 timer, 1 session rotation",
      );
      expect(findCoordinatorBackgroundGroupIdForEntry(groups, "w2")).toBe(
        "coordinator-bg-group:u4",
      );
      expect(findCoordinatorBackgroundGroupIdForEntry(groups, "a5")).toBeNull();

      type Row = { readonly id: string; readonly isUser?: boolean; readonly pinned?: boolean };
      const rows: ReadonlyArray<Row> = [
        { id: "preamble" },
        { id: "u1", isUser: true },
        { id: "a1" },
        { id: "u2", isUser: true },
        { id: "w2" },
        { id: "a2" },
        { id: "u3", isUser: true },
        { id: "a3" },
        { id: "u4", isUser: true },
        { id: "a4" },
        { id: "u5", isUser: true },
        { id: "a5" },
        { id: "guest-pending-1", pinned: true },
      ];

      const collapsed = collapseCoordinatorBackgroundRows({
        rows,
        turns,
        expandedGroupIds: new Set(),
        getAnchorTurnId: (row) => (row.isUser ? row.id : null),
        isTrailingPinnedRow: (row) => row.pinned === true,
        createGroupRow: ({ group: nextGroup, expanded }) => ({
          id: nextGroup.id,
          group: true,
          expanded,
        }),
      });
      expect(collapsed.map((row) => row.id)).toEqual([
        "preamble",
        "u1",
        "a1",
        "coordinator-bg-group:u4",
        "u5",
        "a5",
        "guest-pending-1",
      ]);

      const expanded = collapseCoordinatorBackgroundRows({
        rows,
        turns,
        expandedGroupIds: new Set(["coordinator-bg-group:u4"]),
        getAnchorTurnId: (row) => (row.isUser ? row.id : null),
        isTrailingPinnedRow: (row) => row.pinned === true,
        createGroupRow: ({ group: nextGroup, expanded: isExpanded }) => ({
          id: nextGroup.id,
          group: true,
          expanded: isExpanded,
        }),
      });
      expect(expanded.map((row) => row.id)).toEqual([
        "preamble",
        "u1",
        "a1",
        "coordinator-bg-group:u4",
        "u2",
        "w2",
        "a2",
        "u3",
        "a3",
        "u4",
        "a4",
        "u5",
        "a5",
        "guest-pending-1",
      ]);
    });

    it("preserves background group ID and expanded state when prepending earlier history or appending settled turns", () => {
      const makeInbox = (title: string) =>
        `<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [timer_fired] (source=timer:1, at=2026-12-04T12:00:00Z): {"title":"${title}"}\n</project_inbox_batch>`;

      const initialTurns = classifyCoordinatorTurns([
        {
          id: "u2",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 2") },
          entryIds: ["u2", "a2"],
        },
        {
          id: "u3",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 3") },
          entryIds: ["u3", "a3"],
        },
      ]);
      const initialGroup = extractCoordinatorBackgroundGroups(initialTurns)[0]!;
      expect(initialGroup.id).toBe(coordinatorBackgroundGroupId("u3"));

      let expandedSet = toggleCoordinatorBackgroundGroupExpansion(
        new Set(),
        initialGroup.id,
        initialGroup.turnIds,
      );
      expect(isCoordinatorBackgroundGroupExpanded(initialGroup, expandedSet)).toBe(true);

      const prependedTurns = classifyCoordinatorTurns([
        {
          id: "u1",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 1") },
          entryIds: ["u1", "a1"],
        },
        {
          id: "u2",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 2") },
          entryIds: ["u2", "a2"],
        },
        {
          id: "u3",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 3") },
          entryIds: ["u3", "a3"],
        },
      ]);
      const prependedGroup = extractCoordinatorBackgroundGroups(prependedTurns)[0]!;
      expect(prependedGroup.id).toBe("coordinator-bg-group:u3");
      expect(isCoordinatorBackgroundGroupExpanded(prependedGroup, expandedSet)).toBe(true);

      const appendedTurns = classifyCoordinatorTurns([
        {
          id: "u1",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 1") },
          entryIds: ["u1", "a1"],
        },
        {
          id: "u2",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 2") },
          entryIds: ["u2", "a2"],
        },
        {
          id: "u3",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 3") },
          entryIds: ["u3", "a3"],
        },
        {
          id: "u4",
          userMessage: { role: "user", ...SYSTEM_SERVER_PROVENANCE, text: makeInbox("Tick 4") },
          entryIds: ["u4", "a4"],
        },
      ]);
      const appendedGroup = extractCoordinatorBackgroundGroups(appendedTurns)[0]!;
      expect(appendedGroup.id).toBe("coordinator-bg-group:u4");
      expect(isCoordinatorBackgroundGroupExpanded(appendedGroup, expandedSet)).toBe(true);

      expandedSet = toggleCoordinatorBackgroundGroupExpansion(
        expandedSet,
        appendedGroup.id,
        appendedGroup.turnIds,
      );
      expect(isCoordinatorBackgroundGroupExpanded(appendedGroup, expandedSet)).toBe(false);
    });

    it("never leaves an empty list when all turns are background and keeps trailing pinned rows outside", () => {
      const turns = classifyCoordinatorTurns([
        {
          id: "u1",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: "<project_inbox_batch>\nYou have 1 coalesced project event.\n</project_inbox_batch>",
          },
        },
        {
          id: "u2",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: "<project_inbox_batch>\nYou have 2 coalesced project events.\n</project_inbox_batch>",
          },
        },
      ]);

      const collapsed = collapseCoordinatorBackgroundRows({
        rows: [
          { id: "u1", isUser: true },
          { id: "a1" },
          { id: "u2", isUser: true },
          { id: "a2" },
          { id: "guest-1", pinned: true },
        ],
        turns,
        expandedGroupIds: new Set(),
        getAnchorTurnId: (row) => (row.isUser ? row.id : null),
        isTrailingPinnedRow: (row) => row.pinned === true,
        createGroupRow: ({ group, expanded }) => ({ id: group.id, expanded }),
      });

      expect(collapsed.map((row) => row.id)).toEqual(["coordinator-bg-group:u2", "guest-1"]);
    });

    it("keeps automated wake turns with successful html_render visible in For me while folding artifact-only and failed html_render turns", () => {
      const makeInbox = (kind: string, payload: string) =>
        `<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [${kind}] (source=board:1, at=2026-12-04T12:00:00Z): ${payload}\n</project_inbox_batch>`;
      const delegatedNotification = {
        source: {
          kind: "delegated_task" as const,
          taskIds: [NodeId.make("node:delegated-task:render-1")],
        },
        outcome: "completed" as const,
        summary: "Delegated task finished: Generate chart",
      };
      const htmlRenderOutput = {
        htmlRender: { attachmentId: "att-chart-1", title: "Chart", height: 320 },
      };

      const turns = classifyCoordinatorTurns([
        {
          id: "u-artifact-only",
          runId: "r-artifact",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: makeInbox("task_completed", '{"seq":10,"title":"Draft doc"}'),
          },
          workItems: [
            {
              structuredPayload: {
                type: "dynamic_tool",
                status: "completed",
                toolName: "project_artifact",
                input: { action: "publish", slug: "draft-doc" },
              } as CoordinatorWorkItemLike["structuredPayload"],
            },
            {
              structuredPayload: {
                type: "dynamic_tool",
                status: "completed",
                toolName: "project_board",
                input: { action: "post", body: "Published draft" },
              } as CoordinatorWorkItemLike["structuredPayload"],
            },
            {
              structuredPayload: {
                type: "dynamic_tool",
                status: "completed",
                toolName: "project_memory",
                input: { action: "write", relPath: "MEMORY.md" },
              } as CoordinatorWorkItemLike["structuredPayload"],
            },
          ],
          entryIds: ["u-artifact-only", "a-artifact-only"],
        },
        {
          id: "u-failed-render",
          runId: "r-failed-render",
          delegatedNotification,
          workItems: [
            {
              structuredPayload: {
                type: "dynamic_tool",
                status: "completed",
                toolName: "mcp__t3-code__html_render",
                input: { title: "Chart" },
                output: { isError: true, error: "Viewport height rejected" },
              } as CoordinatorWorkItemLike["structuredPayload"],
            },
          ],
          entryIds: ["u-failed-render", "a-failed-render"],
        },
        {
          id: "notif-projected-render",
          runId: "r-projected-render",
          delegatedNotification,
          hasRenderedHtml: true,
          entryIds: ["notif-projected-render", "html-render-1", "a-projected-render"],
        },
        {
          id: "u-inbox-direct-render",
          runId: "r-direct-render",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: makeInbox("task_completed", '{"seq":11,"title":"Benchmark"}'),
          },
          workItems: [
            {
              structuredPayload: {
                type: "dynamic_tool",
                status: "completed",
                toolName: "t3-code.html_render",
                input: { title: "Benchmark" },
                output: htmlRenderOutput,
              } as CoordinatorWorkItemLike["structuredPayload"],
            },
          ],
          entryIds: ["u-inbox-direct-render", "a-inbox-direct-render"],
        },
        {
          id: "u-inbox-toolcall-render",
          runId: "r-toolcall-render",
          userMessage: {
            role: "user",
            ...SYSTEM_SERVER_PROVENANCE,
            text: makeInbox("timer_fired", '{"title":"Visual check"}'),
          },
          workItems: [
            {
              toolTitle: "t3-code.tool_call",
              toolLifecycleStatus: "completed",
              toolData: {
                toolName: "t3-code.tool_call",
                arguments: { name: "html_render", arguments: { title: "Summary" } },
                output: htmlRenderOutput,
              },
            },
          ],
          entryIds: ["u-inbox-toolcall-render", "a-inbox-toolcall-render"],
        },
      ]);

      expect(turns.map((turn) => [turn.id, turn.visibility, turn.reason])).toEqual([
        ["u-artifact-only", "background", "inbox_background"],
        ["u-failed-render", "background", "delegated_task_wake"],
        ["notif-projected-render", "for_me", "rendered_html"],
        ["u-inbox-direct-render", "for_me", "rendered_html"],
        ["u-inbox-toolcall-render", "for_me", "rendered_html"],
      ]);

      type Row = { readonly id: string; readonly anchor?: boolean };
      const rows: ReadonlyArray<Row> = [
        { id: "u-artifact-only", anchor: true },
        { id: "a-artifact-only" },
        { id: "u-failed-render", anchor: true },
        { id: "a-failed-render" },
        { id: "notif-projected-render", anchor: true },
        { id: "html-render-1" },
        { id: "a-projected-render" },
        { id: "u-inbox-direct-render", anchor: true },
        { id: "a-inbox-direct-render" },
        { id: "u-inbox-toolcall-render", anchor: true },
        { id: "a-inbox-toolcall-render" },
      ];

      const collapsed = collapseCoordinatorBackgroundRows({
        rows,
        turns,
        expandedGroupIds: new Set(),
        getAnchorTurnId: (row) => (row.anchor ? row.id : null),
        createGroupRow: ({ group }) => ({ id: group.id }),
      });

      expect(collapsed.map((row) => row.id)).toEqual([
        "coordinator-bg-group:u-failed-render",
        "notif-projected-render",
        "html-render-1",
        "a-projected-render",
        "u-inbox-direct-render",
        "a-inbox-direct-render",
        "u-inbox-toolcall-render",
        "a-inbox-toolcall-render",
      ]);
    });
  });
});
