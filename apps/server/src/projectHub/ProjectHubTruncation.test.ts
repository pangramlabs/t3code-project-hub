import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import { truncateWithMarker } from "./projectHubUtils.ts";

const makeThreadShell = (
  projectId: ProjectId,
  id: ThreadId,
  title: string,
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id),
  projectId,
  title,
  providerInstanceId: ProviderInstanceId.make("antigravity"),
});

it("truncateWithMarker emits exact omitted counts, source references, and respects UTF-16 surrogate boundaries", () => {
  const short = truncateWithMarker("hello world", 50, { sourceHint: "postId=p1" });
  expect(short).toEqual({
    text: "hello world",
    truncated: false,
    totalChars: 11,
    omittedChars: 0,
  });

  const body = `${"Line of actionable feedback. ".repeat(60)}TAIL_ACCEPTANCE_CRITERION`;
  const clipped = truncateWithMarker(body, 220, {
    newlineBeforeMarker: true,
    sourceHint: 'read full post via `project_board` (`action: "get_post"`, `postId: "post-42"`)',
  });
  expect(clipped.truncated).toBe(true);
  expect(clipped.text.length).toBeLessThanOrEqual(220);
  expect(clipped.text).toContain("...[truncated]");
  expect(clipped.text).toContain(`(${clipped.omittedChars} chars omitted;`);
  expect(clipped.text).toContain('postId: "post-42"');
  expect(clipped.text).not.toContain("TAIL_ACCEPTANCE_CRITERION");
  const markerStart = clipped.text.indexOf("\n...[truncated]");
  expect(markerStart).toBeGreaterThan(0);
  expect(markerStart + clipped.omittedChars).toBe(clipped.totalChars);

  // Tiny budgets (1..13) always show a visible ellipsis indicator, budgets >= 14 show ...[truncated],
  // and surrogate pairs right at the cut boundary must never leave a lone high surrogate.
  const tinyEmojiBody = `a🚀b🚀c${"d".repeat(40)}`;
  for (let limit = 1; limit <= 16; limit += 1) {
    const res = truncateWithMarker(tinyEmojiBody, limit, { sourceHint: "postId=tiny" });
    expect(res.text.length).toBeLessThanOrEqual(limit);
    expect(res.truncated).toBe(true);
    if (limit === 1) {
      expect(res.text).toBe("…");
      expect(res.omittedChars).toBe(tinyEmojiBody.length);
    } else if (limit < 14) {
      expect(res.text.endsWith("…")).toBe(true);
    } else {
      expect(res.text).toContain("...[truncated]");
    }
    for (let i = 0; i < res.text.length; i += 1) {
      const code = res.text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = res.text.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }
  }

  const emojiBody = `${"a".repeat(25)}🚀${"b".repeat(120)}`;
  for (let limit = 1; limit <= 120; limit += 1) {
    const res = truncateWithMarker(emojiBody, limit, { sourceHint: "postId=emoji" });
    expect(res.text.length).toBeLessThanOrEqual(limit);
    expect(res.truncated).toBe(true);
    expect(res.text.includes("...[truncated]") || res.text.endsWith("…")).toBe(true);
    for (let i = 0; i < res.text.length; i += 1) {
      const code = res.text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = res.text.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }
  }
});

it.effect(
  "ProjectHubRuntime marks clipped worker task, artifact, peer, and Coordinator board/task/cross-project feedback with source references",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-truncation-runtime-" });
        const projectId = ProjectId.make("proj-trunc-runtime");
        const otherProjectId = ProjectId.make("proj-trunc-source");
        const coordId = ThreadId.make("thread:trunc-coord");
        const workerA = ThreadId.make("thread:trunc-worker-a");
        const workerB = ThreadId.make("thread:trunc-worker-b");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [coordId, makeThreadShell(projectId, coordId, "Coordinator")],
          [workerA, makeThreadShell(projectId, workerA, "Worker A")],
          [workerB, makeThreadShell(projectId, workerB, "Worker B")],
        ]);

        const workerNotices: Array<{
          readonly threadId: ThreadId;
          readonly text: string;
        }> = [];
        const coordinatorWakes: Array<{
          readonly projectId: ProjectId;
          readonly prompt: string;
        }> = [];
        let runSeq = 0;

        const threadMgmtLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
          sendToThread: (input) =>
            Effect.sync(() => {
              runSeq += 1;
              if (input.threadId === coordId) {
                coordinatorWakes.push({ projectId: input.projectId, prompt: input.text });
              } else {
                workerNotices.push({ threadId: input.threadId, text: input.text });
              }
              return {
                run: { id: RunId.make(`run-${runSeq}`) },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });

        const runtimeLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(threadMgmtLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });
          yield* hub.enable({ projectId: otherProjectId, createCoordinatorThread: false });

          // 1. Clipped worker task feedback (> 1,200 chars) includes postId, omitted count, and get_post hint.
          const claimedTask = yield* board.createTask({
            projectId,
            title: "Verify worker feedback clipping",
          });
          yield* board.claimTask({
            projectId,
            taskId: claimedTask.id,
            claimedByThreadId: workerA,
          });
          const longTaskFeedback = `${"Acceptance check item. ".repeat(70)}FINAL_WORKER_REQUIREMENT`;
          expect(longTaskFeedback.length).toBeGreaterThan(1_500);
          const taskFeedbackPost = yield* board.post({
            projectId,
            taskId: claimedTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "question",
            body: longTaskFeedback,
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: taskFeedbackPost,
          });

          const workerTaskNotice = workerNotices.find(
            (n) => n.threadId === workerA && n.text.includes("<project_board_comment>"),
          );
          expect(workerTaskNotice).toBeDefined();
          expect(workerTaskNotice!.text).toContain(`postId=${taskFeedbackPost.id}`);
          expect(workerTaskNotice!.text).toContain("...[truncated]");
          expect(workerTaskNotice!.text).toMatch(/\(\d+ chars omitted;/);
          expect(workerTaskNotice!.text).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${taskFeedbackPost.id}"\`)`,
          );
          expect(workerTaskNotice!.text).toContain("This feedback was truncated above");
          expect(workerTaskNotice!.text).not.toContain("FINAL_WORKER_REQUIREMENT");

          // Short worker task comment still includes postId and does NOT carry a truncation marker.
          workerNotices.length = 0;
          const shortTaskPost = yield* board.post({
            projectId,
            taskId: claimedTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "note",
            body: "Quick unclipped note.",
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: shortTaskPost,
          });
          expect(workerNotices).toHaveLength(1);
          expect(workerNotices[0]!.text).toContain(`postId=${shortTaskPost.id}`);
          expect(workerNotices[0]!.text).not.toContain("...[truncated]");
          expect(workerNotices[0]!.text).not.toContain("This feedback was truncated above");

          // 2. Clipped worker artifact comment (> 1,200 body & > 400 quote) marks both and cites postId + artifactId.
          workerNotices.length = 0;
          const longQuote = `${"Quoted specification clause. ".repeat(20)}QUOTE_TAIL_MARKER`;
          const artifactContent = `# Spec\n\n${longQuote}\n\nMore spec content.`;
          const published = yield* artifacts.publish({
            projectId,
            slug: "trunc-spec",
            title: "Truncation Spec",
            kind: "markdown",
            content: artifactContent,
            sourceThreadId: workerA,
          });
          const quoteStart = artifactContent.indexOf(longQuote);
          const longArtifactBody = `${"Detailed margin review comment. ".repeat(55)}ARTIFACT_TAIL_CAVEAT`;
          const commentThread = yield* hub.createArtifactComment({
            projectId,
            artifactId: published.artifact.id,
            artifactVersion: published.version.version,
            startOffset: quoteStart,
            endOffset: quoteStart + longQuote.length,
            quote: longQuote,
            body: longArtifactBody,
            authorKind: "user",
            authorLabel: "You",
          });
          const artifactRootPost = yield* board.getPost(projectId, commentThread.anchor.rootPostId);
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: artifactRootPost,
          });
          const artifactNotice = workerNotices.find((n) =>
            n.text.includes("<project_artifact_comment>"),
          );
          expect(artifactNotice).toBeDefined();
          expect(artifactNotice!.text).toContain(`postId=${artifactRootPost.id}`);
          expect(artifactNotice!.text).toContain(`anchorId=${commentThread.anchor.id}`);
          expect(artifactNotice!.text).toContain("...[truncated]");
          expect(artifactNotice!.text).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${artifactRootPost.id}"\`)`,
          );
          expect(artifactNotice!.text).toContain(
            `\`project_artifact\` (\`action: "list_comments"\`, \`artifactId: "${published.artifact.id}"\`, \`includeResolved: true\`)`,
          );
          expect(artifactNotice!.text).not.toContain("ARTIFACT_TAIL_CAVEAT");
          expect(artifactNotice!.text).not.toContain("QUOTE_TAIL_MARKER");

          // 3. Clipped worker peer notice (> 1,200 chars) marks truncation with postId + get_post.
          workerNotices.length = 0;
          const peerTask = yield* board.createTask({ projectId, title: "Peer worker task" });
          yield* board.claimTask({
            projectId,
            taskId: peerTask.id,
            claimedByThreadId: workerB,
          });
          const longPeerBody = `${"Heads-up about shared migration state. ".repeat(45)}PEER_TAIL_WARNING`;
          const peerPost = yield* board.post({
            projectId,
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "handoff",
            body: longPeerBody,
            mentions: [workerB],
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: peerPost,
          });
          const peerNotice = workerNotices.find(
            (n) => n.threadId === workerB && n.text.includes("<project_peer_notice>"),
          );
          expect(peerNotice).toBeDefined();
          expect(peerNotice!.text).toContain(`postId=${peerPost.id}`);
          expect(peerNotice!.text).toContain("...[truncated]");
          expect(peerNotice!.text).toMatch(/\(\d+ chars omitted;/);
          expect(peerNotice!.text).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${peerPost.id}"\`)`,
          );
          expect(peerNotice!.text).toContain("Content was truncated above");
          expect(peerNotice!.text).not.toContain("PEER_TAIL_WARNING");

          // 4. Coordinator board_comment (> 800 chars) and @coordinator artifact mention (> 500 chars)
          //    are marked BEFORE queueing and carry retrieval guidance in the batch prompt.
          coordinatorWakes.length = 0;
          const unclaimedTask = yield* board.createTask({
            projectId,
            title: "Unclaimed coordinator task",
          });
          const longCoordBoardBody = `${"Coordinator task detail. ".repeat(50)}COORD_BOARD_TAIL`;
          const unclaimedPost = yield* board.post({
            projectId,
            taskId: unclaimedTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "note",
            body: longCoordBoardBody,
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: unclaimedPost,
          });

          const longMentionBody = `@coordinator ${"Important artifact caveat. ".repeat(35)}COORD_MENTION_TAIL`;
          const artifactReply = yield* hub.replyArtifactComment({
            projectId,
            anchorId: commentThread.anchor.id,
            body: longMentionBody,
            authorKind: "user",
            authorLabel: "You",
          });
          const replyPost = yield* board.getPost(
            projectId,
            artifactReply.replies[artifactReply.replies.length - 1]!.id,
          );
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: replyPost,
          });

          const queuedBeforeDrain = yield* inbox.listRecent(projectId, 10);
          const unclaimedEvent = queuedBeforeDrain.find((e) => e.sourceId === unclaimedPost.id);
          expect(unclaimedEvent).toBeDefined();
          const unclaimedPayload = unclaimedEvent!.payload as Record<string, unknown>;
          expect(unclaimedPayload.bodyTruncated).toBe(true);
          expect(unclaimedPayload.bodyTotalChars).toBe(longCoordBoardBody.length);
          expect(String(unclaimedPayload.body)).toContain("...[truncated]");
          expect(String(unclaimedPayload.body)).toContain(unclaimedPost.id);
          expect(String(unclaimedPayload.body)).not.toContain("COORD_BOARD_TAIL");

          const mentionEvent = queuedBeforeDrain.find((e) => e.sourceId === replyPost.id);
          expect(mentionEvent).toBeDefined();
          const mentionPayload = mentionEvent!.payload as Record<string, unknown>;
          expect(mentionPayload.bodyTruncated).toBe(true);
          expect(String(mentionPayload.body)).toContain("...[truncated]");
          expect(String(mentionPayload.body)).toContain(replyPost.id);
          const mentionArtifactPayload = mentionPayload.artifactComment as Record<string, unknown>;
          expect(mentionArtifactPayload.quoteTruncated).toBe(true);
          expect(String(mentionArtifactPayload.quote)).toContain("...[truncated]");
          expect(String(mentionArtifactPayload.quote)).toContain(published.artifact.id);
          expect(String(mentionArtifactPayload.quote)).toContain("`includeResolved: true`");

          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const boardWakePrompt = coordinatorWakes[0]!.prompt;
          expect(boardWakePrompt).toContain(unclaimedPost.id);
          expect(boardWakePrompt).toContain(replyPost.id);
          expect(boardWakePrompt).toContain("...[truncated]");
          expect(boardWakePrompt).toContain(
            "If any item above was truncated, fetch the full text via the referenced MCP tool",
          );
          const extractEventJson = (prompt: string, kind: string): Record<string, unknown> => {
            const line = prompt.split("\n").find((l) => l.startsWith(`- [${kind}] (`));
            expect(line, `missing ${kind} line in prompt:\n${prompt}`).toBeDefined();
            const jsonIdx = line!.indexOf("): ");
            expect(jsonIdx).toBeGreaterThan(0);
            return JSON.parse(line!.slice(jsonIdx + 3)) as Record<string, unknown>;
          };
          const parsedBoardComment = extractEventJson(boardWakePrompt, "board_comment");
          expect(parsedBoardComment.postId).toBe(unclaimedPost.id);
          expect(parsedBoardComment.bodyTruncated).toBe(true);
          const parsedBoardMention = extractEventJson(boardWakePrompt, "board_mention");
          expect(parsedBoardMention.postId).toBe(replyPost.id);
          expect(parsedBoardMention.bodyTruncated).toBe(true);

          // 5. Clipped task resultSummary (> 1,500 chars) + long title preserves valid JSON and unblockedTaskSeqs.
          coordinatorWakes.length = 0;
          const longTaskTitle = `Very descriptive task title ${"T".repeat(1_200)} TITLE_TAIL_SENTINEL`;
          const longTitleTask = yield* board.createTask({
            projectId,
            title: longTaskTitle,
          });
          yield* board.claimTask({
            projectId,
            taskId: longTitleTask.id,
            claimedByThreadId: workerA,
          });
          const dependentTask = yield* board.createTask({
            projectId,
            title: "Blocked follow-up",
            dependsOn: [longTitleTask.id],
          });
          const longResultSummary = `${"Verification log entry with checks passed. ".repeat(55)}RESULT_SUMMARY_TAIL_SENTINEL`;
          const completed = yield* board.completeTask({
            projectId,
            taskId: longTitleTask.id,
            force: true,
            resultSummary: longResultSummary,
          });
          yield* runtime.handleBoardEvent({
            type: "task_completed",
            projectId,
            task: completed.task,
            unblockedTasks: completed.unblockedTasks,
          });

          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const taskWakePrompt = coordinatorWakes[0]!.prompt;
          const parsedCompleted = extractEventJson(taskWakePrompt, "task_completed");
          expect(parsedCompleted.taskId).toBe(longTitleTask.id);
          expect(parsedCompleted.seq).toBe(longTitleTask.seq);
          expect(parsedCompleted.unblockedTaskSeqs).toEqual([dependentTask.seq]);
          expect(String(parsedCompleted.title)).toContain("...[truncated]");
          expect(String(parsedCompleted.resultSummary)).toContain("...[truncated]");
          expect(taskWakePrompt).toContain(`"unblockedTaskSeqs":[${dependentTask.seq}]`);
          expect(taskWakePrompt).toContain("...[truncated]");
          expect(taskWakePrompt).toMatch(/\(\d+ chars omitted;/);
          expect(taskWakePrompt).toContain(
            `task #${longTitleTask.seq} (taskId=${longTitleTask.id})`,
          );
          expect(taskWakePrompt).toContain(
            `\`project_board\` (\`action: "get_task"\`, \`taskId: "${longTitleTask.id}"\`)`,
          );
          expect(taskWakePrompt).not.toContain("RESULT_SUMMARY_TAIL_SENTINEL");
          expect(taskWakePrompt).not.toContain("TITLE_TAIL_SENTINEL");

          // 5b. Clipped task_delivered with very long title + resultSummary preserves valid JSON and review metadata.
          coordinatorWakes.length = 0;
          const reviewTask = yield* board.createTask({
            projectId,
            title: `Long review task title ${"R".repeat(1_200)} REVIEW_TITLE_TAIL`,
          });
          const reviewClaim = yield* board.claimTask({
            projectId,
            taskId: reviewTask.id,
            claimedByThreadId: workerA,
          });
          expect(reviewClaim).not.toBeNull();
          const delivered = yield* board.completeTask({
            projectId,
            taskId: reviewTask.id,
            leaseToken: reviewClaim!.leaseToken,
            linkedBranch: "t3/review-branch",
            headSha: "abcdef1234567890",
            resultSummary: `${"Review delivery summary entry. ".repeat(65)}DELIVERY_TAIL_SENTINEL`,
          });
          expect(delivered.task.review).toBeDefined();
          yield* runtime.handleBoardEvent({
            type: "task_delivered",
            projectId,
            task: delivered.task,
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const deliveredWakePrompt = coordinatorWakes[0]!.prompt;
          const parsedDelivered = extractEventJson(deliveredWakePrompt, "task_completed");
          expect(parsedDelivered.taskId).toBe(reviewTask.id);
          expect(parsedDelivered.review).toEqual(delivered.task.review);
          expect(String(parsedDelivered.resultSummary)).toContain("...[truncated]");
          expect(deliveredWakePrompt).not.toContain("DELIVERY_TAIL_SENTINEL");
          expect(deliveredWakePrompt).not.toContain("REVIEW_TITLE_TAIL");

          // 5c. Oversized board_comment payload (> 1,500 chars serialized) stays valid JSON and keeps postId/taskId.
          coordinatorWakes.length = 0;
          yield* inbox.enqueue({
            projectId,
            kind: "board_comment",
            sourceType: "board",
            sourceId: "post-oversized-json",
            priority: 15,
            payload: {
              postId: "post-oversized-json",
              taskId: longTitleTask.id,
              taskSeq: longTitleTask.seq,
              taskTitle: `Huge task title ${"H".repeat(1_100)}`,
              authorKind: "user",
              authorLabel: "You",
              bodyTruncated: true,
              body: `${"Oversized board comment body. ".repeat(70)}BOARD_JSON_TAIL`,
            },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const oversizedBoardPrompt = coordinatorWakes[0]!.prompt;
          const parsedOversizedBoard = extractEventJson(oversizedBoardPrompt, "board_comment");
          expect(parsedOversizedBoard.postId).toBe("post-oversized-json");
          expect(parsedOversizedBoard.taskId).toBe(longTitleTask.id);
          expect(parsedOversizedBoard.bodyTruncated).toBe(true);
          expect(String(parsedOversizedBoard.body)).toContain("...[truncated]");
          expect(oversizedBoardPrompt).not.toContain("BOARD_JSON_TAIL");

          // 5d. Dropped metadata (e.g. huge unblockedTaskSeqs) includes project_hub status(inboxEventId)
          //     and JSON-clipped artifactComment.quote includes project_artifact list_comments(includeResolved: true).
          coordinatorWakes.length = 0;
          const hugeUnblockedEvent = yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: longTitleTask.id,
            priority: 10,
            payload: {
              taskId: longTitleTask.id,
              seq: longTitleTask.seq,
              title: "Huge fanout completion",
              resultSummary: "Done",
              unblockedTaskSeqs: Array.from({ length: 450 }, (_, idx) => idx + 100),
            },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const hugeUnblockedPrompt = coordinatorWakes[0]!.prompt;
          const parsedHugeUnblocked = extractEventJson(hugeUnblockedPrompt, "task_completed");
          expect(parsedHugeUnblocked.taskId).toBe(longTitleTask.id);
          expect(hugeUnblockedPrompt).toContain(
            `\`project_hub\` (\`action: "status"\`, \`inboxEventId: "${hugeUnblockedEvent.id}"\`)`,
          );

          coordinatorWakes.length = 0;
          yield* inbox.enqueue({
            projectId,
            kind: "board_comment",
            sourceType: "board",
            sourceId: "post-escaped-quote",
            priority: 15,
            payload: {
              postId: "post-escaped-quote",
              authorKind: "user",
              authorLabel: "You",
              body: "Short comment",
              artifactComment: {
                anchorId: "anc-escaped-1",
                artifactId: "art-escaped-1",
                quoteTruncated: false,
                quote: '"\\'.repeat(800),
              },
            },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const escapedQuotePrompt = coordinatorWakes[0]!.prompt;
          expect(escapedQuotePrompt).toContain(
            `\`project_artifact\` (\`action: "list_comments"\`, \`artifactId: "art-escaped-1"\`, \`includeResolved: true\`)`,
          );

          // 5e. Cross-project message whose sourceProjectTitle alone is clipped still emits a per-event status hint.
          coordinatorWakes.length = 0;
          const longSourceTitleEvent = yield* inbox.enqueue({
            projectId,
            kind: "cross_project_message",
            sourceType: "system",
            sourceId: "proj-long-title",
            priority: 10,
            payload: {
              sourceProjectId: "proj-long-title",
              sourceProjectTitle: `Source Project ${"T".repeat(200)}`,
              body: "Short body",
            },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          expect(coordinatorWakes[0]!.prompt).toContain(
            `\`project_hub\` (\`action: "status"\`, \`inboxEventId: "${longSourceTitleEvent.id}"\`)`,
          );

          // 6. Clipped cross_project_message with channel includes postId and points to get_post.
          coordinatorWakes.length = 0;
          const longCrossBody = `${"Cross-project diagnostic report line. ".repeat(60)}CROSS_PROJECT_TAIL`;
          const crossMsg = yield* hub.sendCrossProjectMessage({
            targetProjectId: projectId,
            sourceProjectId: otherProjectId,
            sourceProjectTitle: "Source Hub",
            sourceThreadId: ThreadId.make("thread:source-coord"),
            channelName: "friction",
            subject: "Long cross-project report",
            body: longCrossBody,
          });
          expect(crossMsg.post).not.toBeNull();
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const crossWakePrompt = coordinatorWakes[0]!.prompt;
          expect(crossWakePrompt).toContain(`postId=${crossMsg.post!.id}`);
          expect(crossWakePrompt).toContain("...[truncated]");
          expect(crossWakePrompt).toMatch(/\(\d+ chars omitted;/);
          expect(crossWakePrompt).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${crossMsg.post!.id}"\`)`,
          );
          expect(crossWakePrompt).not.toContain("CROSS_PROJECT_TAIL");

          // 6b. Clipped channel-less cross_project_message points to project_hub status with inboxEventId,
          //     and structured cross_project_message payloads without string body remain valid JSON.
          coordinatorWakes.length = 0;
          const channelLessCrossMsg = yield* hub.sendCrossProjectMessage({
            targetProjectId: projectId,
            sourceProjectId: otherProjectId,
            sourceProjectTitle: "Source Hub",
            sourceThreadId: ThreadId.make("thread:source-coord"),
            subject: "Channel-less cross-project report",
            body: `${"Channel-less diagnostic detail. ".repeat(65)}CHANNELLESS_CROSS_TAIL`,
          });
          expect(channelLessCrossMsg.post).toBeNull();
          expect(channelLessCrossMsg.inboxEvent).not.toBeNull();
          const structuredCrossEvent = yield* inbox.enqueue({
            projectId,
            kind: "cross_project_message",
            sourceType: "system",
            sourceId: otherProjectId,
            priority: 25,
            payload: {
              sourceProjectId: otherProjectId,
              hopCount: 1,
              summary: `${"Structured cross-project payload entry. ".repeat(60)}STRUCTURED_CROSS_TAIL`,
            },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const channelLessPrompt = coordinatorWakes[0]!.prompt;
          expect(channelLessPrompt).toContain(
            `\`project_hub\` (\`action: "status"\`, \`inboxEventId: "${channelLessCrossMsg.inboxEvent!.id}"\`)`,
          );
          expect(channelLessPrompt).not.toContain("CHANNELLESS_CROSS_TAIL");
          const structuredLine = channelLessPrompt
            .split("\n")
            .find((l) => l.includes(`eventId=${structuredCrossEvent.id}`));
          expect(structuredLine).toBeDefined();
          const structuredJson = JSON.parse(
            structuredLine!.slice(structuredLine!.indexOf("): ") + 3),
          ) as Record<string, unknown>;
          expect(structuredJson.sourceProjectId).toBe(otherProjectId);
          expect(structuredJson.hopCount).toBe(1);
          expect(String(structuredJson.summary)).toContain("...[truncated]");
          expect(channelLessPrompt).not.toContain("STRUCTURED_CROSS_TAIL");
        }).pipe(Effect.provide(runtimeLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProjectContextBuilder always points to INSTRUCTIONS.md, marks clipped instructions/memory/task discussion with source refs, and stays within 8,000 chars",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-truncation-ctx-" });
        const projectId = ProjectId.make("proj-trunc-ctx");
        const coordId = ThreadId.make("thread:ctx-trunc-coord");
        const workerId = ThreadId.make("thread:ctx-trunc-worker");
        const hubEnvId = EnvironmentId.make("env-trunc-hub");

        const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

          yield* hub.enable({
            projectId,
            goal: `${"Ship dependable Hub feedback truncation markers. ".repeat(20)}GOAL_TAIL_MARKER`,
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: coordId,
            workerModelPreferences: {
              implementation: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "high" }],
              },
              review: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          });

          // 1. Long INSTRUCTIONS.md (7,700+ chars, like live Hub) is injected in full on turn 1,
          //    while long goal & MEMORY.md show explicit omitted char counts + read pointers.
          const seededInstr = yield* memory.read(projectId, "INSTRUCTIONS.md");
          const seededMemory = yield* memory.read(projectId, "MEMORY.md");
          const longInstructions = `${"Standing operating rule line. ".repeat(260)}\nWorkers always use worktrees.\nR2 is the final review.`;
          const instrWritten = yield* memory.write({
            projectId,
            relPath: "INSTRUCTIONS.md",
            content: longInstructions,
            expectedRevision: seededInstr.revision,
            actorKind: "coordinator",
          });
          const longMemory = `${"Memory index summary line. ".repeat(100)}MEMORY_TAIL_SENTINEL`;
          const memWritten = yield* memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: longMemory,
            expectedRevision: seededMemory.revision,
            actorKind: "coordinator",
          });

          const coordCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: coordId,
          });
          expect(coordCtx.length - longInstructions.length).toBeLessThanOrEqual(
            ProjectContextBuilder.MAX_CONTEXT_CHARS,
          );
          expect(coordCtx).toContain(
            `### Instructions (INSTRUCTIONS.md rev ${instrWritten.revision})`,
          );
          expect(coordCtx).toContain("Workers always use worktrees.");
          expect(coordCtx).toContain("R2 is the final review.");
          expect(coordCtx).toContain("...[truncated]");
          expect(coordCtx).toContain('read full goal via `project_hub` (`action: "status"`)');

          // 2. Even under extreme pressure (max Board Summary + Preferred Worker Models + Review Policy
          //    + Claimed Task Discussion on Coordinator), INSTRUCTIONS.md pointer NEVER disappears!
          const remoteEnvId = EnvironmentId.make("env-remote-build-box");
          for (let i = 1; i <= 8; i += 1) {
            yield* board.createTask({
              projectId,
              title: `Remote build task #${i} with a very descriptive title ${"T".repeat(60)}`,
              targetEnvironmentId: remoteEnvId,
            });
          }
          const coordClaimedTask = yield* board.createTask({
            projectId,
            title: "Coordinator claimed task filling discussion budget",
          });
          yield* board.claimTask({
            projectId,
            taskId: coordClaimedTask.id,
            claimedByThreadId: coordId,
          });
          for (let i = 1; i <= 5; i += 1) {
            yield* board.post({
              projectId,
              taskId: coordClaimedTask.id,
              authorKind: "user",
              authorLabel: "You",
              kind: "note",
              body: `Long discussion feedback item ${i}: ${"D".repeat(350)}`,
            });
          }

          const crampedCoordCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: coordId,
          });
          expect(crampedCoordCtx.length - longInstructions.length).toBeLessThanOrEqual(
            ProjectContextBuilder.MAX_CONTEXT_CHARS,
          );
          expect(crampedCoordCtx).toContain(
            'overrides generic "Ordinary coding tasks need no T3 tools" guidance',
          );
          expect(crampedCoordCtx).toContain("### Project Board Summary");
          expect(crampedCoordCtx).toContain("### Preferred Worker Models");
          expect(crampedCoordCtx).toContain(
            `### Instructions (INSTRUCTIONS.md rev ${instrWritten.revision})`,
          );
          expect(crampedCoordCtx).toContain("R2 is the final review.");

          // 3. Worker claimed task discussion clips long posts with explicit postId + omitted count,
          //    and also surfaces clipped MEMORY.md pointer when room allows.
          const workerTask = yield* board.createTask({
            projectId,
            title: "Worker clipped discussion task",
          });
          yield* board.claimTask({
            projectId,
            taskId: workerTask.id,
            claimedByThreadId: workerId,
          });
          const longDiscussionPost = yield* board.post({
            projectId,
            taskId: workerTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "question",
            body: `Check every edge case carefully: ${"E".repeat(400)} DISCUSSION_TAIL_MARKER`,
          });

          const workerCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: workerId,
          });
          expect(workerCtx.length - longInstructions.length).toBeLessThanOrEqual(
            ProjectContextBuilder.MAX_CONTEXT_CHARS,
          );
          expect(workerCtx).toContain("### Claimed Task Discussion");
          expect(workerCtx).toContain(`project_board get_post postId="${longDiscussionPost.id}"`);
          expect(workerCtx).toMatch(/\(\d+ chars omitted; project_board get_post postId="/);
          expect(workerCtx).not.toContain("DISCUSSION_TAIL_MARKER");
          expect(workerCtx).toContain(
            `### Instructions (INSTRUCTIONS.md rev ${instrWritten.revision})`,
          );
          expect(workerCtx).toContain(`### Memory Index (MEMORY.md rev ${memWritten.revision})`);
          expect(workerCtx).toContain(
            'read full file via `project_memory` (`action: "read"`, `relPath: "MEMORY.md"`)',
          );

          // 4. Coordinator with empty/missing INSTRUCTIONS.md STILL includes an explicit INSTRUCTIONS.md pointer.
          const emptyInstrProjectId = ProjectId.make("proj-trunc-empty-instr");
          const emptyCoordId = ThreadId.make("thread:ctx-empty-instr-coord");
          yield* hub.enable({
            projectId: emptyInstrProjectId,
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId: emptyInstrProjectId,
            coordinatorThreadId: emptyCoordId,
          });
          const emptyInstrSeed = yield* memory.read(emptyInstrProjectId, "INSTRUCTIONS.md");
          yield* memory.write({
            projectId: emptyInstrProjectId,
            relPath: "INSTRUCTIONS.md",
            content: "   ",
            actorKind: "coordinator",
            expectedRevision: emptyInstrSeed.revision,
          });
          const emptyInstrCtx = yield* contextBuilder.buildTurnContext({
            projectId: emptyInstrProjectId,
            threadId: emptyCoordId,
          });
          expect(emptyInstrCtx.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
          expect(emptyInstrCtx).toContain("### Instructions (INSTRUCTIONS.md rev 2)");
          expect(emptyInstrCtx).toContain(
            'Read standing project rules via `project_memory` (`action: "read"`, `relPath: "INSTRUCTIONS.md"`)',
          );

          // 5. Claimed Task Discussion with many comments emits an explicit omission count and
          //    project_board get_task pointer instead of silently dropping comments at the cap.
          const manyCommentsWorker = ThreadId.make("thread:ctx-many-comments-worker");
          const manyCommentsTask = yield* board.createTask({
            projectId,
            title: "Task with many discussion comments",
          });
          yield* board.claimTask({
            projectId,
            taskId: manyCommentsTask.id,
            claimedByThreadId: manyCommentsWorker,
          });
          for (let i = 1; i <= 8; i += 1) {
            yield* TestClock.adjust("1 second");
            yield* board.post({
              projectId,
              taskId: manyCommentsTask.id,
              authorKind: "user",
              authorLabel: "You",
              kind: "note",
              body: `Discussion item #${i}: ${"C".repeat(140)}`,
            });
          }
          const manyCommentsCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: manyCommentsWorker,
          });
          expect(manyCommentsCtx.length - longInstructions.length).toBeLessThanOrEqual(
            ProjectContextBuilder.MAX_CONTEXT_CHARS,
          );
          expect(manyCommentsCtx).toContain("### Claimed Task Discussion");
          expect(manyCommentsCtx).toContain("Discussion item #8:");
          expect(manyCommentsCtx).not.toContain("Discussion item #1:");
          expect(manyCommentsCtx).toMatch(
            /\.\.\.\(\+\d+ comments omitted; read full discussion with project_board read_channel\(\{ taskId: "[^"]+" \}\)\)/,
          );
          expect(manyCommentsCtx).toContain(
            `project_board read_channel({ taskId: "${manyCommentsTask.id}" })`,
          );
          // Count how many items rendered and confirm rendered + omitted === 8.
          const renderedCount = [1, 2, 3, 4, 5, 6, 7, 8].filter((i) =>
            manyCommentsCtx.includes(`Discussion item #${i}:`),
          ).length;
          const omittedMatch = /\.\.\.\(\+(\d+) comments omitted;/.exec(manyCommentsCtx);
          expect(omittedMatch).not.toBeNull();
          expect(renderedCount + Number(omittedMatch![1])).toBe(8);

          // 6. Claimed Task Discussion across 4 claimed tasks emits valid individual read_channel calls
          //    and notes tasks beyond the 3-task discussion preview cap.
          const multiTaskWorker = ThreadId.make("thread:ctx-multi-task-worker");
          const multiTasks = [];
          for (let t = 1; t <= 4; t += 1) {
            const createdTask = yield* board.createTask({
              projectId,
              title: `Claimed discussion task ${t}`,
            });
            yield* board.claimTask({
              projectId,
              taskId: createdTask.id,
              claimedByThreadId: multiTaskWorker,
            });
            multiTasks.push(createdTask);
            for (let i = 1; i <= 5; i += 1) {
              yield* board.post({
                projectId,
                taskId: createdTask.id,
                authorKind: "user",
                authorLabel: "You",
                kind: "note",
                body: `Task ${t} comment #${i}: ${"M".repeat(120)}`,
              });
            }
          }
          const multiTaskCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: multiTaskWorker,
          });
          expect(multiTaskCtx.length - longInstructions.length).toBeLessThanOrEqual(
            ProjectContextBuilder.MAX_CONTEXT_CHARS,
          );
          expect(multiTaskCtx).toContain("+1 other claimed task not previewed");
          expect(multiTaskCtx).toContain(
            `project_board read_channel({ taskId: "${multiTasks[3]!.id}" })`,
          );
          expect(multiTaskCtx).not.toMatch(/get_task\(taskId:.*, taskId:/);
        }).pipe(Effect.provide(envLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProjectHubRuntime remote peer notices cite owning Hub environmentId and projectId in post and artifact comment retrieval hints",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-remote-peer-trunc-" });
        const projectId = ProjectId.make("proj-remote-peer-hub");
        const hubEnvId = EnvironmentId.make("env-owning-hub");
        const remoteEnvId = EnvironmentId.make("env-linked-worker");
        const coordId = ThreadId.make("thread:remote-peer-coord");
        const localSenderId = ThreadId.make("thread:remote-peer-sender");
        const remoteWorkerId = ThreadId.make("thread:remote-peer-worker");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [coordId, makeThreadShell(projectId, coordId, "Coordinator")],
          [localSenderId, makeThreadShell(projectId, localSenderId, "Local Sender")],
        ]);

        const deliveredNotices: Array<{
          readonly workerThreadId: ThreadId;
          readonly targetEnvironmentId: EnvironmentId | null | undefined;
          readonly prompt: string;
        }> = [];
        let runSeq = 0;

        const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
          wakeCoordinator: () =>
            Effect.succeed({ dispatched: true as const, runId: RunId.make("run:coord") }),
          notifyWorker: (input) =>
            Effect.sync(() => {
              runSeq += 1;
              deliveredNotices.push({
                workerThreadId: input.workerThreadId,
                targetEnvironmentId: input.targetEnvironmentId,
                prompt: input.prompt,
              });
              return { delivered: true as const, runId: RunId.make(`run:remote-${runSeq}`) };
            }),
        });

        const remoteReadResult: OrchestratorMcpThreadReadResult = {
          thread: {
            threadId: remoteWorkerId,
            projectId,
            title: "Remote Peer Worker",
            createdBy: "agent",
            creationSource: "mcp",
            status: "running",
            latestRunId: RunId.make("run-remote-latest"),
            activeRunId: RunId.make("run-remote-active"),
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            runtimeMode: "auto",
            interactionMode: "default",
            linkedPullRequest: null,
            titleRegeneration: null,
            branch: "feat/remote-worker",
            worktreePath: null,
            parentThreadId: null,
            relationshipToParent: null,
            delegatedFrom: {
              environmentId: hubEnvId,
              threadId: coordId,
              title: "Coordinator",
            },
            runCount: NonNegativeInt.make(1),
            itemCount: NonNegativeInt.make(1),
            pendingRequestCount: NonNegativeInt.make(0),
            archived: false,
            settled: false,
            settledAt: null,
            snoozed: false,
            snoozedUntil: null,
            createdAt: IsoDateTime.make("2026-11-28T14:00:00.000Z"),
            updatedAt: IsoDateTime.make("2026-11-28T15:00:00.000Z"),
          },
          recentRuns: [],
          items: [],
          nextPosition: null,
          hasMore: false,
        };

        const runtimeLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
          Layer.provideMerge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
          Layer.provideMerge(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
          ),
          Layer.provideMerge(
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              get: (envId) =>
                Effect.succeed(
                  envId === remoteEnvId
                    ? Option.some({
                        environmentId: remoteEnvId,
                        label: "Remote Worker Box",
                        urls: ["https://remote.local"],
                        access: "full-access" as const,
                        linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                        expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
                        lastReachedAt: null,
                        lastError: null,
                      })
                    : Option.none(),
                ),
            }),
          ),
          Layer.provideMerge(
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: () => Effect.succeed(remoteReadResult as never),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          // Remote worker has a claimed task on remoteEnvId so resolvePeerMentionTargets routes to it.
          const remoteTask = yield* board.createTask({
            projectId,
            title: "Remote worker build task",
            targetEnvironmentId: remoteEnvId,
          });
          yield* board.claimTask({
            projectId,
            taskId: remoteTask.id,
            claimedByThreadId: remoteWorkerId,
          });

          // 1. Clipped remote peer post cites owning Hub environmentId + projectId in project_board get_post.
          const longRemotePeerPost = yield* board.post({
            projectId,
            authorKind: "worker",
            authorThreadId: localSenderId,
            authorLabel: "Local Sender",
            kind: "handoff",
            body: `${"Remote peer handoff checklist item. ".repeat(50)}REMOTE_PEER_POST_TAIL`,
            mentions: [remoteWorkerId],
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: longRemotePeerPost,
            peerDeliveryContext: {
              explicitTargets: [{ threadId: remoteWorkerId, environmentId: remoteEnvId }],
            },
          });

          const remotePostNotice = deliveredNotices.find(
            (n) =>
              n.workerThreadId === remoteWorkerId &&
              n.targetEnvironmentId === remoteEnvId &&
              n.prompt.includes(`postId=${longRemotePeerPost.id}`),
          );
          expect(remotePostNotice).toBeDefined();
          expect(remotePostNotice!.prompt).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${longRemotePeerPost.id}"\`, \`environmentId: "${hubEnvId}"\`, \`projectId: "${projectId}"\`)`,
          );
          expect(remotePostNotice!.prompt).not.toContain("REMOTE_PEER_POST_TAIL");

          // 2. Clipped remote peer artifact comment cites owning Hub environmentId + projectId + includeResolved: true
          //    in BOTH project_board get_post and project_artifact list_comments.
          deliveredNotices.length = 0;
          const longRemoteQuote = `${"Remote quoted specification requirement. ".repeat(18)}REMOTE_QUOTE_TAIL`;
          const specContent = `# Remote Spec\n\n${longRemoteQuote}\n\nEnd.`;
          const published = yield* artifacts.publish({
            projectId,
            slug: "remote-peer-spec",
            title: "Remote Peer Spec",
            kind: "markdown",
            content: specContent,
            sourceThreadId: localSenderId,
          });
          const quoteStart = specContent.indexOf(longRemoteQuote);
          const commentThread = yield* hub.createArtifactComment({
            projectId,
            artifactId: published.artifact.id,
            artifactVersion: published.version.version,
            startOffset: quoteStart,
            endOffset: quoteStart + longRemoteQuote.length,
            quote: longRemoteQuote,
            body: `${"Detailed remote peer artifact comment. ".repeat(45)}REMOTE_ARTIFACT_BODY_TAIL`,
            authorKind: "worker",
            authorThreadId: localSenderId,
            authorLabel: "Local Sender",
            mentions: [remoteWorkerId],
          });
          const artifactPeerPost = yield* board.getPost(projectId, commentThread.anchor.rootPostId);
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: artifactPeerPost,
            peerDeliveryContext: {
              explicitTargets: [{ threadId: remoteWorkerId, environmentId: remoteEnvId }],
            },
          });

          const remoteArtifactNotice = deliveredNotices.find(
            (n) =>
              n.workerThreadId === remoteWorkerId &&
              n.targetEnvironmentId === remoteEnvId &&
              n.prompt.includes(`postId=${artifactPeerPost.id}`),
          );
          expect(remoteArtifactNotice).toBeDefined();
          expect(remoteArtifactNotice!.prompt).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${artifactPeerPost.id}"\`, \`environmentId: "${hubEnvId}"\`, \`projectId: "${projectId}"\`)`,
          );
          expect(remoteArtifactNotice!.prompt).toContain(
            `\`project_artifact\` (\`action: "list_comments"\`, \`artifactId: "${published.artifact.id}"\`, \`includeResolved: true\`, \`environmentId: "${hubEnvId}"\`, \`projectId: "${projectId}"\`)`,
          );
          expect(remoteArtifactNotice!.prompt).not.toContain("REMOTE_QUOTE_TAIL");
          expect(remoteArtifactNotice!.prompt).not.toContain("REMOTE_ARTIFACT_BODY_TAIL");
        }).pipe(Effect.provide(runtimeLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
