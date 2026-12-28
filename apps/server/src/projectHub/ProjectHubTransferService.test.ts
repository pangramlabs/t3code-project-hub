import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Command from "effect/cli/Command";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { makeCli } from "../binCli.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { encodeJson } from "./projectHubUtils.ts";

const encodeProjectHubSnapshot = Schema.encodeSync(ProjectHubSnapshot);

const expectFailureError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) {
    throw new Error("Expected failure exit");
  }
  return Cause.squash(exit.cause);
};

const makeIsolatedEnv = (
  rootDir: string,
  options?: {
    readonly threadLaunchLayer?: Layer.Layer<ThreadLaunchService.ThreadLaunchService>;
  },
) => {
  const hubLayer =
    options?.threadLaunchLayer === undefined
      ? ProjectHubLayer.layerTest(rootDir)
      : ProjectHubLayer.layerTest(rootDir).pipe(Layer.provide(options.threadLaunchLayer));
  return hubLayer.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
};

const computeCanonicalEnvelopeSha256 = (envelope: {
  readonly formatVersion: number;
  readonly exportedAt: string;
  readonly sourceProjectId: string;
  readonly payload: unknown;
}) =>
  Effect.gen(function* () {
    const digester = yield* Digest.Digest;
    const digest = yield* digester.digest(
      Digest.sha256,
      new TextEncoder().encode(ProjectHubTransferService.canonicalJsonStringify(envelope)),
    );
    return Hex.encode(digest);
  });

const seedRichSourceHub = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    const timers = yield* ProjectTimerService.ProjectTimerService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digester = yield* Digest.Digest;

    const macCoordinatorThreadId = ThreadId.make("thread:mac:coordinator-1");
    yield* hub.enable({
      projectId,
      goal: "Run Project Hub persistently on Devbox for laptop-closed control",
      coordinatorModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-7",
      },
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
      createCoordinatorThread: false,
      dreamConfig: { enabled: false },
    });
    yield* config.updateExisting({
      projectId,
      coordinatorThreadId: macCoordinatorThreadId,
      attentionPolicy: {
        mode: "active",
        digestIntervalMinutes: 30,
        quietHours: { enabled: true, startHour: 23, endHour: 7, timezone: "America/New_York" },
        dedupeWindowMinutes: 45,
      },
      dreamConfig: {
        enabled: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
        idleMinutes: 45,
        minEvents: 8,
        lastDreamAt: "2026-11-20T00:00:00.000Z",
      },
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 25,
        maxHoursBeforeRotate: 12,
        lastRotatedAt: "2026-11-26T00:00:00.000Z",
        rotationCount: 3,
      },
      reviewPolicy: {
        maxRounds: 3,
        escalateUnresolvedP1: false,
      },
      inboxCoalesceMs: 7_500,
    });

    // Multi-revision memory files including nested directory.
    yield* memory.write({
      projectId,
      relPath: "decisions/003-devbox-cutover.md",
      content: "# Devbox Cutover\nInitial draft for always-on remote coordinator.",
      summary: "Devbox coordinator cutover plan",
      pinned: true,
      reason: "Initial draft",
      actorKind: "coordinator",
      actorThreadId: macCoordinatorThreadId,
    });
    yield* memory.append({
      projectId,
      relPath: "decisions/003-devbox-cutover.md",
      text: "Tailscale and T3 Connect keep iPhone Duo reachable when Mac sleeps.",
      reason: "Add mobile reachability detail",
      actorKind: "worker",
      actorThreadId: ThreadId.make("thread:mac:worker-1"),
    });

    // Multi-version UTF-8 markdown artifact + binary image artifact + archived artifact.
    const specV1 = yield* artifacts.publish({
      projectId,
      slug: "cutover-plan",
      title: "Devbox Cutover Plan",
      kind: "markdown",
      summary: "Migration steps",
      tags: ["remote", "T-206"],
      pinned: true,
      content: "# Cutover v1\nExport from Mac.",
      changeNote: "Initial draft",
      sourceThreadId: macCoordinatorThreadId,
    });
    yield* artifacts.publish({
      projectId,
      slug: "cutover-plan",
      title: "Devbox Cutover Plan",
      kind: "markdown",
      content: "# Cutover v2\nExport from Mac, import on Devbox, start systemd.",
      changeNote: "Add systemd step",
      sourceThreadId: macCoordinatorThreadId,
    });

    // Binary image artifact with non-UTF-8 bytes and matching SQLite metadata.
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe,
    ]);
    const imageArt = yield* artifacts.publish({
      projectId,
      slug: "arch-diagram",
      title: "Architecture Diagram",
      kind: "image",
      mimeType: "image/png",
      content: "placeholder",
    });
    const imageBlobPath = path.join(
      db.artifactsDir(projectId),
      `${imageArt.artifact.id}/v1-${imageArt.version.id}.bin`,
    );
    yield* fs.writeFile(imageBlobPath, pngBytes);
    const pngSha256 = Hex.encode(yield* digester.digest(Digest.sha256, pngBytes));
    yield* db.sql`
      UPDATE hub_artifact_versions
      SET sha256 = ${pngSha256}, byte_size = ${pngBytes.byteLength}
      WHERE id = ${imageArt.version.id}
    `;

    const archivedArt = yield* artifacts.publish({
      projectId,
      slug: "old-notes",
      title: "Old Notes",
      kind: "json",
      content: '{"legacy":true}',
    });
    yield* artifacts.archive(projectId, archivedArt.artifact.id, true);

    // Custom channel, tasks with DAG deps, completed + claimed + waiting tasks, and posts.
    const opsChannel = yield* board.createChannel({
      projectId,
      name: "ops",
      description: "Devbox operations",
    });
    const task1 = yield* board.createTask({
      projectId,
      channelName: "tasks",
      title: "T-109: Remote parity audit",
      description: "Verify capability negotiation",
      priority: 10,
      labels: ["area=remote"],
      createdByThreadId: macCoordinatorThreadId,
    });
    const claim1 = yield* board.claimTask({
      projectId,
      taskId: task1.id,
      claimedByThreadId: ThreadId.make("thread:mac:worker-109"),
      leaseMs: 600_000,
    });
    const delivered1 = yield* board.completeTask({
      projectId,
      taskId: task1.id,
      leaseToken: claim1!.leaseToken,
      resultSummary: "Audit passed",
      resultArtifactIds: [specV1.artifact.id],
      linkedBranch: "feat/project-hub",
    });
    // The branch lands on trunk, so the dependent task becomes claimable.
    yield* board.completeTask({
      projectId,
      taskId: task1.id,
      force: true,
      land: { deliveryId: delivered1.task.review!.deliveryId },
    });

    const task2 = yield* board.createTask({
      projectId,
      channelName: "ops",
      title: "T-206: Migrate hub to devbox",
      description: "Currently claimed by a Mac worker when exported",
      priority: 20,
      labels: ["area=remote", "milestone=M6"],
      dependsOn: [task1.id],
      targetEnvironmentId: EnvironmentId.make("env-devbox-linux-1"),
      createdByThreadId: macCoordinatorThreadId,
    });
    const claim2 = yield* board.claimTask({
      projectId,
      taskId: task2.id,
      claimedByThreadId: ThreadId.make("thread:mac:worker-206"),
      leaseMs: 600_000,
    });
    yield* board.updateTask({
      projectId,
      taskId: task2.id,
      leaseToken: claim2!.leaseToken,
      reviewRound: 3,
    });

    const task3 = yield* board.createTask({
      projectId,
      channelName: "ops",
      title: "T-207: Verify laptop-closed flow",
      description: "Depends on T-206",
      priority: 30,
      dependsOn: [task2.id],
    });
    // Delivered for review on export: import must keep the review, not reset it to ready.
    yield* board.completeTask({
      projectId,
      taskId: task3.id,
      force: true,
      linkedBranch: "t3/laptop-closed",
      headSha: "1234567abcdef",
    });

    yield* board.post({
      projectId,
      channelId: opsChannel.id,
      taskId: task2.id,
      authorKind: "coordinator",
      authorThreadId: macCoordinatorThreadId,
      authorLabel: "Coordinator",
      kind: "handoff",
      body: "Promoting Project Hub state to devbox. @worker please verify.",
      artifactIds: [specV1.artifact.id],
    });

    // Active timers (interval + fixed_time) AND one disabled timer (must survive with enabled=false).
    const activeInterval = yield* timers.create({
      projectId,
      kind: "interval",
      title: "Hourly health check",
      promptHint: "Check devbox worker queue and PRs",
      schedule: { type: "interval", everyMs: 3_600_000 },
      createdByThreadId: macCoordinatorThreadId,
    });
    const activeFixed = yield* timers.create({
      projectId,
      kind: "fixed_time",
      title: "Morning digest",
      promptHint: "Summarize overnight progress",
      schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      cancelOnEventKey: "digest:paused",
    });
    const disabledTimer = yield* timers.create({
      projectId,
      kind: "followup",
      title: "Disabled follow-up",
      promptHint: "Preserve disabled state across migration",
      schedule: { type: "once", runAt: "2030-01-01T00:00:00.000Z" },
    });
    yield* timers.cancel(projectId, disabledTimer.id);

    // Outbox messages including v4 deliver_after and digest_batch_id.
    const urgentAlert = yield* outbox.publish({
      projectId,
      level: "urgent",
      title: "Devbox cutover ready",
      body: "All pre-cutover checks passed.",
      dedupeKey: "cutover-ready",
      relatedTaskId: task2.id,
      relatedArtifactId: specV1.artifact.id,
      options: [
        { id: "go", label: "Cut over now", recommended: true },
        { id: "wait", label: "Wait a day" },
      ],
    });
    yield* db.sql`
      UPDATE hub_outbox_messages
      SET answer_option_id = 'wait', answered_at = '2026-11-28T06:00:00.000Z', answer_revision = 1
      WHERE id = ${urgentAlert.id}
    `;
    const deferredDigest = yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Queued digest item",
      body: "Pending quiet-hours delivery.",
      nowIso: "2026-11-28T05:00:00.000Z", // 00:00 America/New_York -> inside quiet hours!
    });
    yield* db.sql`
      UPDATE hub_outbox_messages
      SET digest_batch_id = 'batch-mac-1'
      WHERE id = ${deferredDigest.id}
    `;

    // Inbox events: one processing (must reset to pending), one pending, one completed (excluded).
    const processingEvent = yield* inbox.enqueue({
      projectId,
      kind: "task_completed",
      sourceType: "board",
      sourceId: task1.id,
      priority: 10,
      payload: { taskId: task1.id, note: "in-flight during cutover" },
    });
    yield* inbox.claimPendingBatch(projectId);

    const pendingEvent = yield* inbox.enqueue({
      projectId,
      kind: "manual_wake",
      sourceType: "user",
      priority: 5,
      payload: { reason: "queued before cutover" },
    });

    const completedEvent = yield* inbox.enqueue({
      projectId,
      kind: "timer_fired",
      sourceType: "timer",
      priority: 50,
      payload: { timerId: activeInterval.id },
    });
    yield* db.sql`
      UPDATE hub_inbox_events
      SET status = 'completed', processed_at = '2026-11-27T00:00:00.000Z'
      WHERE id = ${completedEvent.id}
    `;

    return {
      macCoordinatorThreadId,
      specV1,
      imageArt,
      pngBytes,
      archivedArt,
      task1,
      task2,
      task3,
      activeInterval,
      activeFixed,
      disabledTimer,
      urgentAlert,
      deferredDigest,
      processingEvent,
      pendingEvent,
      completedEvent,
    };
  });

it.effect(
  "full export -> import round-trip onto fresh destination DB preserves all state, outbox, inbox, disabled timers, FTS5 search, binary blobs, and resets stale leases",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-transfer-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-transfer-dst-" });
        const sourceProjectId = ProjectId.make("proj-mac-source");
        const destProjectId = ProjectId.make("proj-devbox-target");

        const exported = yield* Effect.gen(function* () {
          const seeded = yield* seedRichSourceHub(sourceProjectId);
          const hub = yield* ProjectHubService.ProjectHubService;
          const bundle1 = yield* hub.exportBundle(sourceProjectId);
          const bundle2 = yield* hub.exportBundle(sourceProjectId);
          expect(bundle1.bundleSha256).toBe(bundle2.bundleSha256);
          expect(bundle1.payload).toEqual(bundle2.payload);
          return { seeded, bundle: bundle1 };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const timers = yield* ProjectTimerService.ProjectTimerService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          const summary = yield* hub.importBundle(destProjectId, exported.bundle);
          expect(summary.sourceProjectId).toBe(sourceProjectId);
          expect(summary.targetProjectId).toBe(destProjectId);
          expect(summary.bundleSha256).toBe(exported.bundle.bundleSha256);
          expect(summary.coordinatorThreadId).toBeNull();
          expect(summary.coordinatorLaunchStatus).toBe("skipped");
          expect(summary.coordinatorLaunchError).toBeNull();
          expect(summary.resetClaimedTasks).toBe(1);
          expect(summary.timerCount).toBe(3);
          expect(summary.outboxMessageCount).toBe(2);
          expect(summary.inboxEventCount).toBe(2);
          expect(summary.resetProcessingInboxEvents).toBe(1);

          // Config preserved except coordinatorThreadId cleanly reset to null.
          const destConfig = yield* hub.getConfig(destProjectId);
          expect(destConfig).not.toBeNull();
          expect(destConfig?.enabled).toBe(true);
          expect(destConfig?.goal).toBe(
            "Run Project Hub persistently on Devbox for laptop-closed control",
          );
          expect(destConfig?.coordinatorThreadId).toBeNull();
          expect(destConfig?.attentionPolicy).toEqual({
            mode: "active",
            digestIntervalMinutes: 30,
            quietHours: { enabled: true, startHour: 23, endHour: 7, timezone: "America/New_York" },
            dedupeWindowMinutes: 45,
          });
          expect(destConfig?.dreamConfig.enabled).toBe(true);
          expect(destConfig?.rotationConfig).toEqual({
            enabled: true,
            maxTurnsBeforeRotate: 25,
            maxHoursBeforeRotate: 12,
            lastRotatedAt: "2026-11-26T00:00:00.000Z",
            rotationCount: 3,
          });
          expect(destConfig?.reviewPolicy).toEqual({
            maxRounds: 3,
            escalateUnresolvedP1: false,
          });
          expect(destConfig?.inboxCoalesceMs).toBe(7_500);

          // Memory files, revision history, disk files, AND FTS5 search work on destination.
          const destMem = yield* memory.read(destProjectId, "decisions/003-devbox-cutover.md");
          expect(destMem.revision).toBe(2);
          expect(destMem.pinned).toBe(true);
          expect(destMem.content).toContain("Tailscale and T3 Connect");
          const memHistory = yield* memory.history(
            destProjectId,
            "decisions/003-devbox-cutover.md",
          );
          expect(memHistory.map((rev) => rev.revision)).toEqual([2, 1]);
          const ftsHits = yield* memory.search(destProjectId, "Tailscale Duo");
          expect(ftsHits.some((hit) => hit.relPath === "decisions/003-devbox-cutover.md")).toBe(
            true,
          );

          // Multi-version UTF-8 artifact, binary image artifact, and archived metadata preserved.
          const readV1 = yield* artifacts.read(destProjectId, "cutover-plan", 1);
          const readV2 = yield* artifacts.read(destProjectId, "cutover-plan", 2);
          expect(readV1.content).toBe("# Cutover v1\nExport from Mac.");
          expect(readV2.content).toBe(
            "# Cutover v2\nExport from Mac, import on Devbox, start systemd.",
          );

          const destImagePath = path.join(
            db.artifactsDir(destProjectId),
            `${exported.seeded.imageArt.artifact.id}/v1-${exported.seeded.imageArt.version.id}.bin`,
          );
          const destImageBytes = yield* fs.readFile(destImagePath);
          expect(Array.from(destImageBytes)).toEqual(Array.from(exported.seeded.pngBytes));

          const activeArtifacts = yield* artifacts.list(destProjectId);
          expect(activeArtifacts.map((a) => a.slug)).not.toContain("old-notes");
          const allArtifacts = yield* artifacts.list(destProjectId, { includeArchived: true });
          expect(allArtifacts.map((a) => a.slug)).toContain("old-notes");

          // Board tasks + stale claimed lease reset + v6 targetEnvironmentId preserved.
          const task2 = yield* board.getTask(destProjectId, exported.seeded.task2.id);
          expect(task2.status).toBe("ready");
          expect(task2.claimedByThreadId).toBeNull();
          expect(task2.leaseExpiresAt).toBeNull();
          expect(task2.targetEnvironmentId).toBe("env-devbox-linux-1");
          expect(task2.reviewRound).toBe(3);
          const rawTask2 = yield* db.sql<{ readonly lease_token: string | null }>`
            SELECT lease_token FROM hub_tasks WHERE id = ${task2.id}
          `;
          expect(rawTask2[0]?.lease_token).toBeNull();
          const task3 = yield* board.getTask(destProjectId, exported.seeded.task3.id);
          expect(task3.status).toBe("claimed");
          expect(task3.review).toMatchObject({
            branch: "t3/laptop-closed",
            headSha: "1234567abcdef",
          });

          // Enabled AND disabled timers preserved with exact enabled flag.
          const allTimers = yield* timers.list(destProjectId);
          expect(
            allTimers
              .filter((t) => t.enabled)
              .map((t) => t.title)
              .sort(),
          ).toEqual(["Hourly health check", "Morning digest"]);
          expect(allTimers.filter((t) => !t.enabled).map((t) => t.title)).toEqual([
            "Disabled follow-up",
          ]);
          const rawDisabledTimer = yield* db.sql<{
            readonly enabled: number;
            readonly title: string;
          }>`
            SELECT enabled, title FROM hub_timers WHERE id = ${exported.seeded.disabledTimer.id}
          `;
          expect(rawDisabledTimer).toEqual([{ enabled: 0, title: "Disabled follow-up" }]);

          // Outbox messages preserved including v4 deliver_after and digest_batch_id.
          const destOutbox = yield* outbox.list(destProjectId);
          expect(destOutbox).toHaveLength(2);
          const migratedDigest = destOutbox.find((m) => m.id === exported.seeded.deferredDigest.id);
          expect(migratedDigest?.deliverAfter).not.toBeNull();
          expect(migratedDigest?.digestBatchId).toBe("batch-mac-1");
          const migratedUrgent = destOutbox.find((m) => m.id === exported.seeded.urgentAlert.id);
          expect(migratedUrgent?.status).toBe("delivered");
          expect(migratedUrgent?.dedupeKey).toBe("cutover-ready");
          expect(migratedUrgent?.options?.map((option) => option.id)).toEqual(["go", "wait"]);
          expect(migratedUrgent?.answer).toMatchObject({ optionId: "wait", label: "Wait a day" });

          // Pending + reset-from-processing inbox events preserved; completed excluded.
          const destInbox = yield* inbox.listRecent(destProjectId, 20);
          expect(destInbox).toHaveLength(2);
          expect(destInbox.every((ev) => ev.status === "pending")).toBe(true);
          const resetEv = destInbox.find((ev) => ev.id === exported.seeded.processingEvent.id);
          expect(resetEv?.coalescedIntoBatchId).toBeNull();
          expect(destInbox.some((ev) => ev.id === exported.seeded.completedEvent.id)).toBe(false);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Outbox questions downgrade to plain notices for v12 importers and are validated on import",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-transfer-questions-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-questions-dest-",
        });
        const sourceProjectId = ProjectId.make("proj-questions-source");
        const answerRevisions = (projectId: ProjectId) =>
          Effect.gen(function* () {
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            const events = yield* inbox.listRecent(projectId, 50);
            return events
              .map((event) => ProjectOutboxService.readOutboxAnswer(event.payload))
              .filter((answer) => answer !== null)
              .map((answer) => `${answer.revision}:${answer.optionId}`)
              .toSorted();
          });

        const reversed = yield* Effect.gen(function* () {
          const seeded = yield* seedRichSourceHub(sourceProjectId);
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const envelope = (bundle: ProjectHubTransferService.ProjectHubTransferBundle) => ({
            formatVersion: bundle.formatVersion,
            exportedAt: bundle.exportedAt,
            sourceProjectId: bundle.sourceProjectId,
          });
          // A v12 importer's schema drops the question fields before it re-hashes the payload.
          const v12Sha = (bundle: ProjectHubTransferService.ProjectHubTransferBundle) => {
            const payload = JSON.parse(JSON.stringify(bundle.payload)) as {
              outboxMessages: Array<Record<string, unknown>>;
            };
            for (const message of payload.outboxMessages) {
              delete message.options;
              delete message.answerOptionId;
              delete message.answeredAt;
              delete message.answerRevision;
            }
            return computeCanonicalEnvelopeSha256({ ...envelope(bundle), payload });
          };

          const full = yield* transfer.exportProjectHubBundle(sourceProjectId);
          expect(full.payload.outboxMessages?.some((m) => m.options !== undefined)).toBe(true);
          expect(yield* v12Sha(full)).not.toBe(full.bundleSha256);

          const v12 = yield* transfer.exportProjectHubBundle(sourceProjectId, {
            targetSchemaVersion: 12,
          });
          const v12Urgent = v12.payload.outboxMessages?.find((m) => m.id === seeded.urgentAlert.id);
          expect(v12Urgent).toBeDefined();
          expect(v12Urgent && "options" in v12Urgent).toBe(false);
          expect(yield* v12Sha(v12)).toBe(v12.bundleSha256);

          const corrupt = yield* Effect.flip(
            transfer.importProjectHubBundle(ProjectId.make("proj-questions-corrupt"), {
              ...full,
              exportedAt: "2020-01-01T00:00:00.000Z",
            }),
          );
          expect(corrupt.message).toContain("--target-schema-version 13");

          const resign = (payload: typeof full.payload) =>
            Effect.map(
              computeCanonicalEnvelopeSha256({ ...envelope(full), payload }),
              (bundleSha256) => ({ ...full, payload, bundleSha256 }),
            );
          const withUrgent = (patch: Record<string, unknown>) => ({
            ...full.payload,
            outboxMessages: (full.payload.outboxMessages ?? []).map((m) =>
              m.id === seeded.urgentAlert.id ? { ...m, ...patch } : m,
            ),
          });
          const strayAnswer = yield* Effect.flip(
            transfer.importProjectHubBundle(
              ProjectId.make("proj-questions-stray"),
              yield* resign(withUrgent({ answerOptionId: "nope" })),
            ),
          );
          expect(strayAnswer.message).toContain("'nope' is not one of the options");
          const duplicateIds = yield* Effect.flip(
            transfer.importProjectHubBundle(
              ProjectId.make("proj-questions-dupes"),
              yield* resign(
                withUrgent({
                  options: [
                    { id: "go", label: "Go" },
                    { id: "go", label: "Go again" },
                  ],
                  answerOptionId: null,
                }),
              ),
            ),
          );
          expect(duplicateIds.message).toContain("option ids must be unique");
          const undatedAnswer = yield* Effect.flip(
            transfer.importProjectHubBundle(
              ProjectId.make("proj-questions-undated"),
              yield* resign(withUrgent({ answeredAt: null })),
            ),
          );
          expect(undatedAnswer.message).toContain("answerOptionId, answeredAt and answerRevision");
          const answerWithoutOptions = yield* Effect.flip(
            transfer.importProjectHubBundle(
              ProjectId.make("proj-questions-optionless"),
              yield* resign(withUrgent({ options: undefined })),
            ),
          );
          expect(answerWithoutOptions.message).toContain("is not one of the options");

          // Two revisions pending on one clock tick keep their order through a round-trip.
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          yield* outbox.answer({
            projectId: sourceProjectId,
            messageId: seeded.urgentAlert.id,
            optionId: "go",
          });
          yield* outbox.answer({
            projectId: sourceProjectId,
            messageId: seeded.urgentAlert.id,
            optionId: "wait",
          });
          expect(yield* answerRevisions(sourceProjectId)).toEqual(["2:go", "3:wait"]);
          const pendingBundle = yield* transfer.exportProjectHubBundle(sourceProjectId);
          const reversedPayload = {
            ...pendingBundle.payload,
            inboxEvents: (pendingBundle.payload.inboxEvents ?? []).toReversed(),
          };

          const reusedRevision = yield* Effect.flip(
            transfer.importProjectHubBundle(
              ProjectId.make("proj-questions-reused-revision"),
              yield* resign({
                ...pendingBundle.payload,
                outboxMessages: full.payload.outboxMessages,
              }),
            ),
          );
          expect(reusedRevision.message).toContain("newer than the stored answer revision");
          return {
            messageId: seeded.urgentAlert.id,
            bundle: {
              ...pendingBundle,
              payload: reversedPayload,
              bundleSha256: yield* computeCanonicalEnvelopeSha256({
                ...envelope(pendingBundle),
                payload: reversedPayload,
              }),
            },
          };
        }).pipe(Effect.provide(makeIsolatedEnv(root)));

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const destProjectId = ProjectId.make("proj-questions-roundtrip");
          yield* transfer.importProjectHubBundle(destProjectId, reversed.bundle);
          expect(yield* answerRevisions(destProjectId)).toEqual(["2:go", "3:wait"]);
          const [imported] = yield* outbox
            .list(destProjectId, 10)
            .pipe(Effect.map((messages) => messages.filter((m) => m.id === reversed.messageId)));
          expect(imported?.answer?.optionId).toBe("wait");
          yield* outbox.answer({
            projectId: destProjectId,
            messageId: reversed.messageId,
            optionId: "go",
          });
          expect(yield* answerRevisions(destProjectId)).toEqual(["2:go", "3:wait", "4:go"]);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "round-trips legacy __other__: canned option IDs and free-form custom replies cleanly across transfer export/import",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-q-legacy-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-q-legacy-dst-" });
        const sourceProjectId = ProjectId.make("proj-q-legacy-src");
        const destProjectId = ProjectId.make("proj-q-legacy-dst");

        const exported = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          yield* hub.enable({ projectId: sourceProjectId, createCoordinatorThread: false });

          const legacyQuestion = yield* outbox.publish({
            projectId: sourceProjectId,
            level: "attention",
            title: "Legacy prefix question",
            body: "Pick an archival action.",
            options: [
              { id: "__other__:archive", label: "Archive for review" },
              { id: "keep", label: "Keep active" },
            ],
          });
          yield* outbox.answer({
            projectId: sourceProjectId,
            messageId: legacyQuestion.id,
            optionId: "__other__:archive",
          });

          const customQuestion = yield* outbox.publish({
            projectId: sourceProjectId,
            level: "attention",
            title: "Custom reply question",
            body: "Pick or write a custom reply.",
            options: [
              { id: "__other__:archive", label: "Archive for review" },
              { id: "keep", label: "Keep active" },
            ],
          });
          yield* outbox.answer({
            projectId: sourceProjectId,
            messageId: customQuestion.id,
            optionId: "__other__",
            customText: "archive",
          });

          const bundle = yield* transfer.exportProjectHubBundle(sourceProjectId);
          return {
            bundle,
            legacyId: legacyQuestion.id,
            customId: customQuestion.id,
          };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          yield* transfer.importProjectHubBundle(destProjectId, exported.bundle);

          const imported = yield* outbox.list(destProjectId, 20);
          const importedLegacy = imported.find((m) => m.id === exported.legacyId);
          const importedCustom = imported.find((m) => m.id === exported.customId);

          expect(importedLegacy?.answerRevision).toBe(1);
          expect(importedLegacy?.answer).toMatchObject({
            optionId: "__other__:archive",
            label: "Archive for review",
          });
          expect(importedCustom?.answerRevision).toBe(1);
          expect(importedCustom?.answer).toMatchObject({
            optionId: "__other__",
            label: "archive",
          });
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "preserves optionless outbox replies on current export and omits them on explicit targetSchemaVersion downgrades",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-optless-downgrade-src-",
        });
        const currentDestRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-optless-current-dst-",
        });
        const downgradeDestRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-optless-downgrade-dst-",
        });
        const sourceProjectId = ProjectId.make("proj-optless-src");

        const exported = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          yield* hub.enable({ projectId: sourceProjectId, createCoordinatorThread: false });

          const notice = yield* outbox.publish({
            projectId: sourceProjectId,
            level: "attention",
            title: "Stage 2 brief",
            body: "No preset options.",
          });
          yield* outbox.answer({
            projectId: sourceProjectId,
            messageId: notice.id,
            optionId: "__other__",
            customText: "Proceed after QA",
            actor: {
              sessionId: "sess-1",
              subject: "user-1",
              method: "session",
              role: "owner",
            },
          });

          const question = yield* outbox.publish({
            projectId: sourceProjectId,
            level: "attention",
            title: "Ship tonight?",
            body: "Pick an option.",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          });
          yield* outbox.answer({
            projectId: sourceProjectId,
            messageId: question.id,
            optionId: "yes",
          });

          const currentBundle = yield* transfer.exportProjectHubBundle(sourceProjectId);
          const v13Bundle = yield* transfer.exportProjectHubBundle(sourceProjectId, {
            targetSchemaVersion: 13,
          });
          return {
            noticeId: notice.id,
            questionId: question.id,
            currentBundle,
            v13Bundle,
          };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // Current schema export retains optionless reply metadata and actor.
        const currentNotice = exported.currentBundle.payload.outboxMessages?.find(
          (m) => m.id === exported.noticeId,
        );
        expect(currentNotice).toBeDefined();
        expect(currentNotice && "options" in currentNotice).toBe(false);
        expect(currentNotice?.answerOptionId).toContain("Proceed after QA");
        expect(currentNotice?.answeredAt).toBeTruthy();
        expect(currentNotice?.answerRevision).toBe(1);
        expect(currentNotice?.answeredBy).toMatchObject({ subject: "user-1", role: "owner" });

        // Downgraded v13 (.43) export omits answer fields and orphaned outboxAnswer inbox event on optionless rows.
        const v13Notice = exported.v13Bundle.payload.outboxMessages?.find(
          (m) => m.id === exported.noticeId,
        );
        expect(v13Notice).toBeDefined();
        expect(v13Notice && "options" in v13Notice).toBe(false);
        expect(v13Notice && "answerOptionId" in v13Notice).toBe(false);
        expect(v13Notice && "answeredAt" in v13Notice).toBe(false);
        expect(v13Notice && "answerRevision" in v13Notice).toBe(false);
        expect(v13Notice && "answeredBy" in v13Notice).toBe(false);
        const v13OptionlessAnswerEvents = (exported.v13Bundle.payload.inboxEvents ?? []).filter(
          (event) =>
            ProjectOutboxService.readOutboxAnswer(event.payload)?.messageId === exported.noticeId,
        );
        expect(v13OptionlessAnswerEvents).toHaveLength(0);

        // Optioned questions still preserve options and answers on v13 downgrade.
        const v13Question = exported.v13Bundle.payload.outboxMessages?.find(
          (m) => m.id === exported.questionId,
        );
        expect(v13Question?.options).toHaveLength(2);
        expect(v13Question?.answerOptionId).toBe("yes");
        expect(v13Question?.answerRevision).toBe(1);

        // Current bundle round-trips the optionless reply cleanly.
        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const destId = ProjectId.make("proj-optless-current-dst");
          yield* transfer.importProjectHubBundle(destId, exported.currentBundle);
          const imported = yield* outbox.list(destId, 20);
          const importedNotice = imported.find((m) => m.id === exported.noticeId);
          expect(importedNotice?.answerRevision).toBe(1);
          expect(importedNotice?.answer).toMatchObject({
            optionId: "__other__",
            label: "Proceed after QA",
            isCustom: true,
          });
        }).pipe(Effect.provide(makeIsolatedEnv(currentDestRoot)));

        // Downgraded v13 bundle imports cleanly as an unanswered notice while keeping the optioned answer.
        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const destId = ProjectId.make("proj-optless-downgrade-dst");
          yield* transfer.importProjectHubBundle(destId, exported.v13Bundle);
          const imported = yield* outbox.list(destId, 20);
          const importedNotice = imported.find((m) => m.id === exported.noticeId);
          const importedQuestion = imported.find((m) => m.id === exported.questionId);
          expect(importedNotice?.answer).toBeUndefined();
          expect(importedQuestion?.answer?.optionId).toBe("yes");
        }).pipe(Effect.provide(makeIsolatedEnv(downgradeDestRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 1: failed staged rename after backup restores original directory intact, and surfaces restore failures",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-swap-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-swap-dst-" });
        const sourceProjectId = ProjectId.make("proj-swap-src");
        const destProjectId = ProjectId.make("proj-swap-dst");

        const bundle = yield* Effect.gen(function* () {
          yield* seedRichSourceHub(sourceProjectId);
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          return yield* transfer.exportProjectHubBundle(sourceProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // Seed destination with original state.
        const originalTargetDir = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          yield* hub.enable({
            projectId: destProjectId,
            goal: "Original intact destination",
            createCoordinatorThread: false,
          });
          yield* memory.write({
            projectId: destProjectId,
            relPath: "keep-me.md",
            content: "CRITICAL ORIGINAL MEMORY",
            actorKind: "user",
          });
          return db.projectDir(destProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));

        // Part A: Fail ONLY the staged rename (stagingDir -> targetDir) AFTER backup succeeded!
        let failStagingSwap = true;
        let failBackupRestore = false;
        let failPublishMarker = false;
        let lastWrittenImportState: string | null = null;
        const importStateEvents: Array<string> = [];
        const faultInjectedFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            writeFileString: (targetPath, content, options) => {
              if (targetPath.includes(".import-state-") && targetPath.endsWith(".json.tmp")) {
                lastWrittenImportState = content;
                importStateEvents.push("writeTmp");
              }
              return fs.writeFileString(targetPath, content, options);
            },
            open: (targetPath, options) =>
              fs.open(targetPath, options).pipe(
                Effect.map((file) =>
                  targetPath.includes(".import-state-") && targetPath.endsWith(".json.tmp")
                    ? {
                        ...file,
                        sync: file.sync.pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              importStateEvents.push("fsyncTmp");
                            }),
                          ),
                        ),
                      }
                    : file,
                ),
              ),
            rename: (oldPath, newPath) => {
              if (
                oldPath.includes(".import-state-") &&
                oldPath.endsWith(".json.tmp") &&
                newPath.includes(".import-state-") &&
                newPath.endsWith(".json")
              ) {
                importStateEvents.push("renameToMarker");
                if (failPublishMarker) {
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: newPath,
                      description: "injected marker publish rename failure",
                    }),
                  );
                }
              } else if (
                newPath.includes(".import-backup-") &&
                path.resolve(oldPath) === path.resolve(originalTargetDir)
              ) {
                importStateEvents.push("renameTargetDir");
              } else if (
                oldPath.includes(".import-staging-") &&
                path.resolve(newPath) === path.resolve(originalTargetDir)
              ) {
                importStateEvents.push("renameStagingToTarget");
              }
              if (
                failStagingSwap &&
                oldPath.includes(".import-staging-") &&
                path.resolve(newPath) === path.resolve(originalTargetDir)
              ) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    description: "injected swap rename failure",
                  }),
                );
              }
              if (
                failBackupRestore &&
                oldPath.includes(".import-backup-") &&
                path.resolve(newPath) === path.resolve(originalTargetDir)
              ) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    description: "injected backup restore failure",
                  }),
                );
              }
              return fs.rename(oldPath, newPath);
            },
          }),
        );

        const buildFaultEnv = () => {
          const baseDbLayer = ProjectHubDb.layerAtDir(destRoot);
          const cfgLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(baseDbLayer));
          const transferAndMem = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(cfgLayer));
          return transferAndMem.pipe(
            Layer.provide(faultInjectedFsLayer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );
        };

        // Seed disk-backed destination DB for realistic swap test.
        yield* Effect.gen(function* () {
          const cfg = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          yield* cfg.upsert({
            projectId: destProjectId,
            enabled: true,
            goal: "Original intact destination",
          });
          yield* memory.write({
            projectId: destProjectId,
            relPath: "keep-me.md",
            content: "CRITICAL ORIGINAL MEMORY",
            actorKind: "user",
          });
        }).pipe(
          Effect.provide(
            ProjectMemoryService.layer.pipe(
              Layer.provideMerge(
                ProjectHubConfigService.layer.pipe(
                  Layer.provideMerge(ProjectHubDb.layerAtDir(destRoot)),
                ),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

        // Run overwrite import with injected swap failure -> backup MUST be restored intact!
        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const cfg = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          const swapFailExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, bundle, { overwrite: true }),
          );
          const swapError = expectFailureError(swapFailExit) as ProjectHubStorageError;
          expect(swapError._tag).toBe("ProjectHubStorageError");
          expect(swapError.operation).toBe("transfer.import.swap");

          // Original files and DB row are completely intact!
          expect((yield* cfg.get(destProjectId))?.goal).toBe("Original intact destination");
          const restoredMem = yield* memory.read(destProjectId, "keep-me.md");
          expect(restoredMem.content).toBe("CRITICAL ORIGINAL MEMORY");

          // Staging, backup, and state marker were all cleaned up.
          const projectEntries = yield* fs.readDirectory(path.join(destRoot, "projects"));
          expect(projectEntries.some((entry) => entry.startsWith(".import-"))).toBe(false);

          // Part B: If BOTH swap AND backup restore fail, surface explicit rollbackRestore error
          // and leave recovery state + backup directory intact on disk.
          failBackupRestore = true;
          const doubleFailExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, bundle, { overwrite: true }),
          );
          const rollbackError = expectFailureError(doubleFailExit) as ProjectHubStorageError;
          expect(rollbackError._tag).toBe("ProjectHubStorageError");
          expect(rollbackError.operation).toBe("transfer.import.rollbackRestore");

          const recoveryEntries = yield* fs.readDirectory(path.join(destRoot, "projects"));
          expect(recoveryEntries.some((entry) => entry.startsWith(".import-backup-"))).toBe(true);
          const stateFileName = recoveryEntries.find((entry) => entry.startsWith(".import-state-"));
          expect(stateFileName).toBeDefined();
          const stateFileContent = yield* fs.readFileString(
            path.join(destRoot, "projects", stateFileName!),
          );
          const parsedUncommittedState = JSON.parse(stateFileContent) as {
            phase: string;
            targetProjectId: string;
            hadExistingTargetDir: boolean;
            priorUpdatedAt: string | null;
            expectedUpdatedAt: string;
            backupDir: string;
            stagingDir: string;
            targetDir: string;
          };
          expect(parsedUncommittedState.phase).toBe("pending_sql");
          expect(parsedUncommittedState.targetProjectId).toBe(destProjectId);
          expect(parsedUncommittedState.hadExistingTargetDir).toBe(true);
          expect(parsedUncommittedState.expectedUpdatedAt).toBeTruthy();

          // Uncommitted SQLite row has old updated_at !== expectedUpdatedAt -> unambiguous rollback signal!
          const preCommitConfig = yield* cfg.get(destProjectId);
          expect(preCommitConfig?.updatedAt).not.toBe(parsedUncommittedState.expectedUpdatedAt);
          expect(parsedUncommittedState.priorUpdatedAt).toBe(preCommitConfig?.updatedAt ?? null);

          // Manually restore backup and clean up marker. First verify that a failure while
          // publishing .import-state-*.json.tmp -> .import-state-*.json cleans up the .tmp and
          // staging dirs without touching original targetDir.
          yield* fs.rename(parsedUncommittedState.backupDir, parsedUncommittedState.targetDir);
          yield* fs.remove(path.join(destRoot, "projects", stateFileName!), { force: true });
          failStagingSwap = false;
          failBackupRestore = false;
          failPublishMarker = true;
          importStateEvents.length = 0;

          const publishFailExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, bundle, { overwrite: true }),
          );
          const publishError = expectFailureError(publishFailExit) as ProjectHubStorageError;
          expect(publishError._tag).toBe("ProjectHubStorageError");
          expect(publishError.operation).toBe("transfer.import.publishState");
          expect(importStateEvents).toEqual(["writeTmp", "fsyncTmp", "renameToMarker"]);
          expect((yield* memory.read(destProjectId, "keep-me.md")).content).toBe(
            "CRITICAL ORIGINAL MEMORY",
          );
          const afterPublishFailEntries = yield* fs.readDirectory(path.join(destRoot, "projects"));
          expect(afterPublishFailEntries.some((entry) => entry.startsWith(".import-"))).toBe(false);

          // Now run a successful overwrite import and verify strict ordering:
          // writeTmp -> fsyncTmp -> renameToMarker -> renameTargetDir -> renameStagingToTarget,
          // and committed hub_projects.updated_at === state.expectedUpdatedAt.
          failPublishMarker = false;
          lastWrittenImportState = null;
          importStateEvents.length = 0;

          yield* transfer.importProjectHubBundle(destProjectId, bundle, { overwrite: true });
          expect(importStateEvents).toEqual([
            "writeTmp",
            "fsyncTmp",
            "renameToMarker",
            "renameTargetDir",
            "renameStagingToTarget",
          ]);
          expect(lastWrittenImportState).not.toBeNull();
          const parsedCommittedState = JSON.parse(lastWrittenImportState!) as {
            phase: string;
            hadExistingTargetDir: boolean;
            priorUpdatedAt: string | null;
            expectedUpdatedAt: string;
          };
          expect(parsedCommittedState.phase).toBe("pending_sql");
          expect(parsedCommittedState.hadExistingTargetDir).toBe(true);
          expect(parsedCommittedState.priorUpdatedAt).toBe(preCommitConfig?.updatedAt ?? null);
          const postCommitConfig = yield* cfg.get(destProjectId);
          expect(postCommitConfig?.updatedAt).toBe(parsedCommittedState.expectedUpdatedAt);
          expect(postCommitConfig?.updatedAt).not.toBe(preCommitConfig?.updatedAt);
          const afterCommitEntries = yield* fs.readDirectory(path.join(destRoot, "projects"));
          expect(afterCommitEntries.some((entry) => entry.startsWith(".import-"))).toBe(false);
        }).pipe(Effect.provide(buildFaultEnv()));

        // Part C: First-time import into a fresh project records hadExistingTargetDir === false
        // and priorUpdatedAt === null, and atomically publishes the marker (writeTmp -> fsyncTmp ->
        // renameToMarker) before moving stagingDir -> targetDir (renameTargetDir).
        const freshDestRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-first-dst-" });
        const freshProjectId = ProjectId.make("proj-first-import");
        let firstImportState: string | null = null;
        const firstImportEvents: Array<string> = [];
        const firstImportFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            writeFileString: (targetPath, content, options) => {
              if (targetPath.includes(".import-state-") && targetPath.endsWith(".json.tmp")) {
                firstImportState = content;
                firstImportEvents.push("writeTmp");
              }
              return fs.writeFileString(targetPath, content, options);
            },
            open: (targetPath, options) =>
              fs.open(targetPath, options).pipe(
                Effect.map((file) =>
                  targetPath.includes(".import-state-") && targetPath.endsWith(".json.tmp")
                    ? {
                        ...file,
                        sync: file.sync.pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              firstImportEvents.push("fsyncTmp");
                            }),
                          ),
                        ),
                      }
                    : file,
                ),
              ),
            rename: (oldPath, newPath) => {
              if (
                oldPath.includes(".import-state-") &&
                oldPath.endsWith(".json.tmp") &&
                newPath.includes(".import-state-") &&
                newPath.endsWith(".json")
              ) {
                firstImportEvents.push("renameToMarker");
              } else if (oldPath.includes(".import-staging-")) {
                firstImportEvents.push("renameTargetDir");
              }
              return fs.rename(oldPath, newPath);
            },
          }),
        );
        const firstImportEnv = ProjectHubTransferService.layer.pipe(
          Layer.provideMerge(
            ProjectHubConfigService.layer.pipe(
              Layer.provideMerge(ProjectHubDb.layerAtDir(freshDestRoot)),
            ),
          ),
          Layer.provide(firstImportFsLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const cfg = yield* ProjectHubConfigService.ProjectHubConfigService;
          yield* transfer.importProjectHubBundle(freshProjectId, bundle);
          expect(firstImportEvents).toEqual([
            "writeTmp",
            "fsyncTmp",
            "renameToMarker",
            "renameTargetDir",
          ]);
          expect(firstImportState).not.toBeNull();
          const parsedFirstState = JSON.parse(firstImportState!) as {
            phase: string;
            hadExistingTargetDir: boolean;
            priorUpdatedAt: string | null;
            expectedUpdatedAt: string;
          };
          expect(parsedFirstState.phase).toBe("pending_sql");
          expect(parsedFirstState.hadExistingTargetDir).toBe(false);
          expect(parsedFirstState.priorUpdatedAt).toBeNull();
          expect((yield* cfg.get(freshProjectId))?.updatedAt).toBe(
            parsedFirstState.expectedUpdatedAt,
          );
        }).pipe(Effect.provide(firstImportEnv));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 2: export fails loudly when memory or artifact bytes disagree with SQLite snapshot metadata",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-mutated-src-" });
        const sourceProjectId = ProjectId.make("proj-mutated-src");

        yield* Effect.gen(function* () {
          const seeded = yield* seedRichSourceHub(sourceProjectId);
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          // 1. Mutate a memory file on disk without updating hub_memory_files.
          const memPath = path.join(
            db.memoryDir(sourceProjectId),
            "decisions/003-devbox-cutover.md",
          );
          const origMem = yield* fs.readFile(memPath);
          yield* fs.writeFileString(memPath, "CONCURRENT WRITE BY LIVE SERVER");

          const memMutatedExit = yield* Effect.exit(
            transfer.exportProjectHubBundle(sourceProjectId),
          );
          const memErr = expectFailureError(memMutatedExit) as { _tag?: string; message?: string };
          expect(memErr._tag).toBe("ProjectHubConflictError");
          expect(memErr.message).toContain("stop or quiesce the source server");

          // Restore memory file, then mutate an artifact blob on disk.
          yield* fs.writeFile(memPath, origMem);
          const artPath = path.join(
            db.artifactsDir(sourceProjectId),
            `${seeded.specV1.artifact.id}/v1-${seeded.specV1.version.id}.md`,
          );
          yield* fs.writeFileString(artPath, "TAMPERED ARTIFACT BLOB");

          const artMutatedExit = yield* Effect.exit(
            transfer.exportProjectHubBundle(sourceProjectId),
          );
          const artErr = expectFailureError(artMutatedExit) as { _tag?: string; message?: string };
          expect(artErr._tag).toBe("ProjectHubConflictError");
          expect(artErr.message).toContain("stop or quiesce the source server");
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 3: dynamically exports and imports optional Hub DB v3-v6 columns and hub_dream_runs, failing closed on lossy downgrade unless allowLossyDowngrade is enabled",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-v6-src-" });
        const destV6Root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-v6-dst-" });
        const destV4Root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-v4-dst-" });
        const sourceProjectId = ProjectId.make("proj-v6-src");
        const destV6ProjectId = ProjectId.make("proj-v6-dst");
        const destV4ProjectId = ProjectId.make("proj-v4-dst");

        // Hub DB now ships v3 (hub_dream_runs + memory revision summary/pinned),
        // v5 (rotation_config_json), and v6 (target_environment_id) natively.
        const exportedBundle = yield* Effect.gen(function* () {
          const seeded = yield* seedRichSourceHub(sourceProjectId);
          const db = yield* ProjectHubDb.ProjectHubDb;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;

          yield* memory.append({
            projectId: sourceProjectId,
            relPath: "MEMORY.md",
            text: "- Consolidated devbox migration notes.",
            reason: "Dream consolidation",
            actorKind: "dream",
          });

          yield* db.sql`
            UPDATE hub_projects
            SET rotation_config_json = ${encodeJson({ enabled: true, maxTurnsBeforeRotate: 40, maxHoursBeforeRotate: 24, lastRotatedAt: null, rotationCount: 1 })}
            WHERE project_id = ${sourceProjectId}
          `;
          yield* db.sql`
            UPDATE hub_memory_revisions
            SET summary = 'Revision summary v3', pinned = 1
            WHERE project_id = ${sourceProjectId} AND rel_path = 'decisions/003-devbox-cutover.md'
          `;
          yield* db.sql`
            UPDATE hub_tasks
            SET target_environment_id = 'env-devbox-linux-1'
            WHERE id = ${seeded.task2.id}
          `;
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message,
              started_at, completed_at, reverted_at
            ) VALUES (
              'dream-run-1', ${sourceProjectId}, 'idle', 'completed',
              ${encodeJson({ instanceId: "codex", model: "gpt-6.2-sol" })},
              'Consolidated memory notes',
              ${encodeJson(["MEMORY.md"])},
              ${encodeJson([{ relPath: "MEMORY.md", fromRevision: 1, toRevision: 2 }])},
              NULL,
              '2026-11-27T01:00:00.000Z',
              '2026-11-27T01:02:00.000Z',
              NULL
            )
          `;
          yield* db.sql`
            UPDATE hub_dream_runs SET thread_id = 'thread-dream-1' WHERE id = 'dream-run-1'
          `;
          yield* db.sql`
            UPDATE hub_memory_revisions SET dream_run_id = 'dream-run-1'
            WHERE project_id = ${sourceProjectId} AND rel_path = 'MEMORY.md' AND actor_kind = 'dream'
          `;
          yield* db.sql`
            INSERT INTO hub_dream_coverage (project_id, kind, item_id, version, dream_run_id, covered_at)
            VALUES (${sourceProjectId}, 'episodic', 'episodic/2026-11-26.md', '3', 'dream-run-1',
              '2026-11-27T01:01:00.000Z')
          `;

          return yield* transfer.exportProjectHubBundle(sourceProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        expect(exportedBundle.payload.config.rotationConfig).toEqual({
          enabled: true,
          maxTurnsBeforeRotate: 40,
          maxHoursBeforeRotate: 24,
          lastRotatedAt: null,
          rotationCount: 1,
        });
        expect(exportedBundle.payload.dreamRuns).toHaveLength(1);
        expect(
          exportedBundle.payload.tasks.some((t) => t.targetEnvironmentId === "env-devbox-linux-1"),
        ).toBe(true);

        // 1. Import into a v3+v4+v5+v6 destination -> all optional fields & dream_runs preserved!
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;

          const summary = yield* transfer.importProjectHubBundle(destV6ProjectId, exportedBundle);
          expect(summary.dreamRunCount).toBe(1);

          const projRows = yield* db.sql<{ readonly rotation_config_json: string | null }>`
            SELECT rotation_config_json FROM hub_projects WHERE project_id = ${destV6ProjectId}
          `;
          expect(projRows[0]?.rotation_config_json).toBe(
            encodeJson({
              enabled: true,
              maxTurnsBeforeRotate: 40,
              maxHoursBeforeRotate: 24,
              lastRotatedAt: null,
              rotationCount: 1,
            }),
          );

          const revRows = yield* db.sql<{
            readonly summary: string | null;
            readonly pinned: number | null;
          }>`
            SELECT summary, pinned FROM hub_memory_revisions
            WHERE project_id = ${destV6ProjectId} AND rel_path = 'decisions/003-devbox-cutover.md'
          `;
          expect(revRows.every((r) => r.summary === "Revision summary v3" && r.pinned === 1)).toBe(
            true,
          );

          const taskRows = yield* db.sql<{ readonly target_environment_id: string | null }>`
            SELECT target_environment_id FROM hub_tasks
            WHERE project_id = ${destV6ProjectId} AND target_environment_id IS NOT NULL
          `;
          expect(taskRows).toEqual([{ target_environment_id: "env-devbox-linux-1" }]);

          const dreamRows = yield* db.sql<{ readonly id: string; readonly summary: string }>`
            SELECT id, summary FROM hub_dream_runs WHERE project_id = ${destV6ProjectId}
          `;
          expect(dreamRows).toEqual([{ id: "dream-run-1", summary: "Consolidated memory notes" }]);

          // Agentic dreaming: the worker thread, run-tagged revisions and coverage carry over.
          const dreamThread = yield* db.sql<{ readonly thread_id: string | null }>`
            SELECT thread_id FROM hub_dream_runs WHERE project_id = ${destV6ProjectId}
          `;
          expect(dreamThread).toEqual([{ thread_id: "thread-dream-1" }]);
          const tagged = yield* db.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM hub_memory_revisions
            WHERE project_id = ${destV6ProjectId} AND dream_run_id = 'dream-run-1'
          `;
          expect(Number(tagged[0]?.count)).toBeGreaterThan(0);
          const coverage = yield* db.sql<{ readonly item_id: string; readonly version: string }>`
            SELECT item_id, version FROM hub_dream_coverage WHERE project_id = ${destV6ProjectId}
          `;
          expect(coverage).toEqual([{ item_id: "episodic/2026-11-26.md", version: "3" }]);
        }).pipe(Effect.provide(makeIsolatedEnv(destV6Root)));

        // 2a. Default import of a bundle containing v3/v5/v6 data into an older v4 destination
        //     (missing v3, v5, and v6 schema additions) MUST fail closed with ProjectHubValidationError
        //     listing all missing tables/columns!
        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          // Simulate an older v4 destination DB without v3, v5, or v6 schema additions.
          yield* db.sql`DROP TABLE hub_dream_runs`;
          yield* db.sql`ALTER TABLE hub_memory_revisions DROP COLUMN summary`;
          yield* db.sql`ALTER TABLE hub_memory_revisions DROP COLUMN pinned`;
          yield* db.sql`ALTER TABLE hub_projects DROP COLUMN rotation_config_json`;
          yield* db.sql`ALTER TABLE hub_projects DROP COLUMN review_policy_json`;
          yield* db.sql`ALTER TABLE hub_tasks DROP COLUMN target_environment_id`;
          yield* db.sql`ALTER TABLE hub_tasks DROP COLUMN review_round`;

          const defaultExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destV4ProjectId, exportedBundle),
          );
          const err = expectFailureError(defaultExit) as {
            _tag?: string;
            field?: string;
            message?: string;
          };
          expect(err._tag).toBe("ProjectHubValidationError");
          expect(err.field).toBe("schema");
          expect(err.message).toContain("hub_dream_runs");
          expect(err.message).toContain("hub_projects.rotation_config_json");
          expect(err.message).toContain("hub_projects.review_policy_json");
          expect(err.message).toContain("hub_memory_revisions.summary");
          expect(err.message).toContain("hub_memory_revisions.pinned");
          expect(err.message).toContain("hub_tasks.target_environment_id");
          expect(err.message).toContain("hub_tasks.review_round");
          expect(yield* fs.exists(db.projectDir(destV4ProjectId))).toBe(false);

          // 2b. Explicit allowLossyDowngrade: true succeeds cleanly!
          const summary = yield* transfer.importProjectHubBundle(destV4ProjectId, exportedBundle, {
            allowLossyDowngrade: true,
          });
          expect(summary.targetProjectId).toBe(destV4ProjectId);
          expect(summary.dreamRunCount).toBe(0);
        }).pipe(Effect.provide(makeIsolatedEnv(destV4Root)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 4: rejects symlink escapes, case/Unicode NFC-NFD path collisions, orphan on-disk dirs without overwrite, and cross-project dir collisions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-jail-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-jail-dst-" });
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-outside-" });
        const sourceProjectId = ProjectId.make("proj-jail-src");
        const destProjectId = ProjectId.make("proj-jail-dst");

        // 1. Seed source, export valid bundle, then verify export rejects a symlinked memory file escaping storage root.
        const validBundle = yield* Effect.gen(function* () {
          yield* seedRichSourceHub(sourceProjectId);
          const db = yield* ProjectHubDb.ProjectHubDb;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const exported = yield* transfer.exportProjectHubBundle(sourceProjectId);

          const memPath = path.join(db.memoryDir(sourceProjectId), "MEMORY.md");
          const secretFile = path.join(outsideDir, "secret.md");
          const origBytes = yield* fs.readFile(memPath);
          yield* fs.writeFile(secretFile, origBytes);
          yield* fs.remove(memPath, { force: true });
          yield* fs.symlink(secretFile, memPath);

          const symlinkExportExit = yield* Effect.exit(
            transfer.exportProjectHubBundle(sourceProjectId),
          );
          const err = expectFailureError(symlinkExportExit) as { _tag?: string };
          expect(err._tag).toBe("ProjectHubValidationError");

          return exported;
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          // 2. Rejects case-insensitive memory path collision (Notes.md vs notes.md).
          const baseMem = validBundle.payload.memoryFiles[0]!;
          const casePayload = {
            ...validBundle.payload,
            memoryFiles: [
              { ...baseMem, relPath: "Notes.md" },
              { ...baseMem, relPath: "notes.md" },
            ],
          };
          const caseBundle = {
            ...validBundle,
            bundleSha256: yield* computeCanonicalEnvelopeSha256({
              formatVersion: validBundle.formatVersion,
              exportedAt: validBundle.exportedAt,
              sourceProjectId: validBundle.sourceProjectId,
              payload: casePayload,
            }),
            payload: casePayload,
          };
          const caseExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, caseBundle),
          );
          expect(Exit.isFailure(caseExit)).toBe(true);

          // 3. Rejects Unicode NFC/NFD artifact path collision.
          const baseArtVer = validBundle.payload.artifactVersions[0]!;
          const nfcPath = `${baseArtVer.artifactId}/caf\u00e9-v1.md`;
          const nfdPath = `${baseArtVer.artifactId}/cafe\u0301-v1.md`;
          const unicodePayload = {
            ...validBundle.payload,
            artifactVersions: [
              { ...baseArtVer, id: "ver-nfc", version: 1, storageRelPath: nfcPath },
              { ...baseArtVer, id: "ver-nfd", version: 2, storageRelPath: nfdPath },
            ],
          };
          const unicodeBundle = {
            ...validBundle,
            bundleSha256: yield* computeCanonicalEnvelopeSha256({
              formatVersion: validBundle.formatVersion,
              exportedAt: validBundle.exportedAt,
              sourceProjectId: validBundle.sourceProjectId,
              payload: unicodePayload,
            }),
            payload: unicodePayload,
          };
          const unicodeExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, unicodeBundle),
          );
          expect(Exit.isFailure(unicodeExit)).toBe(true);

          // 4. Existing on-disk project directory WITHOUT a DB row is blocked unless overwrite=true.
          const orphanDir = db.projectDir(destProjectId);
          yield* fs.makeDirectory(path.join(orphanDir, "memory"), { recursive: true });
          yield* fs.writeFileString(path.join(orphanDir, "memory", "orphan.md"), "keep");
          const orphanExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, validBundle),
          );
          expect((expectFailureError(orphanExit) as { _tag?: string })._tag).toBe(
            "ProjectHubConflictError",
          );
          expect(yield* fs.exists(path.join(orphanDir, "memory", "orphan.md"))).toBe(true);
          yield* fs.remove(orphanDir, { recursive: true, force: true });

          // 5. Import rejects symlinked targetDir escaping storage root.
          yield* fs.makeDirectory(path.join(db.rootDir, "projects"), { recursive: true });
          yield* fs.symlink(outsideDir, orphanDir);
          const symlinkImportExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, validBundle, { overwrite: true }),
          );
          expect((expectFailureError(symlinkImportExit) as { _tag?: string })._tag).toBe(
            "ProjectHubValidationError",
          );
          yield* fs.remove(orphanDir, { force: true });

          // 6. Cross-project sanitized directory collision ('proj:a' vs 'proj/a') rejected even with overwrite=true!
          const projA = ProjectId.make("proj:alpha");
          const projB = ProjectId.make("proj/alpha");
          yield* transfer.importProjectHubBundle(projA, validBundle);
          const dirCollisionExit = yield* Effect.exit(
            transfer.importProjectHubBundle(projB, validBundle, { overwrite: true }),
          );
          expect((expectFailureError(dirCollisionExit) as { _tag?: string })._tag).toBe(
            "ProjectHubConflictError",
          );

          // 7. Path traversal & corrupt per-file/per-blob checksums rejected with zero side effects.
          const safeProjectId = ProjectId.make("proj-safe-traversal");
          const memTraversalPayload = {
            ...validBundle.payload,
            memoryFiles: validBundle.payload.memoryFiles.map((file, idx) =>
              idx === 0 ? { ...file, relPath: "../../escape.md" } : file,
            ),
          };
          const memTraversalExit = yield* Effect.exit(
            transfer.importProjectHubBundle(safeProjectId, {
              ...validBundle,
              bundleSha256: yield* computeCanonicalEnvelopeSha256({
                formatVersion: validBundle.formatVersion,
                exportedAt: validBundle.exportedAt,
                sourceProjectId: validBundle.sourceProjectId,
                payload: memTraversalPayload,
              }),
              payload: memTraversalPayload,
            }),
          );
          expect(Exit.isFailure(memTraversalExit)).toBe(true);

          const artTraversalPayload = {
            ...validBundle.payload,
            artifactVersions: validBundle.payload.artifactVersions.map((ver, idx) =>
              idx === 0 ? { ...ver, storageRelPath: "../escaped-blob.md" } : ver,
            ),
          };
          const artTraversalExit = yield* Effect.exit(
            transfer.importProjectHubBundle(safeProjectId, {
              ...validBundle,
              bundleSha256: yield* computeCanonicalEnvelopeSha256({
                formatVersion: validBundle.formatVersion,
                exportedAt: validBundle.exportedAt,
                sourceProjectId: validBundle.sourceProjectId,
                payload: artTraversalPayload,
              }),
              payload: artTraversalPayload,
            }),
          );
          expect(Exit.isFailure(artTraversalExit)).toBe(true);

          const corruptMemPayload = {
            ...validBundle.payload,
            memoryFiles: validBundle.payload.memoryFiles.map((file, idx) =>
              idx === 0 ? { ...file, sha256: "f".repeat(64) } : file,
            ),
          };
          const corruptMemExit = yield* Effect.exit(
            transfer.importProjectHubBundle(safeProjectId, {
              ...validBundle,
              bundleSha256: yield* computeCanonicalEnvelopeSha256({
                formatVersion: validBundle.formatVersion,
                exportedAt: validBundle.exportedAt,
                sourceProjectId: validBundle.sourceProjectId,
                payload: corruptMemPayload,
              }),
              payload: corruptMemPayload,
            }),
          );
          expect(Exit.isFailure(corruptMemExit)).toBe(true);

          // 8. Importing the same bundle into a second distinct project hits global PK collision & rolls back cleanly.
          const pkCollisionExit = yield* Effect.exit(
            transfer.importProjectHubBundle(safeProjectId, validBundle),
          );
          expect(Exit.isFailure(pkCollisionExit)).toBe(true);
          expect(yield* fs.exists(db.projectDir(safeProjectId))).toBe(false);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));

        // 9. Symlinked Hub root (<baseDir>/userdata/project-hub -> outsideDir) and symlinked stateDir
        //    (<baseDir>/userdata -> outsideDir) MUST be rejected on both export AND import!
        const symlinkHubBaseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-root-symlink-",
        });
        const symlinkHubStateDir = path.join(symlinkHubBaseDir, "userdata");
        const symlinkHubRoot = path.join(symlinkHubStateDir, "project-hub");
        yield* fs.makeDirectory(symlinkHubStateDir, { recursive: true });
        yield* fs.symlink(outsideDir, symlinkHubRoot);

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const importSymlinkHubExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, validBundle),
          );
          expect((expectFailureError(importSymlinkHubExit) as { _tag?: string })._tag).toBe(
            "ProjectHubValidationError",
          );
          const exportSymlinkHubExit = yield* Effect.exit(
            transfer.exportProjectHubBundle(sourceProjectId),
          );
          expect((expectFailureError(exportSymlinkHubExit) as { _tag?: string })._tag).toBe(
            "ProjectHubValidationError",
          );
        }).pipe(Effect.provide(makeIsolatedEnv(symlinkHubRoot)));

        // Also test symlinked <baseDir>/userdata -> outsideStateTarget where project-hub inside it is a real dir.
        const symlinkUserdataBaseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-userdata-symlink-",
        });
        const outsideUserdataTarget = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-outside-userdata-",
        });
        yield* fs.makeDirectory(path.join(outsideUserdataTarget, "project-hub"), {
          recursive: true,
        });
        yield* fs.symlink(outsideUserdataTarget, path.join(symlinkUserdataBaseDir, "userdata"));
        const hubUnderSymlinkedUserdata = path.join(
          symlinkUserdataBaseDir,
          "userdata",
          "project-hub",
        );

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const importUserdataSymlinkExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, validBundle),
          );
          expect((expectFailureError(importUserdataSymlinkExit) as { _tag?: string })._tag).toBe(
            "ProjectHubValidationError",
          );
          const exportUserdataSymlinkExit = yield* Effect.exit(
            transfer.exportProjectHubBundle(sourceProjectId),
          );
          expect((expectFailureError(exportUserdataSymlinkExit) as { _tag?: string })._tag).toBe(
            "ProjectHubValidationError",
          );
        }).pipe(Effect.provide(makeIsolatedEnv(hubUnderSymlinkedUserdata)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 5: preserves UTF-8 BOM artifact bytes byte-for-byte and rejects envelope metadata tampering (sourceProjectId, exportedAt)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bom-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bom-dst-" });
        const sourceProjectId = ProjectId.make("proj-bom-src");
        const destProjectId = ProjectId.make("proj-bom-dst");

        const bomContent = "\uFEFF# BOM-Prefixed Artifact\nPreserves exact UTF-8 BOM bytes.";
        const expectedBomBytes = new Uint8Array(Buffer.from(bomContent, "utf8"));
        expect(Array.from(expectedBomBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);

        const { bundle, bomArtifactId, bomVersionId } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          yield* hub.enable({
            projectId: sourceProjectId,
            goal: "Verify BOM fidelity and envelope digest",
            createCoordinatorThread: false,
          });
          const published = yield* artifacts.publish({
            projectId: sourceProjectId,
            slug: "bom-doc",
            title: "BOM Document",
            kind: "markdown",
            content: bomContent,
          });
          const exported = yield* hub.exportBundle(sourceProjectId);
          return {
            bundle: exported,
            bomArtifactId: published.artifact.id,
            bomVersionId: published.version.id,
          };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          // Tampering sourceProjectId fails digest check!
          const tamperedSourceExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, {
              ...bundle,
              sourceProjectId: ProjectId.make("proj-spoofed"),
            }),
          );
          expect(Exit.isFailure(tamperedSourceExit)).toBe(true);

          // Tampering exportedAt fails digest check!
          const tamperedTimestampExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, {
              ...bundle,
              exportedAt: "2099-01-01T00:00:00.000Z",
            }),
          );
          expect(Exit.isFailure(tamperedTimestampExit)).toBe(true);

          // Valid BOM-prefixed bundle imports cleanly and preserves exact bytes on disk!
          yield* transfer.importProjectHubBundle(destProjectId, bundle);
          const importedBlobPath = path.join(
            db.artifactsDir(destProjectId),
            `${bomArtifactId}/v1-${bomVersionId}.md`,
          );
          const diskBytes = yield* fs.readFile(importedBlobPath);
          expect(Array.from(diskBytes)).toEqual(Array.from(expectedBomBytes));
          expect(Buffer.from(diskBytes).toString("utf8")).toBe(bomContent);
          const reExported = yield* transfer.exportProjectHubBundle(destProjectId);
          const reExportedVer = reExported.payload.artifactVersions.find(
            (v) => v.artifactId === bomArtifactId,
          );
          expect(reExportedVer?.byteSize).toBe(expectedBomBytes.byteLength);
          expect(reExportedVer?.content).toBe(bomContent);
          expect((yield* artifacts.list(destProjectId)).map((a) => a.slug)).toContain("bom-doc");

          // Nested `"__proto__"` keys in JSON payloads MUST be covered by canonical digest tamper detection!
          const protoPayload = JSON.parse(
            '{"meta":{"__proto__":{"role":"original"},"ok":true}}',
          ) as Record<string, unknown>;
          const protoInboxEvent = {
            id: "inbox-proto-1",
            kind: "manual_wake" as const,
            sourceType: "user" as const,
            sourceId: null,
            dedupeKey: null,
            priority: 10,
            payload: protoPayload,
            status: "pending" as const,
            coalescedIntoBatchId: null,
            coordinatorRunId: null,
            createdAt: "2026-11-27T00:00:00.000Z",
            processedAt: null,
          };
          const protoBundlePayload = {
            ...bundle.payload,
            inboxEvents: [protoInboxEvent],
          };
          const protoBundleSha = yield* computeCanonicalEnvelopeSha256({
            formatVersion: bundle.formatVersion,
            exportedAt: bundle.exportedAt,
            sourceProjectId: bundle.sourceProjectId,
            payload: protoBundlePayload,
          });
          const validProtoBundle = {
            ...bundle,
            bundleSha256: protoBundleSha,
            payload: protoBundlePayload,
          };

          // Tamper ONLY the value under the nested `"__proto__"` key while keeping bundleSha256 unchanged!
          const tamperedProtoPayload = JSON.parse(
            '{"meta":{"__proto__":{"role":"tampered"},"ok":true}}',
          ) as Record<string, unknown>;
          const tamperedProtoBundle = {
            ...validProtoBundle,
            payload: {
              ...protoBundlePayload,
              inboxEvents: [{ ...protoInboxEvent, payload: tamperedProtoPayload }],
            },
          };
          const tamperedProtoExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, tamperedProtoBundle, {
              overwrite: true,
            }),
          );
          const tamperedProtoErr = expectFailureError(tamperedProtoExit) as {
            _tag?: string;
            field?: string;
          };
          expect(tamperedProtoErr._tag).toBe("ProjectHubValidationError");
          expect(tamperedProtoErr.field).toBe("bundleSha256");

          // Valid untouched bundle with nested `"__proto__"` key imports cleanly!
          yield* transfer.importProjectHubBundle(destProjectId, validProtoBundle, {
            overwrite: true,
          });

          // v1 checksum compatibility: canonicalJsonStringify MUST match ECMAScript OwnPropertyKeys
          // / JSON.stringify key ordering (canonical array-index keys numerically ascending first,
          // then remaining string keys lexicographically by UTF-16 code units) while keeping nested
          // `"__proto__"` keys intact.
          const numericKeyObj = { "10": 1, "2": 2, b: 3, a: 4 };
          expect(ProjectHubTransferService.canonicalJsonStringify(numericKeyObj)).toBe(
            '{"2":2,"10":1,"a":4,"b":3}',
          );
          const v1Sorted: Record<string, unknown> = {};
          for (const key of Object.keys(numericKeyObj).sort()) {
            v1Sorted[key] = numericKeyObj[key as keyof typeof numericKeyObj];
          }
          expect(ProjectHubTransferService.canonicalJsonStringify(numericKeyObj)).toBe(
            JSON.stringify(v1Sorted),
          );

          // Boundary check: array indices (0, 2, 10, 4294967294) come first numerically, then
          // non-array-index string keys (-1, 01, 4294967295, __proto__, a, b) lexicographically.
          const boundaryObj = JSON.parse(
            '{"b":1,"4294967295":2,"01":3,"-1":4,"4294967294":5,"10":6,"2":7,"0":8,"__proto__":{"k":9},"a":10}',
          ) as Record<string, unknown>;
          expect(ProjectHubTransferService.canonicalJsonStringify(boundaryObj)).toBe(
            '{"0":8,"2":7,"10":6,"4294967294":5,"-1":4,"01":3,"4294967295":2,"__proto__":{"k":9},"a":10,"b":1}',
          );

          // Simulate a v1 bundle produced by original JSON.stringify(canonicalizeValue(val))
          // containing integer keys ("10", "2") and verify current import accepts its checksum!
          const legacyCanonicalizeV1 = (value: unknown): unknown => {
            if (Array.isArray(value)) return value.map(legacyCanonicalizeV1);
            if (value !== null && typeof value === "object") {
              const sorted: Record<string, unknown> = {};
              for (const key of Object.keys(value as Record<string, unknown>).sort()) {
                sorted[key] = legacyCanonicalizeV1((value as Record<string, unknown>)[key]);
              }
              return sorted;
            }
            return value;
          };
          const numericInboxPayload = {
            ...bundle.payload,
            inboxEvents: [
              {
                ...protoInboxEvent,
                id: "inbox-v1-numeric-keys",
                payload: numericKeyObj,
              },
            ],
          };
          const digester = yield* Digest.Digest;
          const legacyV1Sha = Hex.encode(
            yield* digester.digest(
              Digest.sha256,
              new TextEncoder().encode(
                JSON.stringify(
                  legacyCanonicalizeV1({
                    formatVersion: bundle.formatVersion,
                    exportedAt: bundle.exportedAt,
                    sourceProjectId: bundle.sourceProjectId,
                    payload: numericInboxPayload,
                  }),
                ),
              ),
            ),
          );
          yield* transfer.importProjectHubBundle(
            destProjectId,
            {
              ...bundle,
              bundleSha256: legacyV1Sha,
              payload: numericInboxPayload,
            },
            { overwrite: true },
          );
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 6: CLI requires --base-dir or --allow-default-base-dir, pre-validates before touching destination, and never sweeps attachments outside Hub",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const macHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-mac-" });
        const devboxHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-devbox-" });
        const badDestHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-bad-" });
        const bundleFile = path.join(macHome, "exported-hub.json");
        const badBundleFile = path.join(macHome, "bad-bundle.json");
        yield* fs.writeFileString(badBundleFile, '{"formatVersion":1,"corrupt":true}');

        const macHubRoot = path.join(macHome, "userdata", "project-hub");
        const devboxHubRoot = path.join(devboxHome, "userdata", "project-hub");
        const sourceProjectId = ProjectId.make("proj-cli-mac");
        const destProjectId = ProjectId.make("proj-cli-devbox");

        // Place a sentinel stale pending attachment file outside project-hub/ on BOTH homes.
        const macAttachmentSentinel = path.join(
          macHome,
          "userdata",
          "attachments",
          "pending-sentinel.tmp",
        );
        const devboxAttachmentSentinel = path.join(
          devboxHome,
          "userdata",
          "attachments",
          "pending-sentinel.tmp",
        );
        yield* fs.makeDirectory(path.dirname(macAttachmentSentinel), { recursive: true });
        yield* fs.writeFileString(macAttachmentSentinel, "do-not-sweep-mac");
        yield* fs.makeDirectory(path.dirname(devboxAttachmentSentinel), { recursive: true });
        yield* fs.writeFileString(devboxAttachmentSentinel, "do-not-sweep-devbox");

        const buildDiskLayer = (hubRootDir: string) => {
          const dbLayer = ProjectHubDb.layerAtDir(hubRootDir);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const servicesLayer = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectArtifactService.layer,
            ProjectBoardService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(configLayer));
          return servicesLayer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );
        };

        // Seed Mac disk hub directly via disk-backed services.
        yield* Effect.gen(function* () {
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const board = yield* ProjectBoardService.ProjectBoardService;

          yield* config.upsert({
            projectId: sourceProjectId,
            enabled: true,
            goal: "CLI migration round-trip",
            coordinatorThreadId: ThreadId.make("thread:mac:old"),
          });
          yield* memory.write({
            projectId: sourceProjectId,
            relPath: "MEMORY.md",
            content: "# CLI Memory\nMigrated cleanly over SSH.",
            actorKind: "user",
          });
          yield* artifacts.publish({
            projectId: sourceProjectId,
            slug: "cli-doc",
            title: "CLI Doc",
            kind: "markdown",
            content: "# Hello Devbox",
          });
          yield* board.seedDefaultChannels(sourceProjectId);
          const task = yield* board.createTask({
            projectId: sourceProjectId,
            title: "In-flight Mac task",
          });
          yield* board.claimTask({
            projectId: sourceProjectId,
            taskId: task.id,
            claimedByThreadId: ThreadId.make("thread:mac:worker"),
          });
        }).pipe(Effect.provide(buildDiskLayer(macHubRoot)));

        const cliRuntimeLayer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
        );
        const runCli = (args: ReadonlyArray<string>) =>
          makeCli({ args }).pipe(
            Effect.flatMap((cli) => Command.runWith(cli, { version: "0.0.0" })(args)),
            Effect.provide(cliRuntimeLayer),
          );

        // 1. Export from Mac (read-only) and list (read-only).
        yield* runCli(["project-hub", "list", "--base-dir", macHome, "--json"]);
        yield* runCli([
          "project-hub",
          "export",
          sourceProjectId,
          bundleFile,
          "--base-dir",
          macHome,
          "--json",
        ]);
        expect(yield* fs.exists(bundleFile)).toBe(true);

        // 2. Import WITHOUT --base-dir and WITHOUT --allow-default-base-dir -> fails cleanly!
        const noBaseDirExit = yield* Effect.exit(
          runCli(["project-hub", "import", destProjectId, bundleFile, "--json"]),
        );
        expect(Exit.isFailure(noBaseDirExit)).toBe(true);

        // 3. Import with corrupt bundle fails BEFORE creating destination project-hub/ or sqlite!
        const badBundleExit = yield* Effect.exit(
          runCli([
            "project-hub",
            "import",
            destProjectId,
            badBundleFile,
            "--base-dir",
            badDestHome,
            "--json",
          ]),
        );
        expect(Exit.isFailure(badBundleExit)).toBe(true);
        expect(yield* fs.exists(path.join(badDestHome, "userdata", "project-hub"))).toBe(false);

        // 3b & 3c. Complete CLI symlink regression matrix across ALL 3 CLI commands (list, export,
        //          import) and ALL checked paths starting from a valid initialized Hub SQLite fixture
        //          so export/list never accidentally fail on a missing-DB error.
        const expectSymlinkRejection = (
          exit: Exit.Exit<unknown, unknown>,
          expectedMessagePart: string,
        ) => {
          const failure = expectFailureError(exit) as {
            readonly message?: unknown;
            readonly cause?: unknown;
          };
          const details = [
            typeof failure?.message === "string" ? failure.message : "",
            typeof failure?.cause === "string" ? failure.cause : "",
            failure instanceof Error ? failure.message : String(failure),
          ].join(" ");
          expect(details).toContain(expectedMessagePart);
        };

        const createValidHubFixture = (prefix: string) =>
          Effect.gen(function* () {
            const fixtureHome = yield* fs.makeTempDirectoryScoped({ prefix });
            const fixtureHubRoot = path.join(fixtureHome, "userdata", "project-hub");
            yield* fs.makeDirectory(fixtureHubRoot, { recursive: true });
            yield* fs.copy(macHubRoot, fixtureHubRoot);
            // Ensure no leftover WAL/SHM sidecars exist before individual symlink cases plant them.
            yield* fs.remove(path.join(fixtureHubRoot, "project-hub.sqlite-wal"), { force: true });
            yield* fs.remove(path.join(fixtureHubRoot, "project-hub.sqlite-shm"), { force: true });
            return { fixtureHome, fixtureHubRoot };
          });

        // Matrix 0: Symlinked <baseDir>/userdata/project-hub -> external populated hub root
        //           (and empty external target) rejected by ALL 3 CLI commands (list, export, import).
        {
          const symlinkCliHome = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-symlink-",
          });
          const symlinkCliOutside = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-outside-",
          });
          yield* fs.makeDirectory(path.join(symlinkCliHome, "userdata"), { recursive: true });
          yield* fs.symlink(
            symlinkCliOutside,
            path.join(symlinkCliHome, "userdata", "project-hub"),
          );
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                symlinkCliHome,
                "--json",
              ]),
            ),
            "symlinked ancestor or hub root violates project hub storage containment",
          );
          expect(yield* fs.exists(path.join(symlinkCliOutside, "project-hub.sqlite"))).toBe(false);

          const symlinkOutsidePopulated = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-outside-pop-",
          });
          yield* fs.copy(macHubRoot, symlinkOutsidePopulated);
          yield* fs.remove(path.join(symlinkOutsidePopulated, "project-hub.sqlite-wal"), {
            force: true,
          });
          yield* fs.remove(path.join(symlinkOutsidePopulated, "project-hub.sqlite-shm"), {
            force: true,
          });
          const symlinkCliPopHome = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-symlink-pop-",
          });
          yield* fs.makeDirectory(path.join(symlinkCliPopHome, "userdata"), { recursive: true });
          yield* fs.symlink(
            symlinkOutsidePopulated,
            path.join(symlinkCliPopHome, "userdata", "project-hub"),
          );
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli(["project-hub", "list", "--base-dir", symlinkCliPopHome, "--json"]),
            ),
            "symlinked ancestor or hub root violates project hub storage containment",
          );
          const noExportFile = path.join(symlinkCliPopHome, "no-export.json");
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "export",
                sourceProjectId,
                noExportFile,
                "--base-dir",
                symlinkCliPopHome,
                "--json",
              ]),
            ),
            "symlinked ancestor or hub root violates project hub storage containment",
          );
          expect(yield* fs.exists(noExportFile)).toBe(false);
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                symlinkCliPopHome,
                "--overwrite",
                "--json",
              ]),
            ),
            "symlinked ancestor or hub root violates project hub storage containment",
          );
          expect(
            yield* fs.exists(path.join(symlinkOutsidePopulated, "projects", destProjectId)),
          ).toBe(false);
        }

        const symlinkOutsideDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-cli-symdb-out-",
        });

        // Matrix 1: Symlinked project-hub.sqlite (pointing to a real valid initialized SQLite DB
        //           with real projects/<sourceProjectId>) rejected by list, export, AND import.
        {
          const { fixtureHome, fixtureHubRoot } = yield* createValidHubFixture("t3-hub-cli-symdb-");
          const externalSqliteTarget = path.join(symlinkOutsideDir, "external.sqlite");
          yield* fs.copyFile(path.join(fixtureHubRoot, "project-hub.sqlite"), externalSqliteTarget);
          yield* fs.remove(path.join(fixtureHubRoot, "project-hub.sqlite"), { force: true });
          yield* fs.symlink(externalSqliteTarget, path.join(fixtureHubRoot, "project-hub.sqlite"));

          expectSymlinkRejection(
            yield* Effect.exit(
              runCli(["project-hub", "list", "--base-dir", fixtureHome, "--json"]),
            ),
            "symlinked project-hub.sqlite violates project hub storage containment",
          );
          const noExportFile = path.join(fixtureHome, "should-not-export.json");
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "export",
                sourceProjectId,
                noExportFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite violates project hub storage containment",
          );
          expect(yield* fs.exists(noExportFile)).toBe(false);
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                fixtureHome,
                "--overwrite",
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite violates project hub storage containment",
          );
          expect(yield* fs.exists(path.join(fixtureHubRoot, "projects", destProjectId))).toBe(
            false,
          );
        }

        // Matrix 1b: Dangling symlink at project-hub.sqlite rejected by import before SQLite creates target.
        {
          const symlinkImportDbHome = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-symdb-dangling-",
          });
          const symlinkImportDbRoot = path.join(symlinkImportDbHome, "userdata", "project-hub");
          const uncreatedExternalSqlite = path.join(symlinkOutsideDir, "never-created.sqlite");
          yield* fs.makeDirectory(symlinkImportDbRoot, { recursive: true });
          yield* fs.symlink(
            uncreatedExternalSqlite,
            path.join(symlinkImportDbRoot, "project-hub.sqlite"),
          );
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                symlinkImportDbHome,
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite violates project hub storage containment",
          );
          expect(yield* fs.exists(uncreatedExternalSqlite)).toBe(false);
        }

        // Matrix 2: Symlinked project-hub.sqlite-wal on a valid initialized Hub fixture rejected by
        //           ALL 3 CLI commands (list, export, import).
        {
          const { fixtureHome, fixtureHubRoot } =
            yield* createValidHubFixture("t3-hub-cli-symwal-");
          const externalWalTarget = path.join(symlinkOutsideDir, "external.sqlite-wal");
          yield* fs.symlink(externalWalTarget, path.join(fixtureHubRoot, "project-hub.sqlite-wal"));

          expectSymlinkRejection(
            yield* Effect.exit(
              runCli(["project-hub", "list", "--base-dir", fixtureHome, "--json"]),
            ),
            "symlinked project-hub.sqlite-wal violates project hub storage containment",
          );
          const noExportFile = path.join(fixtureHome, "no-export-wal.json");
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "export",
                sourceProjectId,
                noExportFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite-wal violates project hub storage containment",
          );
          expect(yield* fs.exists(noExportFile)).toBe(false);
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite-wal violates project hub storage containment",
          );
          expect(yield* fs.exists(path.join(fixtureHubRoot, "projects", destProjectId))).toBe(
            false,
          );
        }

        // Matrix 3: Symlinked project-hub.sqlite-shm on a valid initialized Hub fixture rejected by
        //           ALL 3 CLI commands (list, export, import).
        {
          const { fixtureHome, fixtureHubRoot } =
            yield* createValidHubFixture("t3-hub-cli-symshm-");
          const externalShmTarget = path.join(symlinkOutsideDir, "external.sqlite-shm");
          yield* fs.symlink(externalShmTarget, path.join(fixtureHubRoot, "project-hub.sqlite-shm"));

          expectSymlinkRejection(
            yield* Effect.exit(
              runCli(["project-hub", "list", "--base-dir", fixtureHome, "--json"]),
            ),
            "symlinked project-hub.sqlite-shm violates project hub storage containment",
          );
          const noExportFile = path.join(fixtureHome, "no-export-shm.json");
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "export",
                sourceProjectId,
                noExportFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite-shm violates project hub storage containment",
          );
          expect(yield* fs.exists(noExportFile)).toBe(false);
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked project-hub.sqlite-shm violates project hub storage containment",
          );
          expect(yield* fs.exists(path.join(fixtureHubRoot, "projects", destProjectId))).toBe(
            false,
          );
        }

        // Matrix 4: Symlinked projects/ directory on a valid initialized Hub fixture rejected by
        //           ALL 3 CLI commands (list, export, import).
        {
          const { fixtureHome, fixtureHubRoot } =
            yield* createValidHubFixture("t3-hub-cli-symproj-");
          const externalProjectsTarget = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-extproj-",
          });
          yield* fs.copy(path.join(fixtureHubRoot, "projects"), externalProjectsTarget);
          yield* fs.remove(path.join(fixtureHubRoot, "projects"), { recursive: true, force: true });
          yield* fs.symlink(externalProjectsTarget, path.join(fixtureHubRoot, "projects"));

          expectSymlinkRejection(
            yield* Effect.exit(
              runCli(["project-hub", "list", "--base-dir", fixtureHome, "--json"]),
            ),
            "symlinked projects directory violates project hub storage containment",
          );
          const noExportFile = path.join(fixtureHome, "no-export-projects.json");
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "export",
                sourceProjectId,
                noExportFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked projects directory violates project hub storage containment",
          );
          expect(yield* fs.exists(noExportFile)).toBe(false);
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            "symlinked projects directory violates project hub storage containment",
          );
          expect(yield* fs.exists(path.join(externalProjectsTarget, destProjectId))).toBe(false);
        }

        // Matrix 5: Symlinked <projectId> directory on a valid initialized Hub fixture
        //           rejected by ALL 3 CLI commands: list, export (for sourceProjectId), and import
        //           (for destProjectId).
        {
          const { fixtureHome, fixtureHubRoot } =
            yield* createValidHubFixture("t3-hub-cli-symtgt-");
          const externalSourceProjDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-extsrcproj-",
          });
          const externalDestProjDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-hub-cli-extdstproj-",
          });
          yield* fs.copy(
            path.join(fixtureHubRoot, "projects", sourceProjectId),
            externalSourceProjDir,
          );
          yield* fs.remove(path.join(fixtureHubRoot, "projects", sourceProjectId), {
            recursive: true,
            force: true,
          });
          yield* fs.symlink(
            externalSourceProjDir,
            path.join(fixtureHubRoot, "projects", sourceProjectId),
          );

          expectSymlinkRejection(
            yield* Effect.exit(
              runCli(["project-hub", "list", "--base-dir", fixtureHome, "--json"]),
            ),
            `symlinked project directory '${sourceProjectId}' violates project hub storage containment`,
          );

          const noExportFile = path.join(fixtureHome, "no-export-target.json");
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "export",
                sourceProjectId,
                noExportFile,
                "--base-dir",
                fixtureHome,
                "--json",
              ]),
            ),
            `symlinked project directory '${sourceProjectId}' violates project hub storage containment`,
          );
          expect(yield* fs.exists(noExportFile)).toBe(false);

          yield* fs.symlink(
            externalDestProjDir,
            path.join(fixtureHubRoot, "projects", destProjectId),
          );
          expectSymlinkRejection(
            yield* Effect.exit(
              runCli([
                "project-hub",
                "import",
                destProjectId,
                bundleFile,
                "--base-dir",
                fixtureHome,
                "--overwrite",
                "--json",
              ]),
            ),
            `symlinked project directory '${destProjectId}' violates project hub storage containment`,
          );
          expect(yield* fs.readDirectory(externalDestProjDir)).toEqual([]);
        }

        // 4. Valid import succeeds with explicit --base-dir.
        yield* runCli([
          "project-hub",
          "import",
          destProjectId,
          bundleFile,
          "--base-dir",
          devboxHome,
          "--json",
        ]);

        // Attachments outside project-hub/ were NEVER swept or touched!
        expect(yield* fs.exists(macAttachmentSentinel)).toBe(true);
        expect(yield* fs.exists(devboxAttachmentSentinel)).toBe(true);
        // Unrelated server directories like logs/ or worktrees/ were NOT created on devboxHome!
        expect(yield* fs.exists(path.join(devboxHome, "userdata", "logs"))).toBe(false);
        expect(yield* fs.exists(path.join(devboxHome, "worktrees"))).toBe(false);

        // Verify imported disk-backed Devbox hub.
        yield* Effect.gen(function* () {
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const board = yield* ProjectBoardService.ProjectBoardService;

          const destCfg = yield* config.get(destProjectId);
          expect(destCfg?.goal).toBe("CLI migration round-trip");
          expect(destCfg?.coordinatorThreadId).toBeNull();
          expect((yield* memory.read(destProjectId, "MEMORY.md")).content).toContain(
            "Migrated cleanly over SSH.",
          );
          expect((yield* memory.search(destProjectId, "SSH")).length).toBe(1);
          expect((yield* artifacts.read(destProjectId, "cli-doc")).content).toBe("# Hello Devbox");
          const tasks = yield* board.listTasks(destProjectId);
          expect(tasks[0]?.status).toBe("ready");
          expect(tasks[0]?.claimedByThreadId).toBeNull();
        }).pipe(Effect.provide(buildDiskLayer(devboxHubRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Finding 7: accurately reports Coordinator launch success, launch failure, unavailable runtime, and config-persist failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-coord-src-" });
        const destSuccessRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-coord-ok-" });
        const destLaunchFailRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-coord-lfail-",
        });
        const destPersistFailRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-coord-pfail-",
        });
        const destUnavailRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-coord-unavail-",
        });
        const sourceProjectId = ProjectId.make("proj-coord-src");
        const destProjectId = ProjectId.make("proj-coord-dst");
        const freshThreadId = ThreadId.make("thread:devbox:coordinator-fresh");

        const bundle = yield* Effect.gen(function* () {
          yield* seedRichSourceHub(sourceProjectId);
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          return yield* transfer.exportProjectHubBundle(sourceProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // 1. Success path.
        const okLaunchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
          launch: () =>
            Effect.succeed({
              threadId: freshThreadId,
            } as unknown as Effect.Success<
              ReturnType<ThreadLaunchService.ThreadLaunchService["Service"]["launch"]>
            >),
        } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const summary = yield* hub.importBundle(destProjectId, bundle, {
            createCoordinatorThread: true,
          });
          expect(summary.coordinatorThreadId).toBe(freshThreadId);
          expect(summary.createdCoordinatorThreadId).toBe(freshThreadId);
          expect(summary.coordinatorLaunchStatus).toBe("created");
          expect(summary.coordinatorLaunchError).toBeNull();
          expect((yield* hub.getConfig(destProjectId))?.coordinatorThreadId).toBe(freshThreadId);
        }).pipe(
          Effect.provide(makeIsolatedEnv(destSuccessRoot, { threadLaunchLayer: okLaunchLayer })),
        );

        // 2. Launch failure path -> never reports success, sets launch_failed + error!
        const failingLaunchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
          launch: () =>
            Effect.fail(
              new ProjectHubStorageError({
                operation: "fake.launch",
                cause: new Error("provider unavailable"),
              }) as never,
            ),
        } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const summary = yield* hub.importBundle(destProjectId, bundle, {
            createCoordinatorThread: true,
          });
          expect(summary.coordinatorThreadId).toBeNull();
          expect(summary.createdCoordinatorThreadId).toBeNull();
          expect(summary.coordinatorLaunchStatus).toBe("launch_failed");
          expect(summary.coordinatorLaunchError).not.toBeNull();
          expect((yield* hub.getConfig(destProjectId))?.coordinatorThreadId).toBeNull();
        }).pipe(
          Effect.provide(
            makeIsolatedEnv(destLaunchFailRoot, { threadLaunchLayer: failingLaunchLayer }),
          ),
        );

        // 3. Unavailable ThreadLaunchService -> reports unavailable + error!
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const summary = yield* hub.importBundle(destProjectId, bundle, {
            createCoordinatorThread: true,
          });
          expect(summary.coordinatorThreadId).toBeNull();
          expect(summary.createdCoordinatorThreadId).toBeNull();
          expect(summary.coordinatorLaunchStatus).toBe("unavailable");
          expect(summary.coordinatorLaunchError).toContain("ThreadLaunchService is unavailable");
        }).pipe(Effect.provide(makeIsolatedEnv(destUnavailRoot)));

        // 4. Config persist failure after thread launch -> reports persist_failed, keeps both
        //    coordinatorThreadId and createdCoordinatorThreadId null, and records the unwired thread
        //    only in unpersistedCoordinatorThreadId + coordinatorLaunchError!
        const persistFailLayer = Layer.effect(
          ProjectHubConfigService.ProjectHubConfigService,
          Effect.gen(function* () {
            const realConfig = yield* ProjectHubConfigService.ProjectHubConfigService;
            return ProjectHubConfigService.ProjectHubConfigService.of({
              ...realConfig,
              updateExisting: () =>
                Effect.fail(
                  new ProjectHubStorageError({
                    operation: "config.updateExisting.injectedFail",
                    cause: new Error("sqlite busy"),
                  }),
                ),
            });
          }),
        );
        const persistFailEnv = ProjectHubTransferService.layer.pipe(
          Layer.provide(okLaunchLayer),
          Layer.provide(persistFailLayer),
          Layer.provideMerge(
            ProjectHubConfigService.layer.pipe(
              Layer.provideMerge(ProjectHubDb.layerMemory(destPersistFailRoot)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const summary = yield* transfer.importProjectHubBundle(destProjectId, bundle, {
            createCoordinatorThread: true,
          });
          expect(summary.coordinatorThreadId).toBeNull();
          expect(summary.createdCoordinatorThreadId).toBeNull();
          expect(summary.unpersistedCoordinatorThreadId).toBe(freshThreadId);
          expect(summary.coordinatorLaunchStatus).toBe("persist_failed");
          expect(summary.coordinatorLaunchError).toContain("persisting coordinatorThreadId");
          expect(summary.coordinatorLaunchError).toContain(freshThreadId);
          expect((yield* config.get(destProjectId))?.coordinatorThreadId).toBeNull();
        }).pipe(Effect.provide(persistFailEnv));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "T-206 export and import exclude internal worker-delivery markers while preserving genuine Coordinator board_mention and fallback board_comment rows",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-worker-marker-src-",
        });
        const destFreshRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-worker-marker-dst-fresh-",
        });
        const destLegacyRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-worker-marker-dst-legacy-",
        });
        const sourceProjectId = ProjectId.make("proj-worker-marker-src");
        const destProjectId = ProjectId.make("proj-worker-marker-dst");
        const workerThreadId = ThreadId.make("thread:mac:worker-comment-1");

        const {
          bundle,
          workerMarkerPostId,
          mentionEvent,
          fallbackCommentEvent,
          processingCommentEvent,
        } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({
            projectId: sourceProjectId,
            goal: "Verify worker marker transfer semantics",
            createCoordinatorThread: false,
          });
          const task = yield* board.createTask({
            projectId: sourceProjectId,
            title: "Claimed worker task with comment",
          });
          yield* board.claimTask({
            projectId: sourceProjectId,
            taskId: task.id,
            claimedByThreadId: workerThreadId,
          });
          const post = yield* board.post({
            projectId: sourceProjectId,
            taskId: task.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "note",
            body: "Check edge case before merging",
          });

          // 1. Internal in-flight worker delivery marker (status='processing', coalesced_into_batch_id='__worker_delivery_marker__').
          const claimedMarker = yield* inbox.tryClaimWorkerDelivery({
            projectId: sourceProjectId,
            workerThreadId,
            postId: post.id,
          });
          expect(claimedMarker).toBe(true);

          // 2. Genuine processing Coordinator fallback board_comment (claimed in a batch).
          const processingComment = yield* inbox.enqueue({
            projectId: sourceProjectId,
            kind: "board_comment",
            sourceType: "board",
            sourceId: "post-processing-fallback",
            dedupeKey: "board-post:post-processing-fallback",
            priority: 15,
            payload: {
              postId: "post-processing-fallback",
              taskId: task.id,
              workerDeliveryFallback: true,
              workerThreadId,
              body: "Coordinator fallback in-flight batch",
            },
          });
          yield* inbox.claimPendingBatch(sourceProjectId);

          // 3. Genuine pending Coordinator board_mention.
          const mention = yield* inbox.enqueue({
            projectId: sourceProjectId,
            kind: "board_mention",
            sourceType: "board",
            sourceId: "post-mention-1",
            dedupeKey: "mention:post-mention-1",
            priority: 10,
            payload: {
              postId: "post-mention-1",
              taskId: task.id,
              body: "@coordinator please prioritize",
            },
          });

          // 4. Genuine pending Coordinator fallback board_comment.
          const fallbackComment = yield* inbox.enqueue({
            projectId: sourceProjectId,
            kind: "board_comment",
            sourceType: "board",
            sourceId: "post-pending-fallback",
            dedupeKey: "board-post:post-pending-fallback",
            priority: 15,
            payload: {
              postId: "post-pending-fallback",
              taskId: task.id,
              workerDeliveryFallback: true,
              workerThreadId,
              body: "Worker settled; routed to Coordinator",
            },
          });

          const exportedBundle = yield* hub.exportBundle(sourceProjectId);
          return {
            bundle: exportedBundle,
            workerMarkerPostId: post.id,
            mentionEvent: mention,
            fallbackCommentEvent: fallbackComment,
            processingCommentEvent: processingComment,
          };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // Part A: Fresh export omits internal worker-delivery marker, keeps all 3 Coordinator rows.
        const exportedInbox = bundle.payload.inboxEvents ?? [];
        expect(exportedInbox.map((e) => e.id).sort()).toEqual(
          [mentionEvent.id, fallbackCommentEvent.id, processingCommentEvent.id].sort(),
        );
        expect(
          exportedInbox.some((e) => ProjectInboxService.isWorkerDeliveryMarkerInboxRow(e)),
        ).toBe(false);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          const summary = yield* hub.importBundle(destProjectId, bundle);
          expect(summary.inboxEventCount).toBe(3);
          expect(summary.resetProcessingInboxEvents).toBe(1);
          expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);

          const allRows = yield* db.sql<{
            readonly id: string;
            readonly kind: string;
            readonly status: string;
            readonly coalesced_into_batch_id: string | null;
          }>`
            SELECT id, kind, status, coalesced_into_batch_id
            FROM hub_inbox_events
            WHERE project_id = ${destProjectId}
            ORDER BY id ASC
          `;
          expect(allRows).toHaveLength(3);
          expect(allRows.every((r) => r.status === "pending")).toBe(true);
          expect(allRows.every((r) => r.coalesced_into_batch_id === null)).toBe(true);
          expect(allRows.map((r) => r.id).sort()).toEqual(
            [mentionEvent.id, fallbackCommentEvent.id, processingCommentEvent.id].sort(),
          );
        }).pipe(Effect.provide(makeIsolatedEnv(destFreshRoot)));

        // Part B: Legacy bundle containing internal worker-delivery markers drops them on import
        // instead of converting them into pending Coordinator inbox rows.
        const legacyPayload = {
          ...bundle.payload,
          inboxEvents: [
            ...(bundle.payload.inboxEvents ?? []),
            {
              id: `worker-delivery:${sourceProjectId}:${workerThreadId}:${workerMarkerPostId}`,
              kind: "board_comment" as const,
              sourceType: "board" as const,
              sourceId: workerMarkerPostId,
              dedupeKey: `worker-post:${workerThreadId}:${workerMarkerPostId}`,
              priority: 15,
              payload: { workerThreadId, postId: workerMarkerPostId },
              status: "processing" as const,
              coalescedIntoBatchId: ProjectInboxService.WORKER_DELIVERY_MARKER_BATCH_ID,
              coordinatorRunId: null,
              createdAt: bundle.exportedAt,
              processedAt: null,
            },
            {
              id: "legacy-prefixed-batch-worker-marker",
              kind: "board_comment" as const,
              sourceType: "board" as const,
              sourceId: workerMarkerPostId,
              dedupeKey: null,
              priority: 15,
              payload: { workerThreadId, postId: workerMarkerPostId },
              status: "processing" as const,
              coalescedIntoBatchId: `worker-delivery:${workerThreadId}:${workerMarkerPostId}`,
              coordinatorRunId: null,
              createdAt: bundle.exportedAt,
              processedAt: null,
            },
          ],
        };
        const legacyEnvelope = {
          formatVersion: bundle.formatVersion,
          exportedAt: bundle.exportedAt,
          sourceProjectId: bundle.sourceProjectId,
          payload: legacyPayload,
        };
        const legacyBundleSha256 = yield* computeCanonicalEnvelopeSha256(legacyEnvelope);
        const legacyBundle = {
          ...legacyEnvelope,
          bundleSha256: legacyBundleSha256,
        };

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          const summary = yield* hub.importBundle(destProjectId, legacyBundle);
          expect(summary.inboxEventCount).toBe(3);
          expect(summary.resetProcessingInboxEvents).toBe(1);
          expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);

          const importedRows = yield* db.sql<{
            readonly id: string;
            readonly kind: string;
            readonly status: string;
          }>`
            SELECT id, kind, status
            FROM hub_inbox_events
            WHERE project_id = ${destProjectId}
          `;
          expect(importedRows).toHaveLength(3);
          expect(importedRows.map((r) => r.id).sort()).toEqual(
            [mentionEvent.id, fallbackCommentEvent.id, processingCommentEvent.id].sort(),
          );
        }).pipe(Effect.provide(makeIsolatedEnv(destLegacyRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Round-11 Finding #1: normalizes legacy dreamRuns revisions on import for ProjectHubSnapshot encoding and rejects malformed or unresolvable dreamRuns at ingestion",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-r11-dream-src-" });
        const destOkRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-r11-dream-ok-" });
        const destBadRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-r11-dream-bad-" });
        const sourceProjectId = ProjectId.make("proj-r11-src");
        const destProjectId = ProjectId.make("proj-r11-dst");

        const { legacyBundle, rev1Id, rev2Id, createdNullRevId, createdZeroRevId } =
          yield* Effect.gen(function* () {
            yield* seedRichSourceHub(sourceProjectId);
            const db = yield* ProjectHubDb.ProjectHubDb;
            const memory = yield* ProjectMemoryService.ProjectMemoryService;
            const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;

            const historyBefore = yield* memory.history(sourceProjectId, "MEMORY.md");
            const rev1 = historyBefore.find((entry) => entry.revision === 1)!;
            const rev2 = yield* memory.append({
              projectId: sourceProjectId,
              relPath: "MEMORY.md",
              text: "- Dream distilled key pointer.",
              reason: "Dream consolidation",
              actorKind: "dream",
            });
            const createdNull = yield* memory.write({
              projectId: sourceProjectId,
              relPath: "topics/created-null.md",
              content: "# Created with legacy null fromRevision\n",
              reason: "Dream creation",
              actorKind: "dream",
            });
            const createdZero = yield* memory.write({
              projectId: sourceProjectId,
              relPath: "topics/created-zero.md",
              content: "# Created with legacy 0 fromRevision\n",
              reason: "Dream creation",
              actorKind: "dream",
            });

            yield* db.sql`
              INSERT INTO hub_dream_runs (
                id, project_id, trigger, status, model_selection_json, summary,
                changed_paths_json, revisions_json, error_message,
                started_at, completed_at, reverted_at
              ) VALUES (
                'dream-legacy-1', ${sourceProjectId}, 'idle', 'completed',
                ${encodeJson({ instanceId: "codex", model: "gpt-6.2-sol" })},
                'Legacy fixture dream run',
                ${encodeJson(["MEMORY.md", "topics/created-null.md", "topics/created-zero.md"])},
                ${encodeJson([
                  { relPath: "MEMORY.md", fromRevision: 1, toRevision: 2 },
                  { relPath: "topics/created-null.md", fromRevision: null, toRevision: 1 },
                  { relPath: "topics/created-zero.md", fromRevision: 0, toRevision: 1 },
                ])},
                NULL,
                '2026-11-27T01:00:00.000Z',
                '2026-11-27T01:02:00.000Z',
                NULL
              )
            `;

            return {
              legacyBundle: yield* transfer.exportProjectHubBundle(sourceProjectId),
              rev1Id: rev1.id,
              rev2Id: rev2.revisionId,
              createdNullRevId: createdNull.revisionId,
              createdZeroRevId: createdZero.revisionId,
            };
          }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // 1. Transfer-to-snapshot regression: legacy { relPath, fromRevision, toRevision }
        //    (including explicit null/0 creation sentinels) normalizes at ingestion and encodes
        //    cleanly via Schema.encodeSync(ProjectHubSnapshot).
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;

          const summary = yield* hub.importBundle(destProjectId, legacyBundle);
          expect(summary.dreamRunCount).toBe(1);

          const persistedRows = yield* db.sql<{ readonly revisions_json: string }>`
            SELECT revisions_json FROM hub_dream_runs
            WHERE project_id = ${destProjectId} AND id = 'dream-legacy-1'
          `;
          expect(persistedRows).toHaveLength(1);
          const persistedRevs = JSON.parse(persistedRows[0]!.revisions_json) as Array<
            Record<string, unknown>
          >;
          expect(persistedRevs).toEqual([
            expect.objectContaining({
              relPath: "MEMORY.md",
              revisionId: rev2Id,
              beforeRevision: 1,
              beforeRevisionId: rev1Id,
              afterRevision: 2,
            }),
            expect.objectContaining({
              relPath: "topics/created-null.md",
              revisionId: createdNullRevId,
              beforeRevision: null,
              afterRevision: 1,
            }),
            expect.objectContaining({
              relPath: "topics/created-zero.md",
              revisionId: createdZeroRevId,
              beforeRevision: null,
              afterRevision: 1,
            }),
          ]);

          const snapshot = yield* hub.getSnapshot(destProjectId);
          const encoded = encodeProjectHubSnapshot(snapshot);
          const encodedRuns = encoded.recentDreamRuns ?? [];
          expect(encodedRuns).toHaveLength(1);
          expect(encodedRuns[0]).toEqual(
            expect.objectContaining({
              id: "dream-legacy-1",
              revisionIds: [rev2Id, createdNullRevId, createdZeroRevId],
              revisions: [
                expect.objectContaining({
                  relPath: "MEMORY.md",
                  revisionId: rev2Id,
                  beforeRevision: 1,
                  beforeRevisionId: rev1Id,
                  afterRevision: 2,
                }),
                expect.objectContaining({
                  relPath: "topics/created-null.md",
                  revisionId: createdNullRevId,
                  beforeRevision: null,
                  afterRevision: 1,
                }),
                expect.objectContaining({
                  relPath: "topics/created-zero.md",
                  revisionId: createdZeroRevId,
                  beforeRevision: null,
                  afterRevision: 1,
                }),
              ],
            }),
          );
        }).pipe(Effect.provide(makeIsolatedEnv(destOkRoot)));

        // 2. Ingestion rejection cases: malformed, non-array, missing revisionId, omitted
        //    legacy fromRevision, or unresolvable legacy dream revisions MUST fail cleanly at
        //    importBundle with ProjectHubValidationError.
        const resignWithDreamRuns = (
          dreamRuns: NonNullable<typeof legacyBundle.payload.dreamRuns>,
        ) =>
          Effect.gen(function* () {
            const payload = { ...legacyBundle.payload, dreamRuns };
            return {
              ...legacyBundle,
              bundleSha256: yield* computeCanonicalEnvelopeSha256({
                formatVersion: legacyBundle.formatVersion,
                exportedAt: legacyBundle.exportedAt,
                sourceProjectId: legacyBundle.sourceProjectId,
                payload,
              }),
              payload,
            };
          });

        const baseDreamRun = legacyBundle.payload.dreamRuns![0]!;
        const invalidCases: ReadonlyArray<{
          readonly label: string;
          readonly run: typeof baseDreamRun;
          readonly expectedFieldSubstring: string;
        }> = [
          {
            label: "legacy revision omitting fromRevision",
            run: {
              ...baseDreamRun,
              revisions: [{ relPath: "MEMORY.md", toRevision: 2 }],
            },
            expectedFieldSubstring: "dreamRuns[dream-legacy-1].revisions[0]",
          },
          {
            label: "unresolvable legacy revision",
            run: {
              ...baseDreamRun,
              revisions: [{ relPath: "MEMORY.md", fromRevision: 1, toRevision: 99 }],
            },
            expectedFieldSubstring: "dreamRuns[dream-legacy-1].revisions[0]",
          },
          {
            label: "canonical-shaped entry missing revisionId",
            run: {
              ...baseDreamRun,
              revisions: [{ relPath: "MEMORY.md", beforeRevision: 1, afterRevision: 2 }],
            },
            expectedFieldSubstring: "dreamRuns[dream-legacy-1].revisions[0]",
          },
          {
            label: "garbage revision object",
            run: {
              ...baseDreamRun,
              revisions: [{ nonsense: true }],
            },
            expectedFieldSubstring: "dreamRuns[dream-legacy-1].revisions[0]",
          },
          {
            label: "non-array revisions",
            run: {
              ...baseDreamRun,
              revisions: { relPath: "MEMORY.md", fromRevision: 1, toRevision: 2 },
            },
            expectedFieldSubstring: "dreamRuns[dream-legacy-1].revisions",
          },
          {
            label: "invalid dream trigger",
            run: {
              ...baseDreamRun,
              trigger: "bogus_trigger",
            },
            expectedFieldSubstring: "dreamRuns[dream-legacy-1].trigger",
          },
        ];

        yield* Effect.gen(function* () {
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          for (const testCase of invalidCases) {
            const badBundle = yield* resignWithDreamRuns([testCase.run]);
            const exit = yield* Effect.exit(
              transfer.importProjectHubBundle(destProjectId, badBundle),
            );
            const err = expectFailureError(exit) as { _tag?: string; field?: string };
            expect(err._tag, testCase.label).toBe("ProjectHubValidationError");
            expect(err.field, testCase.label).toContain(testCase.expectedFieldSubstring);
            expect(yield* fs.exists(db.projectDir(destProjectId))).toBe(false);
          }
        }).pipe(Effect.provide(makeIsolatedEnv(destBadRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "T-301 R1 Finding #7: omits default reviewPolicy and reviewRound=0 so untouched exports remain v8-decoder checksum compatible",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-v8-compat-src-" });
        const sourceProjectId = ProjectId.make("project-v8-compat-src");

        // Simulated v8 transfer bundle schema predating T-301 (no config.reviewPolicy or tasks[].reviewRound).
        // Effect Schema strips unknown properties on decode, matching how a v8 server verifies bundleSha256.
        const V8BundleConfigSchema = Schema.Struct({
          enabled: Schema.Boolean,
          goal: Schema.String,
          sourceCoordinatorThreadId: Schema.NullOr(Schema.String),
          coordinatorModelSelection: Schema.NullOr(Schema.Json),
          workerModelPreferences: Schema.Json,
          attentionPolicy: Schema.Json,
          dreamConfig: Schema.Json,
          rotationConfig: Schema.optional(Schema.NullOr(Schema.Json)),
          allowCrossProjectMessages: Schema.optional(Schema.Boolean),
          inboxCoalesceMs: Schema.Number,
          createdAt: Schema.String,
          updatedAt: Schema.String,
        });
        const V8BundleTaskSchema = Schema.Struct({
          id: Schema.String,
          channelId: Schema.String,
          seq: Schema.Number,
          title: Schema.String,
          description: Schema.String,
          status: Schema.String,
          priority: Schema.Number,
          labels: Schema.Array(Schema.String),
          claimedByThreadId: Schema.NullOr(Schema.String),
          leaseExpiresAt: Schema.NullOr(Schema.String),
          resultSummary: Schema.NullOr(Schema.String),
          resultArtifactIds: Schema.Array(Schema.String),
          linkedPrUrl: Schema.NullOr(Schema.String),
          linkedBranch: Schema.NullOr(Schema.String),
          targetEnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
          createdByThreadId: Schema.NullOr(Schema.String),
          createdAt: Schema.String,
          updatedAt: Schema.String,
          completedAt: Schema.NullOr(Schema.String),
        });
        const V8BundleSchema = Schema.Struct({
          formatVersion: Schema.Literal(1),
          exportedAt: Schema.String,
          sourceProjectId: Schema.String,
          bundleSha256: Schema.String,
          payload: Schema.Struct({
            config: V8BundleConfigSchema,
            memoryFiles: Schema.Array(Schema.Json),
            memoryRevisions: Schema.Array(Schema.Json),
            artifacts: Schema.Array(Schema.Json),
            artifactVersions: Schema.Array(Schema.Json),
            channels: Schema.Array(Schema.Json),
            tasks: Schema.Array(V8BundleTaskSchema),
            taskDeps: Schema.Array(Schema.Json),
            posts: Schema.Array(Schema.Json),
            timers: Schema.Array(Schema.Json),
            outboxMessages: Schema.Array(Schema.Json),
            inboxEvents: Schema.optional(Schema.Array(Schema.Json)),
            dreamRuns: Schema.optional(Schema.Array(Schema.Json)),
          }),
        });
        const decodeV8Bundle = Schema.decodeUnknownEffect(V8BundleSchema);

        const assertV8Compatible = (exported: ProjectHubTransferService.ProjectHubTransferBundle) =>
          Effect.gen(function* () {
            const rawJson = JSON.parse(JSON.stringify(exported)) as unknown;
            const decodedV8 = yield* decodeV8Bundle(rawJson);
            const recomputedV8Sha = yield* computeCanonicalEnvelopeSha256({
              formatVersion: decodedV8.formatVersion,
              exportedAt: decodedV8.exportedAt,
              sourceProjectId: decodedV8.sourceProjectId,
              payload: decodedV8.payload,
            });
            expect(recomputedV8Sha).toBe(exported.bundleSha256);
          });

        const { customExport, v8DowngradeExport } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;

          yield* hub.enable({
            projectId: sourceProjectId,
            goal: "Default hub v8 compatibility check",
          });
          yield* board.createTask({
            projectId: sourceProjectId,
            title: "Task at default reviewRound 0",
          });

          // 1. Untouched hub (review_policy_json IS NULL, review_round = 0): fields omitted and v8 checksum matches.
          const untouchedExport = yield* transfer.exportProjectHubBundle(sourceProjectId);
          expect("reviewPolicy" in untouchedExport.payload.config).toBe(false);
          expect(untouchedExport.payload.tasks).toHaveLength(1);
          expect("reviewRound" in untouchedExport.payload.tasks[0]!).toBe(false);
          yield* assertV8Compatible(untouchedExport);

          // 2. Explicitly writing DEFAULT_PROJECT_HUB_REVIEW_POLICY still omits reviewPolicy and stays v8-compatible.
          yield* config.updateExisting({
            projectId: sourceProjectId,
            reviewPolicy: { ...DEFAULT_PROJECT_HUB_REVIEW_POLICY },
          });
          const explicitDefaultExport = yield* transfer.exportProjectHubBundle(sourceProjectId);
          expect("reviewPolicy" in explicitDefaultExport.payload.config).toBe(false);
          yield* assertV8Compatible(explicitDefaultExport);

          // 3. Non-default reviewPolicy and reviewRound > 0 ARE emitted when actually used.
          yield* config.updateExisting({
            projectId: sourceProjectId,
            reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: false },
          });
          const claim = yield* board.claimTask({
            projectId: sourceProjectId,
            taskId: untouchedExport.payload.tasks[0]!.id,
            claimedByThreadId: ThreadId.make("thread:worker-v8"),
            leaseMs: 60_000,
          });
          yield* board.updateTask({
            projectId: sourceProjectId,
            taskId: untouchedExport.payload.tasks[0]!.id,
            leaseToken: claim!.leaseToken,
            reviewRound: 2,
          });
          const customExport = yield* transfer.exportProjectHubBundle(sourceProjectId);
          expect(customExport.payload.config.reviewPolicy).toEqual({
            maxRounds: 2,
            escalateUnresolvedP1: false,
          });
          expect(customExport.payload.tasks[0]!.reviewRound).toBe(2);

          // 4. R2 Finding #6: explicit targetSchemaVersion: 8 omits v9+ fields so even
          //    hubs using review-convergence metadata export a v8-binary checksum-compatible bundle!
          const v8DowngradeExport = yield* transfer.exportProjectHubBundle(sourceProjectId, {
            targetSchemaVersion: 8,
          });
          expect("reviewPolicy" in v8DowngradeExport.payload.config).toBe(false);
          expect("reviewRound" in v8DowngradeExport.payload.tasks[0]!).toBe(false);
          yield* assertV8Compatible(v8DowngradeExport);

          // 5. Explicit targetSchemaVersion: 9 omits v10 review metadata while targetSchemaVersion: 10/11 retains it; unsupported values fail closed.
          const v9DowngradeExport = yield* transfer.exportProjectHubBundle(sourceProjectId, {
            targetSchemaVersion: 9,
          });
          expect("reviewPolicy" in v9DowngradeExport.payload.config).toBe(false);
          expect("reviewRound" in v9DowngradeExport.payload.tasks[0]!).toBe(false);

          const v10ExplicitExport = yield* transfer.exportProjectHubBundle(sourceProjectId, {
            targetSchemaVersion: 10,
          });
          expect(v10ExplicitExport.payload.config.reviewPolicy).toEqual({
            maxRounds: 2,
            escalateUnresolvedP1: false,
          });
          expect(v10ExplicitExport.payload.tasks[0]!.reviewRound).toBe(2);

          const v11ExplicitExport = yield* transfer.exportProjectHubBundle(sourceProjectId, {
            targetSchemaVersion: 11,
          });
          expect(v11ExplicitExport.payload.config.reviewPolicy).toEqual({
            maxRounds: 2,
            escalateUnresolvedP1: false,
          });
          expect(v11ExplicitExport.payload.tasks[0]!.reviewRound).toBe(2);

          const invalidTargetExit = yield* Effect.exit(
            transfer.exportProjectHubBundle(sourceProjectId, {
              targetSchemaVersion: 7 as 8,
            }),
          );
          const invalidTargetErr = expectFailureError(invalidTargetExit) as {
            _tag?: string;
            field?: string;
          };
          expect(invalidTargetErr._tag).toBe("ProjectHubValidationError");
          expect(invalidTargetErr.field).toBe("targetSchemaVersion");

          return { customExport, v8DowngradeExport };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // 6. Importing the v10 customExport into a v8 DB without allowLossyDowngrade clearly distinguishes
        //    local --allow-lossy-downgrade from older v8 server binaries needing --target-schema-version 8.
        const destV8Root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-v8-compat-dst-",
        });
        const destV8ProjectId = ProjectId.make("project-v8-compat-dst");
        yield* Effect.gen(function* () {
          const destDb = yield* ProjectHubDb.ProjectHubDb;
          const destTransfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          yield* destDb.sql`ALTER TABLE hub_projects DROP COLUMN review_policy_json`;
          yield* destDb.sql`ALTER TABLE hub_tasks DROP COLUMN review_round`;

          const missingExit = yield* Effect.exit(
            destTransfer.importProjectHubBundle(destV8ProjectId, customExport),
          );
          const missingErr = expectFailureError(missingExit) as {
            _tag?: string;
            field?: string;
            message?: string;
          };
          expect(missingErr._tag).toBe("ProjectHubValidationError");
          expect(missingErr.field).toBe("schema");
          expect(missingErr.message).toContain("--allow-lossy-downgrade");
          expect(missingErr.message).toContain("--target-schema-version 8");

          // Importing the explicit targetSchemaVersion: 8 export into the v8 DB succeeds WITHOUT lossy downgrade!
          const summary = yield* destTransfer.importProjectHubBundle(
            destV8ProjectId,
            v8DowngradeExport,
          );
          expect(summary.targetProjectId).toBe(destV8ProjectId);
          expect(summary.taskCount).toBe(1);
        }).pipe(Effect.provide(makeIsolatedEnv(destV8Root)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "v11 transfer round-trips last_user_visit_at and active_catch_up_brief_json while omitting unset or downgraded visit fields for v8/v9/v10 compatibility",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const untouchedSrcRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-v11-untouched-src-",
        });
        const visitedSrcRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-v11-visited-src-",
        });
        const destRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-transfer-v11-dst-",
        });

        const untouchedProjectId = ProjectId.make("proj-v11-untouched");
        const visitedProjectId = ProjectId.make("proj-v11-visited");
        const destProjectId = ProjectId.make("proj-v11-restored");

        // 1. Untouched hub omits lastUserVisitAt and activeCatchUpBrief from the exported bundle.
        const untouchedBundle = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({
            projectId: untouchedProjectId,
            goal: "Untouched v11 hub",
            createCoordinatorThread: false,
          });
          return yield* hub.exportBundle(untouchedProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(untouchedSrcRoot)));

        expect("lastUserVisitAt" in untouchedBundle.payload.config).toBe(false);
        expect("activeCatchUpBrief" in untouchedBundle.payload.config).toBe(false);

        // 2. Hub with visit cursor + active un-dismissed Catch-Up Brief round-trips both intact
        //    and omits them when targeting schema versions 8, 9, or 10.
        const { visitedBundle, v8Bundle, v9Bundle, v10Bundle, v11Bundle, originalVisit } =
          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
            yield* hub.enable({
              projectId: visitedProjectId,
              goal: "Visited v11 hub",
              createCoordinatorThread: false,
            });
            yield* hub.updateConfig({
              projectId: visitedProjectId,
              attentionPolicy: { dndEnabled: true },
            });
            const task = yield* hub.createTask({
              projectId: visitedProjectId,
              title: "Shipped before transfer",
            });
            yield* hub.completeTask({
              projectId: visitedProjectId,
              taskId: task.id,
              resultSummary: "Ready for review",
            });
            const visit = yield* hub.acknowledgeUserVisit({ projectId: visitedProjectId });
            expect(visit.wasSuppressed).toBe(true);
            expect(visit.brief).not.toBeNull();
            const bundle = yield* hub.exportBundle(visitedProjectId);
            const v8 = yield* transfer.exportProjectHubBundle(visitedProjectId, {
              targetSchemaVersion: 8,
            });
            const v9 = yield* transfer.exportProjectHubBundle(visitedProjectId, {
              targetSchemaVersion: 9,
            });
            const v10 = yield* transfer.exportProjectHubBundle(visitedProjectId, {
              targetSchemaVersion: 10,
            });
            const v11 = yield* transfer.exportProjectHubBundle(visitedProjectId, {
              targetSchemaVersion: 11,
            });
            return {
              visitedBundle: bundle,
              v8Bundle: v8,
              v9Bundle: v9,
              v10Bundle: v10,
              v11Bundle: v11,
              originalVisit: visit,
            };
          }).pipe(Effect.provide(makeIsolatedEnv(visitedSrcRoot)));

        expect(visitedBundle.payload.config.lastUserVisitAt).toBe(originalVisit.lastUserVisitAt);
        expect(visitedBundle.payload.config.activeCatchUpBrief?.brief).toEqual(originalVisit.brief);
        expect("lastUserVisitAt" in v8Bundle.payload.config).toBe(false);
        expect("activeCatchUpBrief" in v8Bundle.payload.config).toBe(false);
        expect("lastUserVisitAt" in v9Bundle.payload.config).toBe(false);
        expect("activeCatchUpBrief" in v9Bundle.payload.config).toBe(false);
        expect("lastUserVisitAt" in v10Bundle.payload.config).toBe(false);
        expect("activeCatchUpBrief" in v10Bundle.payload.config).toBe(false);
        expect(v11Bundle.payload.config.lastUserVisitAt).toBe(originalVisit.lastUserVisitAt);
        expect(v11Bundle.payload.config.activeCatchUpBrief?.brief).toEqual(originalVisit.brief);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          yield* hub.importBundle(destProjectId, visitedBundle);

          const rows = yield* db.sql<{
            readonly last_user_visit_at: string | null;
            readonly active_catch_up_brief_json: string | null;
          }>`
            SELECT last_user_visit_at, active_catch_up_brief_json
            FROM hub_projects
            WHERE project_id = ${destProjectId}
          `;
          expect(rows[0]?.last_user_visit_at).toBe(originalVisit.lastUserVisitAt);
          expect(rows[0]?.active_catch_up_brief_json).not.toBeNull();

          // Calling acknowledgeUserVisit on the restored hub replays the persisted brief without losing the cursor!
          const restoredVisit = yield* hub.acknowledgeUserVisit({ projectId: destProjectId });
          expect(restoredVisit.dndPaused).toBe(true);
          expect(restoredVisit.lastUserVisitAt).toBe(originalVisit.lastUserVisitAt);
          expect(restoredVisit.brief).toEqual(originalVisit.brief);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "bundle import with preserved Coordinator binding refreshes coordinatorProjectByThreadId immediately",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-preserve-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-preserve-dst-" });
        const sourceProjectId = ProjectId.make("proj-preserve-coord-src");
        const destProjectId = ProjectId.make("proj-preserve-coord-dst");
        const preservedThreadId = ThreadId.make("thread:preserved:coordinator");

        const bundle = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          yield* hub.enable({
            projectId: sourceProjectId,
            goal: "Preserve coordinator thread index on import",
            createCoordinatorThread: false,
          });
          yield* hub.updateConfig({
            projectId: sourceProjectId,
            coordinatorThreadId: preservedThreadId,
          });
          return yield* transfer.exportProjectHubBundle(sourceProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        yield* Effect.gen(function* () {
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          expect(config.findEnabledProjectByCoordinatorThreadSync(preservedThreadId)).toBeNull();

          const summary = yield* transfer.importProjectHubBundle(destProjectId, bundle, {
            preserveCoordinatorThreadId: true,
          });
          expect(summary.coordinatorThreadId).toBe(preservedThreadId);
          expect(summary.coordinatorLaunchStatus).toBe("skipped");
          expect(config.findEnabledProjectByCoordinatorThreadSync(preservedThreadId)).toBe(
            destProjectId,
          );
          expect(config.isEnabledSync(destProjectId)).toBe(true);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "preserves hub_dream_run_files pre-images for in-flight dreams across transfer so reverting a recreated deleted file removes it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const srcRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-dream-preimage-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-dream-preimage-dest-",
        });
        const srcProjectId = ProjectId.make("project-dream-preimage-src");
        const destProjectId = ProjectId.make("project-dream-preimage-dest");
        const dreamRunId = "run-inflight-recreated";
        const dreamThreadId = ThreadId.make(`thread:dream:${dreamRunId}`);

        const exported = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const db = yield* ProjectHubDb.ProjectHubDb;
          yield* hub.enable({
            projectId: srcProjectId,
            goal: "Preserve dream pre-image across transfer",
            createCoordinatorThread: false,
          });
          // Create rev 1, then delete it so historical rev 1 stays in hub_memory_revisions.
          yield* hub.memory.write({
            projectId: srcProjectId,
            relPath: "topics/ephemeral.md",
            content: "# Old deleted version\n",
            actorKind: "user",
          });
          yield* hub.memory.remove({
            projectId: srcProjectId,
            relPath: "topics/ephemeral.md",
          });

          // Start an in-flight dream run and recreate topics/ephemeral.md (rev 2) so
          // hub_dream_run_files captures explicit before_revision = NULL.
          yield* db.sql`
            INSERT INTO hub_dream_runs (id, project_id, trigger, status, started_at, thread_id)
            VALUES (${dreamRunId}, ${srcProjectId}, 'manual', 'running', '2026-11-30T03:00:00.000Z', ${dreamThreadId})
          `;
          yield* hub.memory.write({
            projectId: srcProjectId,
            relPath: "topics/ephemeral.md",
            content: "# Recreated by in-flight dream\n",
            actorThreadId: dreamThreadId,
            actorKind: "dream",
            dreamRunId,
          });

          return yield* hub.exportBundle(srcProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(srcRoot)));

        expect(exported.payload.dreamRunFiles).toEqual([
          {
            dreamRunId,
            relPath: "topics/ephemeral.md",
            beforeRevision: null,
            beforeSha256: null,
            beforeSummary: null,
            beforePinned: null,
          },
        ]);

        // Import into destination Hub, settle the imported in-flight dream to partial, and revert it!
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.importBundle(destProjectId, exported);
          const [settled] = yield* hub.dreams.settleDreamWorkers();
          expect(settled?.id).toBe(dreamRunId);
          expect(settled?.status).toBe("partial");
          expect(settled?.revisions).toEqual([
            expect.objectContaining({
              relPath: "topics/ephemeral.md",
              beforeRevision: null,
            }),
          ]);

          const reverted = yield* hub.dreams.revertDreamRun({
            projectId: destProjectId,
            dreamRunId,
          });
          expect(reverted.status).toBe("reverted");
          // Must REMOVE the recreated file instead of restoring old deleted rev 1!
          const after = yield* Effect.exit(hub.memory.read(destProjectId, "topics/ephemeral.md"));
          expect(Exit.isFailure(after)).toBe(true);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);

it.effect(
  "Task #96 R2 P2-7: bundle transfer preserves outbox answer actors and overwrite import clears stale destination actors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-outbox-actor-" });
        const srcRoot = path.join(sandbox, "src");
        const srcActorlessRoot = path.join(sandbox, "src-actorless");
        const destRoot = path.join(sandbox, "dest");
        const srcProjectId = ProjectId.make("proj-actor-src");
        const destProjectId = ProjectId.make("proj-actor-dest");

        const ownerActor = {
          sessionId: "sess-owner-transfer",
          subject: "desktop-bootstrap",
          method: "desktop-bootstrap",
          role: "owner" as const,
        };

        // 1. Export a hub with an answered maintainer-review Outbox card carrying an actor.
        const { bundleWithActor, messageId } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: srcProjectId, createCoordinatorThread: false });
          const card = yield* hub.outbox.publish({
            projectId: srcProjectId,
            level: "urgent",
            title: "Maintainer review card",
            body: "Approve release change?",
            dedupeKey: "devops-loop:transfer-loop:urgent:maintainer-review:verify",
            permanentDedupe: { producer: "devops-loops" },
            options: [
              { id: "approve_maintainer_review", label: "Approve sensitive fork change" },
              { id: "reject_maintainer_review", label: "Reject / keep blocked" },
            ],
          });
          yield* hub.outbox.answer({
            projectId: srcProjectId,
            messageId: card.id,
            optionId: "approve_maintainer_review",
            actor: ownerActor,
          });
          return {
            bundleWithActor: yield* hub.exportBundle(srcProjectId),
            messageId: card.id,
          };
        }).pipe(Effect.provide(makeIsolatedEnv(srcRoot)));

        expect(
          bundleWithActor.payload.outboxMessages?.find((m) => m.id === messageId)?.answeredBy,
        ).toEqual(ownerActor);

        // 2. Import into destination and verify the actor round-trips intact.
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.importBundle(destProjectId, bundleWithActor);
          const imported = yield* hub.outbox.list(destProjectId, 10);
          const msg = imported.find((m) => m.id === messageId);
          expect(msg?.answer?.optionId).toBe("approve_maintainer_review");
          expect(msg?.answer?.answeredBy).toEqual(ownerActor);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));

        // 3. Export a replacement bundle with the SAME (messageId, answerRevision=1) but NO actor row.
        const actorlessBundle = yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: srcProjectId, createCoordinatorThread: false });
          yield* hub.outbox.publish({
            projectId: srcProjectId,
            level: "urgent",
            title: "Maintainer review card",
            body: "Replacement actorless answer",
            dedupeKey: "devops-loop:transfer-loop:urgent:maintainer-review:verify",
            permanentDedupe: { producer: "devops-loops" },
            options: [
              { id: "approve_maintainer_review", label: "Approve sensitive fork change" },
              { id: "reject_maintainer_review", label: "Reject / keep blocked" },
            ],
          });
          yield* db.sql`
            UPDATE hub_outbox_messages
            SET
              answer_option_id = 'approve_maintainer_review',
              answered_at = '2026-12-01T12:00:00.000Z',
              answer_revision = 1,
              status = 'read',
              read_at = '2026-12-01T12:00:00.000Z'
            WHERE project_id = ${srcProjectId} AND id = ${messageId}
          `;
          return yield* hub.exportBundle(srcProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(srcActorlessRoot)));

        expect(
          actorlessBundle.payload.outboxMessages?.find((m) => m.id === messageId)?.answeredBy,
        ).toBeUndefined();

        // 4. Overwrite-import the actorless bundle onto destination; the previous ownerActor MUST be
        //    cleared and NEVER attach to the replacement answer!
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.importBundle(destProjectId, actorlessBundle, { overwrite: true });
          const afterOverwrite = yield* hub.outbox.list(destProjectId, 10);
          const msg = afterOverwrite.find((m) => m.id === messageId);
          expect(msg?.answer?.optionId).toBe("approve_maintainer_review");
          expect(msg?.answerRevision).toBe(1);
          expect(msg?.answer?.answeredBy).toBeUndefined();
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);
