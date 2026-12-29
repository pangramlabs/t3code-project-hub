import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ServerCommand as OrchestrationCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as GitManager from "../../../git/GitManager.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../../testkit/PullRequestFixtures.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectHubConfigService from "../../../projectHub/ProjectHubConfigService.ts";
import { ProjectHubStorageError } from "../../../projectHub/ProjectHubErrors.ts";
import {
  GraphiteCliRunner,
  type GraphiteCliCommandInput,
  type GraphiteCliCommandResult,
} from "../../../projectHub/graphiteStackCli.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { ServerConfig } from "../../../config.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { PullRequestsToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

interface HarnessOptions {
  readonly thread?: PullRequestTestThread | null;
  readonly project?: OrchestrationProjectShell | null;
  readonly reject?: (command: OrchestrationCommand) => string | null;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly generate?: (
    input: PullRequestRef,
  ) => Effect.Effect<
    PullRequestReviewGuideResult & { started: boolean },
    PullRequestOperationError
  >;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly managedPolicy?: Parameters<typeof ServerSettings.layerTest>[1];
  readonly hubConfig?: {
    readonly enabled: boolean;
    readonly prStackCli?: "default" | "graphite";
  } | null;
  readonly hubConfigError?: ProjectHubStorageError;
  readonly graphiteRunner?: (input: GraphiteCliCommandInput) => GraphiteCliCommandResult;
  readonly workspaceFolders?: ReadonlyArray<WorkspaceFolders.ThreadFolder>;
}

const NO_GUIDE: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: "head-1" };

const makeHarness = Effect.fn("makePullRequestsToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const guideRequests = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const thread = options.thread === undefined ? makeThread([]) : options.thread;
  const project = options.project === undefined ? makeProject() : options.project;
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const rejection = options.reject?.(command) ?? null;
      if (rejection !== null)
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: rejection,
        });
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      return { sequence: 1, storedEvents: [] };
    });
  const layerDependencies = Layer.mergeAll(
    Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
    Layer.mock(PullRequestWatchService.PullRequestWatchService)({}),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeed(Option.fromNullishOr(project)),
      listShells: () => Effect.succeed(options.projects ?? (project ? [project] : [])),
    }),
    Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({
      get: () => Effect.succeed(NO_GUIDE),
      generate: (input) =>
        Ref.update(guideRequests, (recorded) => [...recorded, input]).pipe(
          Effect.andThen(
            options.generate?.(input) ??
              Effect.succeed({
                ...NO_GUIDE,
                run: {
                  _tag: "Running" as const,
                  headSha: "head-1",
                  startedAt: "2026-10-11T00:00:00.000Z",
                },
                started: true,
              }),
          ),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.succeed(id === thread?.id ? v2PullRequestThread(thread) : null),
      dispatch,
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      pollsChecks: () => false,
      linkStack: () => Effect.succeed(null),
      addressedProject: () => Effect.succeed(project ?? undefined),
      withSharedProjectReads: (effect) => effect,
      ...options.pullRequests,
    }),
    Layer.mock(GitManager.GitManager)({
      pullRequestDetail: ({ reference }) =>
        options.pullRequests?.detail?.({ ...reference, allowStale: false }) ??
        Effect.die("pullRequests.detail is not mocked"),
      pullRequestRead: ({ reference, diff }) =>
        Effect.gen(function* () {
          const detail = yield* (
            options.pullRequests?.detail?.({
              ...reference,
              allowStale: false,
            }) ?? Effect.die("pullRequests.detail is not mocked")
          );
          const activity = yield* (
            options.pullRequests?.activity?.(reference, "conversation") ??
            Effect.die("pullRequests.activity is not mocked")
          );
          const diffResult =
            diff === undefined
              ? Option.none()
              : Option.some(
                  yield* (
                    options.pullRequests?.diff?.({
                      ...reference,
                      ...(diff.cursor === undefined ? {} : { cursor: diff.cursor }),
                    }) ?? Effect.die("pullRequests.diff is not mocked")
                  ),
                );
          return { detail, activity, diff: diffResult };
        }),
      branchPullRequest: () => Effect.succeed(null),
      ...options.git,
    }),
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({
      forThread: () =>
        Effect.succeed({
          folders:
            options.workspaceFolders ??
            (project?.trackedFolders ?? []).map((folder) => ({
              name: folder.name,
              path: folder.path,
              isGitRepository: true,
            })),
          extraRoots: [],
        }),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    NodeServices.layer,
    ServerSettings.layerTest({}, options.managedPolicy),
    McpToolAccessTestkit.liveThreadsLayer,
    ...(options.hubConfig === undefined && options.hubConfigError === undefined
      ? []
      : (() => {
          const hubConfig = options.hubConfig ?? null;
          const hubConfigError = options.hubConfigError;
          return [
            Layer.mock(ProjectHubConfigService.ProjectHubConfigService)({
              get: () =>
                hubConfigError !== undefined
                  ? Effect.fail(hubConfigError)
                  : Effect.succeed(
                      hubConfig === null
                        ? null
                        : ({
                            projectId: PROJECT_ID,
                            enabled: hubConfig.enabled,
                            prStackCli: hubConfig.prStackCli ?? "default",
                          } as never),
                    ),
              isEnabledSync: () => hubConfig?.enabled === true,
              getHubExposureStateSync: () =>
                hubConfig === null ? "unconfigured" : hubConfig.enabled ? "enabled" : "disabled",
              findEnabledProjectByCoordinatorThreadSync: () => null,
              getMaxWakesPerHourSync: () => 50,
              getLifecycleVersionSync: () => 0,
            }),
          ];
        })()),
    ...(options.graphiteRunner === undefined
      ? []
      : [
          Layer.succeed(GraphiteCliRunner, {
            run: (input) => Effect.sync(() => options.graphiteRunner!(input)),
          }),
        ]),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-pr-handlers-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  return { commands, guideRequests, call };
});

describe("source control tools", () => {
  const branchThread = {
    ...makeThread([]),
    worktreePath: "/workspace/worktree",
    branchPullRequest: {
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      url: "https://github.com/t3tools/t3code/pull/42",
    },
  };
  const detail = {
    title: "Add tools",
    body: "Adds tools.",
    state: "open",
    isDraft: false,
    visibility: "private",
    author: null,
    headBranch: "tools",
    baseBranch: "main",
    headSha: "abc123",
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    labels: [],
    reviewers: [],
    checks: [
      { name: "CI", status: "success", description: null, url: null },
      { name: "Lint", status: "failure", description: null, url: null },
      { name: "E2E", status: "cancelled", description: null, url: null },
      { name: "Deploy", status: "pending", description: null, url: null },
      {
        name: "Approval",
        status: "action-required",
        description: null,
        url: null,
        placeholder: true,
      },
      { name: "Docs", status: "skipped", description: null, url: null },
    ],
  } as unknown as PullRequestDetail;
  const reviewThread = (id: string, isResolved: boolean) => ({
    id,
    path: "a.ts",
    line: 1,
    side: "right" as const,
    isResolved,
    isOutdated: false,
    comments: [],
  });
  const activity: PullRequestActivity = {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [reviewThread("open-thread", false), reviewThread("done-thread", true)],
    commits: [],
  };

  it.effect(
    "reads non-empty top-level PR review bodies via include=['reviews'], filters empty approvals, and pages cleanly",
    () =>
      Effect.gen(function* () {
        const longBody = "Out-of-diff finding: " + "x".repeat(20_000);
        const reviewActivity: PullRequestActivity = {
          comments: [
            {
              id: "issue-1",
              kind: "issue-comment",
              author: { login: "alice", name: null, avatarUrl: null },
              body: "Ordinary PR comment",
              createdAt: "2026-12-04T01:00:00Z",
              url: "https://github.com/t3tools/t3code/pull/42#issuecomment-1",
              path: null,
              reviewState: null,
            },
            {
              id: "PRR_empty",
              kind: "review",
              author: { login: "lgtm-user", name: null, avatarUrl: null },
              body: "   ",
              createdAt: "2026-12-04T02:00:00Z",
              url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-10",
              path: null,
              reviewState: "APPROVED",
              commitId: "sha-empty",
            },
            {
              id: "PRR_findings_1",
              kind: "review",
              author: { login: "macroscope", name: null, avatarUrl: null },
              body: longBody,
              createdAt: "2026-12-04T03:00:00Z",
              url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-11",
              path: null,
              reviewState: "COMMENTED",
              commitId: "sha-111",
            },
            {
              id: "inline-1",
              kind: "review-comment",
              author: { login: "macroscope", name: null, avatarUrl: null },
              body: "Inline diff remark",
              createdAt: "2026-12-04T03:01:00Z",
              url: "https://github.com/t3tools/t3code/pull/42#discussion_r1",
              path: "a.ts",
              reviewState: null,
            },
            {
              id: "PRR_findings_2",
              kind: "review",
              author: { login: "reviewer", name: null, avatarUrl: null },
              body: "Second review summary: " + "y".repeat(20_000),
              createdAt: "2026-12-04T03:45:00Z",
              url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-12",
              path: null,
              reviewState: "CHANGES_REQUESTED",
            },
          ],
          commentCount: 5,
          commentsTruncated: false,
          reviewThreads: [reviewThread("open-thread", false)],
          commits: [],
        };
        let commentsTruncated = false;
        let reviewsTruncated = false;
        let reviewThreadsTruncated = false;
        let currentComments = [...reviewActivity.comments];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.sync(() => ({
                ...reviewActivity,
                comments: currentComments,
                commentsTruncated,
                reviewsTruncated,
                reviewThreadsTruncated,
              })),
          },
        });

        const first = yield* harness.call("pull_request_read", { include: ["reviews"] });
        expect(first.conversation?.reviewThreads).toBeUndefined();
        expect(first.conversation?.comments).toBeUndefined();
        expect(first.conversation?.truncated).toBe(false);
        expect(first.conversation?.reviews).toEqual([
          {
            id: "PRR_findings_1",
            author: "macroscope",
            body: longBody,
            state: "COMMENTED",
            submittedAt: "2026-12-04T03:00:00Z",
            commitId: "sha-111",
            url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-11",
          },
        ]);
        expect(first.conversation?.nextCursor).toEqual(expect.any(String));

        // Clearing an earlier review's body between pages must not shift indices and skip unread reviews.
        currentComments = currentComments.map((comment) =>
          comment.id === "PRR_findings_1" ? { ...comment, body: "" } : comment,
        );
        // Same-timestamp review tie-breaks cleanly by id after PRR_findings_2.
        currentComments.push({
          id: "PRR_findings_3",
          kind: "review",
          author: { login: "reviewer2", name: null, avatarUrl: null },
          body: "Third review same timestamp: " + "z".repeat(20_000),
          createdAt: "2026-12-04T03:45:00Z",
          url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-13",
          path: null,
          reviewState: "COMMENTED",
        });

        const second = yield* harness.call("pull_request_read", {
          cursor: first.conversation!.nextCursor!,
        });
        expect(second.conversation?.reviewThreads).toBeUndefined();
        expect(second.conversation?.comments).toBeUndefined();
        expect(second.conversation?.reviews).toEqual([
          {
            id: "PRR_findings_2",
            author: "reviewer",
            body: "Second review summary: " + "y".repeat(20_000),
            state: "CHANGES_REQUESTED",
            submittedAt: "2026-12-04T03:45:00Z",
            commitId: null,
            url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-12",
          },
        ]);
        expect(second.conversation?.nextCursor).toEqual(expect.any(String));

        const third = yield* harness.call("pull_request_read", {
          cursor: second.conversation!.nextCursor!,
        });
        expect(third.conversation?.reviews).toEqual([
          {
            id: "PRR_findings_3",
            author: "reviewer2",
            body: "Third review same timestamp: " + "z".repeat(20_000),
            state: "COMMENTED",
            submittedAt: "2026-12-04T03:45:00Z",
            commitId: null,
            url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-13",
          },
        ]);
        expect(third.conversation?.nextCursor).toBeNull();

        // Legacy cursors without `reviews` or with numeric review offset remain backward-compatible.
        const legacyCommentCursor = Base64Url.encode(
          JSON.stringify({ threads: null, comments: 0, includeResolved: false }),
        );
        const legacyCommentPage = yield* harness.call("pull_request_read", {
          cursor: legacyCommentCursor,
        });
        expect(legacyCommentPage.conversation?.reviews).toBeUndefined();
        expect(legacyCommentPage.conversation?.comments?.length).toBeGreaterThan(0);

        // Legacy numeric review cursors keep provider order across pages even when same-timestamp
        // reviews have IDs that sort differently from provider order (never skipping or repeating).
        currentComments = [
          {
            id: "PRR_z_first_in_provider",
            kind: "review",
            author: { login: "bot-z", name: null, avatarUrl: null },
            body: "Provider first same timestamp: " + "a".repeat(20_000),
            createdAt: "2026-12-04T04:00:00Z",
            url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-20",
            path: null,
            reviewState: "COMMENTED",
          },
          {
            id: "PRR_a_second_in_provider",
            kind: "review",
            author: { login: "bot-a", name: null, avatarUrl: null },
            body: "Provider second same timestamp: " + "b".repeat(20_000),
            createdAt: "2026-12-04T04:00:00Z",
            url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-21",
            path: null,
            reviewState: "COMMENTED",
          },
          {
            id: "PRR_m_third_in_provider",
            kind: "review",
            author: { login: "bot-m", name: null, avatarUrl: null },
            body: "Provider third later timestamp: " + "c".repeat(20_000),
            createdAt: "2026-12-04T04:05:00Z",
            url: "https://github.com/t3tools/t3code/pull/42#pullrequestreview-22",
            path: null,
            reviewState: "CHANGES_REQUESTED",
          },
        ];
        const legacyNumericCursor = Base64Url.encode(
          JSON.stringify({ threads: null, reviews: 1, comments: null, includeResolved: false }),
        );
        const legacyReviewPage2 = yield* harness.call("pull_request_read", {
          cursor: legacyNumericCursor,
        });
        expect(legacyReviewPage2.conversation?.reviews?.map((review) => review.id)).toEqual([
          "PRR_a_second_in_provider",
        ]);
        expect(legacyReviewPage2.conversation?.nextCursor).toEqual(expect.any(String));
        const legacyReviewPage3 = yield* harness.call("pull_request_read", {
          cursor: legacyReviewPage2.conversation!.nextCursor!,
        });
        expect(legacyReviewPage3.conversation?.reviews?.map((review) => review.id)).toEqual([
          "PRR_m_third_in_provider",
        ]);
        expect(legacyReviewPage3.conversation?.nextCursor).toBeNull();

        // Fresh reads still start keyset pagination sorted by (createdAt, id).
        const freshSortedPage1 = yield* harness.call("pull_request_read", {
          include: ["reviews"],
        });
        expect(freshSortedPage1.conversation?.reviews?.map((review) => review.id)).toEqual([
          "PRR_a_second_in_provider",
        ]);
        const freshSortedPage2 = yield* harness.call("pull_request_read", {
          cursor: freshSortedPage1.conversation!.nextCursor!,
        });
        expect(freshSortedPage2.conversation?.reviews?.map((review) => review.id)).toEqual([
          "PRR_z_first_in_provider",
        ]);
        const freshSortedPage3 = yield* harness.call("pull_request_read", {
          cursor: freshSortedPage2.conversation!.nextCursor!,
        });
        expect(freshSortedPage3.conversation?.reviews?.map((review) => review.id)).toEqual([
          "PRR_m_third_in_provider",
        ]);
        expect(freshSortedPage3.conversation?.nextCursor).toBeNull();

        // Issue-comment or inline-thread truncation must not falsely mark a reviews-only read truncated,
        // while preserving unresolvedThreads / unresolvedThreadsTruncated accurately.
        commentsTruncated = true;
        reviewThreadsTruncated = true;
        reviewsTruncated = false;
        const commentsOnlyTruncated = yield* harness.call("pull_request_read", {
          include: ["reviews"],
        });
        expect(commentsOnlyTruncated.conversation?.truncated).toBe(false);
        expect(commentsOnlyTruncated.unresolvedThreads).toBe(1);
        expect(commentsOnlyTruncated.unresolvedThreadsTruncated).toBe(true);

        reviewsTruncated = true;
        const reviewsTruncatedRead = yield* harness.call("pull_request_read", {
          include: ["reviews"],
        });
        expect(reviewsTruncatedRead.conversation?.truncated).toBe(true);
      }),
  );

  it.effect("returns empty reviews cleanly when no non-empty top-level reviews exist", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () => Effect.succeed(activity),
        },
      });
      const result = yield* harness.call("pull_request_read", { include: ["reviews"] });
      expect(result.conversation).toEqual({
        reviews: [],
        truncated: false,
        nextCursor: null,
      });
    }),
  );

  it.effect(
    "surfaces actionable errors on pull_request_read, pull_request_create, and pull_request_update without leaking credentials",
    () =>
      Effect.gen(function* () {
        let nextDetailError: PullRequestUnavailableError | PullRequestOperationError =
          new PullRequestUnavailableError({
            reason: "cli-unauthenticated",
            provider: SourceControlProviderKind.make("github"),
            cause: { detail: "HTTP 401 Authorization: Bearer ghp_SECRET_DETAIL_TOKEN_999" },
          });
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.fail(nextDetailError),
            update: () => Effect.void,
            setLabels: () =>
              Effect.fail(
                new PullRequestOperationError({
                  operation: "setLabels",
                  detail:
                    "403 Resource not accessible by integration (token ghp_OP_DETAIL_SECRET_555)",
                  cause: new Error("upstream body Bearer ghp_OP_CAUSE_SECRET_666"),
                }),
              ),
          },
          git: {
            createPullRequest: (input) =>
              Effect.succeed({
                status: "created" as const,
                url: "https://github.com/t3tools/t3code/pull/99",
                number: 99,
                baseBranch: "main",
                headBranch: "tools",
                title: input.title,
              }),
          },
        });

        // repository without number is rejected clearly rather than silently ignored.
        const repoOnly = yield* harness
          .call("pull_request_read", { repository: "t3tools/t3code" })
          .pipe(Effect.flip);
        expect(repoOnly._tag).toBe("PullRequestForgeError");
        expect(repoOnly.message).toContain("repository");
        expect(repoOnly.message).toContain("number");

        // Auth diagnostics return safe provider-specific remediation and NEVER echo raw cause.detail/message.
        const ghAuthError = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(ghAuthError._tag).toBe("PullRequestForgeError");
        expect(ghAuthError.message).toContain("gh auth login");
        expect(ghAuthError.message).not.toContain("ghp_SECRET_DETAIL_TOKEN_999");

        nextDetailError = new PullRequestUnavailableError({
          reason: "cli-unauthenticated",
          provider: SourceControlProviderKind.make("gitcafe"),
          cause: new Error("HTTP 401 Bearer cafe_SECRET_MSG_TOKEN_888"),
        });
        const gitCafeAuthError = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(gitCafeAuthError._tag).toBe("PullRequestForgeError");
        expect(gitCafeAuthError.message).toContain("cafe auth login");
        expect(gitCafeAuthError.message).not.toContain("cafe_SECRET_MSG_TOKEN_888");

        nextDetailError = new PullRequestUnavailableError({
          reason: "cli-unauthenticated",
          cause: {
            detail: "Bearer SECRET_GENERIC_DETAIL_111",
            message: "Bearer SECRET_GENERIC_MSG_222",
          },
        });
        const genericAuthError = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(genericAuthError._tag).toBe("PullRequestForgeError");
        expect(genericAuthError.message).toContain("credentials");
        expect(genericAuthError.message).not.toContain("SECRET_GENERIC_DETAIL_111");
        expect(genericAuthError.message).not.toContain("SECRET_GENERIC_MSG_222");

        // PullRequestOperationError NEVER echoes raw upstream response text or nested causes.
        nextDetailError = new PullRequestOperationError({
          operation: "detail",
          detail: "HTTP 500 echoed Authorization: Bearer cafe_SECRET_OP_DETAIL_777",
          cause: { detail: "Bearer cafe_SECRET_OP_CAUSE_888" },
        });
        const opFailure = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(opFailure._tag).toBe("PullRequestForgeError");
        expect(opFailure.message).toContain('Pull request operation "detail" failed on the forge');
        expect(opFailure.message).not.toContain("cafe_SECRET_OP_DETAIL_777");
        expect(opFailure.message).not.toContain("cafe_SECRET_OP_CAUSE_888");

        nextDetailError = new PullRequestOperationError({
          operation: "detail",
          reason: "not-found",
          detail: "HTTP 404 echoed token cafe_SECRET_NOTFOUND_999",
          cause: new Error("nested cafe_SECRET_NOTFOUND_CAUSE_000"),
        });
        const notFoundFailure = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(notFoundFailure._tag).toBe("PullRequestForgeError");
        expect(notFoundFailure.message).toContain(
          "Pull request or repository was not found on the forge.",
        );
        expect(notFoundFailure.message).not.toContain("cafe_SECRET_NOTFOUND_999");
        expect(notFoundFailure.message).not.toContain("cafe_SECRET_NOTFOUND_CAUSE_000");

        // pull_request_create accepts omitted body (defaults to empty string).
        const created = yield* harness.call("pull_request_create", { title: "Quick fix" });
        expect(created).toMatchObject({ number: 99, created: true });

        // pull_request_update reports already-applied fields when a later mutation fails,
        // using server-authored error text without echoing raw upstream operation detail.
        const partial = yield* harness
          .call("pull_request_update", { title: "Updated", addLabels: ["bug"] })
          .pipe(Effect.flip);
        expect(partial._tag).toBe("PullRequestForgeError");
        expect(partial.message).toContain("Updated title");
        expect(partial.message).toContain("addLabels");
        expect(partial.message).toContain('Pull request operation "setLabels" failed on the forge');
        expect(partial.message).not.toContain("ghp_OP_DETAIL_SECRET_555");
        expect(partial.message).not.toContain("ghp_OP_CAUSE_SECRET_666");

        // First-step failure still names the failed step, and multi-label removeLabels warns about partial batch removals.
        const multiRemove = yield* harness
          .call("pull_request_update", { removeLabels: ["wip", "needs-triage"] })
          .pipe(Effect.flip);
        expect(multiRemove._tag).toBe("PullRequestForgeError");
        expect(multiRemove.message).toContain("removeLabels");
        expect(multiRemove.message).toContain("re-read PR labels");
        expect(multiRemove.message).toContain(
          'Pull request operation "setLabels" failed on the forge',
        );
        expect(multiRemove.message).not.toContain("ghp_OP_DETAIL_SECRET_555");

        const singleRemove = yield* harness
          .call("pull_request_update", { removeLabels: ["wip"] })
          .pipe(Effect.flip);
        expect(singleRemove._tag).toBe("PullRequestForgeError");
        expect(singleRemove.message).toContain("removeLabels");
        expect(singleRemove.message).not.toContain("re-read PR labels");

        // Missing project remote tells the caller to configure a git remote rather than recommending an impossible retry,
        // including on default reads with no number and no branch PR.
        const noRemote = yield* makeHarness({
          project: { ...makeProject(), repositoryIdentity: null },
        });
        const missingRemoteDefault = yield* noRemote
          .call("pull_request_read", {})
          .pipe(Effect.flip);
        expect(missingRemoteDefault._tag).toBe("PullRequestForgeError");
        expect(missingRemoteDefault.message).toContain("Configure a supported git remote");

        const missingRemote = yield* noRemote
          .call("pull_request_read", { number: 42 })
          .pipe(Effect.flip);
        expect(missingRemote._tag).toBe("PullRequestForgeError");
        expect(missingRemote.message).toContain("Configure a supported git remote");
        expect(missingRemote.message).not.toContain("repository");
        expect(missingRemote.message).not.toContain("url");

        const missingRemoteWithRepo = yield* noRemote
          .call("pull_request_read", { repository: "t3tools/t3code", number: 42 })
          .pipe(Effect.flip);
        expect(missingRemoteWithRepo._tag).toBe("PullRequestForgeError");
        expect(missingRemoteWithRepo.message).toContain("Configure a supported git remote");

        // Unsupported host on default read reports unsupported provider rather than asking for a PR number.
        const unsupportedHost = yield* makeHarness({
          project: {
            ...makeProject(),
            repositoryIdentity: {
              canonicalKey: "git.example.com/acme/repo",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://git.example.com/acme/repo.git",
              },
              provider: SourceControlProviderKind.make("unknown"),
            },
          },
        });
        const unsupportedDefault = yield* unsupportedHost
          .call("pull_request_read", {})
          .pipe(Effect.flip);
        expect(unsupportedDefault._tag).toBe("PullRequestForgeError");
        expect(unsupportedDefault.message).toContain("without a supported pull request provider");

        // Known host without a default repository slug recommends passing repository + number.
        const hostOnly = yield* makeHarness({
          project: {
            ...makeProject(),
            repositoryIdentity: {
              canonicalKey: "github.com",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/",
              },
              provider: SourceControlProviderKind.make("github"),
            },
          },
        });
        const missingRepoOnKnownHost = yield* hostOnly
          .call("pull_request_read", { number: 42 })
          .pipe(Effect.flip);
        expect(missingRepoOnKnownHost._tag).toBe("PullRequestForgeError");
        expect(missingRepoOnKnownHost.message).toContain("repository");
        expect(missingRepoOnKnownHost.message).toContain("number");
      }),
  );

  it("documents the reviews section in pull_request_read schema", () => {
    const schema = Tool.getJsonSchema(PullRequestsToolkit.tools.pull_request_read) as {
      readonly description?: string;
      readonly properties: Readonly<Record<string, { readonly description?: string }>>;
    };
    expect(JSON.stringify(schema)).toContain("reviews");
    expect(schema.properties).toHaveProperty("number");
  });
});

describe("pull_request_create with Hub prStackCli preference", () => {
  it.effect(
    "routes pull_request_create through gt, updates title/body, links PR to thread, and returns normalized graphiteUrl",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const worktree = yield* fs.makeTempDirectoryScoped();
        const gitDir = path.join(worktree, ".git");
        yield* fs.makeDirectory(gitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(gitDir, ".graphite_repo_config"),
          JSON.stringify({ trunk: "main" }),
        );

        const gtCalls: Array<GraphiteCliCommandInput> = [];
        const updatedCalls: Array<{
          readonly title?: string | undefined;
          readonly body?: string | undefined;
        }> = [];
        let gitCreateCalled = false;
        let listCount = 0;

        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/stack-top", worktreePath: worktree },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: (input) => {
            gtCalls.push(input);
            if (input.command === "gt" && input.args[0] === "--version") {
              return { stdout: "1.8.7\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--git-common-dir") {
              return { stdout: `${gitDir}\n`, stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--abbrev-ref") {
              return { stdout: "feat/stack-top\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "track") {
              return { stdout: "Tracked\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "submit") {
              return {
                stdout: "https://app.graphite.com/github/pr/T3Tools/T3Code/4029\n",
                stderr: "WARNING: trunk out of sync\n",
                exitCode: 0,
              };
            }
            return { stdout: "", stderr: "unexpected", exitCode: 1 };
          },
          git: {
            branchPullRequest: ({ branch }) => {
              listCount += 1;
              return Effect.succeed(
                listCount === 1
                  ? null
                  : {
                      number: 4029,
                      title: "Initial commit",
                      url: "https://github.com/T3Tools/T3Code/pull/4029",
                      state: "open",
                      baseRef: "feat/stack-base",
                      headRef: branch,
                      isDraft: false,
                      repositoryKey: "github.com/t3tools/t3code",
                      updatedAt: "2026-12-24T12:00:00.000Z",
                    },
              );
            },
            createPullRequest: () => {
              gitCreateCalled = true;
              return Effect.die("should not call GitManager.createPullRequest");
            },
          },
          pullRequests: {
            update: (patch) => {
              updatedCalls.push({ title: patch.title, body: patch.body });
              return Effect.succeed({} as never);
            },
            runAction: () => Effect.undefined,
          },
        });

        const result = yield* harness.call("pull_request_create", {
          title: "Add Graphite support",
          body: "Stack body",
          base: "feat/stack-base",
        });

        expect(gitCreateCalled).toBe(false);
        expect(result.url).toBe("https://github.com/T3Tools/T3Code/pull/4029");
        expect(result.graphiteUrl).toBe("https://app.graphite.dev/github/pr/t3tools/t3code/4029");
        expect(result.headBranch).toBe("feat/stack-top");
        expect(result.created).toBe(true);
        expect(updatedCalls).toEqual([{ title: "Add Graphite support", body: "Stack body" }]);
        expect(gtCalls.some((c) => c.command === "gt" && c.args[0] === "submit")).toBe(true);
        const commands = yield* Ref.get(harness.commands);
        expect(commands).toContainEqual(
          expect.objectContaining({
            type: "thread.pull-request.link",
            number: 4029,
            source: "created",
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses --update-only without overwriting title/body when an open PR already exists on a Graphite Hub",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const worktree = yield* fs.makeTempDirectoryScoped();
        const gitDir = path.join(worktree, ".git");
        yield* fs.makeDirectory(gitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(gitDir, ".graphite_repo_config"),
          JSON.stringify({ trunk: "main" }),
        );

        const gtCalls: Array<GraphiteCliCommandInput> = [];
        let updateCalled = false;

        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/existing-stack", worktreePath: worktree },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: (input) => {
            gtCalls.push(input);
            if (input.command === "gt" && input.args[0] === "--version") {
              return { stdout: "1.8.7\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--git-common-dir") {
              return { stdout: `${gitDir}\n`, stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--abbrev-ref") {
              return { stdout: "feat/existing-stack\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "branch") {
              return { stdout: "Parent: feat/base\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "submit") {
              return {
                stdout: "https://app.graphite.com/github/pr/T3Tools/T3Code/4024\n",
                stderr: "new PRs will be created in draft mode\n",
                exitCode: 0,
              };
            }
            return { stdout: "", stderr: "unexpected", exitCode: 1 };
          },
          git: {
            // Exact head-branch lookup finds an open draft PR even when its title doesn't mention the branch name.
            branchPullRequest: () =>
              Effect.succeed({
                number: 4024,
                title: "Unrelated draft title without branch slug",
                url: "https://github.com/T3Tools/T3Code/pull/4024",
                state: "open",
                baseRef: "main",
                headRef: "feat/existing-stack",
                isDraft: true,
                repositoryKey: "github.com/t3tools/t3code",
                updatedAt: "2026-12-24T12:00:00.000Z",
              }),
          },
          pullRequests: {
            update: () => {
              updateCalled = true;
              return Effect.succeed({} as never);
            },
            runAction: () => Effect.die("must not flip an existing draft PR to ready"),
          },
        });

        const result = yield* harness.call("pull_request_create", {
          title: "Should not overwrite",
          body: "Should not overwrite",
          stack: true,
        });

        expect(result.created).toBe(false);
        expect(result.graphiteUrl).toBe("https://app.graphite.dev/github/pr/t3tools/t3code/4024");
        expect(updateCalled).toBe(false);
        const submitCall = gtCalls.find((c) => c.command === "gt" && c.args[0] === "submit");
        expect(submitCall?.args).toContain("--update-only");
        expect(submitCall?.args).toContain("--no-stack");
        expect(submitCall?.args).not.toContain("--stack");
        expect(submitCall?.args).not.toContain("--draft");
        expect(submitCall?.args).not.toContain("--publish");
        expect(gtCalls.filter((c) => c.command === "gt" && c.args[0] === "--version")).toHaveLength(
          1,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never passes --publish to gt submit and marks only the newly created target PR ready without flipping downstack drafts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const worktree = yield* fs.makeTempDirectoryScoped();
        const gitDir = path.join(worktree, ".git");
        yield* fs.makeDirectory(gitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(gitDir, ".graphite_repo_config"),
          JSON.stringify({ trunk: "main" }),
        );

        const gtCalls: Array<GraphiteCliCommandInput> = [];
        const actions: Array<{ readonly number: number; readonly action: string }> = [];
        let listCount = 0;

        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/upstack-ready", worktreePath: worktree },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: (input) => {
            gtCalls.push(input);
            if (input.command === "gt" && input.args[0] === "--version") {
              return { stdout: "1.8.7\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--git-common-dir") {
              return { stdout: `${gitDir}\n`, stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--abbrev-ref") {
              return { stdout: "feat/upstack-ready\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "track") {
              return { stdout: "Tracked\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "submit") {
              return {
                stdout: [
                  "https://app.graphite.com/github/pr/T3Tools/T3Code/4024",
                  "https://app.graphite.com/github/pr/T3Tools/T3Code/4029",
                ].join("\n"),
                stderr: "new PRs will be created in draft mode\n",
                exitCode: 0,
              };
            }
            return { stdout: "", stderr: "unexpected", exitCode: 1 };
          },
          git: {
            branchPullRequest: ({ branch }) => {
              listCount += 1;
              return Effect.succeed(
                listCount === 1
                  ? null
                  : {
                      number: 4029,
                      title: "Initial commit",
                      url: "https://github.com/T3Tools/T3Code/pull/4029",
                      state: "open",
                      baseRef: "feat/downstack-draft",
                      headRef: branch,
                      isDraft: true,
                      repositoryKey: "github.com/t3tools/t3code",
                      updatedAt: "2026-12-24T12:00:00.000Z",
                    },
              );
            },
          },
          pullRequests: {
            update: () => Effect.void,
            runAction: (input) => {
              actions.push({ number: input.number, action: input.action });
              return Effect.undefined;
            },
          },
        });

        const result = yield* harness.call("pull_request_create", {
          title: "Ready upstack PR",
          body: "Body",
          base: "feat/downstack-draft",
          draft: false,
          stack: true,
        });

        expect(result.created).toBe(true);
        expect(result.number).toBe(4029);
        const submitCall = gtCalls.find((c) => c.command === "gt" && c.args[0] === "submit");
        expect(submitCall?.args).toContain("--no-stack");
        expect(submitCall?.args).not.toContain("--publish");
        expect(submitCall?.args).not.toContain("--draft");
        expect(submitCall?.args).not.toContain("--stack");
        expect(actions).toEqual([{ number: 4029, action: "ready" }]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "passes --no-verify and surfaces PUSH_HOOKS_SKIPPED when thread is below full-access",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const worktree = yield* fs.makeTempDirectoryScoped();
        const gitDir = path.join(worktree, ".git");
        yield* fs.makeDirectory(gitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(gitDir, ".graphite_repo_config"),
          JSON.stringify({ trunk: "main" }),
        );

        const gtCalls: Array<GraphiteCliCommandInput> = [];
        let listCount = 0;

        const harness = yield* makeHarness({
          thread: {
            ...makeThread([]),
            runtimeMode: "approval-required",
            branch: "feat/supervised",
            worktreePath: worktree,
          },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: (input) => {
            gtCalls.push(input);
            if (input.command === "gt" && input.args[0] === "--version") {
              return { stdout: "1.8.7\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--git-common-dir") {
              return { stdout: `${gitDir}\n`, stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--abbrev-ref") {
              return { stdout: "feat/supervised\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "branch") {
              return { stdout: "Parent: main\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "submit") {
              return {
                stdout: "https://app.graphite.com/github/pr/T3Tools/T3Code/4030\n",
                stderr: "",
                exitCode: 0,
              };
            }
            return { stdout: "", stderr: "unexpected", exitCode: 1 };
          },
          git: {
            branchPullRequest: ({ branch }) => {
              listCount += 1;
              return Effect.succeed(
                listCount === 1
                  ? null
                  : {
                      number: 4030,
                      title: "Supervised PR",
                      url: "https://github.com/T3Tools/T3Code/pull/4030",
                      state: "open",
                      baseRef: "main",
                      headRef: branch,
                      isDraft: true,
                      repositoryKey: "github.com/t3tools/t3code",
                      updatedAt: "2026-12-24T12:00:00.000Z",
                    },
              );
            },
          },
          pullRequests: {
            update: () => Effect.void,
          },
        });

        const result = yield* harness.call("pull_request_create", {
          title: "Supervised PR",
          draft: true,
        });

        const submitCall = gtCalls.find((c) => c.command === "gt" && c.args[0] === "submit");
        expect(submitCall?.args).toContain("--no-verify");
        expect(result.note).toContain(
          "Push hooks were not run: Graphite submits skip them below Full access.",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed and skips ready-promotion and title overwrite when pre-submit branch PR lookup errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const worktree = yield* fs.makeTempDirectoryScoped();
        const gitDir = path.join(worktree, ".git");
        yield* fs.makeDirectory(gitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(gitDir, ".graphite_repo_config"),
          JSON.stringify({ trunk: "main" }),
        );

        let updateCalled = false;
        let readyCalled = false;
        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/lookup-error", worktreePath: worktree },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: (input) => {
            if (input.command === "gt" && input.args[0] === "--version") {
              return { stdout: "1.8.7\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--git-common-dir") {
              return { stdout: `${gitDir}\n`, stderr: "", exitCode: 0 };
            }
            if (input.command === "git" && input.args[1] === "--abbrev-ref") {
              return { stdout: "feat/lookup-error\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "branch") {
              return { stdout: "Parent: main\n", stderr: "", exitCode: 0 };
            }
            if (input.command === "gt" && input.args[0] === "submit") {
              return {
                stdout: "https://app.graphite.com/github/pr/T3Tools/T3Code/4031\n",
                stderr: "",
                exitCode: 0,
              };
            }
            return { stdout: "", stderr: "unexpected", exitCode: 1 };
          },
          git: {
            branchPullRequest: () => Effect.fail({ _tag: "GitManagerError" } as never),
          },
          pullRequests: {
            update: () => {
              updateCalled = true;
              return Effect.void;
            },
            runAction: () => {
              readyCalled = true;
              return Effect.undefined;
            },
          },
        });

        const result = yield* harness.call("pull_request_create", {
          title: "Should not overwrite when lookup fails",
          draft: false,
        });
        expect(result.number).toBe(4031);
        expect(result.created).toBe(false);
        expect(updateCalled).toBe(false);
        expect(readyCalled).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed when reading Project Hub config errors instead of falling back to default PR creation",
    () =>
      Effect.gen(function* () {
        let gitCreateCalled = false;
        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/db-error" },
          hubConfigError: new ProjectHubStorageError({
            operation: "getConfig",
            cause: new Error("SQLITE_BUSY: database is locked"),
          }),
          git: {
            createPullRequest: () => {
              gitCreateCalled = true;
              return Effect.die("must not fall back when Hub config read fails");
            },
          },
        });

        const error = yield* harness
          .call("pull_request_create", { title: "Title" })
          .pipe(Effect.flip);
        expect(gitCreateCalled).toBe(false);
        expect(error._tag).toBe("PullRequestForgeError");
        expect(error.message).toContain("Could not read Project Hub configuration");
      }),
  );

  it.effect(
    "rejects flag-like head and base branch names on Graphite Hubs before invoking gt",
    () =>
      Effect.gen(function* () {
        let gtCalled = false;
        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/safe" },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: () => {
            gtCalled = true;
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        });

        const badHead = yield* harness
          .call("pull_request_create", { title: "Title", head: "--force" })
          .pipe(Effect.flip);
        expect(badHead._tag).toBe("PullRequestForgeError");
        expect(badHead.message).toContain("Invalid head branch name");

        const badBase = yield* harness
          .call("pull_request_create", { title: "Title", head: "feat/safe", base: "--publish" })
          .pipe(Effect.flip);
        expect(badBase._tag).toBe("PullRequestForgeError");
        expect(badBase.message).toContain("Invalid base branch name");
        expect(gtCalled).toBe(false);
      }),
  );

  it.effect(
    "fails closed when gt is missing on a Graphite-enabled Hub without falling back to GitManager",
    () =>
      Effect.gen(function* () {
        let gitCreateCalled = false;
        const harness = yield* makeHarness({
          thread: { ...makeThread([]), branch: "feat/no-gt" },
          hubConfig: { enabled: true, prStackCli: "graphite" },
          graphiteRunner: () => ({
            stdout: "",
            stderr: "spawn gt ENOENT",
            exitCode: 127,
            spawnError: "spawn gt ENOENT",
            spawnErrorCode: "ENOENT",
          }),
          git: {
            createPullRequest: () => {
              gitCreateCalled = true;
              return Effect.die("must not fall back to GitManager.createPullRequest");
            },
          },
        });

        const error = yield* harness
          .call("pull_request_create", { title: "Title", body: "Body" })
          .pipe(Effect.flip);
        expect(gitCreateCalled).toBe(false);
        expect(error._tag).toBe("PullRequestForgeError");
        expect(error.message).toContain("Graphite CLI (`gt`) is not installed");
      }),
  );

  it.effect("keeps default pull_request_create path untouched when prStackCli is default", () =>
    Effect.gen(function* () {
      let gtCalled = false;
      const harness = yield* makeHarness({
        thread: { ...makeThread([]), branch: "feat/default-cli" },
        hubConfig: { enabled: true, prStackCli: "default" },
        graphiteRunner: () => {
          gtCalled = true;
          return { stdout: "", stderr: "", exitCode: 1 };
        },
        git: {
          createPullRequest: () =>
            Effect.succeed({
              status: "created",
              url: "https://github.com/T3Tools/T3Code/pull/99",
              number: 99,
              baseBranch: "main",
              headBranch: "feat/default-cli",
              title: "Default PR",
            }),
        },
      });

      const result = yield* harness.call("pull_request_create", {
        title: "Default PR",
        body: "Body",
      });
      expect(gtCalled).toBe(false);
      expect(result.url).toBe("https://github.com/T3Tools/T3Code/pull/99");
      expect(result.graphiteUrl).toBeUndefined();
      expect(result.created).toBe(true);
    }),
  );
});

describe("T328 PR tool error diagnostics & multi-repo resolution", () => {
  const branchThread = {
    ...makeThread([]),
    worktreePath: "/workspace/worktree",
    branchPullRequest: {
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      url: "https://github.com/t3tools/t3code/pull/42",
    },
  };

  it.effect(
    "surfaces server-authored PullRequestOperationError details and structured forge rejection/rate-limit reasons while scrubbing HTML and credentials",
    () =>
      Effect.gen(function* () {
        let nextError: PullRequestOperationError = new PullRequestOperationError({
          operation: "checkLogs",
          detail: "No check is named lint. Checks: CI, Test.",
        });
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            checkLogs: () => Effect.fail(nextError),
            runAction: () => Effect.fail(nextError),
            detail: () => Effect.fail(nextError),
            mergeLandsStack: () => Effect.succeed(false),
          },
        });

        // Server-authored checkLogs diagnostic names the available checks instead of a generic error.
        const missingCheck = yield* harness.call("ci_logs", { check: "lint" }).pipe(Effect.flip);
        expect(missingCheck._tag).toBe("PullRequestForgeError");
        expect(missingCheck.message).toContain("No check is named lint. Checks: CI, Test.");

        // Provider merge rejection surfaces the safe forge message.
        nextError = new PullRequestOperationError({
          operation: "runAction",
          detail: "GitHub returned an error: Base branch policy prohibits the merge",
          cause: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "runAction",
            reason: "failed",
            detail: "GitHub returned an error: Base branch policy prohibits the merge",
          }),
        });
        const mergeBlocked = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(mergeBlocked.message).toContain("Base branch policy prohibits the merge");

        // Rate-limited reads report rate-limit status and retry timing.
        const retryAt = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-29T16:00:00.000Z"));
        nextError = new PullRequestOperationError({
          operation: "detail",
          detail: "GitHub API rate limit exceeded.",
          cause: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "detail",
            reason: "rate-limited",
            detail: "GitHub API rate limit exceeded.",
            retryAt,
          }),
        });
        const rateLimited = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(rateLimited.message).toContain("rate-limited");
        expect(rateLimited.message).toContain("2026-12-29T16:00:00.000Z");

        // Transient 5xx errors include status and retry advice.
        nextError = new PullRequestOperationError({
          operation: "detail",
          detail: "GitHub returned HTTP 502.",
          cause: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "detail",
            reason: "failed",
            detail: "GitHub returned HTTP 502.",
          }),
        });
        const transient = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(transient.message).toContain("HTTP 502");
        expect(transient.message).toContain("Retry shortly.");

        // Raw HTML error pages and credential-bearing JSON/header/URL strings are scrubbed.
        for (const sensitive of [
          "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>",
          '{"token":"secret_json_value_999"}',
          "oauth_token=secret_oauth_888 failed",
          "private_token=secret_priv_777 failed",
          "Cookie: session=secret_cookie_666",
          "Set-Cookie: sid=secret_setcookie_555",
          "Bitbucket rejected ATBBsecret_bb_444 and ATCTTsecret_att_333",
          "GitLab runner token glrt-secret_runner_222",
          "Failed pushing https://secret_url_tok_111@github.com/acme/repo.git",
        ]) {
          nextError = new PullRequestOperationError({
            operation: "detail",
            detail: sensitive,
            cause: new Error("upstream"),
          });
          const scrubbed = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
          expect(scrubbed.message).toBe(
            'Pull request operation "detail" failed on the forge. Check repository permissions and PR state, then retry.',
          );
        }
      }),
  );

  it.effect(
    "selects the repository in multi-repo workspaces via explicit repository parameter (folder name or owner/repo) and supports task-folder worktrees",
    () =>
      Effect.gen(function* () {
        const openedCwds: Array<string> = [];
        const apiIdentity = {
          canonicalKey: "github.com/acme/api",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "git@github.com:acme/api.git",
          },
          provider: SourceControlProviderKind.make("github"),
          displayName: "acme/api",
          owner: "acme",
          name: "api",
        };
        const multiRepoProject: OrchestrationProjectShell = {
          ...makeProject(null),
          workspaceRoot: "/workspace/multi",
          trackedFolders: [
            { name: "site", path: "/workspace/multi/site", discovered: true },
            { name: "api", path: "/workspace/multi/api", discovered: true },
          ],
        };
        const harness = yield* makeHarness({
          project: multiRepoProject,
          workspaceFolders: [
            {
              name: "site",
              path: "/workspace/task-wt/site",
              repositoryPath: "/workspace/multi/site",
              isGitRepository: true,
            },
            {
              name: "api",
              path: "/workspace/task-wt/api",
              repositoryPath: "/workspace/multi/api",
              isGitRepository: true,
            },
          ],
          pullRequests: {
            addressedProject: (_projectId, opts) =>
              Effect.succeed(
                opts?.repository?.toLowerCase() === "acme/api"
                  ? {
                      ...multiRepoProject,
                      workspaceRoot: "/workspace/multi/api",
                      repositoryIdentity: apiIdentity,
                    }
                  : multiRepoProject,
              ),
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => openedCwds.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/acme/api/pull/77",
                  number: 77,
                  baseBranch: "main",
                  headBranch: "feat/api",
                  title: input.title,
                }),
              ),
          },
        });

        // Selecting by folder name opens from the task-folder worktree path.
        yield* harness.call("pull_request_create", {
          repository: "site",
          title: "Site PR",
        });
        // Selecting by owner/repo slug resolves through addressedProject to the task-folder worktree path.
        yield* harness.call("pull_request_create", {
          repository: "acme/api",
          title: "API PR",
        });
        expect(openedCwds).toEqual(["/workspace/task-wt/site", "/workspace/task-wt/api"]);

        // Unknown repository name fails clearly listing available folders.
        const unknown = yield* harness
          .call("pull_request_create", { repository: "mobile", title: "Bad PR" })
          .pipe(Effect.flip);
        expect(unknown._tag).toBe("PullRequestForgeError");
        expect(unknown.message).toContain("site, api");
      }),
  );

  it.effect(
    "infers the target repository in a multi-repo workspace when head exists uniquely in one tracked repo",
    () =>
      Effect.gen(function* () {
        const openedCwds: Array<string> = [];
        const multiRepoProject: OrchestrationProjectShell = {
          ...makeProject(null),
          workspaceRoot: "/workspace/multi",
          trackedFolders: [
            { name: "site", path: "/workspace/multi/site", discovered: true },
            { name: "api", path: "/workspace/multi/api", discovered: true },
          ],
        };
        const harness = yield* makeHarness({
          project: multiRepoProject,
          graphiteRunner: (cmd) => {
            if (
              cmd.command === "git" &&
              cmd.args[0] === "for-each-ref" &&
              cmd.cwd === "/workspace/multi/api" &&
              cmd.args.at(-1) === "refs/heads/feat/unique-api-branch"
            ) {
              return { stdout: "refs/heads/feat/unique-api-branch\n", stderr: "", exitCode: 0 };
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => openedCwds.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/acme/api/pull/88",
                  number: 88,
                  baseBranch: "main",
                  headBranch: input.headBranch ?? "feat/unique-api-branch",
                  title: input.title,
                }),
              ),
          },
        });

        yield* harness.call("pull_request_create", {
          head: "feat/unique-api-branch",
          title: "Inferred API PR",
        });
        expect(openedCwds).toEqual(["/workspace/multi/api"]);

        // When head is omitted, error names the repos and tells the caller to pass repository.
        const ambiguous = yield* harness
          .call("pull_request_create", { title: "Ambiguous PR" })
          .pipe(Effect.flip);
        expect(ambiguous.message).toContain("(site, api)");
        expect(ambiguous.message).toContain("`repository`");
      }),
  );

  it.effect(
    "guides multi-repo callers to pass repository when number is passed alone, and resolves explicit repository via addressedProject",
    () =>
      Effect.gen(function* () {
        const apiIdentity = {
          canonicalKey: "github.com/acme/api",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "git@github.com:acme/api.git",
          },
          provider: SourceControlProviderKind.make("github"),
          displayName: "acme/api",
          owner: "acme",
          name: "api",
        };
        const multiRepoProject: OrchestrationProjectShell = {
          ...makeProject(null),
          workspaceRoot: "/workspace/multi",
          trackedFolders: [
            { name: "site", path: "/workspace/multi/site", discovered: true },
            { name: "api", path: "/workspace/multi/api", discovered: true },
          ],
        };
        const asked: Array<PullRequestRef> = [];
        const harness = yield* makeHarness({
          project: multiRepoProject,
          pullRequests: {
            addressedProject: (_projectId, opts) =>
              Effect.succeed(
                opts?.repository?.toLowerCase() === "acme/api"
                  ? {
                      ...multiRepoProject,
                      workspaceRoot: "/workspace/multi/api",
                      repositoryIdentity: apiIdentity,
                    }
                  : multiRepoProject,
              ),
            checkLogs: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as([])),
          },
        });

        const bareNumber = yield* harness.call("ci_logs", { number: 12 }).pipe(Effect.flip);
        expect(bareNumber.message).toContain("multiple repositories");
        expect(bareNumber.message).toContain("`repository`");

        const withRepo = yield* harness.call("ci_logs", { repository: "acme/api", number: 12 });
        expect(withRepo).toMatchObject({
          host: "github.com",
          repository: "acme/api",
          number: 12,
        });
        expect(asked).toMatchObject([{ host: "github.com", repository: "acme/api", number: 12 }]);
      }),
  );

  it.effect(
    "infers the unique target repo from a real git head branch across sibling repos (including origin push-disabled + fork remote layout)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-multi-git-" });
        const repoA = path.join(root, "repo-a");
        const repoB = path.join(root, "repo-b");
        yield* fs.makeDirectory(repoA, { recursive: true });
        yield* fs.makeDirectory(repoB, { recursive: true });

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gitExec = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(
                ChildProcess.make("git", [...args], {
                  cwd,
                  env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: "Test",
                    GIT_AUTHOR_EMAIL: "test@example.com",
                    GIT_COMMITTER_NAME: "Test",
                    GIT_COMMITTER_EMAIL: "test@example.com",
                  },
                }),
              );
              const exitCode = yield* handle.exitCode;
              expect(Number(exitCode)).toBe(0);
            }),
          );

        for (const repoDir of [repoA, repoB]) {
          yield* gitExec(repoDir, ["init", "-b", "main"]);
          yield* gitExec(repoDir, ["commit", "--allow-empty", "-m", "init"]);
          yield* gitExec(repoDir, [
            "remote",
            "add",
            "origin",
            "https://github.com/upstream/repo.git",
          ]);
          yield* gitExec(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);
          yield* gitExec(repoDir, ["remote", "add", "fork", "https://github.com/acme/repo.git"]);
        }
        yield* gitExec(repoB, ["checkout", "-b", "feat/only-in-b"]);

        const openedCwds: Array<string> = [];
        const multiRepoProject: OrchestrationProjectShell = {
          ...makeProject(null),
          workspaceRoot: root,
          trackedFolders: [
            { name: "repo-a", path: repoA, discovered: true },
            { name: "repo-b", path: repoB, discovered: true },
          ],
        };
        const harness = yield* makeHarness({
          project: multiRepoProject,
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => openedCwds.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/acme/repo/pull/101",
                  number: 101,
                  baseBranch: "main",
                  headBranch: input.headBranch ?? "feat/only-in-b",
                  title: input.title,
                }),
              ),
          },
        });

        const result = yield* harness.call("pull_request_create", {
          head: "feat/only-in-b",
          title: "Real git branch inference",
        });
        expect(result.number).toBe(101);
        expect(openedCwds).toEqual([repoB]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed on an unmatched owner/repo slug even when addressedProject returns a shared-host fallback repo",
    () =>
      Effect.gen(function* () {
        const webIdentity = {
          canonicalKey: "github.com/acme/web",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "git@github.com:acme/web.git",
          },
          provider: SourceControlProviderKind.make("github"),
          displayName: "acme/web",
          owner: "acme",
          name: "web",
        };
        const multiRepoProject: OrchestrationProjectShell = {
          ...makeProject(null),
          workspaceRoot: "/workspace/multi",
          trackedFolders: [
            { name: "web", path: "/workspace/multi/web", discovered: true },
            { name: "api", path: "/workspace/multi/api", discovered: true },
          ],
        };
        let createCalled = false;
        const harness = yield* makeHarness({
          project: multiRepoProject,
          pullRequests: {
            // Mirrors PullRequestService.addressedProject falling back to supported[0] (acme/web)
            // when all tracked repos share github.com and the requested slug is not tracked.
            addressedProject: () =>
              Effect.succeed({
                ...multiRepoProject,
                workspaceRoot: "/workspace/multi/web",
                repositoryIdentity: webIdentity,
              }),
          },
          git: {
            createPullRequest: () => {
              createCalled = true;
              return Effect.die("must not open a PR in a fallback repo");
            },
          },
        });

        const error = yield* harness
          .call("pull_request_create", {
            repository: "acme/api-fork",
            title: "Should fail closed",
          })
          .pipe(Effect.flip);
        expect(createCalled).toBe(false);
        expect(error._tag).toBe("PullRequestForgeError");
        expect(error.message).toContain("acme/api-fork");
        expect(error.message).toContain("web, api");
      }),
  );

  it.effect(
    "respects explicit repository on pull_request_create even when the workspace root is itself a git repository",
    () =>
      Effect.gen(function* () {
        const openedCwds: Array<string> = [];
        const apiIdentity = {
          canonicalKey: "github.com/acme/api",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "git@github.com:acme/api.git",
          },
          provider: SourceControlProviderKind.make("github"),
          displayName: "acme/api",
          owner: "acme",
          name: "api",
        };
        const rootRepoProject: OrchestrationProjectShell = {
          ...makeProject(),
          workspaceRoot: "/workspace/root-repo",
          trackedFolders: [{ name: "api", path: "/workspace/root-repo/api", discovered: true }],
        };
        const harness = yield* makeHarness({
          project: rootRepoProject,
          pullRequests: {
            addressedProject: (_projectId, opts) =>
              Effect.succeed(
                opts?.repository?.toLowerCase() === "acme/api"
                  ? {
                      ...rootRepoProject,
                      workspaceRoot: "/workspace/root-repo/api",
                      repositoryIdentity: apiIdentity,
                    }
                  : rootRepoProject,
              ),
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => openedCwds.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/acme/api/pull/55",
                  number: 55,
                  baseBranch: "main",
                  headBranch: "feat/api",
                  title: input.title,
                }),
              ),
          },
        });

        // Explicit folder name and owner/repo slug both route to /workspace/root-repo/api, not root.
        yield* harness.call("pull_request_create", { repository: "api", title: "By folder" });
        yield* harness.call("pull_request_create", { repository: "acme/api", title: "By slug" });
        // Explicit root slug still routes to the root repo.
        yield* harness.call("pull_request_create", {
          repository: "t3tools/t3code",
          title: "Root repo",
        });
        expect(openedCwds).toEqual([
          "/workspace/root-repo/api",
          "/workspace/root-repo/api",
          "/workspace/root-repo",
        ]);

        // Unmatched slug fails closed instead of silently opening from the root repo.
        const unknown = yield* harness
          .call("pull_request_create", { repository: "acme/other", title: "Unknown" })
          .pipe(Effect.flip);
        expect(unknown._tag).toBe("PullRequestForgeError");
        expect(unknown.message).toContain("acme/other");
        expect(unknown.message).toContain("t3tools/t3code");
        expect(unknown.message).toContain("api");
      }),
  );
});
