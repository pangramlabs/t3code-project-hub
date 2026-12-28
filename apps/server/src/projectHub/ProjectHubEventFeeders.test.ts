// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestCheck, PullRequestComment } from "@t3tools/contracts/pullRequest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

const makeTestEnv = (
  suffix: string,
  dispatchedPrompts?: Array<{ projectId: string; prompt: string }>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(
        NodeOS.tmpdir(),
        `t3-project-hub-feeders-${suffix}-${NodeCrypto.randomUUID()}`,
      );
      const dispatcher =
        dispatchedPrompts === undefined
          ? undefined
          : Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
              wakeCoordinator: ({ projectId, prompt }) =>
                Effect.sync(() => {
                  dispatchedPrompts.push({ projectId, prompt });
                  return { runId: RunId.make(`run-${dispatchedPrompts.length}`) };
                }),
            });
      return ProjectHubLayer.layerTest(rootDir, dispatcher);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const makeScheduledTaskDeps = (
  launches: Queue.Queue<ThreadLaunchService.ThreadLaunchInput>,
  holdLaunch: Effect.Effect<void> = Effect.void,
) =>
  Layer.mergeAll(
    SqlitePersistence.layerMemory,
    NodePlatformCrypto.layer,
    NodePlatformCrypto.layerDigest,
    NodePlatformCrypto.layerMac,
    Scheduler.layer,
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Queue.offer(launches, input).pipe(
          Effect.andThen(holdLaunch),
          Effect.as({ threadId: ThreadId.make("thread-hook-1"), resumed: false } as never),
        ),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(null),
    }),
    Layer.mock(SecretRequests.SecretRequests)({
      consume: () => Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
    }),
    Layer.succeed(
      ScheduledTaskService.ScheduledTaskWebhookOrigin,
      Effect.succeed({ relayHookBaseUrl: null }),
    ),
    ManagedPolicy.layerTest(),
  );

const SAMPLE_LINK = {
  host: "github.com",
  repository: "acme/t3code",
  number: 42,
  url: "https://github.com/acme/t3code/pull/42",
} as const;

const SAMPLE_DETAIL = {
  title: "Add Project Hub feeders",
  state: "open" as const,
  baseBranch: "main",
  headBranch: "feat/feeders",
  headSha: "abc1234567890",
  isDraft: false,
  mergeability: "mergeable" as const,
  rebaseRequired: false,
};

const failedCheck = (name: string, url?: string): PullRequestCheck => ({
  name,
  status: "failure",
  description: "Test suite failed",
  url: url ?? `https://github.com/acme/t3code/actions/runs/100/job/${name}`,
  required: true,
});

const reviewComment = (input: {
  readonly id: string;
  readonly author: string;
  readonly reviewState: string | null;
  readonly body: string;
}): PullRequestComment => ({
  id: input.id,
  kind: "review",
  author: { login: input.author, name: null, avatarUrl: null },
  body: input.body,
  createdAt: "2026-11-27T12:00:00.000Z",
  url: `https://github.com/acme/t3code/pull/42#pullrequestreview-${input.id}`,
  path: "apps/server/src/projectHub/ProjectHubEventFeeders.ts",
  reviewState: input.reviewState,
});

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("PR watch transitions: enqueues checks/review/merge events and deduplicates polls", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;
    const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
    const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

    const projectId = ProjectId.make("proj-pr-feed");
    const threadId = ThreadId.make("thread-worker-1");
    const coordinatorThreadId = ThreadId.make("thread-coord-pr");
    yield* hub.enable({ projectId, goal: "Ship PR feeders", createCoordinatorThread: false });
    yield* config.updateExisting({ projectId, coordinatorThreadId });

    // 1. Failed checks transition enqueues one high-priority event.
    const firstFail = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: SAMPLE_DETAIL,
      changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
      nextWatch: {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(firstFail.enqueued).toBe(true);
    expect(firstFail.reason).toBe("enqueued");

    // Identical poll while still pending is deduplicated.
    const dupFailPending = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: SAMPLE_DETAIL,
      changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
      nextWatch: {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(dupFailPending.enqueued).toBe(false);
    expect(dupFailPending.reason).toBe("deduplicated");
    expect(yield* inbox.countPending(projectId)).toBe(1);

    // Drain batch -> status becomes 'completed'. Re-polling the SAME failure must NOT re-enqueue!
    expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
    expect(yield* inbox.countPending(projectId)).toBe(0);

    const dupFailAfterDrain = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: SAMPLE_DETAIL,
      changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
      nextWatch: {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(dupFailAfterDrain.enqueued).toBe(false);
    expect(dupFailAfterDrain.reason).toBe("deduplicated");
    expect(yield* inbox.countPending(projectId)).toBe(0);

    // 2. New commit pushes and checks pass + reviewer requests changes -> new dedupe keys enqueue.
    const checksPassed = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: { ...SAMPLE_DETAIL, headSha: "def9876543210" },
      changes: [{ kind: "checks-passed", count: 4, required: true }],
      nextWatch: {
        headSha: "def9876543210",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(checksPassed.enqueued).toBe(true);

    const reviewFeedback = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: { ...SAMPLE_DETAIL, headSha: "def9876543210" },
      changes: [
        {
          kind: "remarks",
          remarks: [
            reviewComment({
              id: "rev-1",
              author: "alice",
              reviewState: "CHANGES_REQUESTED",
              body: "Please strip Bearer ghp_123456789012345678901234567890123456 before enqueue.",
            }),
          ],
        },
      ],
      nextWatch: {
        headSha: "def9876543210",
        remarksThrough: "2026-11-27T12:05:00.000Z",
        remarkIds: ["rev-1"],
      },
    });
    expect(reviewFeedback.enqueued).toBe(true);

    // 3. Snapshot sync reports approved + merge-ready on watched PR.
    const syncedLink: ThreadPullRequestLink = {
      ...SAMPLE_LINK,
      source: "created",
      linkedAt: "2026-11-27T11:00:00.000Z",
      stack: null,
      watch: {
        startedAt: "2026-11-27T11:00:00.000Z",
        headSha: "def9876543210",
        failedChecks: [],
        passed: true,
        passedChecks: ["unit-tests"],
        remarksThrough: "2026-11-27T12:05:00.000Z",
        remarkIds: ["rev-1"],
        conflicting: false,
        wakes: 0,
      },
      snapshot: {
        state: "open",
        title: SAMPLE_DETAIL.title,
        headBranch: SAMPLE_DETAIL.headBranch,
        baseBranch: SAMPLE_DETAIL.baseBranch,
        isDraft: false,
        updatedAt: "2026-11-27T12:10:00.000Z",
        syncedAt: "2026-11-27T12:10:00.000Z",
        reviewDecision: "approved",
        checksState: "passing",
        mergeability: "mergeable",
        rebaseRequired: false,
      },
    };
    const syncedResults = yield* feeders.onThreadPullRequestsSynced({
      projectId,
      threadId,
      pullRequests: [syncedLink],
    });
    expect(syncedResults).toHaveLength(1);
    expect(syncedResults[0]?.enqueued).toBe(true);

    // Repeating identical sync produces deduplicated result.
    const syncedDup = yield* feeders.onThreadPullRequestsSynced({
      projectId,
      threadId,
      pullRequests: [syncedLink],
    });
    expect(syncedDup[0]?.enqueued).toBe(false);
    expect(syncedDup[0]?.reason).toBe("deduplicated");

    // 4. PR merged reported by PullRequestWatchReactor AND PullRequestSyncReactor deduplicates to ONE.
    const mergedFromWatch = yield* feeders.onPullRequestEnded({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: {
        state: "merged",
        baseBranch: "main",
        mergeCommitSha: "999aaa888bbb",
        mergedBy: { login: "alice", name: null, avatarUrl: null },
      },
    });
    expect(mergedFromWatch.enqueued).toBe(true);

    const mergedFromSync = yield* feeders.onThreadPullRequestsSynced({
      projectId,
      threadId,
      pullRequests: [
        {
          ...syncedLink,
          snapshot: { ...syncedLink.snapshot!, state: "merged" },
        },
      ],
    });
    expect(mergedFromSync[0]?.enqueued).toBe(false);
    expect(mergedFromSync[0]?.reason).toBe("deduplicated");

    const recent = yield* inbox.listRecent(projectId, 20);
    expect(recent.every((event) => event.kind === "pr_status_changed")).toBe(true);
    const reviewEvent = recent.find((event) =>
      JSON.stringify(event.payload).includes("changes_requested"),
    );
    expect(reviewEvent).toBeDefined();
    // Inline token in PR remark snippet was scrubbed.
    expect(JSON.stringify(reviewEvent!.payload)).not.toContain(
      "ghp_123456789012345678901234567890123456",
    );

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("pr-transitions"))),
);

it.effect(
  "PR recurring transitions: fail -> pass -> fail on same commit and close -> reopen -> close both enqueue while identical polls dedupe",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

      const projectId = ProjectId.make("proj-pr-recurring");
      const threadId = ThreadId.make("thread-recurring");
      yield* hub.enable({
        projectId,
        goal: "Track recurring PR transitions",
        createCoordinatorThread: false,
      });

      const sameShaWatch = {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [] as Array<string>,
      };

      // 1. Check fail -> duplicate poll -> pass -> fail AGAIN on the SAME commit SHA.
      const fail1 = yield* feeders.onPullRequestWatchTransition({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: SAMPLE_DETAIL,
        changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
        nextWatch: sameShaWatch,
      });
      expect(fail1.enqueued).toBe(true);

      const fail1Dup = yield* feeders.onPullRequestWatchTransition({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: SAMPLE_DETAIL,
        changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
        nextWatch: sameShaWatch,
      });
      expect(fail1Dup).toMatchObject({ enqueued: false, reason: "deduplicated" });

      const pass1 = yield* feeders.onPullRequestWatchTransition({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: SAMPLE_DETAIL,
        changes: [{ kind: "checks-passed", count: 3, required: true }],
        nextWatch: sameShaWatch,
      });
      expect(pass1.enqueued).toBe(true);

      const fail2 = yield* feeders.onPullRequestWatchTransition({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: SAMPLE_DETAIL,
        changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
        nextWatch: sameShaWatch,
      });
      expect(fail2.enqueued).toBe(true);
      expect(fail2.dedupeKey).not.toBe(fail1.dedupeKey);

      const fail2Dup = yield* feeders.onPullRequestWatchTransition({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: SAMPLE_DETAIL,
        changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
        nextWatch: sameShaWatch,
      });
      expect(fail2Dup).toMatchObject({ enqueued: false, reason: "deduplicated" });

      // 2. Close -> duplicate close -> reopen (non-actionable open snapshot) -> close AGAIN.
      const close1 = yield* feeders.onPullRequestEnded({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: { state: "closed", baseBranch: "main" },
      });
      expect(close1.enqueued).toBe(true);

      const close1Dup = yield* feeders.onPullRequestEnded({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: { state: "closed", baseBranch: "main" },
      });
      expect(close1Dup).toMatchObject({ enqueued: false, reason: "deduplicated" });

      const baseLink: ThreadPullRequestLink = {
        ...SAMPLE_LINK,
        source: "created",
        linkedAt: "2026-11-27T11:00:00.000Z",
        stack: null,
        snapshot: {
          state: "open",
          title: SAMPLE_DETAIL.title,
          headBranch: SAMPLE_DETAIL.headBranch,
          baseBranch: SAMPLE_DETAIL.baseBranch,
          isDraft: false,
          updatedAt: "2026-11-27T12:15:00.000Z",
          syncedAt: "2026-11-27T12:15:00.000Z",
          reviewDecision: null,
          checksState: "pending",
          mergeability: "unknown",
          rebaseRequired: false,
        },
      };
      // Reopen sync with pending/non-actionable checks does not emit spam, but resets lifecycle state.
      const reopenResults = yield* feeders.onThreadPullRequestsSynced({
        projectId,
        threadId,
        pullRequests: [baseLink],
      });
      expect(reopenResults).toHaveLength(0);

      const close2 = yield* feeders.onPullRequestEnded({
        projectId,
        threadId,
        link: SAMPLE_LINK,
        detail: { state: "closed", baseBranch: "main" },
      });
      expect(close2.enqueued).toBe(true);
      expect(close2.dedupeKey).not.toBe(close1.dedupeKey);

      const close2SyncDup = yield* feeders.onThreadPullRequestsSynced({
        projectId,
        threadId,
        pullRequests: [{ ...baseLink, snapshot: { ...baseLink.snapshot!, state: "closed" } }],
      });
      expect(close2SyncDup[0]).toMatchObject({ enqueued: false, reason: "deduplicated" });

      // 3. Unwatched PR snapshot: failing -> pending (non-actionable) -> failing again enqueues both failures.
      const unwatchedFail1 = yield* feeders.onThreadPullRequestsSynced({
        projectId,
        threadId,
        pullRequests: [
          { ...baseLink, snapshot: { ...baseLink.snapshot!, checksState: "failing" } },
        ],
      });
      expect(unwatchedFail1[0]?.enqueued).toBe(true);

      const unwatchedFail1Dup = yield* feeders.onThreadPullRequestsSynced({
        projectId,
        threadId,
        pullRequests: [
          { ...baseLink, snapshot: { ...baseLink.snapshot!, checksState: "failing" } },
        ],
      });
      expect(unwatchedFail1Dup[0]).toMatchObject({ enqueued: false, reason: "deduplicated" });

      // Transition through non-actionable pending state.
      const unwatchedPending = yield* feeders.onThreadPullRequestsSynced({
        projectId,
        threadId,
        pullRequests: [
          { ...baseLink, snapshot: { ...baseLink.snapshot!, checksState: "pending" } },
        ],
      });
      expect(unwatchedPending).toHaveLength(0);

      const unwatchedFail2 = yield* feeders.onThreadPullRequestsSynced({
        projectId,
        threadId,
        pullRequests: [
          { ...baseLink, snapshot: { ...baseLink.snapshot!, checksState: "failing" } },
        ],
      });
      expect(unwatchedFail2[0]?.enqueued).toBe(true);

      // Total enqueued: fail1 + pass1 + fail2 + close1 + close2 + unwatchedFail1 + unwatchedFail2 = 7.
      expect(yield* inbox.countPending(projectId)).toBe(7);

      // 4. Restart hydration: persist non-actionable `open` & `pending` cursors before restart
      //    so post-restart `closed` / `failing` transitions are never suppressed.
      expect(
        yield* feeders.onThreadPullRequestsSynced({
          projectId,
          threadId,
          pullRequests: [baseLink],
        }),
      ).toHaveLength(0);
      // Persisted state markers must NOT pollute listRecent or pending count.
      expect(yield* inbox.countPending(projectId)).toBe(7);
      const recentBeforeRestart = yield* inbox.listRecent(projectId, 20);
      expect(recentBeforeRestart).toHaveLength(7);

      const restartedLayer = Layer.fresh(ProjectHubEventFeeders.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodePlatformCrypto.layer,
            Layer.succeed(
              ProjectHubConfigService.ProjectHubConfigService,
              yield* ProjectHubConfigService.ProjectHubConfigService,
            ),
            Layer.succeed(ProjectInboxService.ProjectInboxService, inbox),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const restartedFeeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

        // First call after restart is `closed` (before any post-restart `open` call) so this
        // strictly proves the persisted `open` marker from BEFORE restart unlocks the close!
        const closeAfterRestart = yield* restartedFeeders.onPullRequestEnded({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: { state: "closed", baseBranch: "main" },
        });
        expect(closeAfterRestart.enqueued).toBe(true);
        expect(closeAfterRestart.dedupeKey).not.toBe(close2.dedupeKey);

        // Because the intermediate `pending` snapshot state was persisted before restart,
        // a subsequent `failing` snapshot MUST enqueue too!
        const unwatchedFailAfterRestart = yield* restartedFeeders.onThreadPullRequestsSynced({
          projectId,
          threadId,
          pullRequests: [
            { ...baseLink, snapshot: { ...baseLink.snapshot!, checksState: "failing" } },
          ],
        });
        expect(unwatchedFailAfterRestart[0]?.enqueued).toBe(true);

        const dupAfterRestart = yield* restartedFeeders.onPullRequestWatchTransition({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
          nextWatch: sameShaWatch,
        });
        expect(dupAfterRestart).toMatchObject({ enqueued: false, reason: "deduplicated" });

        const passAfterRestart = yield* restartedFeeders.onPullRequestWatchTransition({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-passed", count: 3, required: true }],
          nextWatch: sameShaWatch,
        });
        expect(passAfterRestart.enqueued).toBe(true);
      }).pipe(Effect.provide(restartedLayer));

      expect(yield* inbox.countPending(projectId)).toBe(10);
      expect(yield* inbox.listRecent(projectId, 20)).toHaveLength(10);

      // 5. Concurrent calls on the same (projectId, prKey) serialize atomically:
      //    identical concurrent calls dedupe to 1, and distinct concurrent transitions never reuse a generation.
      const concurrentLink = {
        ...SAMPLE_LINK,
        number: 99,
        url: "https://github.com/acme/t3code/pull/99",
      };
      const concurrentEnded = yield* Effect.all(
        Array.from({ length: 4 }, () =>
          feeders.onPullRequestEnded({
            projectId,
            threadId,
            link: concurrentLink,
            detail: { state: "closed", baseBranch: "main" },
          }),
        ),
        { concurrency: "unbounded" },
      );
      expect(concurrentEnded.filter((r) => r.enqueued)).toHaveLength(1);
      expect(concurrentEnded.filter((r) => r.reason === "deduplicated")).toHaveLength(3);

      const concurrentWatch = yield* Effect.all(
        [
          feeders.onPullRequestWatchTransition({
            projectId,
            threadId,
            link: concurrentLink,
            detail: SAMPLE_DETAIL,
            changes: [{ kind: "checks-failed", failed: [failedCheck("lint")] }],
            nextWatch: sameShaWatch,
          }),
          feeders.onPullRequestWatchTransition({
            projectId,
            threadId,
            link: concurrentLink,
            detail: SAMPLE_DETAIL,
            changes: [{ kind: "checks-failed", failed: [failedCheck("typecheck")] }],
            nextWatch: sameShaWatch,
          }),
          feeders.onPullRequestWatchTransition({
            projectId,
            threadId,
            link: concurrentLink,
            detail: SAMPLE_DETAIL,
            changes: [{ kind: "checks-passed", count: 2, required: true }],
            nextWatch: sameShaWatch,
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(concurrentWatch.every((r) => r.enqueued)).toBe(true);
      const generations = concurrentWatch.map((r) => {
        const match = /:watch:g(\d+):/.exec(r.dedupeKey ?? "");
        return match ? Number(match[1]) : -1;
      });
      expect(generations.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("pr-recurring"))),
);

it.effect(
  "webhook feeder: strict allowlist strips credentials & custom signature headers, hashes delivery IDs, and prefers provider headers over relay IDs",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

      const projectId = ProjectId.make("proj-webhook");
      const taskId = ScheduledTaskId.make("scheduled-task:gh-ci");
      yield* hub.enable({ projectId, goal: "React to webhooks", createCoordinatorThread: false });

      const secretToken = "ghp_SuperSecretTokenValue1234567890abcdef";
      const customSigValue = "opaque-custom-hmac-digest-value-999";
      const apiKey = "sk-ant-secret-key-9876543210abcdef";
      const rawDeliveryHeader = "gh-deliv-secret-999";

      const first = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: "delivery:relay:relay-attempt-1",
        source: "relay",
        relayDeliveryId: "relay-attempt-1",
        receivedAt: "2026-11-27T12:00:00.000Z",
        signatureVerified: true,
        signatureHeaderName: "X-Acme-Custom-Sig",
        request: {
          method: "post",
          path: `/api/hooks/${taskId}/url-secret-token-should-strip?raw_path_secret=123`,
          query:
            "env=prod&k=opaque-query-secret-987&api_key=query-secret-123&token=query-token-456",
          headers: {
            "content-type": "application/json",
            "x-github-event": "workflow_run",
            "x-github-delivery": rawDeliveryHeader,
            "x-acme-custom-sig": customSigValue,
            "x-custom-opaque": "non-allowlisted-header-value",
            "user-agent": `GitHub-Hookshot/${"x".repeat(200)}`,
            authorization: `Bearer ${secretToken}`,
            "x-t3-relay-signature": "relay-sig-secret",
            cookie: "session=super-secret-cookie",
          },
          bodyText: JSON.stringify({
            action: "completed",
            workflow_run: {
              id: 555,
              conclusion: "failure",
              head_branch: "feat/project-hub",
              html_url:
                "https://user:pass@github.com/acme/t3code/actions/runs/555?token=url-secret#frag",
            },
            env: { SECRET_ENV_VAR: "should-not-leak-object-env" },
            opaque_custom_field: "unknown-field-secret-xyz",
            api_key: apiKey,
            nested: {
              client_secret: "nested-secret-xyz",
              note: `Authorization Bearer ${secretToken} failed`,
            },
          }),
        },
      });
      expect(first.enqueued).toBe(true);
      // Provider delivery header is hashed (never stored raw) and preferred over relayDeliveryId.
      expect(first.dedupeKey).toMatch(new RegExp(`^webhook:${taskId}:event:[0-9a-f]{24}$`));
      expect(first.dedupeKey).not.toContain(rawDeliveryHeader);
      expect(first.dedupeKey).not.toContain("relay-attempt-1");

      // Sender retry through relay gets a NEW relayDeliveryId but keeps the SAME x-github-delivery -> deduplicated!
      const relaySenderRetry = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: "delivery:relay:relay-attempt-2",
        source: "relay",
        relayDeliveryId: "relay-attempt-2",
        receivedAt: "2026-11-27T12:00:05.000Z",
        signatureVerified: true,
        signatureHeaderName: "X-Acme-Custom-Sig",
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-github-event": "workflow_run",
            "x-github-delivery": rawDeliveryHeader,
          },
          bodyText: JSON.stringify({ action: "completed" }),
        },
      });
      expect(relaySenderRetry.enqueued).toBe(false);
      expect(relaySenderRetry.reason).toBe("deduplicated");
      expect(relaySenderRetry.dedupeKey).toBe(first.dedupeKey);

      // svix-id / webhook-id / x-request-id also take priority over relayDeliveryId and are hashed.
      const svixFirst = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: "delivery:relay:r-svix-1",
        source: "relay",
        relayDeliveryId: "r-svix-1",
        receivedAt: "2026-11-27T12:00:10.000Z",
        signatureVerified: true,
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: { "svix-id": "msg_secret_svix_123", "x-event-type": "invoice.paid" },
          bodyText: "raw unstructured secret text must never leak",
        },
      });
      expect(svixFirst.enqueued).toBe(true);
      expect(svixFirst.dedupeKey).not.toContain("msg_secret_svix_123");

      const svixRetry = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: "delivery:relay:r-svix-2",
        source: "relay",
        relayDeliveryId: "r-svix-2",
        receivedAt: "2026-11-27T12:00:12.000Z",
        signatureVerified: true,
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: { "svix-id": "msg_secret_svix_123", "x-event-type": "invoice.paid" },
          bodyText: "raw unstructured secret text must never leak",
        },
      });
      expect(svixRetry).toMatchObject({ enqueued: false, reason: "deduplicated" });

      // When no provider delivery header is present, relayDeliveryId is hashed for dedupe.
      const relayOnlyFirst = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: "delivery:relay:r-100",
        source: "relay",
        relayDeliveryId: "r-100",
        receivedAt: "2026-11-27T12:01:00.000Z",
        signatureVerified: true,
        signatureHeaderName: "x-event-type",
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-event-type": "should-be-excluded-because-it-is-signature-header",
            "x-github-event": "push",
          },
          bodyText: JSON.stringify({ ref: "refs/heads/main" }),
        },
      });
      expect(relayOnlyFirst.enqueued).toBe(true);
      expect(relayOnlyFirst.dedupeKey).toMatch(
        new RegExp(`^webhook:${taskId}:relay:[0-9a-f]{24}$`),
      );
      expect(relayOnlyFirst.dedupeKey).not.toContain("r-100");

      const relayOnlyDup = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: "delivery:relay:r-100",
        source: "relay",
        relayDeliveryId: "r-100",
        receivedAt: "2026-11-27T12:01:02.000Z",
        signatureVerified: true,
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: { "content-type": "application/json", "x-github-event": "push" },
          bodyText: JSON.stringify({ ref: "refs/heads/main" }),
        },
      });
      expect(relayOnlyDup).toMatchObject({ enqueued: false, reason: "deduplicated" });

      // Fallback direct deliveryId (no provider delivery header, no relayDeliveryId) is ALSO hashed in dedupeKey.
      const rawFallbackDeliveryId = "delivery:raw-opaque-direct-id-777";
      const directFallbackFirst = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: rawFallbackDeliveryId,
        source: "direct",
        receivedAt: "2026-11-27T12:02:00.000Z",
        signatureVerified: false,
        excludedHeaderNames: ["x-event-type", "x-github-event"],
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-event-type": "excluded-old-sig-value",
            "x-github-event": "excluded-new-sig-value",
          },
          bodyText: JSON.stringify({ action: "ping" }),
        },
      });
      expect(directFallbackFirst.enqueued).toBe(true);
      expect(directFallbackFirst.dedupeKey).toMatch(
        new RegExp(`^webhook:${taskId}:delivery:[0-9a-f]{24}$`),
      );
      expect(directFallbackFirst.dedupeKey).not.toContain(rawFallbackDeliveryId);

      const directFallbackDup = yield* feeders.onWebhookDelivery({
        projectId,
        taskId,
        taskTitle: "GitHub CI Hook",
        deliveryId: rawFallbackDeliveryId,
        source: "direct",
        receivedAt: "2026-11-27T12:02:01.000Z",
        signatureVerified: false,
        request: {
          method: "POST",
          path: `/api/hooks/${taskId}`,
          query: "",
          headers: { "content-type": "application/json" },
          bodyText: JSON.stringify({ action: "ping" }),
        },
      });
      expect(directFallbackDup).toMatchObject({
        enqueued: false,
        reason: "deduplicated",
        dedupeKey: directFallbackFirst.dedupeKey,
      });

      const recent = yield* inbox.listRecent(projectId, 10);
      expect(recent).toHaveLength(4);

      const firstEvent = recent.find((e) => e.sourceId === "delivery:relay:relay-attempt-1")!;
      const firstSerialized = JSON.stringify(firstEvent.payload);
      // Verify ZERO secrets, non-allowlisted headers, query tokens, or unknown fields leaked.
      expect(firstSerialized).not.toContain(secretToken);
      expect(firstSerialized).not.toContain(customSigValue);
      expect(firstSerialized).not.toContain("non-allowlisted-header-value");
      expect(firstSerialized).not.toContain(rawDeliveryHeader);
      expect(firstSerialized).not.toContain(apiKey);
      expect(firstSerialized).not.toContain("url-secret-token-should-strip");
      expect(firstSerialized).not.toContain("raw_path_secret");
      expect(firstSerialized).not.toContain("opaque-query-secret-987");
      expect(firstSerialized).not.toContain("query-secret-123");
      expect(firstSerialized).not.toContain("query-token-456");
      expect(firstSerialized).not.toContain("relay-sig-secret");
      expect(firstSerialized).not.toContain("super-secret-cookie");
      expect(firstSerialized).not.toContain("nested-secret-xyz");
      expect(firstSerialized).not.toContain("unknown-field-secret-xyz");
      expect(firstSerialized).not.toContain("should-not-leak-object-env");
      expect(firstSerialized).not.toContain("user:pass");
      expect(firstSerialized).not.toContain("url-secret");
      // Allowlisted safe metadata IS preserved (and user-agent truncated).
      expect(firstSerialized).toContain("workflow_run.completed");
      expect(firstSerialized).toContain("feat/project-hub");
      expect(firstSerialized).toContain("https://github.com/acme/t3code/actions/runs/555");
      const firstPayload = firstEvent.payload as {
        headers: Record<string, string>;
        method: string;
        path: string;
      };
      expect(firstPayload.method).toBe("POST");
      expect(firstPayload.path).toBe(`/api/hooks/${taskId}`);
      expect(firstPayload.headers["user-agent"]!.length).toBeLessThanOrEqual(96);

      // Unstructured raw body text is NOT forwarded verbatim.
      const svixEvent = recent.find((e) => e.sourceId === "delivery:relay:r-svix-1")!;
      expect(JSON.stringify(svixEvent.payload)).not.toContain(
        "raw unstructured secret text must never leak",
      );

      // Even an allowlisted header name is excluded when configured as signatureHeaderName or excludedHeaderNames.
      const relayOnlyEvent = recent.find((e) => e.sourceId === "delivery:relay:r-100")!;
      expect(JSON.stringify(relayOnlyEvent.payload)).not.toContain(
        "should-be-excluded-because-it-is-signature-header",
      );
      const directFallbackEvent = recent.find((e) => e.sourceId === rawFallbackDeliveryId)!;
      expect(JSON.stringify(directFallbackEvent.payload)).not.toContain("excluded-old-sig-value");
      expect(JSON.stringify(directFallbackEvent.payload)).not.toContain("excluded-new-sig-value");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("webhook-secrets"))),
);

it.effect(
  "non-Hub project isolation & synchronous O(1) enabled check: zero events enqueued for unconfigured or disabled projects",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

      const unconfiguredId = ProjectId.make("proj-no-hub");
      const disabledId = ProjectId.make("proj-disabled-hub");
      expect(feeders.isEnabledFast(unconfiguredId)).toBe(false);
      expect(feeders.isEnabledFast(disabledId)).toBe(false);

      yield* hub.enable({ projectId: disabledId, createCoordinatorThread: false });
      expect(feeders.isEnabledFast(disabledId)).toBe(true);
      yield* config.updateExisting({ projectId: disabledId, enabled: false });
      expect(feeders.isEnabledFast(disabledId)).toBe(false);

      for (const projectId of [unconfiguredId, disabledId]) {
        const prWatch = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("thread-1"),
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("lint")] }],
          nextWatch: {
            headSha: "abc1234",
            remarksThrough: "2026-11-27T12:00:00.000Z",
            remarkIds: [],
          },
        });
        expect(prWatch).toEqual({ enqueued: false, reason: "not_enabled" });

        const prEnded = yield* feeders.onPullRequestEnded({
          projectId,
          threadId: ThreadId.make("thread-1"),
          link: SAMPLE_LINK,
          detail: { state: "merged", baseBranch: "main" },
        });
        expect(prEnded).toEqual({ enqueued: false, reason: "not_enabled" });

        const webhook = yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:1"),
          taskTitle: "Hook",
          deliveryId: "delivery:1",
          receivedAt: "2026-11-27T12:00:00.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/scheduled-task:1",
            query: "",
            headers: {},
            bodyText: "{}",
          },
        });
        expect(webhook).toEqual({ enqueued: false, reason: "not_enabled" });

        const scheduled = yield* feeders.onScheduledTaskCompleted({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:2"),
          taskTitle: "Nightly check",
          trigger: "scheduled",
          startedAt: "2026-11-27T00:00:00.000Z",
          status: "succeeded",
          threadId: ThreadId.make("thread-2"),
        });
        expect(scheduled).toEqual({ enqueued: false, reason: "not_enabled" });

        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(yield* inbox.listRecent(projectId, 10)).toHaveLength(0);
      }

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("non-hub-isolation"))),
);

it.effect(
  "defect & stall isolation: Hub storage defects and hung feeders never block or fail primary webhook execution",
  () =>
    Effect.gen(function* () {
      // 1. ProjectHubEventFeeders catches defects (Effect.die) from ProjectInboxService cleanly.
      const defectiveInboxLayer = ProjectHubEventFeeders.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodePlatformCrypto.layer,
            Layer.mock(ProjectHubConfigService.ProjectHubConfigService)({
              isEnabledSync: () => true,
              getHubExposureStateSync: () => "enabled",
              findEnabledProjectByCoordinatorThreadSync: () => null,
              getMaxWakesPerHourSync: () => 50,
              getLifecycleVersionSync: () => 0,
            }),
            Layer.mock(ProjectInboxService.ProjectInboxService)({
              enqueueIfUnseen: () => Effect.die(new Error("sqlite exploded")),
              enqueueTrackTransitionIfChanged: () =>
                Effect.die(new Error("sqlite transition exploded")),
              recordTrackState: () => Effect.die(new Error("sqlite state cursor exploded")),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const projectId = ProjectId.make("proj-defect-inbox");
        const webhookResult = yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:defect"),
          taskTitle: "Defect hook",
          deliveryId: "delivery:defect-1",
          receivedAt: "2026-11-27T12:00:00.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/scheduled-task:defect",
            query: "",
            headers: {},
            bodyText: "{}",
          },
        });
        expect(webhookResult).toMatchObject({ enqueued: false, reason: "error" });

        const prResult = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("thread-defect"),
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("lint")] }],
          nextWatch: {
            headSha: "abc1234",
            remarksThrough: "2026-11-27T12:00:00.000Z",
            remarkIds: [],
          },
        });
        expect(prResult).toMatchObject({ enqueued: false, reason: "error" });
      }).pipe(Effect.provide(defectiveInboxLayer));

      // 2. ScheduledTaskService isolates both hanging (Effect.never) and defecting feeders without blocking triggerWebhook.
      const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
      let callCount = 0;
      const hostileFeedersLayer = Layer.succeed(ProjectHubEventFeeders.ProjectHubEventFeeders, {
        setDevOpsIntakeHandler: () => Effect.void,
        drainPendingDevOpsIntake: () => Effect.succeed(0),
        // No failure signal to persist: a failed intake write rejects the delivery by design.
        persistWebhookDevOpsIntake: () => Effect.succeed("none" as const),
        isEnabledFast: () => {
          callCount += 1;
          if (callCount === 3) throw new Error("sync defect in isEnabledFast");
          return true;
        },
        isDisabledHubCoordinator: () => Effect.succeed(false),
        getCoordinatorHubDisableState: () => Effect.succeed("enabled" as const),
        listPausedCoordinatorThreads: () => Effect.succeed([]),
        withCoordinatorLifecycleGuard: (_threadId, run) => run("enabled"),
        getCoordinatorLifecycleVersionSync: () => 0,
        coordinatorLifecycleChanges: Stream.empty,
        onPullRequestWatchTransition: () => Effect.die(new Error("pr watch defect")),
        onPullRequestEnded: () => Effect.die(new Error("pr end defect")),
        onThreadPullRequestsSynced: () => Effect.die(new Error("pr sync defect")),
        onWebhookDelivery: () =>
          callCount === 1 ? Effect.never : Effect.die(new Error("webhook feeder defect")),
        onScheduledTaskCompleted: () => Effect.die(new Error("task completed defect")),
      });
      const scheduledTaskLayer = Layer.fresh(
        ScheduledTaskService.layer.pipe(
          Layer.provide(makeScheduledTaskDeps(launches)),
          Layer.provide(hostileFeedersLayer),
        ),
      );

      yield* Effect.gen(function* () {
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:hostile-feeder",
            title: "Hostile feeder test",
            prompt: "Run {{body.action}}",
            enabled: true,
            schedule: { type: "webhook" },
            projectId: ProjectId.make("proj-hostile"),
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const token = task.webhook!.path.split("/").at(-1)!;
        const bodyText = JSON.stringify({ action: "opened" });
        const bodyBytes = new TextEncoder().encode(bodyText);

        // Call 1: feeder hangs forever (Effect.never); Call 2: feeder dies; Call 3: isEnabledFast throws sync error.
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const accepted = yield* scheduledTasks.triggerWebhook({
            hookId: task.id,
            token,
            method: "POST",
            path: `/api/hooks/${task.id}`,
            query: "",
            headers: { "content-type": "application/json" },
            body: bodyBytes,
            bodyText,
          });
          expect(accepted._tag).toBe("accepted");
          yield* Queue.take(launches);
        }
      }).pipe(Effect.provide(scheduledTaskLayer));
    }),
);

it.effect(
  "webhook ingress persists DevOps intake before acknowledging, refuses to acknowledge when that write fails, and a deduplicated redelivery resumes intake still pending",
  () =>
    Effect.gen(function* () {
      const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
      const calls: Array<string> = [];
      let persistResult: "pending" | "error" = "error";
      const drained = yield* Queue.unbounded<ProjectId | undefined>();
      const recordingFeedersLayer = Layer.succeed(ProjectHubEventFeeders.ProjectHubEventFeeders, {
        setDevOpsIntakeHandler: () => Effect.void,
        drainPendingDevOpsIntake: (projectId) => Queue.offer(drained, projectId).pipe(Effect.as(0)),
        persistWebhookDevOpsIntake: (input) =>
          Effect.sync(() => {
            calls.push(`persist:${input.deliveryId}`);
            return persistResult;
          }),
        isEnabledFast: () => true,
        isDisabledHubCoordinator: () => Effect.succeed(false),
        getCoordinatorHubDisableState: () => Effect.succeed("enabled" as const),
        listPausedCoordinatorThreads: () => Effect.succeed([]),
        withCoordinatorLifecycleGuard: (_threadId, run) => run("enabled"),
        getCoordinatorLifecycleVersionSync: () => 0,
        coordinatorLifecycleChanges: Stream.empty,
        onPullRequestWatchTransition: () => Effect.succeed({ enqueued: false, reason: "error" }),
        onPullRequestEnded: () => Effect.succeed({ enqueued: false, reason: "error" }),
        onThreadPullRequestsSynced: () => Effect.succeed([]),
        // Never completes: the acknowledgement must not depend on the forked feeder.
        onWebhookDelivery: () => Effect.never,
        onScheduledTaskCompleted: () => Effect.succeed({ enqueued: false, reason: "error" }),
      });
      const scheduledTaskLayer = Layer.fresh(
        ScheduledTaskService.layer.pipe(
          Layer.provide(makeScheduledTaskDeps(launches)),
          Layer.provide(recordingFeedersLayer),
        ),
      );

      yield* Effect.gen(function* () {
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
        const projectId = ProjectId.make("proj-intake-ingress");
        const { task } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:intake-ingress",
            title: "CI failure hook",
            prompt: "Run {{body.action}}",
            enabled: true,
            schedule: { type: "webhook", dedupe: { replayKey: "{{headers.delivery-id}}" } },
            projectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const token = task.webhook!.path.split("/").at(-1)!;
        const bodyText = JSON.stringify({ action: "completed" });
        const request = {
          hookId: task.id,
          token,
          method: "POST",
          path: `/api/hooks/${task.id}`,
          query: "",
          headers: { "content-type": "application/json", "delivery-id": "ci-1" },
          body: new TextEncoder().encode(bodyText),
          bodyText,
        };

        // R3: a failed intake write is not acknowledged, runs nothing, and keeps the replay key
        // free so the sender's retry is admitted.
        const refused = yield* Effect.exit(scheduledTasks.triggerWebhook(request));
        expect(refused._tag).toBe("Failure");
        expect(yield* Queue.size(launches)).toBe(0);

        persistResult = "pending";
        const first = yield* scheduledTasks.triggerWebhook(request);
        expect(first._tag === "accepted" && first.outcome).toBe("accepted");
        // Intake was durable by the time the delivery was acknowledged.
        expect(calls).toHaveLength(2);
        yield* Queue.take(launches);

        // A redelivery after a crash dedupes on its replay key and resumes the pending intake.
        const replay = yield* scheduledTasks.triggerWebhook(request);
        expect(replay._tag === "accepted" && replay.outcome).toBe("duplicate");
        expect(calls).toHaveLength(2);
        expect(yield* Queue.take(drained)).toBe(projectId);
      }).pipe(Effect.provide(scheduledTaskLayer));
    }),
);

it.effect(
  "R4 P2: a signed failure webhook rejected as queue_full never becomes a drainable Hub intake",
  () =>
    Effect.gen(function* () {
      const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
      const gate = yield* Deferred.make<void>();
      const fullLayer = Layer.fresh(
        ScheduledTaskService.layer.pipe(
          Layer.provide(makeScheduledTaskDeps(launches, Deferred.await(gate))),
          Layer.provideMerge(makeTestEnv("queue-full-intake")),
        ),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
        const handled: Array<ProjectHubEventFeeders.DevOpsFailureSignal> = [];
        yield* feeders.setDevOpsIntakeHandler((signal) =>
          Effect.sync(() => {
            handled.push(signal);
            return { handled: true };
          }),
        );

        const projectId = ProjectId.make("proj-queue-full-intake");
        yield* hub.enable({ projectId, goal: "Remediate CI", createCoordinatorThread: false });
        const secret = "queue-full-intake-signing-secret";
        const { task } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:queue-full-intake",
            title: "CI failure hook",
            prompt: "Handle {{body.action}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "sha256=",
                secret,
              },
            },
            projectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const token = task.webhook!.path.split("/").at(-1)!;
        const signed = (payload: unknown) => {
          const bodyText = JSON.stringify(payload);
          const body = new TextEncoder().encode(bodyText);
          return scheduledTasks.triggerWebhook({
            hookId: task.id,
            token,
            method: "POST",
            path: `/api/hooks/${task.id}`,
            query: "",
            headers: {
              "content-type": "application/json",
              "x-github-event": "check_run",
              "x-hub-signature-256": `sha256=${NodeCrypto.createHmac("sha256", secret).update(body).digest("hex")}`,
            },
            body,
            bodyText,
          });
        };

        // Twenty runs held open fill the task's queue; none of them is a failure signal.
        for (let i = 0; i < 20; i += 1) {
          const held = yield* signed({ action: "created", check_run: { name: `ci-${i}` } });
          expect(held._tag === "accepted" && held.outcome).toBe("accepted");
        }
        yield* Queue.take(launches);

        const rejected = yield* signed({
          action: "completed",
          check_run: { name: "unit-tests", conclusion: "failure", head_sha: "a".repeat(40) },
        });
        expect(rejected).toEqual({ _tag: "rate_limited", outcome: "queue_full" });
        expect(yield* feeders.drainPendingDevOpsIntake(projectId)).toBe(0);
        expect(handled).toHaveLength(0);

        yield* Deferred.succeed(gate, undefined);
        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(fullLayer));
    }),
);

it.effect(
  "bounded payload & batch size: every feeder event stays <= 1,500 chars and Coordinator batch prompt stays <= 24,000 chars",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const env = makeTestEnv("bounded-batch", dispatched);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-bounded");
        yield* hub.enable({
          projectId,
          goal: "Keep event and batch sizes bounded",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-bounded"),
        });

        // 1. Oversized PR watch transition gets strictly bounded to <= 1,500 chars.
        const hugeChecks = Array.from({ length: 20 }, (_, i) =>
          failedCheck(
            `check-${i}-${"a".repeat(250)}`,
            `https://github.com/acme/t3code/actions/runs/${i}/${"b".repeat(300)}`,
          ),
        );
        const hugeRemarks = Array.from({ length: 12 }, (_, i) =>
          reviewComment({
            id: `rev-${i}-${"c".repeat(120)}`,
            author: `reviewer-${"d".repeat(120)}`,
            reviewState: "CHANGES_REQUESTED",
            body: `Please fix ${"e".repeat(600)}`,
          }),
        );
        const prRes = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("worker-huge"),
          link: SAMPLE_LINK,
          detail: {
            ...SAMPLE_DETAIL,
            title: `Huge PR ${"t".repeat(400)}`,
            headBranch: `feat/${"h".repeat(200)}`,
          },
          changes: [
            { kind: "checks-failed", failed: hugeChecks },
            { kind: "remarks", remarks: hugeRemarks },
          ],
          nextWatch: {
            headSha: "abcdef1234567890",
            remarksThrough: "2026-11-27T12:00:00.000Z",
            remarkIds: [],
          },
        });
        expect(prRes.enqueued).toBe(true);

        // 2. Oversized webhook payload gets strictly bounded to <= 1,500 chars.
        const webhookRes = yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:huge-hook"),
          taskTitle: `Huge Hook ${"w".repeat(400)}`,
          deliveryId: "delivery:huge-1",
          receivedAt: "2026-11-27T12:00:00.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: `/api/hooks/scheduled-task:huge-hook`,
            query: "",
            headers: {
              "content-type": "application/json",
              "x-github-event": "workflow_run",
              "user-agent": "u".repeat(500),
            },
            bodyText: JSON.stringify({
              action: "completed",
              title: "x".repeat(500),
              name: "y".repeat(500),
              reason: "z".repeat(500),
              workflow_run: {
                name: "w".repeat(500),
                title: "q".repeat(500),
                head_branch: "b".repeat(500),
                base_branch: "m".repeat(500),
                conclusion: "failure",
                html_url: `https://github.com/acme/t3code/${"p".repeat(500)}`,
              },
              pull_request: {
                title: "r".repeat(500),
                head_branch: "h".repeat(500),
                base_branch: "b".repeat(500),
                html_url: `https://github.com/acme/t3code/pull/${"9".repeat(500)}`,
              },
            }),
          },
        });
        expect(webhookRes.enqueued).toBe(true);

        const feederEvents = yield* inbox.listRecent(projectId, 10);
        expect(feederEvents).toHaveLength(2);
        for (const event of feederEvents) {
          expect(JSON.stringify(event.payload).length).toBeLessThanOrEqual(1_500);
        }

        // 3. Flood inbox with 30 events + one gigantic 40KB foreign event -> Coordinator prompt stays <= 24,000 chars.
        yield* inbox.enqueue({
          projectId,
          kind: "board_mention",
          sourceType: "board",
          sourceId: "post-urgent-top",
          priority: 5,
          payload: { marker: "TOP_PRIORITY_EVENT", blob: "X".repeat(40_000) },
        });
        for (let i = 0; i < 30; i += 1) {
          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: `timer-${i}`,
            priority: 40 + (i % 5),
            payload: { idx: i, note: "N".repeat(1_200) },
          });
        }

        expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
        expect(dispatched).toHaveLength(1);
        const prompt = dispatched[0]!.prompt;
        expect(prompt.length).toBeLessThanOrEqual(24_000);
        expect(prompt).toContain("TOP_PRIORITY_EVENT");
        expect(prompt).toContain("...[truncated]");
        expect(prompt).toContain("omitted to stay within batch prompt budget");

        // Omitted events stay `pending` (NOT marked `completed`) and are delivered on subsequent drains!
        const remainingAfterFirstDrain = yield* inbox.countPending(projectId);
        expect(remainingAfterFirstDrain).toBeGreaterThan(0);

        let extraDrains = 0;
        while ((yield* inbox.countPending(projectId)) > 0 && extraDrains < 10) {
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          extraDrains += 1;
        }
        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(dispatched.length).toBeGreaterThanOrEqual(2);
        for (const dispatch of dispatched) {
          expect(dispatch.prompt.length).toBeLessThanOrEqual(24_000);
        }
        const allPrompts = dispatched.map((d) => d.prompt).join("\n");
        expect(allPrompts).toContain("TOP_PRIORITY_EVENT");
        for (let i = 0; i < 30; i += 1) {
          expect(allPrompts).toContain(`source=timer:timer-${i},`);
        }

        // 4. With ProjectHubRuntime.start() active, an oversized batch automatically schedules
        //    a follow-up drain so omitted events are delivered without manual intervention.
        yield* config.updateExisting({ projectId, inboxCoalesceMs: 1_000 });
        dispatched.length = 0;
        yield* runtime.start();
        for (let i = 0; i < 25; i += 1) {
          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: `auto-timer-${i}`,
            priority: 40,
            payload: { idx: i, note: "M".repeat(1_200) },
          });
        }
        // Advance TestClock across coalesce windows so initial + follow-up drains complete.
        yield* TestClock.adjust("1 seconds");
        yield* TestClock.adjust("1 seconds");
        yield* TestClock.adjust("1 seconds");
        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(dispatched.length).toBeGreaterThanOrEqual(2);
        const autoPrompts = dispatched.map((d) => d.prompt).join("\n");
        for (let i = 0; i < 25; i += 1) {
          expect(autoPrompts).toContain(`source=timer:auto-timer-${i},`);
        }

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "end-to-end coalesced Coordinator wakeup across PR, webhook, and scheduled task feeders",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const env = makeTestEnv("coalesced-wakeup", dispatched);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-e2e");
        const coordinatorThreadId = ThreadId.make("thread-coord-e2e");
        yield* hub.enable({
          projectId,
          goal: "Ship cleanly with automated feeders",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({ projectId, coordinatorThreadId });

        // Enqueue PR failure, verified webhook, and scheduled task completion.
        yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("worker-pr"),
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("typecheck")] }],
          nextWatch: {
            headSha: "111222333",
            remarksThrough: "2026-11-27T12:00:00.000Z",
            remarkIds: [],
          },
        });
        yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:deploy"),
          taskTitle: "Deploy notifier",
          deliveryId: "delivery:deploy-1",
          receivedAt: "2026-11-27T12:00:01.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/scheduled-task:deploy",
            query: "",
            headers: { "content-type": "application/json", "x-event-type": "deployment" },
            bodyText: JSON.stringify({ status: "failed", release: "v1.2.3" }),
          },
        });
        yield* feeders.onScheduledTaskCompleted({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:nightly"),
          taskTitle: "Nightly audit",
          trigger: "scheduled",
          startedAt: "2026-11-27T12:00:02.000Z",
          status: "succeeded",
          threadId: ThreadId.make("worker-nightly"),
        });

        expect(yield* inbox.countPending(projectId)).toBe(3);

        // Single-writer drain coalesces all 3 events into ONE Coordinator wakeup.
        const drained = yield* runtime.drainProjectNow(projectId);
        expect(drained).toBe(true);
        expect(dispatched).toHaveLength(1);
        const prompt = dispatched[0]!.prompt;
        expect(prompt).toContain("3 coalesced project events");
        expect(prompt).toContain("[pr_status_changed]");
        expect(prompt).toContain("typecheck");
        expect(prompt).toContain("[webhook_received]");
        expect(prompt).toContain("v1.2.3");
        expect(prompt).toContain("[timer_fired]");
        expect(prompt).toContain("Nightly audit");
        expect(yield* inbox.countPending(projectId)).toBe(0);

        // Re-draining with nothing pending does not wake Coordinator again.
        expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
        expect(dispatched).toHaveLength(1);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "ScheduledTaskService bridge: feeds verified HMAC relay webhooks to Hub inbox, preserves coalesced source & receivedAt, and skips invalid/non-Hub",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
      const hubLayer = makeTestEnv("scheduled-task-bridge", dispatched);
      const fullLayer = Layer.fresh(
        ScheduledTaskService.layer.pipe(
          Layer.provide(makeScheduledTaskDeps(launches)),
          Layer.provideMerge(hubLayer),
        ),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

        // Subscribe to inbox.enqueued so waiting for non-blocking feeder writes needs zero sleeps/polling.
        const enqueuedSignals = yield* Queue.unbounded<ProjectInboxService.InboxEnqueuedSignal>();
        yield* Stream.runForEach(inbox.enqueued, (signal) =>
          Queue.offer(enqueuedSignals, signal).pipe(Effect.asVoid),
        ).pipe(Effect.forkScoped({ startImmediately: true }));

        const hubProjectId = ProjectId.make("proj-hub-hmac");
        const nonHubProjectId = ProjectId.make("proj-non-hub-hmac");
        yield* hub.enable({
          projectId: hubProjectId,
          goal: "Process signed webhooks",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId: hubProjectId,
          coordinatorThreadId: ThreadId.make("thread-coord-hmac"),
        });

        const hmacSecret = "super-secret-signing-key-for-hmac-test";
        const { task: hubTask } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:hub-hmac-hook",
            title: "Hub Signed Webhook",
            prompt: "Handle {{body.action}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-acme-custom-hmac",
                encoding: "hex",
                prefix: "sha256=",
                secret: hmacSecret,
              },
            },
            projectId: hubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const { task: coalescedTask } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:hub-coalesced-hook",
            title: "Hub Coalesced Webhook",
            prompt: "Handle {{body.status}}",
            enabled: true,
            schedule: {
              type: "webhook",
              dedupe: {
                coalesceKey: "{{body.group}}",
                coalesceWindowSeconds: 10,
              },
            },
            projectId: hubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const { task: nonHubTask } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:non-hub-hook",
            title: "Non-Hub Webhook",
            prompt: "Handle {{body.action}}",
            enabled: true,
            schedule: { type: "webhook" },
            projectId: nonHubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        const bodyText = JSON.stringify({
          action: "opened",
          api_key: "sk-live-secret-should-not-leak-1234567890",
        });
        const bodyBytes = new TextEncoder().encode(bodyText);
        const token = hubTask.webhook!.path.split("/").at(-1)!;
        const validSig = `sha256=${NodeCrypto.createHmac("sha256", hmacSecret).update(bodyBytes).digest("hex")}`;

        // 1. Invalid HMAC signature -> rejected, zero inbox events.
        const rejected = yield* scheduledTasks.triggerWebhook({
          hookId: hubTask.id,
          token,
          method: "POST",
          path: `/api/hooks/${hubTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-acme-custom-hmac": "sha256=0000",
          },
          body: bodyBytes,
          bodyText,
          relayDeliveryId: "relay-invalid-1",
        });
        expect(rejected._tag).toBe("rejected_signature");
        expect(yield* inbox.countPending(hubProjectId)).toBe(0);

        // 2. Valid HMAC signature via T3 Connect relay -> accepted, enqueued once with custom signature header stripped.
        const accepted = yield* scheduledTasks.triggerWebhook({
          hookId: hubTask.id,
          token,
          method: "POST",
          path: `/api/hooks/${hubTask.id}`,
          query: "token=query-secret-val",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-acme-custom-hmac": validSig,
            authorization: "Bearer secret-header-bearer-value",
          },
          body: bodyBytes,
          bodyText,
          relayDeliveryId: "relay-valid-1",
        });
        expect(accepted._tag).toBe("accepted");
        yield* Queue.take(launches);
        yield* Queue.take(enqueuedSignals);
        expect(yield* inbox.countPending(hubProjectId)).toBe(1);

        // 3. Duplicate relay delivery -> deduplicated by ScheduledTaskService + ProjectInboxService.
        const duplicate = yield* scheduledTasks.triggerWebhook({
          hookId: hubTask.id,
          token,
          method: "POST",
          path: `/api/hooks/${hubTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-acme-custom-hmac": validSig,
          },
          body: bodyBytes,
          bodyText,
          relayDeliveryId: "relay-valid-1",
        });
        expect(duplicate._tag === "accepted" && duplicate.outcome).toBe("duplicate");
        expect(yield* inbox.countPending(hubProjectId)).toBe(1);

        // 4. Coalesced webhook: Delivery 1 (direct @ T1) replaced by Delivery 2 (relay @ T2), dispatched @ T3.
        //    Feeder MUST receive Delivery 2's true source ("relay"), deliveryId, and original receivedAt (T2)!
        const coalescedToken = coalescedTask.webhook!.path.split("/").at(-1)!;
        const firstBody = JSON.stringify({ group: "ci", status: "queued" });
        const secondBody = JSON.stringify({ group: "ci", status: "failed" });
        const t1 = DateTime.formatIso(yield* DateTime.now);
        const firstCoalesced = yield* scheduledTasks.triggerWebhook({
          hookId: coalescedTask.id,
          token: coalescedToken,
          method: "POST",
          path: `/api/hooks/${coalescedTask.id}`,
          query: "",
          headers: { "content-type": "application/json", "x-event-type": "ci" },
          body: new TextEncoder().encode(firstBody),
          bodyText: firstBody,
        });
        expect(firstCoalesced._tag === "accepted" && firstCoalesced.outcome).toBe("accepted");

        yield* TestClock.adjust("3 seconds");
        const t2 = DateTime.formatIso(yield* DateTime.now);
        const secondCoalesced = yield* scheduledTasks.triggerWebhook({
          hookId: coalescedTask.id,
          token: coalescedToken,
          method: "POST",
          path: `/api/hooks/${coalescedTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-event-type": "ci",
            "x-github-delivery": "gh-coalesced-winner-2",
          },
          body: new TextEncoder().encode(secondBody),
          bodyText: secondBody,
          relayDeliveryId: "relay-winner-2",
          receivedAt: t2,
        });
        expect(secondCoalesced._tag === "accepted" && secondCoalesced.outcome).toBe("coalesced");

        // Advance past the 10-second coalesce window so dispatchPending runs at T3 != T2 != T1.
        yield* TestClock.adjust("15 seconds");
        const t3 = DateTime.formatIso(yield* DateTime.now);
        expect(t2).not.toBe(t1);
        expect(t3).not.toBe(t2);
        yield* Queue.take(launches);
        yield* Queue.take(enqueuedSignals);

        const recentHubEvents = yield* inbox.listRecent(hubProjectId, 10);
        const coalescedEvent = recentHubEvents.find(
          (e) => (e.payload as { taskId?: string }).taskId === coalescedTask.id,
        )!;
        expect(coalescedEvent).toBeDefined();
        const coalescedPayload = coalescedEvent.payload as {
          source: string;
          deliveryId: string;
          receivedAt: string;
          body?: { status?: string };
        };
        expect(coalescedPayload.source).toBe("relay");
        expect(coalescedPayload.deliveryId).toBe("delivery:relay:relay-winner-2");
        expect(coalescedPayload.receivedAt).toBe(t2);
        expect(coalescedPayload.body?.status).toBe("failed");

        // 5. Reverse coalesce: Delivery 1 (relay @ T3) replaced by Delivery 2 (direct @ T4) reports source === "direct"!
        const thirdBody = JSON.stringify({ group: "deploy", status: "started" });
        const fourthBody = JSON.stringify({ group: "deploy", status: "succeeded" });
        const revFirst = yield* scheduledTasks.triggerWebhook({
          hookId: coalescedTask.id,
          token: coalescedToken,
          method: "POST",
          path: `/api/hooks/${coalescedTask.id}`,
          query: "",
          headers: { "content-type": "application/json", "x-event-type": "deploy" },
          body: new TextEncoder().encode(thirdBody),
          bodyText: thirdBody,
          relayDeliveryId: "relay-first-3",
        });
        expect(revFirst._tag === "accepted" && revFirst.outcome).toBe("accepted");

        yield* TestClock.adjust("2 seconds");
        const t4 = DateTime.formatIso(yield* DateTime.now);
        const revSecond = yield* scheduledTasks.triggerWebhook({
          hookId: coalescedTask.id,
          token: coalescedToken,
          method: "POST",
          path: `/api/hooks/${coalescedTask.id}`,
          query: "",
          headers: { "content-type": "application/json", "x-event-type": "deploy" },
          body: new TextEncoder().encode(fourthBody),
          bodyText: fourthBody,
        });
        expect(revSecond._tag === "accepted" && revSecond.outcome).toBe("coalesced");

        yield* TestClock.adjust("15 seconds");
        yield* Queue.take(launches);
        yield* Queue.take(enqueuedSignals);

        const afterReverseEvents = yield* inbox.listRecent(hubProjectId, 10);
        const reverseEvent = afterReverseEvents.find(
          (e) =>
            (e.payload as { body?: { status?: string } }).body?.status === "succeeded" &&
            (e.payload as { taskId?: string }).taskId === coalescedTask.id,
        )!;
        expect(reverseEvent).toBeDefined();
        const reversePayload = reverseEvent.payload as {
          source: string;
          deliveryId: string;
          receivedAt: string;
        };
        expect(reversePayload.source).toBe("direct");
        expect(reversePayload.receivedAt).toBe(t4);
        expect(reversePayload.deliveryId).not.toContain("relay-first-3");

        // 5b. Changing a task's signature header mid-coalescing window NEVER leaks the winning
        //     delivery's signature header (even when it uses an allowlisted header name like x-event-type).
        const sigShiftSecret = "sig-shift-hmac-secret-12345";
        const { task: sigShiftTask } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:hub-sig-shift",
            title: "Hub Signature Shift Webhook",
            prompt: "Handle {{body.phase}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-event-type",
                encoding: "hex",
                prefix: "sha256=",
                secret: sigShiftSecret,
              },
              dedupe: {
                coalesceKey: "{{body.group}}",
                coalesceWindowSeconds: 10,
              },
            },
            projectId: hubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const sigShiftToken = sigShiftTask.webhook!.path.split("/").at(-1)!;
        const shiftBody1 = JSON.stringify({ group: "shift-a", phase: "before-edit" });
        const shiftBytes1 = new TextEncoder().encode(shiftBody1);
        const shiftSig1 = `sha256=${NodeCrypto.createHmac("sha256", sigShiftSecret).update(shiftBytes1).digest("hex")}`;
        const shiftRes1 = yield* scheduledTasks.triggerWebhook({
          hookId: sigShiftTask.id,
          token: sigShiftToken,
          method: "POST",
          path: `/api/hooks/${sigShiftTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-event-type": shiftSig1,
            "x-github-event": "deployment",
          },
          body: shiftBytes1,
          bodyText: shiftBody1,
        });
        expect(shiftRes1._tag === "accepted" && shiftRes1.outcome).toBe("accepted");

        // Edit task mid-window to switch signature header from x-event-type -> x-github-event!
        yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: sigShiftTask.id,
            title: "Hub Signature Shift Webhook",
            prompt: "Handle {{body.phase}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-github-event",
                encoding: "hex",
                prefix: "sha256=",
                secret: sigShiftSecret,
              },
              dedupe: {
                coalesceKey: "{{body.group}}",
                coalesceWindowSeconds: 10,
              },
            },
            projectId: hubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        // Coalesced Delivery 2 wins under the NEW signature header `x-github-event`,
        // while task_json still holds the OLD snapshot header `x-event-type`.
        const shiftBody2 = JSON.stringify({ group: "shift-a", phase: "after-edit" });
        const shiftBytes2 = new TextEncoder().encode(shiftBody2);
        const shiftSig2 = `sha256=${NodeCrypto.createHmac("sha256", sigShiftSecret).update(shiftBytes2).digest("hex")}`;
        const shiftRes2 = yield* scheduledTasks.triggerWebhook({
          hookId: sigShiftTask.id,
          token: sigShiftToken,
          method: "POST",
          path: `/api/hooks/${sigShiftTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-github-event": shiftSig2,
            "x-event-type": "old-header-value-should-also-exclude",
          },
          body: shiftBytes2,
          bodyText: shiftBody2,
        });
        expect(shiftRes2._tag === "accepted" && shiftRes2.outcome).toBe("coalesced");

        // Now also remove signature completely BEFORE dispatch to verify persisted request.signatureHeaderName still protects!
        yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: sigShiftTask.id,
            title: "Hub Signature Shift Webhook",
            prompt: "Handle {{body.phase}}",
            enabled: true,
            schedule: {
              type: "webhook",
              dedupe: {
                coalesceKey: "{{body.group}}",
                coalesceWindowSeconds: 10,
              },
            },
            projectId: hubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        yield* TestClock.adjust("15 seconds");
        yield* Queue.take(launches);
        yield* Queue.take(enqueuedSignals);

        const afterShiftEvents = yield* inbox.listRecent(hubProjectId, 10);
        const shiftEvent = afterShiftEvents.find(
          (e) => (e.payload as { taskId?: string }).taskId === sigShiftTask.id,
        )!;
        expect(shiftEvent).toBeDefined();
        const shiftSerialized = JSON.stringify(shiftEvent.payload);
        expect(shiftSerialized).not.toContain(shiftSig1);
        expect(shiftSerialized).not.toContain(shiftSig2);
        expect(shiftSerialized).not.toContain("old-header-value-should-also-exclude");
        expect((shiftEvent.payload as { signatureVerified?: boolean }).signatureVerified).toBe(
          true,
        );

        // 6. Non-Hub project webhook -> accepted, zero Project Hub inbox events.
        const nonHubToken = nonHubTask.webhook!.path.split("/").at(-1)!;
        const nonHubAccepted = yield* scheduledTasks.triggerWebhook({
          hookId: nonHubTask.id,
          token: nonHubToken,
          method: "POST",
          path: `/api/hooks/${nonHubTask.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: bodyBytes,
          bodyText,
        });
        expect(nonHubAccepted._tag).toBe("accepted");
        yield* Queue.take(launches);
        expect(yield* inbox.countPending(nonHubProjectId)).toBe(0);

        // 7. Coordinator drain receives sanitized events with zero raw secrets.
        expect(yield* runtime.drainProjectNow(hubProjectId)).toBe(true);
        expect(dispatched).toHaveLength(1);
        const prompt = dispatched[0]!.prompt;
        expect(prompt).toContain("[webhook_received]");
        expect(prompt).toContain("issues.opened");
        expect(prompt).not.toContain(hmacSecret);
        expect(prompt).not.toContain(validSig);
        expect(prompt).not.toContain("secret-header-bearer-value");
        expect(prompt).not.toContain("sk-live-secret-should-not-leak-1234567890");
        expect(prompt).not.toContain("query-secret-val");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(fullLayer));
    }),
);

it.effect(
  "webhook crash recovery: running row preserves persisted & live signature header exclusions and identical dedupe key",
  () =>
    Effect.gen(function* () {
      const hubLayer = makeTestEnv("webhook-running-recovery");
      const baseLayer = Layer.mergeAll(SqlitePersistence.layerMemory, hubLayer);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const realFeeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

        const projectId = ProjectId.make("proj-webhook-recovery");
        yield* hub.enable({
          projectId,
          goal: "Recover running webhooks safely",
          createCoordinatorThread: false,
        });

        const observedWebhookFeeds: Array<{
          readonly input: ProjectHubEventFeeders.WebhookDeliveryFeedInput;
          readonly result: ProjectHubEventFeeders.FeedResult;
        }> = [];
        const feedObserved = yield* Queue.unbounded<ProjectHubEventFeeders.FeedResult>();
        const spyingFeeders: ProjectHubEventFeeders.ProjectHubEventFeeders["Service"] = {
          ...realFeeders,
          onWebhookDelivery: (input) =>
            realFeeders.onWebhookDelivery(input).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  observedWebhookFeeds.push({ input, result });
                }).pipe(Effect.andThen(Queue.offer(feedObserved, result))),
              ),
            ),
        };

        const makeScheduledTaskInstance = (
          launch: (
            input: ThreadLaunchService.ThreadLaunchInput,
          ) => Effect.Effect<{ readonly threadId: ThreadId; readonly resumed: boolean }>,
        ) =>
          Layer.fresh(
            ScheduledTaskService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SqlClient.SqlClient, sql),
                  NodePlatformCrypto.layer,
                  NodePlatformCrypto.layerDigest,
                  NodePlatformCrypto.layerMac,
                  Layer.fresh(Scheduler.layer),
                  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                    launch: (input) => launch(input) as never,
                  }),
                  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                    namedProjectsRoot: "/projects",
                    isScratchProject: () => Effect.succeed(false),
                  }),
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadShell: () => Effect.succeed(null),
                  }),
                  Layer.mock(SecretRequests.SecretRequests)({
                    consume: () =>
                      Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
                  }),
                  Layer.succeed(
                    ScheduledTaskService.ScheduledTaskWebhookOrigin,
                    Effect.succeed({ relayHookBaseUrl: null }),
                  ),
                  ManagedPolicy.layerTest(),
                  Layer.succeed(ProjectHubEventFeeders.ProjectHubEventFeeders, spyingFeeders),
                ),
              ),
            ),
          );

        const taskId = ScheduledTaskId.make("scheduled-task:hub-crash-recovery");
        const sigSecret = "crash-recovery-hmac-secret-999";
        const bodyText = JSON.stringify({ group: "recover-1", action: "opened" });
        const bodyBytes = new TextEncoder().encode(bodyText);
        const crashLaunchEntered = yield* Deferred.make<void>();

        // 1. Instance 1 accepts a coalesced delivery under NO signature, then user edits the live
        //    task to require signature on `x-github-delivery` (a delivery-ID header). Dispatch
        //    persists `excludedHeaderNames`, feeds Hub, marks `state = 'running'`, then crashes!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            const { task } = yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: taskId,
                title: "Crash Recovery Hook",
                prompt: "Original prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            const token = task.webhook!.path.split("/").at(-1)!;
            const accepted = yield* scheduledTasks.triggerWebhook({
              hookId: task.id,
              token,
              method: "POST",
              path: `/api/hooks/${task.id}`,
              query: "",
              headers: {
                "content-type": "application/json",
                "x-github-delivery": "sensitive-deliv-header-value",
                "x-event-type": "deployment",
              },
              body: bodyBytes,
              bodyText,
            });
            expect(accepted._tag === "accepted" && accepted.outcome).toBe("accepted");

            // Mutate live task before dispatch to exclude `x-github-delivery` as signature header.
            yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: taskId,
                title: "Crash Recovery Hook",
                prompt: "Original prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-github-delivery",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: sigSecret,
                  },
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );

            // Advance past coalesce window -> dispatchPending feeds Hub & sets state = 'running'.
            yield* TestClock.adjust("15 seconds");
            yield* Deferred.await(crashLaunchEntered);
            const firstFeed = yield* Queue.take(feedObserved);
            expect(firstFeed.enqueued).toBe(true);
            // Because `x-github-delivery` was excluded from the live task, dedupe falls back to
            // hashed deliveryId (`:delivery:`), NOT `:event:`.
            expect(firstFeed.dedupeKey).toMatch(
              new RegExp(`^webhook:${taskId}:delivery:[0-9a-f]{24}$`),
            );
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance(() =>
                Deferred.succeed(crashLaunchEntered, undefined).pipe(Effect.andThen(Effect.never)),
              ),
            ),
          ),
        );

        // Confirm the pending row was left in `running` state with `excludedHeaderNames` persisted.
        const runningRows = yield* sql<{ state: string; request_json: string }>`
          SELECT state, request_json FROM scheduled_task_webhook_pending WHERE task_id = ${taskId}
        `;
        expect(runningRows).toHaveLength(1);
        expect(runningRows[0]?.state).toBe("running");
        expect(JSON.parse(runningRows[0]!.request_json).excludedHeaderNames).toContain(
          "x-github-delivery",
        );

        // 2. Instance 2 recovers after switching signature header to `x-event-type` and editing prompt:
        //    must exclude both headers, keep identical dedupe key, and preserve the running prompt.
        const recoveredLaunches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: taskId,
                title: "Crash Recovery Hook",
                prompt: "Mutated prompt MUST NOT overwrite running row",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-event-type",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: sigSecret,
                  },
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );

            // Trigger scheduler tick to recover the `running` row.
            yield* TestClock.adjust("5 seconds");
            const launch = yield* Queue.take(recoveredLaunches);
            const secondFeed = yield* Queue.take(feedObserved);

            expect(launch.initialMessage?.text).toContain("Original prompt");
            expect(launch.initialMessage?.text).toContain(">opened<");
            expect(launch.initialMessage?.text).not.toContain("Mutated prompt");
            expect(secondFeed).toMatchObject({
              enqueued: false,
              reason: "deduplicated",
              dedupeKey: observedWebhookFeeds[0]!.result.dedupeKey,
            });
            expect(observedWebhookFeeds[1]!.input.excludedHeaderNames).toContain(
              "x-github-delivery",
            );
            expect(observedWebhookFeeds[1]!.input.excludedHeaderNames).toContain("x-event-type");
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance((input) =>
                Queue.offer(recoveredLaunches, input).pipe(
                  Effect.as({ threadId: ThreadId.make("thread-recovered-1"), resumed: false }),
                ),
              ),
            ),
          ),
        );

        // Only ONE inbox event was recorded across crash + recovery, and zero secret values leaked.
        const recent = yield* inbox.listRecent(projectId, 10);
        expect(recent).toHaveLength(1);
        expect(JSON.stringify(recent[0]!.payload)).not.toContain("sensitive-deliv-header-value");

        // 3. Legacy `running` row without persisted `excludedHeaderNames` still unions live task's
        //    `signature.header` on recovery so a live-configured allowlisted header never leaks.
        const legacyTaskId = ScheduledTaskId.make("scheduled-task:hub-legacy-running");
        const legacyBody = JSON.stringify({ group: "legacy", action: "deployed" });
        const legacyBytes = new TextEncoder().encode(legacyBody);
        const legacyLaunches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            const { task } = yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: legacyTaskId,
                title: "Legacy Running Hook",
                prompt: "Legacy prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 60,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            const token = task.webhook!.path.split("/").at(-1)!;
            yield* scheduledTasks.triggerWebhook({
              hookId: task.id,
              token,
              method: "POST",
              path: `/api/hooks/${task.id}`,
              query: "",
              headers: {
                "content-type": "application/json",
                "x-event-type": "legacy-live-sig-secret-value",
              },
              body: legacyBytes,
              bodyText: legacyBody,
            });
            // Mutate live task to set `x-event-type` as signature header and mark pending row `running`
            // directly (simulating a pre-upgrade `running` row with no persisted `excludedHeaderNames`).
            yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: legacyTaskId,
                title: "Legacy Running Hook",
                prompt: "Legacy prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-event-type",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: sigSecret,
                  },
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 60,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            yield* sql`
              UPDATE scheduled_task_webhook_pending
              SET state = 'running', due_at = 0
              WHERE task_id = ${legacyTaskId}
            `;
            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(legacyLaunches);
            const legacyFeed = yield* Queue.take(feedObserved);
            expect(legacyFeed.enqueued).toBe(true);
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance((input) =>
                Queue.offer(legacyLaunches, input).pipe(
                  Effect.as({ threadId: ThreadId.make("thread-legacy-1"), resumed: false }),
                ),
              ),
            ),
          ),
        );

        const afterLegacy = yield* inbox.listRecent(projectId, 10);
        const legacyEvent = afterLegacy.find(
          (e) => (e.payload as { taskId?: string }).taskId === legacyTaskId,
        )!;
        expect(legacyEvent).toBeDefined();
        expect(JSON.stringify(legacyEvent.payload)).not.toContain("legacy-live-sig-secret-value");

        // 4. First feed derives dedupe key from `x-github-delivery` and persists `hubEventDedupeKey`.
        //    When live signature header later changes to `x-github-delivery` before recovery,
        //    recovery excludes that header from payload and reuses the exact persisted dedupe key.
        const dedupeStableTaskId = ScheduledTaskId.make("scheduled-task:hub-dedupe-stable");
        const dedupeStableBody = JSON.stringify({ group: "stable-1", action: "published" });
        const dedupeStableBytes = new TextEncoder().encode(dedupeStableBody);
        const dedupeCrashEntered = yield* Deferred.make<void>();
        const dedupeStartIndex = observedWebhookFeeds.length;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            const { task } = yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: dedupeStableTaskId,
                title: "Dedupe Identity Stable Hook",
                prompt: "Stable prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            const token = task.webhook!.path.split("/").at(-1)!;
            const accepted = yield* scheduledTasks.triggerWebhook({
              hookId: task.id,
              token,
              method: "POST",
              path: `/api/hooks/${task.id}`,
              query: "",
              headers: {
                "content-type": "application/json",
                "x-github-delivery": "orig-gh-delivery-id-777",
                "x-event-type": "release",
              },
              body: dedupeStableBytes,
              bodyText: dedupeStableBody,
            });
            expect(accepted._tag === "accepted" && accepted.outcome).toBe("accepted");

            yield* TestClock.adjust("15 seconds");
            yield* Deferred.await(dedupeCrashEntered);
            const firstFeed = yield* Queue.take(feedObserved);
            expect(firstFeed.enqueued).toBe(true);
            expect(firstFeed.dedupeKey).toMatch(
              new RegExp(`^webhook:${dedupeStableTaskId}:event:[0-9a-f]{24}$`),
            );
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance(() =>
                Deferred.succeed(dedupeCrashEntered, undefined).pipe(Effect.andThen(Effect.never)),
              ),
            ),
          ),
        );

        const stableRunningRows = yield* sql<{ state: string; request_json: string }>`
          SELECT state, request_json FROM scheduled_task_webhook_pending WHERE task_id = ${dedupeStableTaskId}
        `;
        expect(stableRunningRows).toHaveLength(1);
        expect(stableRunningRows[0]?.state).toBe("running");
        const persistedHubDedupeKey = JSON.parse(
          stableRunningRows[0]!.request_json,
        ).hubEventDedupeKey;
        expect(persistedHubDedupeKey).toBe(
          observedWebhookFeeds[dedupeStartIndex]!.result.dedupeKey,
        );

        const dedupeRecoveredLaunches =
          yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            // Change live task's signature header to `x-github-delivery` (which supplied the
            // original delivery ID on first feed) before crash recovery runs.
            yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: dedupeStableTaskId,
                title: "Dedupe Identity Stable Hook",
                prompt: "Stable prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-github-delivery",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: sigSecret,
                  },
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );

            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(dedupeRecoveredLaunches);
            const recoveredFeed = yield* Queue.take(feedObserved);
            expect(recoveredFeed).toMatchObject({
              enqueued: false,
              reason: "deduplicated",
              dedupeKey: persistedHubDedupeKey,
            });
            const recoveryCall = observedWebhookFeeds[dedupeStartIndex + 1]!;
            expect(recoveryCall.input.excludedHeaderNames).toContain("x-github-delivery");
            expect(recoveryCall.input.dedupeKeyOverride).toBe(persistedHubDedupeKey);
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance((input) =>
                Queue.offer(dedupeRecoveredLaunches, input).pipe(
                  Effect.as({ threadId: ThreadId.make("thread-dedupe-stable-1"), resumed: false }),
                ),
              ),
            ),
          ),
        );

        const stableInboxEvents = (yield* inbox.listRecent(projectId, 20)).filter(
          (e) => (e.payload as { taskId?: string }).taskId === dedupeStableTaskId,
        );
        expect(stableInboxEvents).toHaveLength(1);
        expect(stableInboxEvents[0]!.dedupeKey).toBe(persistedHubDedupeKey);
        expect(JSON.stringify(stableInboxEvents[0]!.payload)).not.toContain(
          "orig-gh-delivery-id-777",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(baseLayer));
    }),
);

it.effect(
  "webhook crash recovery persists hubEventDedupeKey even when Hub transitions disabled -> enabled mid-dispatch",
  () =>
    Effect.gen(function* () {
      const hubLayer = makeTestEnv("webhook-disabled-to-enabled-race");
      const baseLayer = Layer.mergeAll(SqlitePersistence.layerMemory, hubLayer);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const realFeeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

        const projectId = ProjectId.make("proj-webhook-race-enable");
        yield* hub.enable({
          projectId,
          goal: "Keep dedupe identity stable across Hub enable race",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({ projectId, enabled: false });
        expect(realFeeders.isEnabledFast(projectId)).toBe(false);

        const observedWebhookFeeds: Array<{
          readonly input: ProjectHubEventFeeders.WebhookDeliveryFeedInput;
          readonly result: ProjectHubEventFeeders.FeedResult;
        }> = [];
        const feedObserved = yield* Queue.unbounded<ProjectHubEventFeeders.FeedResult>();
        const spyingFeeders: ProjectHubEventFeeders.ProjectHubEventFeeders["Service"] = {
          ...realFeeders,
          onWebhookDelivery: (input) =>
            realFeeders.onWebhookDelivery(input).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  observedWebhookFeeds.push({ input, result });
                }).pipe(Effect.andThen(Queue.offer(feedObserved, result))),
              ),
            ),
        };

        let enableHubAfterRequestJsonUpdate = false;
        const racingSql = new Proxy(sql, {
          apply(target, thisArg, argArray: [TemplateStringsArray, ...Array<unknown>]) {
            const statement: unknown = Reflect.apply(target, thisArg, argArray);
            const queryText = Array.isArray(argArray[0]) ? argArray[0].join("?") : "";
            if (
              enableHubAfterRequestJsonUpdate &&
              queryText.includes("UPDATE scheduled_task_webhook_pending SET request_json =")
            ) {
              enableHubAfterRequestJsonUpdate = false;
              return (statement as Effect.Effect<unknown, SqlError.SqlError>).pipe(
                Effect.tap(() =>
                  config.updateExisting({ projectId, enabled: true }).pipe(Effect.orDie),
                ),
              );
            }
            return statement;
          },
        });

        const makeScheduledTaskInstance = (
          launch: (
            input: ThreadLaunchService.ThreadLaunchInput,
          ) => Effect.Effect<{ readonly threadId: ThreadId; readonly resumed: boolean }>,
          sqlClient: SqlClient.SqlClient = sql,
        ) =>
          Layer.fresh(
            ScheduledTaskService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SqlClient.SqlClient, sqlClient),
                  NodePlatformCrypto.layer,
                  NodePlatformCrypto.layerDigest,
                  NodePlatformCrypto.layerMac,
                  Layer.fresh(Scheduler.layer),
                  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                    launch: (input) => launch(input) as never,
                  }),
                  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                    namedProjectsRoot: "/projects",
                    isScratchProject: () => Effect.succeed(false),
                  }),
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadShell: () => Effect.succeed(null),
                  }),
                  Layer.mock(SecretRequests.SecretRequests)({
                    consume: () =>
                      Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
                  }),
                  Layer.succeed(
                    ScheduledTaskService.ScheduledTaskWebhookOrigin,
                    Effect.succeed({ relayHookBaseUrl: null }),
                  ),
                  ManagedPolicy.layerTest(),
                  Layer.succeed(ProjectHubEventFeeders.ProjectHubEventFeeders, spyingFeeders),
                ),
              ),
            ),
          );

        const taskId = ScheduledTaskId.make("scheduled-task:hub-race-enable");
        const sigSecret = "race-enable-hmac-secret-999";
        const bodyText = JSON.stringify({ group: "race-1", action: "published" });
        const bodyBytes = new TextEncoder().encode(bodyText);
        const crashEntered = yield* Deferred.make<void>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            const { task } = yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: taskId,
                title: "Hub Enable Race Hook",
                prompt: "Race prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            const token = task.webhook!.path.split("/").at(-1)!;
            const accepted = yield* scheduledTasks.triggerWebhook({
              hookId: task.id,
              token,
              method: "POST",
              path: `/api/hooks/${task.id}`,
              query: "",
              headers: {
                "content-type": "application/json",
                "x-github-delivery": "race-gh-delivery-id-888",
                "x-event-type": "release",
              },
              body: bodyBytes,
              bodyText,
            });
            expect(accepted._tag === "accepted" && accepted.outcome).toBe("accepted");

            yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: taskId,
                title: "Hub Enable Race Hook",
                prompt: "Race prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-other-sig",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: sigSecret,
                  },
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );

            enableHubAfterRequestJsonUpdate = true;
            yield* TestClock.adjust("15 seconds");
            yield* Deferred.await(crashEntered);
            const firstFeed = yield* Queue.take(feedObserved);
            expect(firstFeed.enqueued).toBe(true);
            expect(firstFeed.dedupeKey).toMatch(
              new RegExp(`^webhook:${taskId}:event:[0-9a-f]{24}$`),
            );
            expect(enableHubAfterRequestJsonUpdate).toBe(false);
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance(
                () => Deferred.succeed(crashEntered, undefined).pipe(Effect.andThen(Effect.never)),
                racingSql,
              ),
            ),
          ),
        );

        const runningRows = yield* sql<{ state: string; request_json: string }>`
          SELECT state, request_json FROM scheduled_task_webhook_pending WHERE task_id = ${taskId}
        `;
        expect(runningRows).toHaveLength(1);
        expect(runningRows[0]?.state).toBe("running");
        const persistedHubDedupeKey = JSON.parse(runningRows[0]!.request_json).hubEventDedupeKey;
        expect(persistedHubDedupeKey).toBe(observedWebhookFeeds[0]!.result.dedupeKey);
        expect(observedWebhookFeeds[0]!.input.dedupeKeyOverride).toBe(persistedHubDedupeKey);

        const recoveredLaunches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
            yield* scheduledTasks.upsert(
              yield* decodeUpsertInput({
                id: taskId,
                title: "Hub Enable Race Hook",
                prompt: "Race prompt {{body.action}}",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: {
                    header: "x-github-delivery",
                    encoding: "hex",
                    prefix: "sha256=",
                    secret: sigSecret,
                  },
                  dedupe: {
                    coalesceKey: "{{body.group}}",
                    coalesceWindowSeconds: 10,
                  },
                },
                projectId,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );

            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(recoveredLaunches);
            const recoveredFeed = yield* Queue.take(feedObserved);
            expect(recoveredFeed).toMatchObject({
              enqueued: false,
              reason: "deduplicated",
              dedupeKey: persistedHubDedupeKey,
            });
            expect(observedWebhookFeeds[1]!.input.excludedHeaderNames).toContain(
              "x-github-delivery",
            );
            expect(observedWebhookFeeds[1]!.input.dedupeKeyOverride).toBe(persistedHubDedupeKey);
          }).pipe(
            Effect.provide(
              makeScheduledTaskInstance((input) =>
                Queue.offer(recoveredLaunches, input).pipe(
                  Effect.as({ threadId: ThreadId.make("thread-race-recovered-1"), resumed: false }),
                ),
              ),
            ),
          ),
        );

        const raceInboxEvents = yield* inbox.listRecent(projectId, 10);
        expect(raceInboxEvents).toHaveLength(1);
        expect(raceInboxEvents[0]!.dedupeKey).toBe(persistedHubDedupeKey);
        expect(JSON.stringify(raceInboxEvents[0]!.payload)).not.toContain(
          "race-gh-delivery-id-888",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(baseLayer));
    }),
);

it.effect(
  "failed PR wake never rewinds generation or drops subsequent recordTrackState intermediate cursors",
  () =>
    Effect.gen(function* () {
      let shouldFailWake = false;
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const env = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(
            NodeOS.tmpdir(),
            `t3-project-hub-feeders-pr-fail-cursor-${NodeCrypto.randomUUID()}`,
          );
          const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
            wakeCoordinator: ({ projectId, prompt }) =>
              shouldFailWake
                ? Effect.fail(
                    new ProjectHubStorageError({
                      operation: "coordinator.wake",
                      cause: new Error("simulated wake failure"),
                    }),
                  )
                : Effect.sync(() => {
                    dispatched.push({ projectId, prompt });
                    return { runId: RunId.make(`run-${dispatched.length}`) };
                  }),
          });
          return ProjectHubLayer.layerTest(rootDir, dispatcher);
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-pr-failed-wake");
        const threadId = ThreadId.make("thread-pr-failed-wake");
        yield* hub.enable({
          projectId,
          goal: "Keep PR cursors monotonic across failed wakes",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-failed-wake"),
        });

        // 1. Ended track: close (g1) -> wake FAILS -> duplicate close dedupes -> reopen records
        //    `open` (g2) even though g1 failed -> next close enqueues as g3 (never reuses g1!).
        const close1 = yield* feeders.onPullRequestEnded({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: { state: "closed", baseBranch: "main" },
        });
        expect(close1.enqueued).toBe(true);
        expect(close1.dedupeKey).toContain(":ended:g1:closed");

        shouldFailWake = true;
        expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
        const failedRows = (yield* inbox.listRecent(projectId, 10)).filter(
          (e) => e.status === "failed",
        );
        expect(failedRows).toHaveLength(1);

        const dupClosedAfterFail = yield* feeders.onPullRequestEnded({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: { state: "closed", baseBranch: "main" },
        });
        expect(dupClosedAfterFail).toMatchObject({
          enqueued: false,
          reason: "deduplicated",
          dedupeKey: close1.dedupeKey,
        });

        const reopenLink: ThreadPullRequestLink = {
          ...SAMPLE_LINK,
          source: "created",
          linkedAt: "2026-11-27T11:00:00.000Z",
          stack: null,
          snapshot: {
            state: "open",
            title: SAMPLE_DETAIL.title,
            headBranch: SAMPLE_DETAIL.headBranch,
            baseBranch: SAMPLE_DETAIL.baseBranch,
            isDraft: false,
            updatedAt: "2026-11-27T12:15:00.000Z",
            syncedAt: "2026-11-27T12:15:00.000Z",
            reviewDecision: null,
            checksState: "pending",
            mergeability: "unknown",
            rebaseRequired: false,
          },
        };
        expect(
          yield* feeders.onThreadPullRequestsSynced({
            projectId,
            threadId,
            pullRequests: [reopenLink],
          }),
        ).toHaveLength(0);

        const close2 = yield* feeders.onPullRequestEnded({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: { state: "closed", baseBranch: "main" },
        });
        expect(close2.enqueued).toBe(true);
        expect(close2.dedupeKey).toContain(":ended:g3:closed");

        // 2. Watch track: fail (g1, completed) -> pass (g2, FAILED) -> duplicate pass dedupes
        //    (does NOT rewind to g2) -> next fail enqueues as g3 (NOT suppressed against g1!).
        const sameShaWatch = {
          headSha: "abc1234567890",
          remarksThrough: "2026-11-27T12:00:00.000Z",
          remarkIds: [] as Array<string>,
        };
        shouldFailWake = false;
        const watchFail1 = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
          nextWatch: sameShaWatch,
        });
        expect(watchFail1.enqueued).toBe(true);
        expect(watchFail1.dedupeKey).toContain(":watch:g1:");
        expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

        const watchPass = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-passed", count: 2, required: true }],
          nextWatch: sameShaWatch,
        });
        expect(watchPass.enqueued).toBe(true);
        expect(watchPass.dedupeKey).toContain(":watch:g2:");

        shouldFailWake = true;
        expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

        const watchPassDup = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-passed", count: 2, required: true }],
          nextWatch: sameShaWatch,
        });
        expect(watchPassDup).toMatchObject({
          enqueued: false,
          reason: "deduplicated",
          dedupeKey: watchPass.dedupeKey,
        });

        const watchFail2 = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId,
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
          nextWatch: sameShaWatch,
        });
        expect(watchFail2.enqueued).toBe(true);
        expect(watchFail2.dedupeKey).toContain(":watch:g3:");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "runtime batch safety: failed oversized batch requeues omitted rows, urgent enqueue never strands processing rows, and circuit breaker drains after cooldown",
  () =>
    Effect.gen(function* () {
      let wakeBehavior: (input: {
        readonly projectId: ProjectId;
        readonly prompt: string;
      }) => Effect.Effect<{ readonly runId: RunId | null }, ProjectHubStorageError> = () =>
        Effect.succeed({ runId: RunId.make("run-default") });

      const env = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(
            NodeOS.tmpdir(),
            `t3-project-hub-feeders-batch-safety-${NodeCrypto.randomUUID()}`,
          );
          const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
            wakeCoordinator: ({ projectId, prompt }) => wakeBehavior({ projectId, prompt }),
          });
          return ProjectHubLayer.layerTest(rootDir, dispatcher);
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        // Start runtime so all drain behaviors run automatically via the runtime loop.
        yield* runtime.start();

        // 1. Dispatch failure on oversized batch marks ONLY includedEventIds as `failed`,
        //    returns omittedEventIds back to `pending` (`coalescedIntoBatchId === null`),
        //    and AUTOMATICALLY schedules a follow-up runtime drain (no manual drain call needed!).
        const failProjectId = ProjectId.make("proj-overflow-fail");
        yield* hub.enable({
          projectId: failProjectId,
          goal: "Handle failed oversized batch cleanly",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId: failProjectId,
          coordinatorThreadId: ThreadId.make("thread-coord-overflow-fail"),
          inboxCoalesceMs: 1_000,
        });

        let failAttemptCount = 0;
        const firstOverflowWakeFailed = yield* Deferred.make<void>();
        const overflowFollowUpPrompts = yield* Queue.unbounded<string>();
        const recoveredPrompts: Array<string> = [];
        wakeBehavior = ({ prompt }) =>
          Effect.gen(function* () {
            failAttemptCount += 1;
            if (failAttemptCount === 1) {
              yield* Deferred.succeed(firstOverflowWakeFailed, undefined);
              return yield* new ProjectHubStorageError({
                operation: "coordinator.wake",
                cause: new Error("coordinator unavailable"),
              });
            }
            recoveredPrompts.push(prompt);
            yield* Queue.offer(overflowFollowUpPrompts, prompt);
            return { runId: RunId.make(`run-recover-${recoveredPrompts.length}`) };
          });

        for (let i = 0; i < 30; i += 1) {
          yield* inbox.enqueue({
            projectId: failProjectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: `fail-batch-${i}`,
            priority: 40,
            payload: { idx: i, note: "F".repeat(1_200) },
          });
        }

        // First automatic runtime drain fails after 1s coalesce delay.
        yield* TestClock.adjust("1 seconds");
        yield* Deferred.await(firstOverflowWakeFailed);
        yield* Effect.yieldNow;

        const afterFailedBatch = yield* inbox.listRecent(failProjectId, 50);
        const failedEvents = afterFailedBatch.filter((e) => e.status === "failed");
        const pendingEvents = afterFailedBatch.filter((e) => e.status === "pending");
        const processingEvents = afterFailedBatch.filter((e) => e.status === "processing");
        expect(failedEvents.length).toBeGreaterThan(0);
        expect(pendingEvents.length).toBeGreaterThan(0);
        expect(processingEvents).toHaveLength(0);
        expect(failedEvents.length + pendingEvents.length).toBe(30);
        expect(pendingEvents.every((e) => e.coalescedIntoBatchId === null)).toBe(true);

        // With NO manual drainProjectNow() and NO new enqueue, advancing the clock lets the
        // runtime's automatic follow-up drain process every requeued omitted row!
        yield* TestClock.adjust("1 seconds");
        yield* Queue.take(overflowFollowUpPrompts);
        yield* Effect.yieldNow;
        expect(yield* inbox.countPending(failProjectId)).toBe(0);
        expect(recoveredPrompts.length).toBeGreaterThan(0);
        const allRecoveredText = recoveredPrompts.join("\n");
        for (const omitted of pendingEvents) {
          expect(allRecoveredText).toContain(`source=timer:${omitted.sourceId},`);
        }

        // Consecutive wake failures are bounded by the hourly circuit breaker (never spin infinitely).
        const failBreakerProjectId = ProjectId.make("proj-fail-breaker");
        yield* hub.enable({
          projectId: failBreakerProjectId,
          goal: "Bound consecutive failed wakes with circuit breaker",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId: failBreakerProjectId,
          coordinatorThreadId: ThreadId.make("thread-coord-fail-breaker"),
          inboxCoalesceMs: 1_000,
        });

        let consecutiveFailureCalls = 0;
        wakeBehavior = () =>
          Effect.sync(() => {
            consecutiveFailureCalls += 1;
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new ProjectHubStorageError({
                  operation: "coordinator.wake",
                  cause: new Error("persistent coordinator outage"),
                }),
              ),
            ),
          );

        for (let i = 0; i < 5; i += 1) {
          yield* inbox.enqueue({
            projectId: failBreakerProjectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: `fail-breaker-seed-${i}`,
            priority: 40,
            payload: { idx: i },
          });
          yield* TestClock.adjust("1 seconds");
          yield* Effect.yieldNow;
        }
        expect(consecutiveFailureCalls).toBe(5);

        yield* inbox.enqueue({
          projectId: failBreakerProjectId,
          kind: "timer_fired",
          sourceType: "timer",
          sourceId: "fail-breaker-paused-6",
          priority: 40,
          payload: { marker: "PAUSED_AFTER_5_FAILURES" },
        });
        yield* TestClock.adjust("1 seconds");
        yield* Effect.yieldNow;
        expect(consecutiveFailureCalls).toBe(5);
        expect(yield* inbox.countPending(failBreakerProjectId)).toBe(1);
        const failBreakerAlerts = yield* outbox.list(failBreakerProjectId, 10);
        expect(failBreakerAlerts.some((a) => a.title.includes("repeated wake failures"))).toBe(
          true,
        );

        // 2. Urgent enqueue during an in-flight drain MUST NOT interrupt the active drain or strand
        //    claimed rows in `processing`, and MUST drain immediately once the in-flight drain settles.
        const urgentProjectId = ProjectId.make("proj-urgent-inflight");
        yield* hub.enable({
          projectId: urgentProjectId,
          goal: "Keep in-flight drains safe on urgent enqueue",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId: urgentProjectId,
          coordinatorThreadId: ThreadId.make("thread-coord-urgent"),
          inboxCoalesceMs: 1_000,
        });

        const firstWakeEntered = yield* Deferred.make<void>();
        const releaseFirstWake = yield* Deferred.make<void>();
        const secondWakeDone = yield* Deferred.make<void>();
        const urgentPrompts: Array<string> = [];
        let urgentWakeCalls = 0;
        wakeBehavior = ({ prompt }) =>
          Effect.gen(function* () {
            urgentWakeCalls += 1;
            const callNum = urgentWakeCalls;
            urgentPrompts.push(prompt);
            if (callNum === 1) {
              yield* Deferred.succeed(firstWakeEntered, undefined);
              yield* Deferred.await(releaseFirstWake);
              return { runId: RunId.make("run-inflight-1") };
            }
            yield* Deferred.succeed(secondWakeDone, undefined);
            return { runId: RunId.make(`run-inflight-${callNum}`) };
          });

        yield* inbox.enqueue({
          projectId: urgentProjectId,
          kind: "timer_fired",
          sourceType: "timer",
          sourceId: "normal-event-1",
          priority: 40,
          payload: { marker: "NORMAL_EVENT_1" },
        });
        yield* TestClock.adjust("1 seconds");
        yield* Deferred.await(firstWakeEntered);

        // Enqueue an urgent event (priority <= 10) while the first drain is mid-dispatch!
        yield* inbox.enqueue({
          projectId: urgentProjectId,
          kind: "board_mention",
          sourceType: "board",
          sourceId: "urgent-event-2",
          priority: 5,
          payload: { marker: "URGENT_EVENT_2" },
        });
        yield* Effect.yieldNow;

        // First event is still processing (never interrupted/stranded); second is waiting pending.
        const midDrainRows = yield* inbox.listRecent(urgentProjectId, 10);
        expect(midDrainRows.find((e) => e.sourceId === "normal-event-1")?.status).toBe(
          "processing",
        );
        expect(midDrainRows.find((e) => e.sourceId === "urgent-event-2")?.status).toBe("pending");
        expect(urgentWakeCalls).toBe(1);

        // Release first wake -> urgent event drains immediately (0ms coalesce wait, no TestClock bump!).
        yield* Deferred.succeed(releaseFirstWake, undefined);
        yield* Deferred.await(secondWakeDone);
        yield* Effect.yieldNow;

        const postDrainRows = yield* inbox.listRecent(urgentProjectId, 10);
        expect(postDrainRows.every((e) => e.status === "completed")).toBe(true);
        expect(yield* inbox.countPending(urgentProjectId)).toBe(0);
        expect(urgentPrompts).toHaveLength(2);
        expect(urgentPrompts[0]).toContain("NORMAL_EVENT_1");
        expect(urgentPrompts[1]).toContain("URGENT_EVENT_2");

        // 3. Circuit breaker trips at 20 wakes/hour -> schedules follow-up timer for cooldownRemainingMs
        //    and automatically drains deferred pending rows once cooldown expires!
        const breakerProjectId = ProjectId.make("proj-circuit-breaker");
        yield* hub.enable({
          projectId: breakerProjectId,
          goal: "Auto-drain after circuit breaker cooldown",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId: breakerProjectId,
          coordinatorThreadId: ThreadId.make("thread-coord-breaker"),
          inboxCoalesceMs: 1_000,
          maxWakesPerHour: 20,
        });

        const breakerPrompts: Array<string> = [];
        const breakerCooldownDrained = yield* Deferred.make<void>();
        wakeBehavior = ({ projectId, prompt }) =>
          Effect.gen(function* () {
            if (projectId !== breakerProjectId) {
              return { runId: RunId.make("run-other-project") };
            }
            breakerPrompts.push(prompt);
            if (prompt.includes("DEFERRED_BY_BREAKER")) {
              yield* Deferred.succeed(breakerCooldownDrained, undefined);
            }
            return { runId: RunId.make(`run-breaker-${breakerPrompts.length}`) };
          });

        // Exhaust all 20 wakes in the current 1-hour window.
        for (let i = 0; i < 20; i += 1) {
          yield* inbox.enqueue({
            projectId: breakerProjectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: `breaker-seed-${i}`,
            priority: 40,
            payload: { idx: i },
          });
          yield* TestClock.adjust("1 seconds");
        }
        expect(breakerPrompts).toHaveLength(20);
        expect(yield* inbox.countPending(breakerProjectId)).toBe(0);

        // Enqueue a 21st event -> circuit breaker trips, leaving it pending + publishing urgent alert.
        yield* inbox.enqueue({
          projectId: breakerProjectId,
          kind: "timer_fired",
          sourceType: "timer",
          sourceId: "breaker-deferred-21",
          priority: 40,
          payload: { marker: "DEFERRED_BY_BREAKER" },
        });
        yield* TestClock.adjust("1 seconds");
        expect(breakerPrompts).toHaveLength(20);
        expect(yield* inbox.countPending(breakerProjectId)).toBe(1);
        const alerts = yield* outbox.list(breakerProjectId, 10);
        expect(alerts.some((a) => a.title.includes("circuit breaker"))).toBe(true);

        // Advance clock across the 1-hour cooldown with NO manual trigger -> auto-drains!
        yield* TestClock.adjust("1 hours");
        yield* Deferred.await(breakerCooldownDrained);
        yield* Effect.yieldNow;
        expect(yield* inbox.countPending(breakerProjectId)).toBe(0);
        expect(breakerPrompts).toHaveLength(21);
        expect(breakerPrompts[20]).toContain("DEFERRED_BY_BREAKER");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "projectHub.disable stops wakes and timers without tombstone and preserves all data across re-enable",
  () =>
    Effect.gen(function* () {
      const wokenPrompts: Array<string> = [];
      const wokenQueue = yield* Queue.unbounded<string>();
      const rootDir = yield* Effect.gen(function* () {
        const path = yield* Path.Path;
        return path.join(
          NodeOS.tmpdir(),
          `t3-project-hub-disable-roundtrip-${NodeCrypto.randomUUID()}`,
        );
      }).pipe(Effect.provide(NodeServices.layer));

      const env = Layer.unwrap(
        Effect.sync(() => {
          const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
            wakeCoordinator: ({ prompt }) =>
              Effect.gen(function* () {
                wokenPrompts.push(prompt);
                yield* Queue.offer(wokenQueue, prompt);
                return { runId: RunId.make(`run-disable-${wokenPrompts.length}`) };
              }),
          });
          return ProjectHubLayer.layerTest(rootDir, dispatcher);
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* runtime.start();

          // Disabling a project without a Hub fails with ProjectHubNotFoundError.
          const missingError = yield* Effect.flip(
            hub.disable({ projectId: ProjectId.make("proj-never-enabled") }),
          );
          expect(missingError._tag).toBe("ProjectHubNotFoundError");

          const projectId = ProjectId.make("proj-disable-roundtrip");
          const coordinatorThreadId = ThreadId.make("thread-coord-disable");
          yield* hub.enable({
            projectId,
            goal: "Keep all Hub state across disable/re-enable",
            createCoordinatorThread: false,
            dreamConfig: { enabled: true },
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 5_000,
          });

          // Seed Memory, Board channel/task/post, Artifact, and a scheduled Timer.
          yield* hub.writeMemoryAsUser({
            projectId,
            relPath: "notes/architecture.md",
            content: "# Architecture\nPreserve me across Hub disable.",
            reason: "Seed memory before disable",
          });
          const customChannel = yield* hub.createChannel({
            projectId,
            name: "releases",
            description: "Release coordination",
          });
          const task = yield* hub.createTask({
            projectId,
            channelName: customChannel.name,
            title: "Verify clean turn-off",
            description: "Ensure task survives disable and re-enable",
          });
          const post = yield* hub.createPost({
            projectId,
            channelId: customChannel.id,
            taskId: task.id,
            authorKind: "user",
            authorLabel: "Ben",
            kind: "note",
            body: "Check preserved board history",
          });
          const publishedArtifact = yield* hub.publishArtifact({
            projectId,
            slug: "release-checklist",
            title: "Release Checklist",
            kind: "markdown",
            content: "## Checklist\n- Preserve artifacts",
            changeNote: "Initial version",
          });
          const scheduledTimer = yield* hub.createTimer({
            projectId,
            kind: "followup",
            title: "Follow up on release",
            promptHint: "Check release readiness",
            schedule: { type: "once", runAt: "2020-01-01T00:01:00.000Z" },
          });

          // Settle any seed board/task wakes before testing disable isolation.
          yield* TestClock.adjust("6 seconds");
          yield* Effect.yieldNow;
          yield* Queue.takeAll(wokenQueue);
          const wakesBeforeDisable = wokenPrompts.length;

          // Enqueue a coalesced event to arm a sleeping wake timer in ProjectHubRuntime, then disable before it fires.
          yield* inbox.enqueue({
            projectId,
            kind: "manual_wake",
            sourceType: "user",
            priority: 40,
            payload: { reason: "Armed before disable" },
          });
          yield* Effect.yieldNow;

          const disabledConfig = yield* hub.disable({ projectId });
          expect(disabledConfig.enabled).toBe(false);
          expect(disabledConfig.handoffTombstone).toBeNull();
          expect(disabledConfig.goal).toBe("Keep all Hub state across disable/re-enable");
          expect(disabledConfig.coordinatorThreadId).toBe(coordinatorThreadId);
          expect(config.isEnabledSync(projectId)).toBe(false);
          expect(config.findEnabledProjectByCoordinatorThreadSync(coordinatorThreadId)).toBeNull();
          expect(yield* config.isDisabledHubCoordinator(coordinatorThreadId)).toBe(true);
          const disabledSummary = (yield* hub.listSummaries()).find(
            (summary) => summary.projectId === projectId,
          );
          expect(disabledSummary?.enabled).toBe(false);
          expect(disabledSummary?.handoffTombstone).toBeNull();

          // While disabled: advancing past coalesce window, firing timers, sweeping, manual wake, and feeding PR events trigger zero wakes.
          yield* TestClock.adjust("10 seconds");
          yield* Effect.yieldNow;
          yield* hub.wake({ projectId, reason: "Manual wake while disabled" });
          yield* Effect.yieldNow;
          const disabledSweep = yield* runtime.sweepOnce("2020-01-01T00:05:00.000Z");
          expect(disabledSweep.firedTimers).toBe(0);
          expect(disabledSweep.triggeredDreams).toBe(0);
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
          const feederWhileDisabled = yield* feeders.onPullRequestWatchTransition({
            projectId,
            threadId: ThreadId.make("thread-worker-disabled"),
            link: SAMPLE_LINK,
            detail: SAMPLE_DETAIL,
            changes: [{ kind: "checks-failed", failed: [failedCheck("ci")] }],
            nextWatch: {
              headSha: "deadbeef1234",
              remarksThrough: "2026-11-30T12:00:00.000Z",
              remarkIds: [],
            },
          });
          expect(feederWhileDisabled.enqueued).toBe(false);
          expect(feederWhileDisabled.reason).toBe("not_enabled");
          expect(wokenPrompts).toHaveLength(wakesBeforeDisable);
          expect(wokenPrompts.some((p) => p.includes("Armed before disable"))).toBe(false);
          expect(wokenPrompts.some((p) => p.includes("Manual wake while disabled"))).toBe(false);

          // Re-enable without confirmMovedTo (no handoff tombstone) and verify all data & config are intact.
          const reenabledConfig = yield* hub.enable({
            projectId,
            createCoordinatorThread: false,
          });
          expect(reenabledConfig.enabled).toBe(true);
          expect(reenabledConfig.handoffTombstone).toBeNull();
          expect(reenabledConfig.goal).toBe("Keep all Hub state across disable/re-enable");
          expect(reenabledConfig.coordinatorThreadId).toBe(coordinatorThreadId);
          expect(reenabledConfig.dreamConfig.enabled).toBe(true);
          expect(config.isEnabledSync(projectId)).toBe(true);
          expect(config.findEnabledProjectByCoordinatorThreadSync(coordinatorThreadId)).toBe(
            projectId,
          );

          // Retained inbox event wakes the existing Coordinator immediately upon re-enable.
          const retainedPrompt = yield* Queue.take(wokenQueue);
          expect(retainedPrompt).toContain("Armed before disable");

          const memoryFile = yield* hub.readMemory(projectId, "notes/architecture.md");
          expect(memoryFile.content).toContain("Preserve me across Hub disable.");
          const restoredArtifact = yield* hub.readArtifact(
            projectId,
            publishedArtifact.artifact.id,
          );
          expect(restoredArtifact.content).toContain("Preserve artifacts");
          const snapshot = yield* hub.getSnapshot(projectId);
          expect(snapshot.channels.some((channel) => channel.id === customChannel.id)).toBe(true);
          expect(snapshot.tasks.some((candidate) => candidate.id === task.id)).toBe(true);
          expect(snapshot.recentPosts.some((candidate) => candidate.id === post.id)).toBe(true);
          expect(
            snapshot.timers.some((timer) => timer.id === scheduledTimer.id && timer.enabled),
          ).toBe(true);

          // After re-enabling, both the follow-up timer and nightly dream timer fire and Coordinator wakes resume cleanly.
          const reenabledSweep = yield* runtime.sweepOnce("2020-01-01T00:06:00.000Z");
          expect(reenabledSweep.firedTimers).toBe(2);
          yield* TestClock.adjust("5 seconds");
          const resumedPrompt = yield* Queue.take(wokenQueue);
          expect(resumedPrompt).toContain("Follow up on release");
        }).pipe(Effect.scoped, Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);
it.effect(
  "projectHub.disable interrupts an in-flight Hub-owned Coordinator turn and ignores no-active-turn cleanly",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const path = yield* Path.Path;
        return path.join(
          NodeOS.tmpdir(),
          `t3-project-hub-disable-coord-interrupt-${NodeCrypto.randomUUID()}`,
        );
      }).pipe(Effect.provide(NodeServices.layer));

      const interruptedCalls: Array<{
        readonly projectId: ProjectId;
        readonly threadId: ThreadId;
        readonly reason?: string | undefined;
      }> = [];
      let hasActiveRun = true;

      const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        interruptThread: (input) =>
          Effect.sync(() => {
            interruptedCalls.push({
              projectId: input.projectId,
              threadId: input.threadId,
              reason: input.reason,
            });
            if (!hasActiveRun) {
              return { type: "no_active_run" as const };
            }
            hasActiveRun = false;
            return {
              type: "interrupt_requested" as const,
              run: { id: RunId.make("run-inflight-coord") } as never,
              dispatch: { sequence: 1 } as never,
            };
          }),
        waitForThread: (input) =>
          Effect.succeed({
            threadId: input.threadId,
            run: {
              id: input.runId ?? RunId.make("run-inflight-coord"),
              status: "interrupted",
            } as never,
            timedOut: false,
          }),
        resumeQueuedRunsForThread: () => Effect.succeed(false),
      });

      const env = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(threadManagementLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const projectId = ProjectId.make("proj-coord-interrupt");
          const coordinatorThreadId = ThreadId.make("thread-coord-inflight");

          yield* hub.enable({
            projectId,
            goal: "Interrupt active Coordinator turn on disable",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
          });

          // Disable while a Coordinator turn is active: interruptThread is called for coordinatorThreadId.
          const disabled = yield* hub.disable({ projectId });
          expect(disabled.enabled).toBe(false);
          expect(interruptedCalls).toHaveLength(1);
          expect(interruptedCalls[0]!.projectId).toBe(projectId);
          expect(interruptedCalls[0]!.threadId).toBe(coordinatorThreadId);
          expect(interruptedCalls[0]!.reason).toContain("turned off");

          // Re-enable and disable again when no turn is active: no_active_run is ignored cleanly.
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const disabledAgain = yield* hub.disable({ projectId });
          expect(disabledAgain.enabled).toBe(false);
          expect(interruptedCalls).toHaveLength(2);
        }).pipe(Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);

it.effect(
  "projectHub.disable serializes quiescence under the lifecycle lock so a concurrent re-enable cannot have its new Coordinator run interrupted",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const path = yield* Path.Path;
        return path.join(
          NodeOS.tmpdir(),
          `t3-project-hub-disable-reenable-race-${NodeCrypto.randomUUID()}`,
        );
      }).pipe(Effect.provide(NodeServices.layer));

      const interruptedRunIds: Array<RunId> = [];
      let activeRunId: RunId | null = RunId.make("run-pre-disable");
      const waitEntered = yield* Deferred.make<RunId>();
      const releaseWait = yield* Deferred.make<void>();

      const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        interruptThread: () =>
          Effect.sync(() => {
            if (activeRunId === null) {
              return { type: "no_active_run" as const };
            }
            const target = activeRunId;
            interruptedRunIds.push(target);
            return {
              type: "interrupt_requested" as const,
              run: { id: target } as never,
              dispatch: { sequence: interruptedRunIds.length } as never,
            };
          }),
        waitForThread: (input) =>
          Effect.gen(function* () {
            const target = input.runId ?? activeRunId ?? RunId.make("run-unknown");
            yield* Deferred.succeed(waitEntered, target).pipe(Effect.ignore);
            yield* Deferred.await(releaseWait);
            if (activeRunId === target) {
              activeRunId = null;
            }
            return {
              threadId: input.threadId,
              run: { id: target, status: "interrupted" } as never,
              timedOut: false,
            };
          }),
        resumeQueuedRunsForThread: () => Effect.succeed(false),
      });

      const env = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(threadManagementLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const projectId = ProjectId.make("proj-coord-reenable-race");
          const coordinatorThreadId = ThreadId.make("thread-coord-reenable-race");

          yield* hub.enable({
            projectId,
            goal: "Serialize disable quiescence before re-enable",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
          });

          const memoryLockHeld = yield* Deferred.make<void>();
          const releaseMemoryLock = yield* Deferred.make<void>();
          const disabledConfigSignal = yield* Deferred.make<void>();

          const signalWatcher = yield* Effect.forkScoped(
            config.changes.pipe(
              Stream.filter(
                (signal) =>
                  signal.projectId === projectId &&
                  signal.area === "config" &&
                  !config.isEnabledSync(projectId),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.andThen(Deferred.succeed(disabledConfigSignal, undefined)),
            ),
          );
          yield* Effect.yieldNow;

          // Hold memory.withWriteLock so disable commits `enabled=false` and blocks in quiesceOnDisable.
          const memHolder = yield* Effect.forkScoped(
            memory.withWriteLock(() =>
              Deferred.succeed(memoryLockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseMemoryLock)),
              ),
            ),
          );
          yield* Deferred.await(memoryLockHeld);

          const disableFiber = yield* Effect.forkScoped(hub.disable({ projectId }));
          yield* Deferred.await(disabledConfigSignal);

          // Concurrent re-enable via updateConfig must wait until disable quiescence completes.
          const reenableFiber = yield* Effect.forkScoped(
            hub.updateConfig({ projectId, enabled: true }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  activeRunId = RunId.make("run-post-reenable");
                }),
              ),
            ),
          );
          yield* Effect.yieldNow;
          expect(reenableFiber.pollUnsafe()).toBeUndefined();
          expect(config.isEnabledSync(projectId)).toBe(false);

          // Releasing memory lock lets disable interrupt the pre-disable run, then wait for it to settle.
          yield* Deferred.succeed(releaseMemoryLock, undefined);
          const waitedRunId = yield* Deferred.await(waitEntered);
          expect(waitedRunId).toBe(RunId.make("run-pre-disable"));
          expect(disableFiber.pollUnsafe()).toBeUndefined();
          expect(reenableFiber.pollUnsafe()).toBeUndefined();

          // Once the pre-disable turn settles, disable finishes first and re-enable starts the new run safely.
          yield* Deferred.succeed(releaseWait, undefined);
          const disabled = yield* Fiber.join(disableFiber);
          const reenabled = yield* Fiber.join(reenableFiber);
          yield* Fiber.join(memHolder);
          yield* Fiber.join(signalWatcher);

          expect(disabled.enabled).toBe(false);
          expect(reenabled.enabled).toBe(true);
          expect(activeRunId).toBe(RunId.make("run-post-reenable"));
          expect(interruptedRunIds).toEqual([RunId.make("run-pre-disable")]);
        }).pipe(Effect.scoped, Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);

it.effect(
  "Orchestrator fences queued Hub-owned Coordinator delivery while disabled and resumes it on re-enable after waiting for the active turn to stop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const rootDir = yield* Effect.gen(function* () {
          const path = yield* Path.Path;
          return path.join(
            NodeOS.tmpdir(),
            `t3-project-hub-orchestrator-quiesce-${NodeCrypto.randomUUID()}`,
          );
        }).pipe(Effect.provide(NodeServices.layer));

        const cwd = yield* checkpointWorkspace("hub-disable-orchestrator-quiesce");
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "test-model" };
        const providerEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const startedTurns: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
        const secondTurnStarted = yield* Deferred.make<ProviderAdapter.ProviderAdapterTurnInput>();
        const interruptReceived =
          yield* Deferred.make<ProviderAdapter.ProviderAdapterInterruptInput>();

        const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: (input) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              return {
                instanceId,
                driver,
                providerSessionId: input.providerSessionId,
                providerSession: {
                  id: input.providerSessionId,
                  driver,
                  providerInstanceId: instanceId,
                  status: "ready",
                  cwd,
                  model: modelSelection.model,
                  capabilities: CodexProviderCapabilities,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
                events: Stream.fromQueue(providerEvents),
                ensureThread: ({ threadId }) =>
                  Effect.succeed({
                    id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: { driver, nativeId: "native-coord", strength: "strong" },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  }),
                resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    startedTurns.push(turn);
                    if (startedTurns.length === 2) {
                      yield* Deferred.succeed(secondTurnStarted, turn).pipe(Effect.ignore);
                    }
                    yield* Queue.offer(providerEvents, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                        providerThreadId: turn.providerThread.id,
                        nodeId: turn.rootNodeId,
                        runAttemptId: turn.attemptId,
                        nativeTurnRef: {
                          driver,
                          nativeId: `native:${turn.attemptId}`,
                          strength: "strong",
                        },
                        ordinal: turn.providerTurnOrdinal,
                        status: "running",
                        startedAt: now,
                        completedAt: null,
                      },
                    });
                  }),
                steerTurn: () => Effect.die("unused"),
                interruptTurn: (interrupt) =>
                  Deferred.succeed(interruptReceived, interrupt).pipe(Effect.asVoid),
                respondToRuntimeRequest: () => Effect.die("unused"),
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              };
            }),
        };

        const projectId = ProjectId.make("proj-orch-quiesce");
        const coordinatorThreadId = ThreadId.make("thread-orch-coord");

        const hubDbLayer = ProjectHubDb.layerMemory(rootDir).pipe(
          Layer.provideMerge(NodeServices.layer),
        );
        const hubConfigLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(hubDbLayer));
        const hubInboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(hubConfigLayer));
        const hubFeedersLayer = ProjectHubEventFeeders.layer.pipe(
          Layer.provideMerge(hubInboxLayer),
          Layer.provide(NodePlatformCrypto.layer),
        );
        const replayLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "hub-disable-orchestrator-quiesce" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ).pipe(Layer.provide(hubFeedersLayer));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;

            yield* config.upsert({
              projectId,
              enabled: true,
              goal: "Fence queued Hub turns while disabled",
              coordinatorThreadId,
            });

            const running1 = yield* Effect.forkScoped(
              orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "provider-turn.updated" && event.payload.status === "running",
                ),
                Stream.take(1),
                Stream.runDrain,
              ),
            );
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create-coord"),
              threadId: coordinatorThreadId,
              projectId,
              title: "Project Coordinator",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
              createdBy: "system",
              creationSource: "server",
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("coord-wake-1"),
              threadId: coordinatorThreadId,
              messageId: MessageId.make("msg-coord-wake-1"),
              text: "First Hub wake",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "system",
              creationSource: "server",
            });
            yield* worker.drain();
            yield* Fiber.join(running1);

            // Queue a second Hub-owned Coordinator wake behind the active turn.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("coord-wake-2"),
              threadId: coordinatorThreadId,
              messageId: MessageId.make("msg-coord-wake-2"),
              text: "Second Hub wake queued behind active turn",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "system",
              creationSource: "server",
            });
            yield* worker.drain();

            const beforeDisable = yield* orchestrator.getThreadProjection(coordinatorThreadId);
            expect(beforeDisable.runs.map((run) => run.status)).toEqual(["running", "queued"]);
            const activeRun = beforeDisable.runs[0]!;
            const queuedRun = beforeDisable.runs[1]!;
            const activeProviderTurn = beforeDisable.providerTurns[0]!;

            // Disable the Hub and interrupt the active run.
            yield* config.updateExisting({ projectId, enabled: false });
            const interruptedEvent = yield* Effect.forkScoped(
              orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === activeRun.id &&
                    event.payload.status === "interrupted",
                ),
                Stream.take(1),
                Stream.runDrain,
              ),
            );
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("interrupt-coord-disable"),
              threadId: coordinatorThreadId,
              runId: activeRun.id,
              reason: "Project Hub was turned off.",
            });

            // Drain the interrupt effect, wait for adapter.interruptTurn, then emit the provider's interrupted turn event.
            const drainInterrupt = yield* Effect.forkScoped(worker.drain());
            yield* Deferred.await(interruptReceived);
            // Turn is still running until provider reports interrupted.
            const midInterrupt = yield* orchestrator.getThreadProjection(coordinatorThreadId);
            expect(midInterrupt.runs[0]!.status).toBe("running");

            const interruptedAt = yield* DateTime.now;
            yield* Queue.offer(providerEvents, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...activeProviderTurn,
                status: "interrupted",
                completedAt: interruptedAt,
              },
            });
            yield* Queue.offer(providerEvents, {
              type: "turn.terminal",
              driver,
              providerThreadId: activeProviderTurn.providerThreadId,
              providerTurnId: activeProviderTurn.id,
              runOrdinal: activeRun.ordinal,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(interruptedEvent);
            yield* Fiber.join(drainInterrupt);
            yield* worker.drain();

            // While disabled, the queued Hub-owned run MUST stay queued (fenced) and MUST NOT start.
            const whileDisabled = yield* orchestrator.getThreadProjection(coordinatorThreadId);
            expect(whileDisabled.runs.map((run) => run.status)).toEqual(["interrupted", "queued"]);
            expect(whileDisabled.runs[1]!.id).toBe(queuedRun.id);
            expect(startedTurns).toHaveLength(1);

            // Startup/manual queue recovery while disabled must also keep the Hub-owned run fenced.
            yield* orchestrator.resumeQueuedRunsForThread(coordinatorThreadId);
            yield* worker.drain();
            expect(startedTurns).toHaveLength(1);
            expect(
              (yield* orchestrator.getThreadProjection(coordinatorThreadId)).runs[1]!.status,
            ).toBe("queued");

            // Re-enabling the Hub and nudging resumeQueuedRunsForThread starts the preserved queued run!
            yield* config.updateExisting({ projectId, enabled: true });
            const resumed = yield* orchestrator.resumeQueuedRunsForThread(coordinatorThreadId);
            expect(resumed).toBe(true);
            yield* worker.drain();
            const secondTurn = yield* Deferred.await(secondTurnStarted);
            expect(secondTurn.runId).toBe(queuedRun.id);
            expect(startedTurns).toHaveLength(2);
          }).pipe(
            Effect.scoped,
            Effect.provide(Layer.mergeAll(replayLayer, hubFeedersLayer, NodeServices.layer)),
          ),
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(rootDir, { recursive: true, force: true });
          }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
        );
      }),
    ),
);

it.effect(
  "projectHub.disable serializes the disabled write and active-run snapshot with the Coordinator thread lock, fails explicitly on waitForThread timeout, and retries queued-run resume on re-enable",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const path = yield* Path.Path;
        return path.join(NodeOS.tmpdir(), `t3-project-hub-r3-quiesce-${NodeCrypto.randomUUID()}`);
      }).pipe(Effect.provide(NodeServices.layer));

      const threadSemaphore = yield* Semaphore.make(1);
      let threadLockHeld = false;
      let activeRunId: RunId | null = null;
      let waitTimedOut = false;
      let resumeAttempts = 0;
      let failFirstResume = true;
      const interruptedRunIds: Array<RunId | undefined> = [];
      let waitSawThreadLockHeld = false;

      const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        withThreadLock: (_threadId, effect) =>
          threadSemaphore.withPermits(1)(
            Effect.acquireUseRelease(
              Effect.sync(() => {
                threadLockHeld = true;
              }),
              () => effect,
              () =>
                Effect.sync(() => {
                  threadLockHeld = false;
                }),
            ),
          ),
        getActiveRunId: () => Effect.sync(() => activeRunId),
        interruptThread: (input) =>
          Effect.sync(() => {
            interruptedRunIds.push(input.runId);
            const target = input.runId ?? activeRunId;
            if (target == null) {
              return { type: "no_active_run" as const };
            }
            return {
              type: "interrupt_requested" as const,
              run: { id: target } as never,
              dispatch: { sequence: interruptedRunIds.length } as never,
            };
          }),
        waitForThread: (input) =>
          Effect.sync(() => {
            waitSawThreadLockHeld = threadLockHeld;
            const target = input.runId ?? activeRunId ?? RunId.make("run-unknown");
            if (!waitTimedOut && activeRunId === target) {
              activeRunId = null;
            }
            return {
              threadId: input.threadId,
              run: {
                id: target,
                status: waitTimedOut ? "running" : "interrupted",
              } as never,
              timedOut: waitTimedOut,
            };
          }),
        resumeQueuedRunsForThread: () =>
          Effect.suspend(() => {
            resumeAttempts += 1;
            if (failFirstResume && resumeAttempts === 1) {
              return Effect.fail(new Error("transient projection failure") as never);
            }
            return Effect.succeed(true);
          }),
      });

      const env = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(threadManagementLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const projectId = ProjectId.make("proj-r3-quiesce");
          const coordinatorThreadId = ThreadId.make("thread-r3-quiesce");

          yield* hub.enable({
            projectId,
            goal: "Verify R3 disable/enable invariants",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({ projectId, coordinatorThreadId });

          // P1: Hold the thread lock as queue promotion would after reading enabled=true.
          // Disable must wait for the lock before committing disabled + snapshotting activeRunId,
          // then release the thread lock before calling waitForThread.
          const promoHoldingLock = yield* Deferred.make<void>();
          const releasePromo = yield* Deferred.make<void>();
          const promotedRunId = RunId.make("run-promoted-during-disable");
          const promoFiber = yield* Effect.forkChild(
            threadSemaphore.withPermits(1)(
              Effect.gen(function* () {
                threadLockHeld = true;
                yield* Deferred.succeed(promoHoldingLock, undefined);
                yield* Deferred.await(releasePromo);
                activeRunId = promotedRunId;
                threadLockHeld = false;
              }),
            ),
          );
          yield* Deferred.await(promoHoldingLock);

          const disableFiber = yield* Effect.forkChild(hub.disable({ projectId }));
          yield* Effect.yieldNow;
          // While queue promotion holds the thread lock, disable has not yet flipped enabled=false.
          expect(config.isEnabledSync(projectId)).toBe(true);

          yield* Deferred.succeed(releasePromo, undefined);
          yield* Fiber.join(promoFiber);
          const disabled = yield* Fiber.join(disableFiber);
          expect(disabled.enabled).toBe(false);
          expect(interruptedRunIds).toEqual([promotedRunId]);
          expect(waitSawThreadLockHeld).toBe(false);
          expect(activeRunId).toBeNull();

          // P2-2: Transient resumeQueuedRunsForThread failure on enable can be retried on an already-enabled Hub.
          resumeAttempts = 0;
          failFirstResume = true;
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          expect(resumeAttempts).toBe(1);
          expect(config.isEnabledSync(projectId)).toBe(true);
          // Retrying enable on the already-enabled Hub invokes resumeQueuedRunsForThread again.
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          expect(resumeAttempts).toBe(2);

          // P2-1: When waitForThread times out, disable fails explicitly with ProjectHubConflictError
          // instead of silently succeeding while the Coordinator turn is still active.
          activeRunId = RunId.make("run-stuck-coordinator");
          waitTimedOut = true;
          const timeoutError = yield* Effect.flip(hub.disable({ projectId }));
          expect(timeoutError._tag).toBe("ProjectHubConflictError");
          expect(config.isEnabledSync(projectId)).toBe(false);
        }).pipe(Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);
