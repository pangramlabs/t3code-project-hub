import * as Digest from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { reanchorArtifactComment } from "@t3tools/contracts/artifactCommentAnchors";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as CryptoDigest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectHubHandlers from "../mcp/toolkits/projectHub/handlers.ts";
import { ProjectHubToolkit } from "../mcp/toolkits/projectHub/tools.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const makeTestLayer = (
  rootDir: string,
  options?: {
    readonly dispatchedPrompts?: Array<{ projectId: string; prompt: string }>;
    readonly workerNotices?: Array<{ workerThreadId: ThreadId; prompt: string }>;
    readonly workerNotifyResult?: (workerThreadId: ThreadId) => {
      readonly delivered: boolean;
      readonly runId: RunId | null;
    };
  },
) =>
  ProjectHubLayer.layerTest(
    rootDir,
    Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
      wakeCoordinator: ({ projectId, prompt }) =>
        Effect.sync(() => {
          options?.dispatchedPrompts?.push({ projectId, prompt });
          return { runId: RunId.make(`coord-run-${options?.dispatchedPrompts?.length ?? 1}`) };
        }),
      notifyWorker: ({ workerThreadId, prompt }) =>
        Effect.sync(() => {
          options?.workerNotices?.push({ workerThreadId, prompt });
          if (options?.workerNotifyResult !== undefined) {
            return options.workerNotifyResult(workerThreadId);
          }
          return { delivered: true, runId: RunId.make("worker-run-1") };
        }),
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, Digest.layer)));

const withTempRoot = <A, E, R>(prefix: string, body: (rootDir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.makeTempDirectory({ prefix });
    }),
    body,
    (dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
      }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect(
  "creates inline artifact comments backed by hub_posts, supports replies, resolve/reopen, and survives v(N+1) fuzzy re-anchoring",
  () =>
    withTempRoot("t3-artifact-comments-lifecycle-", (rootDir) =>
      Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const projectId = ProjectId.make("proj-comments-1");
        yield* hub.enable({ projectId, goal: "Inline review test" });

        const v1Text = [
          "# Architecture Spec",
          "",
          "The worker pool uses SQLite WAL for crash recovery.",
          "Checkpoints are written atomically.",
        ].join("\n");
        const publishedV1 = yield* hub.publishArtifact({
          projectId,
          slug: "arch-spec",
          title: "Architecture Spec",
          kind: "markdown",
          content: v1Text,
        });

        const quote = "worker pool uses SQLite WAL";
        const startOffset = v1Text.indexOf(quote);
        const endOffset = startOffset + quote.length;
        const created = yield* hub.createArtifactComment({
          projectId,
          artifactId: publishedV1.artifact.id,
          artifactVersion: 1,
          quote,
          prefixContext: v1Text.slice(Math.max(0, startOffset - 24), startOffset),
          suffixContext: v1Text.slice(endOffset, endOffset + 24),
          startOffset,
          endOffset,
          body: "Should we document WAL checkpoint size limits here?",
          authorKind: "user",
          authorLabel: "You",
        });

        expect(created.anchor.artifactId).toBe(publishedV1.artifact.id);
        expect(created.anchor.artifactVersion).toBe(1);
        expect(created.anchor.resolvedAt).toBeNull();
        expect(created.rootPost.kind).toBe("review");
        expect(created.rootPost.artifactIds).toEqual([publishedV1.artifact.id]);
        expect(created.replies).toEqual([]);

        // Verify the root comment is a real Board post in #reviews.
        const channels = yield* hub.board.listChannels(projectId);
        const reviewsChannel = channels.find((c) => c.name === "reviews");
        expect(reviewsChannel).toBeDefined();
        expect(created.rootPost.channelId).toBe(reviewsChannel!.id);
        const boardPosts = yield* hub.listPosts(projectId, { channelId: reviewsChannel!.id });
        expect(boardPosts.some((p) => p.id === created.rootPost.id)).toBe(true);

        // Reply in thread -> also stored as a real Board post in the same channel.
        const withReply = yield* hub.replyArtifactComment({
          projectId,
          anchorId: created.anchor.id,
          body: "Good point — adding the 64MB WAL limit in v2.",
          authorKind: "coordinator",
          authorLabel: "Coordinator",
        });
        expect(withReply.replies).toHaveLength(1);
        expect(withReply.replies[0]!.channelId).toBe(reviewsChannel!.id);
        expect(withReply.replies[0]!.body).toContain("64MB WAL limit");

        // Publish v2 with shifted offsets -> fuzzy re-anchor tracks the passage cleanly.
        const v2Text = [
          "# Architecture Spec",
          "",
          "Added executive overview paragraph that shifts every offset down.",
          "",
          "The worker pool uses SQLite WAL for crash recovery (64MB limit).",
          "Checkpoints are written atomically.",
        ].join("\n");
        yield* hub.publishArtifact({
          projectId,
          slug: "arch-spec",
          title: "Architecture Spec",
          kind: "markdown",
          content: v2Text,
          changeNote: "Documented 64MB WAL limit",
        });
        const reanchoredV2 = reanchorArtifactComment(v2Text, withReply.anchor, {
          onRecordedVersion: false,
        });
        expect(reanchoredV2.status).toBe("anchored");
        expect(reanchoredV2.startOffset).toBe(v2Text.indexOf(quote));
        expect(reanchoredV2.endOffset).toBe(v2Text.indexOf(quote) + quote.length);

        // Resolve -> hidden from default open list, visible with includeResolved: true, reopenable!
        const resolved = yield* hub.resolveArtifactComment({
          projectId,
          anchorId: created.anchor.id,
          resolved: true,
          resolvedBy: "You",
        });
        expect(resolved.anchor.resolvedAt).not.toBeNull();
        expect(resolved.anchor.resolvedBy).toBe("You");

        const openOnly = yield* hub.listArtifactComments(projectId, publishedV1.artifact.id);
        expect(openOnly).toHaveLength(0);
        const allThreads = yield* hub.listArtifactComments(projectId, publishedV1.artifact.id, {
          includeResolved: true,
        });
        expect(allThreads).toHaveLength(1);
        expect(allThreads[0]!.replies).toHaveLength(1);

        const reopened = yield* hub.resolveArtifactComment({
          projectId,
          anchorId: created.anchor.id,
          resolved: false,
          resolvedBy: null,
        });
        expect(reopened.anchor.resolvedAt).toBeNull();
        expect(reopened.anchor.resolvedBy).toBeNull();
        const openAfterReopen = yield* hub.listArtifactComments(projectId, publishedV1.artifact.id);
        expect(openAfterReopen).toHaveLength(1);
      }).pipe(Effect.provide(makeTestLayer(rootDir))),
    ),
);

it.effect(
  "routes inline comments on worker-authored artifacts to the authoring worker, falls back to coordinator when unavailable, and routes @coordinator / coordinator-authored comments",
  () =>
    withTempRoot("t3-artifact-comments-routing-", (rootDir) =>
      Effect.gen(function* () {
        const dispatchedPrompts: Array<{ projectId: string; prompt: string }> = [];
        const workerNotices: Array<{ workerThreadId: ThreadId; prompt: string }> = [];
        const activeWorkers = new Set<ThreadId>([ThreadId.make("worker-author-1")]);

        const layer = makeTestLayer(rootDir, {
          dispatchedPrompts,
          workerNotices,
          workerNotifyResult: (workerThreadId) =>
            activeWorkers.has(workerThreadId)
              ? { delivered: true, runId: RunId.make("worker-run-ok") }
              : { delivered: false, runId: null },
        });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
          const projectId = ProjectId.make("proj-comments-route");
          const coordThreadId = ThreadId.make("coord-thread-1");
          const workerThreadId = ThreadId.make("worker-author-1");
          const deadWorkerThreadId = ThreadId.make("worker-settled-2");

          yield* hub.enable({ projectId, goal: "Routing test" });
          yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });

          // 1. Worker-authored artifact -> wakes authoring worker AND (with @coordinator) also enqueues coordinator mention.
          const workerArtifact = yield* hub.publishArtifact({
            projectId,
            slug: "worker-plan",
            title: "Worker Implementation Plan",
            kind: "markdown",
            content: "Step 1: migrate schema cleanly without touching upstream.",
            sourceThreadId: workerThreadId,
          });
          const comment1 = yield* hub.createArtifactComment({
            projectId,
            artifactId: workerArtifact.artifact.id,
            artifactVersion: 1,
            quote: "migrate schema cleanly",
            prefixContext: "Step 1: ",
            suffixContext: " without touching upstream.",
            startOffset: 8,
            endOffset: 30,
            body: "Please add an index on artifact_id too @coordinator",
            authorKind: "user",
            authorLabel: "You",
          });

          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: comment1.rootPost,
          });

          expect(workerNotices).toHaveLength(1);
          expect(workerNotices[0]!.workerThreadId).toBe(workerThreadId);
          expect(workerNotices[0]!.prompt).toContain("worker-plan");
          expect(workerNotices[0]!.prompt).toContain("migrate schema cleanly");
          expect(workerNotices[0]!.prompt).toContain(comment1.anchor.id);
          expect(workerNotices[0]!.prompt).toContain("reply_comment");

          // Coordinator also received the @coordinator mention with artifactComment payload.
          yield* runtime.drainProjectNow(projectId);
          expect(dispatchedPrompts).toHaveLength(1);
          expect(dispatchedPrompts[0]!.prompt).toContain("worker-plan");
          expect(dispatchedPrompts[0]!.prompt).toContain("migrate schema cleanly");
          expect(dispatchedPrompts[0]!.prompt).toContain("reply_comment");

          // 2. Settled/unavailable authoring worker -> falls back cleanly to Coordinator inbox.
          const deadWorkerArtifact = yield* hub.publishArtifact({
            projectId,
            slug: "settled-worker-doc",
            title: "Settled Worker Doc",
            kind: "markdown",
            content: "Draft benchmark numbers for cold start.",
            sourceThreadId: deadWorkerThreadId,
          });
          const comment2 = yield* hub.createArtifactComment({
            projectId,
            artifactId: deadWorkerArtifact.artifact.id,
            artifactVersion: 1,
            quote: "cold start",
            prefixContext: "benchmark numbers for ",
            suffixContext: ".",
            startOffset: 28,
            endOffset: 38,
            body: "Can we include p99 latency as well?",
            authorKind: "user",
            authorLabel: "You",
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: comment2.rootPost,
          });
          yield* runtime.drainProjectNow(projectId);
          expect(dispatchedPrompts).toHaveLength(2);
          expect(dispatchedPrompts[1]!.prompt).toContain("settled-worker-doc");
          expect(dispatchedPrompts[1]!.prompt).toContain("workerDeliveryFallback");

          // 3. Coordinator-authored artifact without explicit @coordinator -> routes to Coordinator.
          const coordArtifact = yield* hub.publishArtifact({
            projectId,
            slug: "coord-roadmap",
            title: "Coordinator Roadmap",
            kind: "markdown",
            content: "Milestone M8 delivers inline artifact review.",
            sourceThreadId: coordThreadId,
          });
          const comment3 = yield* hub.createArtifactComment({
            projectId,
            artifactId: coordArtifact.artifact.id,
            artifactVersion: 1,
            quote: "inline artifact review",
            prefixContext: "Milestone M8 delivers ",
            suffixContext: ".",
            startOffset: 22,
            endOffset: 44,
            body: "Let's also include mobile read/reply support.",
            authorKind: "user",
            authorLabel: "You",
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: comment3.rootPost,
          });
          yield* runtime.drainProjectNow(projectId);
          expect(dispatchedPrompts).toHaveLength(3);
          expect(dispatchedPrompts[2]!.prompt).toContain("coord-roadmap");
          expect(dispatchedPrompts[2]!.prompt).toContain("inline artifact review");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect(
  "round-trips hub_artifact_comment_anchors and replies in ProjectHubTransferService and omits v12 fields for <=11 or empty hubs",
  () =>
    withTempRoot("t3-artifact-comments-transfer-", (baseDir) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const srcRoot = path.join(baseDir, "src");
        const dstRoot = path.join(baseDir, "dst");
        const projectId = ProjectId.make("proj-transfer-comments");
        const targetProjectId = ProjectId.make("proj-transfer-comments-dst");

        // 1. Untouched hub with zero comments omits v12 keys even on default export.
        const emptyBundle = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId, goal: "Transfer test" });
          return yield* hub.exportBundle(projectId);
        }).pipe(Effect.provide(makeTestLayer(srcRoot)));
        expect("artifactCommentAnchors" in emptyBundle.payload).toBe(false);
        expect("artifactCommentReplies" in emptyBundle.payload).toBe(false);

        // 2. Seed artifact + inline comment + reply + resolved state, export default/v12 and v11/v8.
        const exported = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId, goal: "Transfer test" });
          const art = yield* hub.publishArtifact({
            projectId,
            slug: "design-doc",
            title: "Design Doc",
            kind: "markdown",
            content: "Portable hub bundles verify SHA-256 integrity.",
          });
          const thread = yield* hub.createArtifactComment({
            projectId,
            artifactId: art.artifact.id,
            artifactVersion: 1,
            quote: "SHA-256 integrity",
            prefixContext: "verify ",
            suffixContext: ".",
            startOffset: 28,
            endOffset: 45,
            body: "Verify round-trip of anchors too.",
            authorKind: "user",
            authorLabel: "You",
          });
          yield* hub.replyArtifactComment({
            projectId,
            anchorId: thread.anchor.id,
            body: "Done and verified.",
            authorKind: "coordinator",
            authorLabel: "Coordinator",
          });
          yield* hub.resolveArtifactComment({
            projectId,
            anchorId: thread.anchor.id,
            resolved: true,
            resolvedBy: "Coordinator",
          });

          const v12Bundle = yield* hub.exportBundle(projectId, { targetSchemaVersion: 12 });
          const v11Bundle = yield* hub.exportBundle(projectId, { targetSchemaVersion: 11 });
          const v8Bundle = yield* hub.exportBundle(projectId, { targetSchemaVersion: 8 });
          return {
            artId: art.artifact.id,
            anchorId: thread.anchor.id,
            v12Bundle,
            v11Bundle,
            v8Bundle,
          };
        }).pipe(Effect.provide(makeTestLayer(srcRoot)));

        expect(exported.v12Bundle.payload.artifactCommentAnchors).toHaveLength(1);
        expect(exported.v12Bundle.payload.artifactCommentReplies).toHaveLength(1);
        expect("artifactCommentAnchors" in exported.v11Bundle.payload).toBe(false);
        expect("artifactCommentReplies" in exported.v11Bundle.payload).toBe(false);
        expect("artifactCommentAnchors" in exported.v8Bundle.payload).toBe(false);
        expect("artifactCommentReplies" in exported.v8Bundle.payload).toBe(false);

        // 3. Import v12 bundle into a fresh hub and verify comments + replies + resolved state restored.
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const summary = yield* hub.importBundle(targetProjectId, exported.v12Bundle);
          expect(summary.artifactCommentAnchorCount).toBe(1);
          expect(summary.artifactCommentReplyCount).toBe(1);

          const restored = yield* hub.listArtifactComments(targetProjectId, exported.artId, {
            includeResolved: true,
          });
          expect(restored).toHaveLength(1);
          expect(restored[0]!.anchor.id).toBe(exported.anchorId);
          expect(restored[0]!.anchor.quote).toBe("SHA-256 integrity");
          expect(restored[0]!.anchor.resolvedBy).toBe("Coordinator");
          expect(restored[0]!.replies).toHaveLength(1);
          expect(restored[0]!.replies[0]!.body).toBe("Done and verified.");
        }).pipe(Effect.provide(makeTestLayer(dstRoot)));
      }),
    ),
);

it.effect(
  "exposes list_comments, reply_comment, and resolve_comment via project_artifact MCP tool",
  () =>
    withTempRoot("t3-artifact-comments-mcp-", (rootDir) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-mcp-comments");
        const envId = EnvironmentId.make("env-local");
        const workerThreadId = ThreadId.make("worker-mcp-1");
        const mockShell = {
          ...McpToolAccessTestkit.liveThreadShell(workerThreadId),
          projectId,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          title: "Worker MCP",
        };
        const fakeThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(mockShell),
          listProjectThreads: () => Effect.succeed([mockShell]),
        });
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId: envId,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "test",
          projectHubEnabled: true,
          thread: {
            threadId: workerThreadId,
            providerSessionId: "sess-mcp-1",
            providerInstanceId: ProviderInstanceId.make("antigravity"),
          },
          client: undefined,
        };

        const baseLayer = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
          Layer.provide(
            ServerConfig.layerTest(rootDir, { prefix: "t3-artifact-comments-config-" }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(makeTestLayer(rootDir), fakeThreadManagement, Digest.layer),
          ),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const toolkit = yield* ProjectHubToolkit;
          yield* hub.enable({ projectId, goal: "MCP artifact comments" });
          const art = yield* hub.publishArtifact({
            projectId,
            slug: "mcp-spec",
            title: "MCP Spec",
            kind: "markdown",
            content: "Agents can list, reply to, and resolve inline comments.",
            sourceThreadId: workerThreadId,
          });
          const created = yield* hub.createArtifactComment({
            projectId,
            artifactId: art.artifact.id,
            artifactVersion: 1,
            quote: "list, reply to, and resolve",
            prefixContext: "Agents can ",
            suffixContext: " inline comments.",
            startOffset: 11,
            endOffset: 38,
            body: "Can you confirm resolve supports reopening too?",
            authorKind: "user",
            authorLabel: "You",
          });

          const [listed] = yield* toolkit
            .handle("project_artifact", {
              action: "list_comments",
              artifactId: art.artifact.slug,
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(listed?.isFailure).toBe(false);
          if (listed && !listed.isFailure) {
            const listResult = listed.result as {
              readonly comments?: ReadonlyArray<ProjectArtifactCommentThread>;
            };
            expect(listResult.comments).toHaveLength(1);
            expect(listResult.comments![0]!.anchor.id).toBe(created.anchor.id);
          }

          const [replied] = yield* toolkit
            .handle("project_artifact", {
              action: "reply_comment",
              anchorId: created.anchor.id,
              body: "Confirmed — `resolve_comment` accepts `resolved: false` to reopen.",
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(replied?.isFailure).toBe(false);
          if (replied && !replied.isFailure) {
            const replyResult = replied.result as {
              readonly comment?: ProjectArtifactCommentThread;
            };
            expect(replyResult.comment?.replies).toHaveLength(1);
            expect(replyResult.comment?.replies[0]!.authorKind).toBe("worker");
          }

          const [resolved] = yield* toolkit
            .handle("project_artifact", {
              action: "resolve_comment",
              anchorId: created.anchor.id,
              resolved: true,
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(resolved?.isFailure).toBe(false);
          if (resolved && !resolved.isFailure) {
            const resolveResult = resolved.result as {
              readonly comment?: ProjectArtifactCommentThread;
            };
            expect(resolveResult.comment?.anchor.resolvedAt).not.toBeNull();
          }

          const [reopened] = yield* toolkit
            .handle("project_artifact", {
              action: "resolve_comment",
              anchorId: created.anchor.id,
              resolved: false,
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(reopened?.isFailure).toBe(false);
          if (reopened && !reopened.isFailure) {
            const reopenResult = reopened.result as {
              readonly comment?: ProjectArtifactCommentThread;
            };
            expect(reopenResult.comment?.anchor.resolvedAt).toBeNull();
          }
        }).pipe(
          Effect.provide(baseLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      }),
    ),
);

it.effect(
  "R1-1: interrupted peer delivery recovery on a user artifact comment never wakes the Coordinator twice under mention:<postId>",
  () =>
    withTempRoot("t3-artifact-comments-r1-1-", (rootDir) =>
      Effect.gen(function* () {
        const dispatchedPrompts: Array<{ projectId: string; prompt: string }> = [];
        const workerNotices: Array<{ workerThreadId: ThreadId; prompt: string }> = [];
        const projectId = ProjectId.make("proj-comments-r1-1");
        const coordThreadId = ThreadId.make("coord-r1-1");
        const authorWorkerId = ThreadId.make("worker-author-r1-1");
        const peerWorkerId = ThreadId.make("worker-peer-r1-1");

        const peerDelivered = yield* Deferred.make<void>();
        const layer = makeTestLayer(rootDir, {
          dispatchedPrompts,
          workerNotices,
          workerNotifyResult: (workerThreadId) => {
            if (workerThreadId === peerWorkerId) {
              Deferred.doneUnsafe(peerDelivered, Exit.void);
            }
            return { delivered: true, runId: RunId.make("worker-run-r1-1") };
          },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

            yield* hub.enable({ projectId, goal: "R1-1 dedupe recovery" });
            yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });

            const artifact = yield* hub.publishArtifact({
              projectId,
              slug: "r1-1-spec",
              title: "R1-1 Spec",
              kind: "markdown",
              content: "Peer delivery recovery must preserve artifact comment ownership.",
              sourceThreadId: authorWorkerId,
            });
            const comment = yield* hub.createArtifactComment({
              projectId,
              artifactId: artifact.artifact.id,
              artifactVersion: 1,
              quote: "artifact comment ownership",
              prefixContext: "must preserve ",
              suffixContext: ".",
              startOffset: 37,
              endOffset: 63,
              body: `Please review @coordinator and @${peerWorkerId}`,
              mentions: ["coordinator", peerWorkerId],
              authorKind: "user",
              authorLabel: "You",
            });

            // Primary live pass routes to authoring worker + enqueues Coordinator under board-post:<postId>.
            yield* runtime.handleBoardEvent({
              type: "post_created",
              projectId,
              post: comment.rootPost,
            });
            yield* hub.inbox.completePeerFanoutIntent(projectId, comment.rootPost.id);

            // Simulate a crash mid-delivery for the sibling peer recipient.
            const reservedPeer = yield* hub.inbox.reservePeerDelivery({
              projectId,
              workerThreadId: peerWorkerId,
              targetEnvironmentId: null,
              postId: comment.rootPost.id,
              authorThreadId: null,
              authorEnvironmentId: null,
              enforceGuard: false,
            });
            expect(reservedPeer.status).toBe("claimed");

            // Startup recovery runs recoverInterruptedPeerDelivery -> must NOT enqueue mention:<postId>.
            yield* runtime.start();
            yield* Deferred.await(peerDelivered);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            expect(yield* hub.inbox.listInterruptedWorkerDeliveries()).toEqual([]);

            const recentEvents = yield* hub.inbox.listRecent(projectId, 20);
            expect(
              recentEvents.find((e) => e.dedupeKey === `board-post:${comment.rootPost.id}`),
            ).toBeDefined();
            expect(
              recentEvents.find((e) => e.dedupeKey === `mention:${comment.rootPost.id}`),
            ).toBeUndefined();

            // Draining inbox wakes Coordinator exactly once, while peer worker also received its notice.
            yield* runtime.drainProjectNow(projectId);
            expect(dispatchedPrompts).toHaveLength(1);
            expect(workerNotices.some((n) => n.workerThreadId === authorWorkerId)).toBe(true);
            expect(workerNotices.some((n) => n.workerThreadId === peerWorkerId)).toBe(true);
          }),
        ).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect(
  "R1-2: replay after a crash between Coordinator fallback commit and fanout completion never re-wakes the authoring worker",
  () =>
    withTempRoot("t3-artifact-comments-r1-2-", (rootDir) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-comments-r1-2");
        const coordThreadId = ThreadId.make("coord-r1-2");
        const authorWorkerId = ThreadId.make("worker-author-r1-2");
        const dispatchedPrompts: Array<{ projectId: string; prompt: string }> = [];
        const workerNotices: Array<{ workerThreadId: ThreadId; prompt: string }> = [];
        let workerAvailable = false;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const db = yield* ProjectHubDb.ProjectHubDb;

            yield* hub.enable({ projectId, goal: "R1-2 replay after fallback" });
            yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });

            const artifact = yield* hub.publishArtifact({
              projectId,
              slug: "r1-2-spec",
              title: "R1-2 Spec",
              kind: "markdown",
              content: "Fallback decision must survive crash before fanout completion.",
              sourceThreadId: authorWorkerId,
            });
            const comment = yield* hub.createArtifactComment({
              projectId,
              artifactId: artifact.artifact.id,
              artifactVersion: 1,
              quote: "Fallback decision",
              prefixContext: "",
              suffixContext: " must survive crash",
              startOffset: 0,
              endOffset: 17,
              body: "Can you double-check edge cases?",
              authorKind: "user",
              authorLabel: "You",
            });

            // Phase 1: authoring worker is unavailable -> commits Coordinator fallback atomically with outcome.
            yield* runtime.handleBoardEvent({
              type: "post_created",
              projectId,
              post: comment.rootPost,
            });
            expect(workerNotices).toHaveLength(1);

            const outcome = yield* hub.inbox.getArtifactCommentRoutingOutcome(
              projectId,
              comment.rootPost.id,
            );
            expect(outcome).toEqual({
              outcome: "coordinator_fallback",
              workerThreadId: authorWorkerId,
            });

            // Simulate a crash right after fallback commit and BEFORE completePeerFanoutIntent ran.
            yield* db.sql`
              UPDATE hub_inbox_events
              SET status = 'processing', processed_at = NULL
              WHERE project_id = ${projectId}
                AND source_id = ${comment.rootPost.id}
                AND coalesced_into_batch_id = ${ProjectInboxService.WORKER_DELIVERY_MARKER_BATCH_ID}
                AND json_extract(payload_json, '$.deliveryKind') = 'peer_fanout_intent'
            `;
            const pendingIntents = yield* hub.inbox.listPendingPeerFanoutIntents();
            expect(pendingIntents.some((intent) => intent.postId === comment.rootPost.id)).toBe(
              true,
            );

            // Phase 2: worker becomes available before startup recovery replays the pending fanout intent.
            workerAvailable = true;
            yield* runtime.start();
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            // Recovery MUST NOT re-attempt authoring worker delivery even though the worker is now available.
            expect(workerNotices).toHaveLength(1);
            expect(yield* hub.inbox.listPendingPeerFanoutIntents()).toEqual([]);

            // Drain Coordinator -> receives the single fallback event committed before the crash.
            yield* runtime.drainProjectNow(projectId);
            expect(dispatchedPrompts).toHaveLength(1);
            expect(dispatchedPrompts[0]!.prompt).toContain("workerDeliveryFallback");
            expect(dispatchedPrompts[0]!.prompt).toContain(comment.rootPost.id);
          }),
        ).pipe(
          Effect.provide(
            makeTestLayer(rootDir, {
              dispatchedPrompts,
              workerNotices,
              workerNotifyResult: () =>
                workerAvailable
                  ? { delivered: true, runId: RunId.make("worker-run-2") }
                  : { delivered: false, runId: null },
            }),
          ),
        );
      }),
    ),
);

it.effect(
  "R1-2: a worker claim attempted after a concurrent route committed Coordinator fallback is refused in the same statement",
  () =>
    withTempRoot("t3-artifact-comments-r1-2-fence-", (rootDir) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-comments-r1-2-fence");
        const authorWorkerId = ThreadId.make("worker-author-r1-2-fence");
        const postId = "post-r1-2-fence";

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          yield* hub.enable({ projectId, goal: "R1-2 claim fence" });

          // Live route claims the author delivery.
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: authorWorkerId,
              postId,
              fenceArtifactCommentOutcome: true,
            }),
          ).toBe(true);
          // Startup recovery reads the outcome before the live route commits it.
          expect(yield* inbox.getArtifactCommentRoutingOutcome(projectId, postId)).toBeNull();

          // Live route commits Coordinator fallback and drops its claim atomically.
          yield* inbox.transitionWorkerDeliveryToCoordinatorFallback({
            projectId,
            postId,
            workerThreadIds: [authorWorkerId],
            fallbackEvent: {
              kind: "board_comment",
              sourceType: "board",
              sourceId: postId,
              dedupeKey: `board-post:${postId}`,
              priority: 40,
              payload: { postId, workerDeliveryFallback: true, workerThreadId: authorWorkerId },
            },
            recordArtifactCommentOutcome: {
              outcome: "coordinator_fallback",
              workerThreadId: authorWorkerId,
            },
          });

          // Recovery resumes with its stale read: the fenced claim must not succeed.
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: authorWorkerId,
              postId,
              fenceArtifactCommentOutcome: true,
            }),
          ).toBe(false);
          // Unfenced claims (non-artifact deliveries) keep their existing semantics.
          const unfenced = yield* inbox.tryClaimWorkerDelivery({
            projectId,
            workerThreadId: authorWorkerId,
            postId,
          });
          expect(unfenced).toBe(true);
        }).pipe(Effect.provide(makeTestLayer(rootDir)));
      }),
    ),
);

it.effect(
  "R1-2: startup recovery waits for an in-flight live route on the same post and never wakes the author after its Coordinator fallback",
  () =>
    withTempRoot("t3-artifact-comments-r1-2-race-", (rootDir) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-comments-r1-2-race");
        const coordThreadId = ThreadId.make("coord-r1-2-race");
        const authorWorkerId = ThreadId.make("worker-author-r1-2-race");
        const dispatchedPrompts: Array<{ projectId: string; prompt: string }> = [];
        const workerNotices: Array<{ workerThreadId: ThreadId; prompt: string }> = [];
        const liveNotifyEntered = yield* Deferred.make<void>();
        const releaseLiveNotify = yield* Deferred.make<void>();
        let notifyCalls = 0;

        const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
          wakeCoordinator: ({ projectId: pid, prompt }) =>
            Effect.sync(() => {
              dispatchedPrompts.push({ projectId: pid, prompt });
              return { runId: RunId.make(`coord-run-${dispatchedPrompts.length}`) };
            }),
          notifyWorker: ({ workerThreadId, prompt }) =>
            Effect.gen(function* () {
              notifyCalls += 1;
              workerNotices.push({ workerThreadId, prompt });
              if (notifyCalls === 1) {
                // Live delivery finds the author unavailable, but only after recovery has started.
                yield* Deferred.succeed(liveNotifyEntered, undefined);
                yield* Deferred.await(releaseLiveNotify);
                return { delivered: false, runId: null };
              }
              return { delivered: true, runId: RunId.make("worker-run-late") };
            }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

            yield* hub.enable({ projectId, goal: "R1-2 concurrent recovery" });
            yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });
            const artifact = yield* hub.publishArtifact({
              projectId,
              slug: "r1-2-race-spec",
              title: "R1-2 Race Spec",
              kind: "markdown",
              content: "Concurrent recovery must respect the live routing outcome.",
              sourceThreadId: authorWorkerId,
            });
            const comment = yield* hub.createArtifactComment({
              projectId,
              artifactId: artifact.artifact.id,
              artifactVersion: 1,
              quote: "Concurrent recovery",
              prefixContext: "",
              suffixContext: " must respect",
              startOffset: 0,
              endOffset: 19,
              body: "Please confirm ordering.",
              authorKind: "user",
              authorLabel: "You",
            });

            const liveFiber = yield* runtime
              .handleBoardEvent({ type: "post_created", projectId, post: comment.rootPost })
              .pipe(Effect.forkChild);
            yield* Deferred.await(liveNotifyEntered);

            // Startup recovery sees the post's still-pending fanout intent while live routing is in flight.
            yield* runtime.start();
            for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
            expect(
              (yield* hub.inbox.listPendingPeerFanoutIntents()).some(
                (intent) => intent.postId === comment.rootPost.id,
              ),
            ).toBe(true);
            expect(workerNotices).toHaveLength(1);

            // Live routing commits Coordinator fallback; recovery then observes that outcome.
            yield* Deferred.succeed(releaseLiveNotify, undefined);
            yield* Fiber.join(liveFiber);
            for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;

            expect(workerNotices).toHaveLength(1);
            expect(
              yield* hub.inbox.getArtifactCommentRoutingOutcome(projectId, comment.rootPost.id),
            ).toEqual({ outcome: "coordinator_fallback", workerThreadId: authorWorkerId });
            expect(yield* hub.inbox.listPendingPeerFanoutIntents()).toEqual([]);

            yield* runtime.drainProjectNow(projectId);
            expect(dispatchedPrompts).toHaveLength(1);
            expect(dispatchedPrompts[0]!.prompt).toContain("workerDeliveryFallback");
          }),
        ).pipe(
          Effect.provide(
            ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, Digest.layer)),
            ),
          ),
        );
      }),
    ),
);

it.effect(
  "R1-7: transfer import rejects bundles whose artifact comment anchor references a missing artifact version",
  () =>
    withTempRoot("t3-artifact-comments-r1-7-", (baseDir) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const srcRoot = path.join(baseDir, "src");
        const dstRoot = path.join(baseDir, "dst");
        const projectId = ProjectId.make("proj-transfer-r1-7-src");
        const targetProjectId = ProjectId.make("proj-transfer-r1-7-dst");

        const validBundle = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId, goal: "R1-7 transfer check" });
          const art = yield* hub.publishArtifact({
            projectId,
            slug: "spec-v1",
            title: "Spec V1",
            kind: "markdown",
            content: "Version 1 content only.",
          });
          yield* hub.createArtifactComment({
            projectId,
            artifactId: art.artifact.id,
            artifactVersion: 1,
            quote: "Version 1 content",
            prefixContext: "",
            suffixContext: " only.",
            startOffset: 0,
            endOffset: 17,
            body: "Check version FK on import.",
            authorKind: "user",
            authorLabel: "You",
          });
          return yield* hub.exportBundle(projectId, { targetSchemaVersion: 12 });
        }).pipe(Effect.provide(makeTestLayer(srcRoot)));

        const mutatedPayload = {
          ...validBundle.payload,
          artifactCommentAnchors: validBundle.payload.artifactCommentAnchors?.map((anchor) => ({
            ...anchor,
            artifactVersion: 99,
          })),
        };
        const digester = yield* CryptoDigest.Digest;
        const recomputedSha = Hex.encode(
          yield* digester.digest(
            CryptoDigest.sha256,
            new TextEncoder().encode(
              ProjectHubTransferService.canonicalJsonStringify({
                formatVersion: validBundle.formatVersion,
                exportedAt: validBundle.exportedAt,
                sourceProjectId: validBundle.sourceProjectId,
                payload: mutatedPayload,
              }),
            ),
          ),
        );
        const corruptBundle = {
          ...validBundle,
          bundleSha256: recomputedSha,
          payload: mutatedPayload,
        };

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const exit = yield* Effect.exit(hub.importBundle(targetProjectId, corruptBundle));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(String(exit.cause)).toContain("artifactVersion");
            expect(String(exit.cause)).toContain(":99");
          }
          // Target hub must remain unwritten when validation rejects the bundle.
          expect(yield* hub.getConfig(targetProjectId)).toBeNull();
        }).pipe(Effect.provide(makeTestLayer(dstRoot)));
      }).pipe(Effect.provide(Digest.layer)),
    ),
);
