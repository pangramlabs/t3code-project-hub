import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import { isoFromEpochMs } from "./projectHubUtils.ts";

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-pagination-${suffix}`);
      return ProjectHubLayer.layerTest(rootDir);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "pages channel and project-wide Board posts stably across identical timestamps and concurrent inserts",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;

      const projectId = ProjectId.make("proj-board-post-paging");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const channels = yield* board.listChannels(projectId);
      const general = channels.find((ch) => ch.name === "general")!;
      const decisions = channels.find((ch) => ch.name === "decisions")!;

      // Insert 120 posts into #general with intentionally tied timestamps across batches,
      // plus 5 posts into #decisions, so project-wide snapshot (100) and channel pages both truncate.
      const generalIds: string[] = [];
      yield* db.sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 1; i <= 120; i += 1) {
            const id = `post-gen-${String(i).padStart(3, "0")}`;
            generalIds.push(id);
            const minute = String(Math.floor((i - 1) / 3)).padStart(2, "0");
            const createdAt = `2026-11-30T10:${minute}:00.000Z`;
            yield* db.sql`
              INSERT INTO hub_posts (
                id, project_id, channel_id, task_id, author_kind, author_thread_id,
                author_label, kind, body, artifact_ids_json, mentions_json, created_at
              ) VALUES (
                ${id}, ${projectId}, ${general.id}, NULL, 'worker', NULL,
                'Worker', 'note', ${`General post #${i}`}, '[]', '[]', ${createdAt}
              )
            `;
          }
          for (let i = 1; i <= 5; i += 1) {
            const id = `post-dec-${i}`;
            yield* db.sql`
              INSERT INTO hub_posts (
                id, project_id, channel_id, task_id, author_kind, author_thread_id,
                author_label, kind, body, artifact_ids_json, mentions_json, created_at
              ) VALUES (
                ${id}, ${projectId}, ${decisions.id}, NULL, 'coordinator', NULL,
                'Coordinator', 'decision', ${`Decision #${i}`}, '[]', '[]', ${`2026-11-30T11:0${i}:00.000Z`}
              )
            `;
          }
        }),
      );

      // Walk #general in pages of 25, inserting a brand-new post after page 1 to verify
      // keyset stability (no duplicates, no skipped older posts).
      const page1 = yield* board.listPostsPage(projectId, {
        channelId: general.id,
        limit: 25,
      });
      expect(page1.totalCount).toBe(120);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.posts).toHaveLength(25);

      // Insert a newer post concurrently at the top of #general.
      yield* TestClock.setTime(Date.parse("2026-11-30T12:00:00.000Z"));
      const livePost = yield* board.post({
        projectId,
        channelId: general.id,
        authorKind: "user",
        authorLabel: "You",
        body: "Live post inserted during paging",
      });

      const walkedIds: string[] = page1.posts.map((post) => post.id);
      let cursor = page1.nextCursor;
      let pages = 1;
      while (cursor !== null) {
        const nextPage = yield* board.listPostsPage(projectId, {
          channelId: general.id,
          cursor,
          limit: 25,
        });
        expect(nextPage.totalCount).toBe(121);
        walkedIds.push(...nextPage.posts.map((post) => post.id));
        cursor = nextPage.nextCursor;
        pages += 1;
      }

      expect(pages).toBe(5);
      expect(walkedIds).toHaveLength(120);
      expect(new Set(walkedIds).size).toBe(120);
      expect(walkedIds).toEqual(generalIds.toReversed());
      expect(walkedIds).not.toContain(livePost.id);

      // Snapshot exposes bounded 100 recentPosts plus exact totalCount (126) and a working nextCursor.
      const snapshot = yield* hub.getSnapshot(projectId);
      expect(snapshot.recentPosts).toHaveLength(100);
      expect(snapshot.recentPostsTotalCount).toBe(126);
      expect(snapshot.recentPostsNextCursor).not.toBeNull();

      const olderProjectPage = yield* board.listPostsPage(projectId, {
        cursor: snapshot.recentPostsNextCursor!,
        limit: 50,
      });
      expect(olderProjectPage.totalCount).toBe(126);
      expect(olderProjectPage.hasMore).toBe(false);
      expect(olderProjectPage.nextCursor).toBeNull();
      expect(olderProjectPage.posts).toHaveLength(26);
      const combinedProjectIds = new Set([
        ...snapshot.recentPosts.map((p) => p.id),
        ...olderProjectPage.posts.map((p) => p.id),
      ]);
      expect(combinedProjectIds.size).toBe(126);

      // Malformed cursors fail with ProjectHubValidationError.
      const invalidCursorErr = yield* Effect.flip(
        board.listPostsPage(projectId, { channelId: general.id, cursor: "not-a-valid-cursor!!!" }),
      );
      expect(invalidCursorErr._tag).toBe("ProjectHubValidationError");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("board-posts"))),
);

it.effect(
  "pages task discussion posts chronologically with task:#seq mentions and non-UTC offsets",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;

      const projectId = ProjectId.make("proj-task-post-paging");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const channels = yield* board.listChannels(projectId);
      const general = channels.find((ch) => ch.name === "general")!;
      const task = yield* board.createTask({ projectId, title: "Long discussion task" });

      // Insert 27 linked posts: 25 direct task_id posts + 2 channel posts mentioning task:#seq
      // including a non-UTC offset timestamp.
      const expectedChronoIds: string[] = [];
      yield* db.sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 1; i <= 25; i += 1) {
            const id = `task-post-${String(i).padStart(2, "0")}`;
            expectedChronoIds.push(id);
            const second = String(i).padStart(2, "0");
            yield* db.sql`
              INSERT INTO hub_posts (
                id, project_id, channel_id, task_id, author_kind, author_thread_id,
                author_label, kind, body, artifact_ids_json, mentions_json, created_at
              ) VALUES (
                ${id}, ${projectId}, ${general.id}, ${task.id}, 'worker', NULL,
                'Worker', 'note', ${`Direct note ${i}`}, '[]', '[]', ${`2026-11-30T12:00:${second}.000Z`}
              )
            `;
          }
          // 12:00:26Z expressed as +02:00 (14:00:26+02:00) via body mention.
          yield* db.sql`
            INSERT INTO hub_posts (
              id, project_id, channel_id, task_id, author_kind, author_thread_id,
              author_label, kind, body, artifact_ids_json, mentions_json, created_at
            ) VALUES (
              'task-post-26-offset', ${projectId}, ${general.id}, NULL, 'coordinator', NULL,
              'Coordinator', 'review', ${`Checked task:#${task.seq} in review.`}, '[]', '[]',
              '2026-11-30T14:00:26.000+02:00'
            )
          `;
          expectedChronoIds.push("task-post-26-offset");

          // 12:00:27Z via mentions_json.
          yield* db.sql`
            INSERT INTO hub_posts (
              id, project_id, channel_id, task_id, author_kind, author_thread_id,
              author_label, kind, body, artifact_ids_json, mentions_json, created_at
            ) VALUES (
              'task-post-27-mention', ${projectId}, ${general.id}, NULL, 'worker', NULL,
              'Worker', 'handoff', 'Handoff summary', '[]', ${JSON.stringify([`task:#${task.seq}`])},
              '2026-11-30T12:00:27.000Z'
            )
          `;
          expectedChronoIds.push("task-post-27-mention");
        }),
      );

      const page1 = yield* board.listPostsPage(projectId, { taskId: task.id, limit: 10 });
      expect(page1.totalCount).toBe(27);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.posts.map((p) => p.id)).toEqual(expectedChronoIds.slice(17, 27));

      const page2 = yield* board.listPostsPage(projectId, {
        taskId: task.id,
        cursor: page1.nextCursor!,
        limit: 10,
      });
      expect(page2.totalCount).toBe(27);
      expect(page2.hasMore).toBe(true);
      expect(page2.posts.map((p) => p.id)).toEqual(expectedChronoIds.slice(7, 17));

      const page3 = yield* board.listPostsPage(projectId, {
        taskId: task.id,
        cursor: page2.nextCursor!,
        limit: 10,
      });
      expect(page3.totalCount).toBe(27);
      expect(page3.hasMore).toBe(false);
      expect(page3.nextCursor).toBeNull();
      expect(page3.posts.map((p) => p.id)).toEqual(expectedChronoIds.slice(0, 7));

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("board-task-posts"))),
);

it.effect("pages Board tasks with status, label, channelId filters and cursor stability", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const board = yield* ProjectBoardService.ProjectBoardService;

    const projectId = ProjectId.make("proj-board-task-paging");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const createdReady: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const task = yield* board.createTask({
        projectId,
        title: `Task ${i}`,
        priority: i % 3,
        labels: i % 2 === 0 ? ["even", "hub"] : ["odd", "hub"],
      });
      if (i > 9) {
        yield* board.updateTask({ projectId, taskId: task.id, status: "blocked", force: true });
      } else {
        createdReady.push(task.id);
      }
    }

    const readyPage1 = yield* board.listTasksPage(projectId, { status: "ready", limit: 4 });
    expect(readyPage1.totalCount).toBe(9);
    expect(readyPage1.hasMore).toBe(true);
    expect(readyPage1.nextCursor).not.toBeNull();
    expect(readyPage1.tasks).toHaveLength(4);
    expect(readyPage1.tasks.every((t) => t.status === "ready")).toBe(true);

    const readyPage2 = yield* board.listTasksPage(projectId, {
      status: "ready",
      cursor: readyPage1.nextCursor!,
      limit: 4,
    });
    expect(readyPage2.tasks).toHaveLength(4);
    expect(readyPage2.hasMore).toBe(true);

    const readyPage3 = yield* board.listTasksPage(projectId, {
      status: "ready",
      cursor: readyPage2.nextCursor!,
      limit: 4,
    });
    expect(readyPage3.tasks).toHaveLength(1);
    expect(readyPage3.hasMore).toBe(false);
    expect(readyPage3.nextCursor).toBeNull();

    const walkedIds = [
      ...readyPage1.tasks.map((t) => t.id),
      ...readyPage2.tasks.map((t) => t.id),
      ...readyPage3.tasks.map((t) => t.id),
    ];
    expect(new Set(walkedIds)).toEqual(new Set(createdReady));

    const blockedEven = yield* board.listTasksPage(projectId, {
      status: "blocked",
      label: "even",
      limit: 10,
    });
    expect(blockedEven.totalCount).toBe(2);
    expect(blockedEven.hasMore).toBe(false);
    expect(
      blockedEven.tasks.every((t) => t.status === "blocked" && t.labels.includes("even")),
    ).toBe(true);

    const invalidTaskCursor = yield* Effect.flip(
      board.listTasksPage(projectId, { cursor: "bad-cursor" }),
    );
    expect(invalidTaskCursor._tag).toBe("ProjectHubValidationError");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("board-tasks"))),
);

it.effect(
  "computes exact SQL unread counts beyond snapshot caps and pages Outbox history with filters and messageId lookup",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-outbox-paging-counts");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      // Seed 115 delivered attention alerts (> 100 snapshot attention cap!),
      // 3 delivered urgent alerts, 2 pending digests, 12 read alerts, 4 dismissed, and 2 silent/suppressed.
      const deliveredAttentionIds: string[] = [];
      yield* db.sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 1; i <= 115; i += 1) {
            const id = `attn-${String(i).padStart(3, "0")}`;
            deliveredAttentionIds.push(id);
            const ts = isoFromEpochMs(Date.UTC(2026, 10, 30, 1, 0, i));
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${id}, ${projectId}, 'attention', ${`Attention #${i}`}, ${`Body ${i}`}, NULL, NULL,
                NULL, NULL, 'delivered', NULL, NULL, NULL, ${ts}, ${ts}, NULL
              )
            `;
          }
          for (let i = 1; i <= 3; i += 1) {
            const ts = isoFromEpochMs(Date.UTC(2026, 10, 30, 3, 0, i));
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${`urgent-${i}`}, ${projectId}, 'urgent', ${`Urgent #${i}`}, 'Urgent body', NULL, NULL,
                NULL, NULL, 'delivered', NULL, NULL, NULL, ${ts}, ${ts}, NULL
              )
            `;
          }
          for (let i = 1; i <= 2; i += 1) {
            const ts = isoFromEpochMs(Date.UTC(2026, 10, 30, 3, 1, i));
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${`pending-${i}`}, ${projectId}, 'digest', ${`Pending #${i}`}, 'Pending body', NULL, NULL,
                NULL, NULL, 'pending', NULL, NULL, NULL, ${ts}, NULL, NULL
              )
            `;
          }
          for (let i = 1; i <= 12; i += 1) {
            const ts = isoFromEpochMs(Date.UTC(2026, 10, 30, 0, 0, i));
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${`read-${i}`}, ${projectId}, 'attention', ${`Read #${i}`}, 'Read body', NULL, NULL,
                NULL, NULL, 'read', NULL, NULL, NULL, ${ts}, ${ts}, ${ts}
              )
            `;
          }
          for (let i = 1; i <= 4; i += 1) {
            const ts = isoFromEpochMs(Date.UTC(2026, 10, 29, 23, 0, i));
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${`dismissed-${i}`}, ${projectId}, 'attention', ${`Dismissed #${i}`}, 'Dismissed body', NULL, NULL,
                NULL, NULL, 'dismissed', NULL, NULL, NULL, ${ts}, ${ts}, NULL
              )
            `;
          }
          for (let i = 1; i <= 2; i += 1) {
            const ts = isoFromEpochMs(Date.UTC(2026, 10, 29, 22, 0, i));
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${`silent-${i}`}, ${projectId}, 'silent', ${`Silent #${i}`}, 'Silent body', NULL, NULL,
                NULL, NULL, 'suppressed', NULL, NULL, NULL, ${ts}, NULL, NULL
              )
            `;
          }
        }),
      );

      // Exact counts via SQL COUNT(*) never truncate at the snapshot's 100-item attention window.
      const exactCounts = yield* outbox.counts(projectId);
      expect(exactCounts).toEqual({
        total: 138,
        unread: 118,
        urgentUnread: 3,
        pending: 2,
        delivered: 118,
        read: 12,
        dismissed: 4,
        suppressed: 2,
      });

      const snapshot = yield* hub.getSnapshot(projectId);
      expect(snapshot.outboxCounts).toEqual(exactCounts);
      // Bounded snapshot drops the oldest 15 attention alerts, proving snapshot.outbox is strictly smaller.
      expect(snapshot.outbox.filter((m) => m.status === "delivered").length).toBeLessThan(118);
      expect(snapshot.outbox.some((m) => m.id === "attn-001")).toBe(false);

      // Cursor paging with unreadOnly walks the exact 118 delivered non-silent items (matching unreadCount === totalCount),
      // excluding deferred pending digests and silent items.
      const walkedUnreadIds: string[] = [];
      let cursor: string | null = null;
      do {
        const page: ProjectOutboxService.ProjectOutboxPage = yield* outbox.listPage(projectId, {
          unreadOnly: true,
          limit: 30,
          ...(cursor === null ? {} : { cursor }),
        });
        expect(page.totalCount).toBe(page.unreadCount);
        expect(page.totalCount).toBe(118);
        expect(page.unreadCount).toBe(118);
        expect(page.urgentUnreadCount).toBe(3);
        walkedUnreadIds.push(...page.messages.map((m) => m.id));
        cursor = page.nextCursor;
      } while (cursor !== null);

      expect(walkedUnreadIds).toHaveLength(118);
      expect(new Set(walkedUnreadIds).size).toBe(118);
      expect(walkedUnreadIds).toContain("attn-001");
      expect(walkedUnreadIds).not.toContain("pending-1");
      expect(walkedUnreadIds).not.toContain("pending-2");

      // Unfiltered listPage includes pending digests alongside delivered/read/dismissed/suppressed (total 138).
      const allPage1 = yield* outbox.listPage(projectId, { limit: 200 });
      expect(allPage1.totalCount).toBe(138);
      expect(allPage1.messages.some((m) => m.id === "pending-1")).toBe(true);
      expect(allPage1.messages.some((m) => m.id === "pending-2")).toBe(true);

      // Status filter + direct messageId lookup both work cleanly.
      const readPage = yield* outbox.listPage(projectId, { status: "read", limit: 5 });
      expect(readPage.totalCount).toBe(12);
      expect(readPage.unreadCount).toBe(118);
      expect(readPage.hasMore).toBe(true);
      expect(readPage.messages).toHaveLength(5);
      expect(readPage.messages.every((m) => m.status === "read")).toBe(true);

      const direct = yield* outbox.listPage(projectId, { messageId: "attn-001" });
      expect(direct.totalCount).toBe(1);
      expect(direct.hasMore).toBe(false);
      expect(direct.nextCursor).toBeNull();
      expect(direct.unreadCount).toBe(118);
      expect(direct.messages.map((m) => m.id)).toEqual(["attn-001"]);

      const invalidOutboxCursor = yield* Effect.flip(
        outbox.listPage(projectId, { cursor: "invalid-outbox-cursor" }),
      );
      expect(invalidOutboxCursor._tag).toBe("ProjectHubValidationError");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("outbox-paging-counts"))),
);

it.effect(
  "rejects cross-scope cursor reuse across projects, channels, tasks, and filter combinations",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectA = ProjectId.make("proj-cursor-scope-a");
      const projectB = ProjectId.make("proj-cursor-scope-b");
      yield* hub.enable({ projectId: projectA, createCoordinatorThread: false });
      yield* hub.enable({ projectId: projectB, createCoordinatorThread: false });

      const channelsA = yield* board.listChannels(projectA);
      const generalA = channelsA.find((c) => c.name === "general")!;
      const decisionsA = channelsA.find((c) => c.name === "decisions")!;
      const task1 = yield* board.createTask({
        projectId: projectA,
        title: "Task One",
        labels: ["alpha"],
      });
      const task2 = yield* board.createTask({
        projectId: projectA,
        title: "Task Two",
        labels: ["alpha"],
      });
      yield* board.createTask({
        projectId: projectA,
        title: "Task Three",
        labels: ["beta"],
      });

      yield* db.sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 1; i <= 4; i += 1) {
            const ts = isoFromEpochMs(Date.UTC(2026, 11, 1, 10, 0, i));
            yield* db.sql`
              INSERT INTO hub_posts (
                id, project_id, channel_id, task_id, author_kind, author_thread_id,
                author_label, kind, body, artifact_ids_json, mentions_json, created_at
              ) VALUES (
                ${`p-gen-${i}`}, ${projectA}, ${generalA.id}, ${task1.id}, 'worker', NULL,
                'Worker', 'note', ${`Gen ${i}`}, '[]', '[]', ${ts}
              )
            `;
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${`o-${i}`}, ${projectA}, 'urgent', ${`Alert ${i}`}, 'Body', NULL, NULL,
                NULL, NULL, 'delivered', NULL, NULL, NULL, ${ts}, ${ts}, NULL
              )
            `;
          }
        }),
      );

      // 1. BoardPost cursors reject cross-channel, cross-project, cross-task, and postId misuse.
      const genPage = yield* board.listPostsPage(projectA, { channelId: generalA.id, limit: 2 });
      expect(genPage.nextCursor).not.toBeNull();
      const postCursor = genPage.nextCursor!;

      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectA, { channelId: decisionsA.id, cursor: postCursor }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect((yield* Effect.flip(board.listPostsPage(projectA, { cursor: postCursor })))._tag).toBe(
        "ProjectHubValidationError",
      );
      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectB, { channelId: generalA.id, cursor: postCursor }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectA, {
            channelId: generalA.id,
            taskId: task1.id,
            cursor: postCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectA, {
            channelId: generalA.id,
            postId: "p-gen-1",
            cursor: postCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");

      const taskChannelPage = yield* board.listPostsPage(projectA, {
        channelId: generalA.id,
        taskId: task1.id,
        limit: 2,
      });
      expect(taskChannelPage.nextCursor).not.toBeNull();
      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectA, {
            channelId: decisionsA.id,
            taskId: task1.id,
            cursor: taskChannelPage.nextCursor!,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectA, {
            taskId: task1.id,
            cursor: taskChannelPage.nextCursor!,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listPostsPage(projectA, {
            channelId: generalA.id,
            taskId: task2.id,
            cursor: taskChannelPage.nextCursor!,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");

      // 2. BoardTask cursors reject cross-project, cross-status, cross-label, and cross-channel reuse.
      const taskPage = yield* board.listTasksPage(projectA, {
        status: "ready",
        label: "alpha",
        limit: 1,
      });
      expect(taskPage.nextCursor).not.toBeNull();
      const taskCursor = taskPage.nextCursor!;

      expect(
        (yield* Effect.flip(
          board.listTasksPage(projectB, {
            status: "ready",
            label: "alpha",
            cursor: taskCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listTasksPage(projectA, {
            status: "blocked",
            label: "alpha",
            cursor: taskCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listTasksPage(projectA, {
            status: "ready",
            label: "beta",
            cursor: taskCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          board.listTasksPage(projectA, {
            status: "ready",
            label: "alpha",
            channelId: generalA.id,
            cursor: taskCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");

      // 3. Outbox cursors reject cross-project and cross-filter reuse.
      const outboxPage = yield* outbox.listPage(projectA, {
        unreadOnly: true,
        limit: 2,
      });
      expect(outboxPage.nextCursor).not.toBeNull();
      const outboxCursor = outboxPage.nextCursor!;

      expect(
        (yield* Effect.flip(outbox.listPage(projectB, { unreadOnly: true, cursor: outboxCursor })))
          ._tag,
      ).toBe("ProjectHubValidationError");
      expect((yield* Effect.flip(outbox.listPage(projectA, { cursor: outboxCursor })))._tag).toBe(
        "ProjectHubValidationError",
      );
      expect(
        (yield* Effect.flip(
          outbox.listPage(projectA, {
            unreadOnly: true,
            urgentOnly: true,
            cursor: outboxCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          outbox.listPage(projectA, {
            unreadOnly: true,
            level: "urgent",
            cursor: outboxCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          outbox.listPage(projectA, {
            unreadOnly: true,
            status: "delivered",
            cursor: outboxCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");
      expect(
        (yield* Effect.flip(
          outbox.listPage(projectA, {
            unreadOnly: true,
            messageId: "o-1",
            cursor: outboxCursor,
          }),
        ))._tag,
      ).toBe("ProjectHubValidationError");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("cursor-scope-validation"))),
);

it.effect(
  "orders Board posts and Outbox messages by UTC epoch with deterministic id DESC tie-breaker across page boundaries",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-epoch-id-ordering");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const channels = yield* board.listChannels(projectId);
      const general = channels.find((c) => c.name === "general")!;
      const task = yield* board.createTask({ projectId, title: "Ordering task" });

      // Insert out of id order (rowid DESC != id DESC) and with mixed timezone offsets
      // where raw ISO string ordering disagrees with UTC epoch (`13:00+02:00` === 11:00Z < 12:00Z).
      const fixtures: ReadonlyArray<{ readonly id: string; readonly createdAt: string }> = [
        { id: "item-offset-old", createdAt: "2026-12-01T13:00:00.000+02:00" }, // 11:00Z
        { id: "item-a", createdAt: "2026-12-01T12:00:00.000Z" }, // 12:00Z (rowid 2)
        { id: "item-c", createdAt: "2026-12-01T14:00:00.000+02:00" }, // 12:00Z (rowid 3)
        { id: "item-b", createdAt: "2026-12-01T12:00:00.000Z" }, // 12:00Z (rowid 4)
        { id: "item-newest", createdAt: "2026-12-01T12:30:00.000Z" }, // 12:30Z
      ];

      yield* db.sql.withTransaction(
        Effect.gen(function* () {
          for (const row of fixtures) {
            yield* db.sql`
              INSERT INTO hub_posts (
                id, project_id, channel_id, task_id, author_kind, author_thread_id,
                author_label, kind, body, artifact_ids_json, mentions_json, created_at
              ) VALUES (
                ${row.id}, ${projectId}, ${general.id}, ${task.id}, 'worker', NULL,
                'Worker', 'note', ${row.id}, '[]', '[]', ${row.createdAt}
              )
            `;
            yield* db.sql`
              INSERT INTO hub_outbox_messages (
                id, project_id, level, title, body, dedupe_key, source_run_id,
                related_task_id, related_artifact_id, status, deliver_after,
                digest_batch_id, options_json, created_at, delivered_at, read_at
              ) VALUES (
                ${row.id}, ${projectId}, 'attention', ${row.id}, 'Body', NULL, NULL,
                NULL, NULL, 'delivered', NULL, NULL, NULL, ${row.createdAt}, ${row.createdAt}, NULL
              )
            `;
          }
        }),
      );

      const expectedDesc = ["item-newest", "item-c", "item-b", "item-a", "item-offset-old"];

      // Walk project-wide posts with limit=2 across the tied timestamp boundary.
      const projectIds: string[] = [];
      let postCursor: string | null = null;
      do {
        const page: ProjectBoardService.ProjectBoardPostPage = yield* board.listPostsPage(
          projectId,
          {
            limit: 2,
            ...(postCursor === null ? {} : { cursor: postCursor }),
          },
        );
        projectIds.push(...page.posts.map((p) => p.id));
        postCursor = page.nextCursor;
      } while (postCursor !== null);
      expect(projectIds).toEqual(expectedDesc);

      // Walk channel-scoped posts with limit=2.
      const channelIds: string[] = [];
      let chanCursor: string | null = null;
      do {
        const page: ProjectBoardService.ProjectBoardPostPage = yield* board.listPostsPage(
          projectId,
          {
            channelId: general.id,
            limit: 2,
            ...(chanCursor === null ? {} : { cursor: chanCursor }),
          },
        );
        channelIds.push(...page.posts.map((p) => p.id));
        chanCursor = page.nextCursor;
      } while (chanCursor !== null);
      expect(channelIds).toEqual(expectedDesc);

      // Walk task-scoped posts with limit=2 (each page is reversed chronologically; reversing pages reconstructs DESC).
      const taskDescIds: string[] = [];
      let taskCursor: string | null = null;
      do {
        const page: ProjectBoardService.ProjectBoardPostPage = yield* board.listPostsPage(
          projectId,
          {
            taskId: task.id,
            limit: 2,
            ...(taskCursor === null ? {} : { cursor: taskCursor }),
          },
        );
        taskDescIds.push(...page.posts.toReversed().map((p) => p.id));
        taskCursor = page.nextCursor;
      } while (taskCursor !== null);
      expect(taskDescIds).toEqual(expectedDesc);

      // Walk Outbox messages with limit=2.
      const outboxIds: string[] = [];
      let outboxCursor: string | null = null;
      do {
        const page: ProjectOutboxService.ProjectOutboxPage = yield* outbox.listPage(projectId, {
          unreadOnly: true,
          limit: 2,
          ...(outboxCursor === null ? {} : { cursor: outboxCursor }),
        });
        outboxIds.push(...page.messages.map((m) => m.id));
        outboxCursor = page.nextCursor;
      } while (outboxCursor !== null);
      expect(outboxIds).toEqual(expectedDesc);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("epoch-id-ordering"))),
);

it.effect("applies channelId filter when paginating task-scoped Board posts", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const board = yield* ProjectBoardService.ProjectBoardService;

    const projectId = ProjectId.make("proj-task-channel-filter");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const channels = yield* board.listChannels(projectId);
    const general = channels.find((c) => c.name === "general")!;
    const reviews = channels.find((c) => c.name === "reviews")!;
    const task = yield* board.createTask({ projectId, title: "Channel+Task task" });

    yield* db.sql.withTransaction(
      Effect.gen(function* () {
        for (let i = 1; i <= 3; i += 1) {
          const tsGen = isoFromEpochMs(Date.UTC(2026, 11, 1, 10, 0, i));
          yield* db.sql`
            INSERT INTO hub_posts (
              id, project_id, channel_id, task_id, author_kind, author_thread_id,
              author_label, kind, body, artifact_ids_json, mentions_json, created_at
            ) VALUES (
              ${`gen-task-${i}`}, ${projectId}, ${general.id}, ${task.id}, 'worker', NULL,
              'Worker', 'note', ${`General task note ${i}`}, '[]', '[]', ${tsGen}
            )
          `;
          const tsRev = isoFromEpochMs(Date.UTC(2026, 11, 1, 11, 0, i));
          yield* db.sql`
            INSERT INTO hub_posts (
              id, project_id, channel_id, task_id, author_kind, author_thread_id,
              author_label, kind, body, artifact_ids_json, mentions_json, created_at
            ) VALUES (
              ${`rev-task-${i}`}, ${projectId}, ${reviews.id}, NULL, 'coordinator', NULL,
              'Coordinator', 'review', ${`Review for task:#${task.seq} round ${i}`}, '[]', '[]', ${tsRev}
            )
          `;
        }
      }),
    );

    // Without channelId, task has all 6 posts across #general and #reviews.
    const allTaskPosts = yield* board.listPostsPage(projectId, { taskId: task.id, limit: 10 });
    expect(allTaskPosts.totalCount).toBe(6);

    // With channelId = reviews.id, only the 3 #reviews posts mentioning task:#seq are returned & paged.
    const revPage1 = yield* board.listPostsPage(projectId, {
      channelId: reviews.id,
      taskId: task.id,
      limit: 2,
    });
    expect(revPage1.totalCount).toBe(3);
    expect(revPage1.hasMore).toBe(true);
    expect(revPage1.posts.map((p) => p.id)).toEqual(["rev-task-2", "rev-task-3"]);

    const revPage2 = yield* board.listPostsPage(projectId, {
      channelId: reviews.id,
      taskId: task.id,
      cursor: revPage1.nextCursor!,
      limit: 2,
    });
    expect(revPage2.totalCount).toBe(3);
    expect(revPage2.hasMore).toBe(false);
    expect(revPage2.posts.map((p) => p.id)).toEqual(["rev-task-1"]);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("task-channel-filter"))),
);

it.effect("hashes task cursor scope so 800-char labels stay under MAX_HUB_CURSOR_LENGTH", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const hub = yield* ProjectHubService.ProjectHubService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    const fs = yield* FileSystem.FileSystem;

    const projectId = ProjectId.make("proj-long-label");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const longLabelA = `label-${"a".repeat(800)}`;
    const longLabelB = `label-${"b".repeat(800)}`;
    const t1 = yield* board.createTask({
      projectId,
      title: "Long label task 1",
      labels: [longLabelA],
    });
    const t2 = yield* board.createTask({
      projectId,
      title: "Long label task 2",
      labels: [longLabelA],
    });
    const t3 = yield* board.createTask({
      projectId,
      title: "Long label task 3",
      labels: [longLabelA],
    });

    const page1 = yield* board.listTasksPage(projectId, {
      label: longLabelA,
      limit: 2,
    });
    expect(page1.totalCount).toBe(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.nextCursor!.length).toBeLessThanOrEqual(256);

    const page2 = yield* board.listTasksPage(projectId, {
      label: longLabelA,
      cursor: page1.nextCursor!,
      limit: 2,
    });
    expect(page2.totalCount).toBe(3);
    expect(page2.hasMore).toBe(false);
    expect(new Set([...page1.tasks, ...page2.tasks].map((t) => t.id))).toEqual(
      new Set([t1.id, t2.id, t3.id]),
    );

    const wrongScope = yield* Effect.flip(
      board.listTasksPage(projectId, {
        label: longLabelB,
        cursor: page1.nextCursor!,
        limit: 2,
      }),
    );
    expect(wrongScope._tag).toBe("ProjectHubValidationError");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("task-long-label-cursor"))),
);
