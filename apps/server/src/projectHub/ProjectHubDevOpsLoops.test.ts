import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubDevOpsLoops from "./ProjectHubDevOpsLoops.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubWorkflowBridge from "./ProjectHubWorkflowBridge.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import * as UpstreamSyncDryRun from "./UpstreamSyncDryRun.ts";
import { makeSha256Hasher } from "./projectHubUtils.ts";

// ClusterWorkflowEngine polls storage and bounds shutdown on TestClock, matching ProjectHubWorkflowBridge.test.ts.
const runWithClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, Effect.forever(TestClock.adjust("50 millis")));

// runWithClock races TestClock far ahead of wall time; real git subprocess timeouts must use the live clock.
const liveClockCandidateFixVerifier = Layer.effect(
  ProjectHubDevOpsLoops.CandidateFixVerifier,
  Effect.gen(function* () {
    const verifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;
    return ProjectHubDevOpsLoops.CandidateFixVerifier.of({
      resolveTrustedBase: (input) => TestClock.withLive(verifier.resolveTrustedBase(input)),
      verifyCandidateFix: (input) => TestClock.withLive(verifier.verifyCandidateFix(input)),
    });
  }),
).pipe(Layer.provide(ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier));

// Stages launch only from a pinned base; tests without a Git checkout pin a fixed SHA.
const PINNED_TEST_BASE = "b".repeat(40);
const pinnedBaseCandidateFixVerifier = Layer.effect(
  ProjectHubDevOpsLoops.CandidateFixVerifier,
  Effect.gen(function* () {
    const verifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;
    return ProjectHubDevOpsLoops.CandidateFixVerifier.of({
      resolveTrustedBase: () => Effect.succeed(PINNED_TEST_BASE),
      verifyCandidateFix: verifier.verifyCandidateFix,
    });
  }),
).pipe(Layer.provide(ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier));
const layerTestPinned = (rootDir: string) =>
  ProjectHubLayer.layerTest(
    rootDir,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    pinnedBaseCandidateFixVerifier,
  );

const runGitOrFail = (cwd: string, args: ReadonlyArray<string>) =>
  UpstreamSyncDryRun.runHardenedGit({ cwd, args, timeoutMs: 15_000 }).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        assert.equal(
          result.exitCode,
          0,
          `git ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
        );
      }),
    ),
  );

const makeMockProjectService = (projectId: ProjectId, workspaceRoot: string) =>
  Layer.mock(ProjectService.ProjectService)({
    listShells: () =>
      Effect.succeed([
        {
          id: projectId,
          title: "T3 Code Fork",
          workspaceRoot,
          repositoryIdentity: null,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("replay-dev"),
            model: "replay-v1",
          },
          scripts: [],
          createdAt: "2026-11-28T00:00:00.000Z",
          updatedAt: "2026-11-28T00:00:00.000Z",
          deletedAt: null,
        },
      ]),
  });

const makePersistentDevOpsLayer = (
  hubDir: string,
  workflowDbPath: string,
  options?: {
    readonly upstreamSyncExecutorLayer?: Layer.Layer<ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor>;
    readonly stageDispatcherLayer?: Layer.Layer<ProjectHubDevOpsLoops.DevOpsStageDispatcher>;
    readonly candidateFixVerifierLayer?: Layer.Layer<ProjectHubDevOpsLoops.CandidateFixVerifier>;
    readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
    readonly threadLaunchLayer?: Layer.Layer<ThreadLaunchService.ThreadLaunchService>;
  },
) => {
  const dbLayer = ProjectHubDb.layerAtDir(hubDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
  const feedersLayer = ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inboxLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const coreEntitiesLayer = Layer.mergeAll(
    ProjectBoardService.layer,
    ProjectArtifactService.layer,
    ProjectMemoryService.layer,
    ProjectOutboxService.layer,
    ProjectTimerService.layer,
  ).pipe(Layer.provideMerge(feedersLayer), Layer.provide(NodeCrypto.layer));
  const bridgeLayer = ProjectHubWorkflowBridge.layer.pipe(
    Layer.provideMerge(coreEntitiesLayer),
    Layer.provide(NodeCrypto.layer),
  );

  const defaultStageDispatcher = options?.threadLaunchLayer
    ? options?.projectServiceLayer
      ? ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher.pipe(
          Layer.provide(options.threadLaunchLayer),
          Layer.provide(options.projectServiceLayer),
        )
      : ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher.pipe(
          Layer.provide(options.threadLaunchLayer),
        )
    : options?.projectServiceLayer
      ? ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher.pipe(
          Layer.provide(options.projectServiceLayer),
        )
      : ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher;

  const devOpsDepsLayer = Layer.mergeAll(
    options?.stageDispatcherLayer ?? defaultStageDispatcher,
    options?.candidateFixVerifierLayer ?? liveClockCandidateFixVerifier,
  ).pipe(Layer.provideMerge(bridgeLayer));

  const baseWorkflowRuntime = ProjectHubDevOpsLoops.layerPersistentWorkflowRuntime(workflowDbPath);
  const workflowRuntimeLayer = (
    options?.projectServiceLayer
      ? baseWorkflowRuntime.pipe(Layer.provide(options.projectServiceLayer))
      : baseWorkflowRuntime
  ).pipe(Layer.provideMerge(devOpsDepsLayer));

  const baseDevOpsLayer = ProjectHubDevOpsLoops.layer.pipe(
    Layer.provide(
      options?.upstreamSyncExecutorLayer ??
        ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor,
    ),
  );
  return (
    options?.projectServiceLayer
      ? baseDevOpsLayer.pipe(Layer.provide(options.projectServiceLayer))
      : baseDevOpsLayer
  ).pipe(Layer.provideMerge(workflowRuntimeLayer), Layer.provide(NodeCrypto.layer));
};

it.effect(
  "full production path: webhook -> durable Stage 1 worker dispatch (read-only/plan) -> Stage 2 worker dispatch (isolated worktree) -> real Git verification -> urgent approval survives SQLite crash/restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-restart-" });
      const hubDir = path.join(tmpDir, "hub");
      const repoDir = path.join(tmpDir, "repo");
      const workflowDbPath = path.join(tmpDir, "devops-workflows.sqlite");
      const projectId = ProjectId.make("proj-devops-restart");

      // Prepare a real local git repository with a safe candidate branch for Stage 3 verification.
      yield* runGitOrFail(tmpDir, ["init", "-b", "feat/project-hub", repoDir]);
      yield* runGitOrFail(repoDir, ["config", "user.name", "DevOps Test"]);
      yield* runGitOrFail(repoDir, ["config", "user.email", "devops@test.local"]);
      yield* fs.makeDirectory(path.join(repoDir, "apps", "server", "src", "projectHub"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(repoDir, "apps", "server", "src", "projectHub", "helper.ts"),
        "export const v = 1;\n",
      );
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "base"]);
      const baseSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();

      // Create real candidate fix branch modifying only a non-protected file.
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/fix-server-unit-tests"]);
      yield* fs.writeFileString(
        path.join(repoDir, "apps", "server", "src", "projectHub", "helper.ts"),
        "export const v = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "fix: guard optional header"]);
      const candidateSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "feat/project-hub"]);

      const launchedThreads: Array<ThreadLaunchService.ThreadLaunchInput> = [];
      let launchSeq = 0;
      const mockThreadLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Effect.sync(() => {
            launchedThreads.push(input);
            launchSeq += 1;
            return {
              threadId: ThreadId.make(`thread-devops-worker-${launchSeq}`),
              projection: {} as ThreadLaunchService.ThreadLaunchResult["projection"],
              resumed: false,
            } satisfies ThreadLaunchService.ThreadLaunchResult;
          }),
      });
      const mockProjectService = makeMockProjectService(projectId, repoDir);

      // Boot 1: Enable Hub + DevOps policy, trigger via signed webhook -> durable Stage 1 worker dispatch + suspend
      const { diagnoseTaskId, loopKey } = yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            yield* config.upsert({
              projectId,
              enabled: true,
              goal: "Autonomous DevOps remediation durability",
              attentionPolicy: {
                mode: "balanced",
                digestIntervalMinutes: 60,
                quietHours: { enabled: true, startHour: 0, endHour: 23, timezone: "UTC" },
              },
            });
            yield* devOps.setPolicy({
              projectId,
              policy: {
                enabled: true,
                autoTriggerFromWebhooks: true,
              },
            });

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const fed = yield* feeders.onWebhookDelivery({
              projectId,
              taskId: ScheduledTaskId.make("sched-ci-hook"),
              taskTitle: "CI Check Hook",
              deliveryId: "del-full-e2e-1",
              receivedAt: "2026-11-28T20:00:00.000Z",
              signatureVerified: true,
              request: {
                method: "POST",
                path: "/api/hooks/ci/secret",
                query: "",
                headers: { "x-github-event": "check_run", "content-type": "application/json" },
                bodyText: JSON.stringify({
                  action: "completed",
                  repository: { full_name: "pangramlabs/t3code-project-hub" },
                  check_run: {
                    id: 99102,
                    name: "server-unit-tests",
                    conclusion: "failure",
                    head_sha: baseSha,
                    html_url:
                      "https://github.com/pangramlabs/t3code-project-hub/runs/99102?token=ghp_secretvalue1234567890",
                    check_suite: { head_branch: "feat/project-hub" },
                    output: {
                      title: "TypeError in ProjectHubEventFeeders",
                      summary: "Optional header missing",
                    },
                  },
                }),
              },
            });
            assert.isTrue(fed.enqueued);

            const registered = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            // Verify Stage 1 worker thread was durably dispatched with read-only/plan restrictions.
            assert.equal(launchedThreads.length, 1);
            assert.equal(launchedThreads[0]!.runtimeMode, "approval-required");
            assert.equal(launchedThreads[0]!.interactionMode, "plan");
            assert.equal(launchedThreads[0]!.workspaceStrategy.type, "root");
            // Agent-asked launches below Full access never run project checkout/setup commands.
            assert.equal(launchedThreads[0]!.createdBy, "agent");

            const tasks = yield* board.listTasks(projectId);
            assert.equal(tasks.length, 1);
            const diagnoseTask = tasks[0]!;
            assert.equal(diagnoseTask.id, registered.taskId);
            assert.include(diagnoseTask.labels, "devops-loop");
            assert.include(diagnoseTask.labels, "phase=diagnose");
            assert.isNull(diagnoseTask.targetEnvironmentId);
            assert.include(diagnoseTask.description, '<untrusted-data source="trigger-payload">');
            assert.include(diagnoseTask.description, "READ-ONLY");
            assert.notInclude(diagnoseTask.description, "ghp_secretvalue1234567890");

            const loopLabel = diagnoseTask.labels.find((l) => l.startsWith("loop="))!;
            return {
              diagnoseTaskId: diagnoseTask.id,
              loopKey: loopLabel.slice("loop=".length),
            };
          }).pipe(
            Effect.provide(
              makePersistentDevOpsLayer(hubDir, workflowDbPath, {
                projectServiceLayer: mockProjectService,
                threadLaunchLayer: mockThreadLaunch,
              }),
            ),
          ),
        ),
      );

      // Boot 2 (simulated crash/restart mid Stage 1): complete diagnose task -> durable Stage 2 worktree dispatch
      const { fixTaskId, diagnosticArtifactId } = yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const board = yield* ProjectBoardService.ProjectBoardService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const diagArtifact = yield* artifacts.publish({
              projectId,
              slug: `devops-diagnose-${loopKey}`,
              title: "Diagnostic Report: server-unit-tests",
              kind: "json",
              content: JSON.stringify({
                classification: "code_fixable",
                summary: "Missing null check in webhook header parser.",
                affectedFiles: ["apps/server/src/projectHub/helper.ts"],
                reproductionCommand:
                  "vp test run apps/server/src/projectHub/ProjectHubEventFeeders.test.ts",
                suggestedFix: "Guard optional header before calling .trim().",
                resolvedCleanly: false,
              }),
            });

            yield* board.completeTask({
              projectId,
              taskId: diagnoseTaskId,
              force: true,
              resultSummary: "Root cause isolated to optional header handling (code_fixable).",
              resultArtifactIds: [diagArtifact.artifact.id],
            });

            const fixWaiter = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            // Verify Stage 2 worker thread was durably dispatched in an isolated git worktree!
            assert.equal(launchedThreads.length, 2);
            const fixLaunch = launchedThreads[1]!;
            assert.equal(fixLaunch.workspaceStrategy.type, "worktree");
            assert.equal(fixLaunch.interactionMode, "default");
            assert.equal(fixLaunch.createdBy, "agent");
            // The worktree base is the live checkout's pinned HEAD, never the webhook branch.
            assert.equal(
              fixLaunch.workspaceStrategy.type === "worktree"
                ? fixLaunch.workspaceStrategy.baseRef
                : null,
              baseSha,
            );

            const tasks = yield* board.listTasks(projectId);
            assert.equal(tasks.length, 2);
            const fixTask = tasks.find((task) => task.id === fixWaiter.taskId);
            assert.isDefined(fixTask);
            assert.include(fixTask!.labels, "devops-loop");
            assert.include(fixTask!.labels, "phase=fix");
            assert.deepStrictEqual(fixTask!.dependsOn, [diagnoseTaskId]);
            assert.isNull(fixTask!.targetEnvironmentId);
            assert.include(fixTask!.description, baseSha);
            assert.include(fixTask!.description, '<untrusted-data source="diagnostic-report">');
            assert.include(fixTask!.description, diagArtifact.artifact.id);
            assert.include(fixTask!.description, "isolated git worktree");

            return {
              fixTaskId: fixTask!.id,
              diagnosticArtifactId: diagArtifact.artifact.id,
            };
          }).pipe(
            Effect.provide(
              makePersistentDevOpsLayer(hubDir, workflowDbPath, {
                projectServiceLayer: mockProjectService,
                threadLaunchLayer: mockThreadLaunch,
              }),
            ),
          ),
        ),
      );

      // Boot 3 (simulated crash/restart mid Stage 2): publish structured verification artifact + complete fix task -> verified urgent approval
      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const board = yield* ProjectBoardService.ProjectBoardService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const outbox = yield* ProjectOutboxService.ProjectOutboxService;
            const memory = yield* ProjectMemoryService.ProjectMemoryService;
            const db = yield* ProjectHubDb.ProjectHubDb;

            const verifyArtifact = yield* artifacts.publish({
              projectId,
              slug: `devops-verify-${loopKey}`,
              title: "Stage 2 Verification Report",
              kind: "json",
              content: JSON.stringify({
                commit: candidateSha,
                checks: [
                  { name: "vp test run ProjectHubEventFeeders.test.ts", passed: true },
                  { name: "vp run typecheck", passed: true },
                ],
              }),
            });

            yield* board.completeTask({
              projectId,
              taskId: fixTaskId,
              force: true,
              linkedBranch: "t3/fix-server-unit-tests",
              linkedPrUrl: "https://github.com/pangramlabs/t3code-project-hub/pull/413",
              resultSummary: "PASS: vp test run ProjectHubEventFeeders.test.ts (42/42)",
              resultArtifactIds: [verifyArtifact.artifact.id],
            });

            const execRows = yield* db.sql<{ readonly dedupe_key: string }>`
              SELECT dedupe_key FROM project_hub_devops_executions
              WHERE project_id = ${projectId} AND loop_key = ${loopKey}
            `;
            const workflowResult =
              yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
                projectId,
                dedupeKey: execRows[0]!.dedupe_key,
                source: "github_check_run",
                repository: "pangramlabs/t3code-project-hub",
                branch: "feat/project-hub",
                commitSha: baseSha,
                prNumber: null,
                jobId: "99102",
                failureName: "server-unit-tests",
                summary: "TypeError in ProjectHubEventFeeders: Optional header missing",
                url: "https://github.com/pangramlabs/t3code-project-hub/runs/99102",
              }).pipe(Effect.provideService(SqlClient.SafeIntegers, true));

            assert.equal(workflowResult.outcome, "approval_requested_urgent");
            assert.equal(workflowResult.classification, "code_fixable");
            assert.equal(workflowResult.diagnoseTaskId, diagnoseTaskId);
            assert.equal(workflowResult.fixTaskId, fixTaskId);
            assert.equal(workflowResult.diagnosticArtifactId, diagnosticArtifactId);
            assert.equal(workflowResult.candidateBranch, "t3/fix-server-unit-tests");
            assert.equal(workflowResult.outboxLevel, "urgent");
            assert.isNotNull(workflowResult.outboxMessageId);

            // Urgent approval card broke through quiet hours (status === 'delivered') and emitted exactly once.
            const messages = yield* outbox.list(projectId, 20);
            assert.equal(messages.length, 1);
            const card = messages[0]!;
            assert.equal(card.level, "urgent");
            assert.equal(card.status, "delivered");
            assert.equal(card.relatedTaskId, fixTaskId);
            assert.equal(card.relatedArtifactId, diagnosticArtifactId);
            assert.include(card.body, "t3/fix-server-unit-tests");
            assert.include(card.body, "0 protected upstream paths touched");
            assert.include(card.body, "Approve / Reject");
            assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);

            const episodic = yield* memory.read(
              projectId,
              ProjectHubDevOpsLoops.DEVOPS_EPISODIC_REL_PATH,
            );
            assert.include(episodic.content, "Candidate Fix Verified & Ready for Approval");
            assert.equal((yield* board.listTasks(projectId)).length, 2);
          }).pipe(
            Effect.provide(
              makePersistentDevOpsLayer(hubDir, workflowDbPath, {
                projectServiceLayer: mockProjectService,
                threadLaunchLayer: mockThreadLaunch,
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Stage 3 CandidateFixVerifier blocks urgent approval and emits attention manual review when linkedBranch is missing, candidate touches protected upstream paths, or verification evidence is missing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-verify-gates-" });
      const repoDir = path.join(tmpDir, "repo");
      const projectId = ProjectId.make("proj-verify-gates");

      yield* runGitOrFail(tmpDir, ["init", "-b", "main", repoDir]);
      yield* runGitOrFail(repoDir, ["config", "user.name", "Verifier Test"]);
      yield* runGitOrFail(repoDir, ["config", "user.email", "verify@test.local"]);
      yield* fs.makeDirectory(path.join(repoDir, "apps", "server", "src", "orchestration-v2"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(repoDir, "apps", "server", "src", "projectHub"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(repoDir, "apps", "server", "src", "orchestration-v2", "Orchestrator.ts"),
        "export const base = 1;\n",
      );
      yield* fs.writeFileString(
        path.join(repoDir, "apps", "server", "src", "projectHub", "safe.ts"),
        "export const safe = 1;\n",
      );
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "base"]);
      const baseSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();

      // Branch 1: touches protected Orchestrator.ts
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/bad-protected-branch"]);
      yield* fs.writeFileString(
        path.join(repoDir, "apps", "server", "src", "orchestration-v2", "Orchestrator.ts"),
        "export const base = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "bad: touches protected path"]);
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      // Branch 2: clean branch, will be completed WITHOUT verification evidence
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/clean-no-evidence"]);
      yield* fs.writeFileString(
        path.join(repoDir, "apps", "server", "src", "projectHub", "safe.ts"),
        "export const safe = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "safe change"]);
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      const hubLayer = ProjectHubLayer.layerTest(tmpDir).pipe(
        Layer.provide(makeMockProjectService(projectId, repoDir)),
      );

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({ projectId, enabled: true, goal: "Verify Stage 3 gates" });
        yield* devOps.setPolicy({
          projectId,
          policy: { enabled: true, maxConcurrentLoops: 5 },
        });

        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const runCase = (opts: {
          readonly failureName: string;
          readonly linkedBranch?: string | undefined;
          readonly resultSummary: string;
          readonly verifyArtifactContent?: string | undefined;
        }) =>
          Effect.gen(function* () {
            const fiber = yield* devOps
              .triggerFailureRemediation({
                projectId,
                source: "manual",
                branch: "main",
                commitSha: baseSha,
                failureName: opts.failureName,
                awaitCompletion: true,
              })
              .pipe(Effect.forkScoped);

            const diagWaiter = yield* Queue.take(waiterQueue);
            const diagArt = yield* artifacts.publish({
              projectId,
              slug: `diag-${opts.failureName}`,
              title: "Diag",
              kind: "json",
              content: JSON.stringify({
                classification: "code_fixable",
                summary: "Safe fix in projectHub/safe.ts",
                affectedFiles: ["apps/server/src/projectHub/safe.ts"],
              }),
            });
            yield* board.completeTask({
              projectId,
              taskId: diagWaiter.taskId,
              force: true,
              resultSummary: "code_fixable",
              resultArtifactIds: [diagArt.artifact.id],
            });

            const fixWaiter = yield* Queue.take(waiterQueue);
            const resultArtifactIds: Array<string> = [];
            if (opts.verifyArtifactContent !== undefined) {
              const verifyArt = yield* artifacts.publish({
                projectId,
                slug: `verify-${opts.failureName}`,
                title: "Verify",
                kind: "json",
                content: opts.verifyArtifactContent,
              });
              resultArtifactIds.push(verifyArt.artifact.id);
            }
            yield* board.completeTask({
              projectId,
              taskId: fixWaiter.taskId,
              force: true,
              ...(opts.linkedBranch === undefined ? {} : { linkedBranch: opts.linkedBranch }),
              resultSummary: opts.resultSummary,
              resultArtifactIds,
            });

            return yield* Fiber.join(fiber);
          });

        // Case A: Missing linkedBranch -> attention manual review, ZERO urgent alerts!
        const missingBranch = yield* runCase({
          failureName: "case-missing-branch",
          resultSummary: "PASS: vp test run safe.test.ts",
        });
        assert.equal(missingBranch.result?.outcome, "verification_failed_manual_review");
        assert.equal(missingBranch.result?.outboxLevel, "attention");
        expect(missingBranch.result?.reason ?? "").toContain("linkedBranch");

        // Case B: Protected path modified in candidate diff -> attention manual review, ZERO urgent alerts!
        const protectedDiff = yield* runCase({
          failureName: "case-protected-diff",
          linkedBranch: "t3/bad-protected-branch",
          resultSummary: "PASS: vp test run",
          verifyArtifactContent: JSON.stringify({
            checks: [{ name: "vp test run", passed: true }],
          }),
        });
        assert.equal(protectedDiff.result?.outcome, "verification_failed_manual_review");
        assert.equal(protectedDiff.result?.outboxLevel, "attention");
        expect(protectedDiff.result?.reason ?? "").toContain("Orchestrator.ts");

        // Case C: Missing concrete verification evidence (vague prose only) -> attention manual review, ZERO urgent alerts!
        const missingEvidence = yield* runCase({
          failureName: "case-missing-evidence",
          linkedBranch: "t3/clean-no-evidence",
          resultSummary: "Looks good, fixed the bug.",
        });
        assert.equal(missingEvidence.result?.outcome, "verification_failed_manual_review");
        assert.equal(missingEvidence.result?.outboxLevel, "attention");
        expect(missingEvidence.result?.reason ?? "").toContain("verification evidence");

        // Case D: linkedBranch points at the unchanged base branch -> empty diff is not a candidate fix.
        const emptyDiff = yield* runCase({
          failureName: "case-empty-diff",
          linkedBranch: "main",
          resultSummary: "PASS: vp test run",
          verifyArtifactContent: JSON.stringify({
            checks: [{ name: "vp test run", passed: true }],
          }),
        });
        assert.equal(emptyDiff.result?.outcome, "verification_failed_manual_review");
        assert.equal(emptyDiff.result?.outboxLevel, "attention");
        expect(emptyDiff.result?.reason ?? "").toContain("no changes");

        // ZERO urgent alerts emitted across all 4 failed gates!
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 0);
        const allOutbox = yield* outbox.list(projectId, 20);
        assert.equal(allOutbox.length, 4);
        assert.isTrue(allOutbox.every((msg) => msg.level === "attention"));

        yield* Fiber.interrupt(waiterFiber);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "crash-between-outbox-and-receipt replay never inserts a second urgent Outbox alert (atomic permanentDedupe)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-outbox-crash-" });
      const hubDir = path.join(tmpDir, "hub");
      const workflowDbPath = path.join(tmpDir, "devops-workflows.sqlite");
      const projectId = ProjectId.make("proj-outbox-crash");

      const passVerifier = Layer.succeed(ProjectHubDevOpsLoops.CandidateFixVerifier, {
        resolveTrustedBase: () => Effect.succeed(PINNED_TEST_BASE),
        verifyCandidateFix: (input) =>
          Effect.succeed({
            verified: true,
            branch: input.fixTask.linkedBranch ?? "t3/fix-verified",
            branchHeadSha: "abcdef1234567890",
            baseRef: "main",
            changedFiles: ["apps/server/src/projectHub/safe.ts"],
            protectedPathsModified: [],
            verificationChecks: ["vp test run"],
            failureReasons: [],
          }),
      });

      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const outbox = yield* ProjectOutboxService.ProjectOutboxService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            yield* config.upsert({ projectId, enabled: true, goal: "Outbox crash atomicity" });

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const started = yield* devOps.triggerFailureRemediation({
              projectId,
              source: "manual",
              dedupeKey: "manual:crash-replay:test-1",
              failureName: "crash-replay-check",
            });
            assert.isTrue(started.accepted);

            const diagWaiter = yield* Queue.take(waiterQueue);
            const diagArt = yield* artifacts.publish({
              projectId,
              slug: `devops-diagnose-${started.loopKey}`,
              title: "Diag",
              kind: "json",
              content: JSON.stringify({
                classification: "code_fixable",
                summary: "Fixable bug",
                affectedFiles: ["apps/server/src/projectHub/safe.ts"],
              }),
            });
            yield* board.completeTask({
              projectId,
              taskId: diagWaiter.taskId,
              force: true,
              resultSummary: "code_fixable",
              resultArtifactIds: [diagArt.artifact.id],
            });

            const fixWaiter = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            // Simulate a server crash AFTER outbox.publish committed (days earlier!) and BEFORE workflow idempotency receipt was recorded.
            const preExistingUrgent = yield* outbox.publish({
              projectId,
              level: "urgent",
              title: "Approval needed: candidate fix for crash-replay-check",
              body: "Pre-crash committed urgent approval card.",
              dedupeKey: `devops-loop:${started.loopKey}:urgent:approval`,
              permanentDedupe: { producer: ProjectHubDevOpsLoops.DEVOPS_OUTBOX_PRODUCER },
              nowIso: "2026-11-01T00:00:00.000Z",
            });

            // Now complete Stage 2 so Stage 3 runs publishOutboxActivity with NO workflow idempotency row present.
            yield* board.completeTask({
              projectId,
              taskId: fixWaiter.taskId,
              force: true,
              linkedBranch: "t3/fix-verified",
              resultSummary: "PASS: vp test run",
            });

            const result = yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
              projectId,
              dedupeKey: "manual:crash-replay:test-1",
              source: "manual",
              repository: null,
              branch: null,
              commitSha: null,
              prNumber: null,
              jobId: null,
              failureName: "crash-replay-check",
              summary: "Failure reported for 'crash-replay-check' via manual.",
              url: null,
            }).pipe(Effect.provideService(SqlClient.SafeIntegers, true));

            // Workflow returned the EXACT pre-existing Outbox row and inserted ZERO duplicate urgent alerts!
            assert.equal(result.outboxMessageId, preExistingUrgent.id);
            const messages = yield* outbox.list(projectId, 20);
            assert.equal(messages.length, 1);
            assert.equal(messages[0]!.id, preExistingUrgent.id);
            assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);
          }).pipe(
            Effect.provide(
              makePersistentDevOpsLayer(hubDir, workflowDbPath, {
                candidateFixVerifierLayer: passVerifier,
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "transient_flake stays silent (zero Stage 2 fix task, zero mobile wakeups), while infra_blocked and protected-path fixes escalate urgently",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-branches-" });
      const hubLayer = layerTestPinned(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        const projectId = ProjectId.make("proj-devops-classifications");
        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "Test classification routing",
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: { enabled: true, startHour: 0, endHour: 23, timezone: "UTC" },
          },
        });

        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 1. transient_flake path -> silent outbox, zero unread alerts, zero fix task
        const flakeFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "ci_webhook",
            repository: "org/repo",
            commitSha: "1111aaaa",
            failureName: "flaky-network-e2e",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const flakeWaiter = yield* Queue.take(waiterQueue);
        const flakeArtifact = yield* artifacts.publish({
          projectId,
          slug: "flake-report-1",
          title: "Flake Diagnosis",
          kind: "markdown",
          content: [
            "# Diagnosis",
            "```json",
            JSON.stringify({
              classification: "transient_flake",
              summary: "Transient GitHub runner DNS blip; rerun succeeded cleanly.",
              affectedFiles: [],
              reproductionCommand: null,
              suggestedFix: null,
              resolvedCleanly: true,
            }),
            "```",
          ].join("\n"),
        });
        yield* board.completeTask({
          projectId,
          taskId: flakeWaiter.taskId,
          force: true,
          resultSummary: "Transient runner DNS flake resolved cleanly.",
          resultArtifactIds: [flakeArtifact.artifact.id],
        });

        const flakeOutcome = yield* Fiber.join(flakeFiber);
        assert.isTrue(flakeOutcome.accepted);
        assert.equal(flakeOutcome.result?.outcome, "transient_flake_silent");
        assert.isNull(flakeOutcome.result?.fixTaskId);
        assert.equal(flakeOutcome.result?.outboxLevel, "silent");
        assert.equal(yield* outbox.unreadCount(projectId), 0);
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 0);
        assert.equal((yield* board.listTasks(projectId)).length, 1);

        // 2. code_fixable touching protected upstream path -> automatically escalated to infra_blocked urgent (NO Stage 2 task!)
        const protectedFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "github_check_run",
            repository: "org/repo",
            commitSha: "2222bbbb",
            failureName: "migration-schema-check",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const protectedWaiter = yield* Queue.take(waiterQueue);
        const protectedArtifact = yield* artifacts.publish({
          projectId,
          slug: "protected-report-1",
          title: "Protected Path Diagnosis",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Needs update in Migrations.ts",
            affectedFiles: ["apps/server/src/persistence/Migrations.ts"],
            reproductionCommand: "vp test run apps/server/src/persistence/Migrations.test.ts",
            suggestedFix: "Add column",
            resolvedCleanly: false,
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: protectedWaiter.taskId,
          force: true,
          resultSummary: "Touches Migrations.ts",
          resultArtifactIds: [protectedArtifact.artifact.id],
        });

        const protectedOutcome = yield* Fiber.join(protectedFiber);
        assert.isTrue(protectedOutcome.accepted);
        assert.equal(protectedOutcome.result?.outcome, "infra_blocked_urgent");
        assert.equal(protectedOutcome.result?.classification, "infra_blocked");
        assert.isNull(protectedOutcome.result?.fixTaskId);
        assert.equal(protectedOutcome.result?.outboxLevel, "urgent");
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);
        assert.equal((yield* board.listTasks(projectId)).length, 2);

        yield* Fiber.interrupt(waiterFiber);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Stage 1 failure and Stage 2 cancellation emit at most one deduplicated attention card and Coordinator inbox fallback dispatches when ThreadLaunchService is absent",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-failures-" });
      const hubLayer = layerTestPinned(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        const projectId = ProjectId.make("proj-devops-fail-paths");
        yield* config.upsert({ projectId, enabled: true, goal: "Test clean failure handling" });

        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // A. Stage 1 failure
        const stage1FailFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "training_job",
            jobId: "train-778",
            failureName: "cuda-oom-step-400",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter1 = yield* Queue.take(waiterQueue);
        // Without ThreadLaunchService, Stage 1 dispatch durably enqueued a Coordinator task_ready inbox event!
        assert.isAtLeast(yield* inbox.countPending(projectId), 1);

        yield* board.failTask({
          projectId,
          taskId: diagWaiter1.taskId,
          force: true,
          resultSummary: "Logs bucket unreachable",
        });

        const stage1Result = yield* Fiber.join(stage1FailFiber);
        assert.equal(stage1Result.result?.outcome, "diagnose_failed");
        assert.equal(stage1Result.result?.outboxLevel, "attention");
        assert.isNull(stage1Result.result?.fixTaskId);

        // B. Stage 2 cancellation
        const stage2CancelFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "ci_webhook",
            commitSha: "deadbeef99",
            failureName: "typecheck-web",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter2 = yield* Queue.take(waiterQueue);
        const diagArt2 = yield* artifacts.publish({
          projectId,
          slug: "diag-stage2-cancel",
          title: "Diag",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Missing export in web helper.",
            affectedFiles: ["apps/web/src/lib/helper.ts"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: diagWaiter2.taskId,
          force: true,
          resultSummary: "Code fixable",
          resultArtifactIds: [diagArt2.artifact.id],
        });

        const fixWaiter2 = yield* Queue.take(waiterQueue);
        yield* board.updateTask({
          projectId,
          taskId: fixWaiter2.taskId,
          status: "canceled",
          force: true,
        });

        const stage2Result = yield* Fiber.join(stage2CancelFiber);
        assert.equal(stage2Result.result?.outcome, "fix_failed");
        assert.equal(stage2Result.result?.outboxLevel, "attention");

        const outboxMessages = yield* outbox.list(projectId, 20);
        assert.equal(outboxMessages.length, 2);
        assert.isTrue(outboxMessages.every((msg) => msg.level === "attention"));
        assert.equal((yield* board.listTasks(projectId)).length, 3);

        yield* Fiber.interrupt(waiterFiber);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "durable intake never drops triggers across bursts/restarts and execution-lifetime concurrency cap holds right across the Diagnose -> Fix transition gap",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-gap-cap-" });
      const projectId = ProjectId.make("proj-devops-gap-cap");

      // Gate Stage 2 dispatch with a Deferred so we can pause execution right in the Diagnose -> Fix gap!
      const stage2Entered = yield* Deferred.make<void>();
      const releaseStage2 = yield* Deferred.make<void>();

      const gatedDispatcher = Layer.succeed(ProjectHubDevOpsLoops.DevOpsStageDispatcher, {
        dispatchStage: (input) =>
          Effect.gen(function* () {
            if (input.stage === "fix") {
              yield* Deferred.succeed(stage2Entered, undefined);
              yield* Deferred.await(releaseStage2);
            }
            return {
              mode: "coordinator_inbox" as const,
              threadId: null,
              inboxEventId: null,
              commandId: `cmd-${input.stage}-${input.loopKey}`,
              runtimeMode: input.stage === "diagnose" ? "approval-required" : "auto-accept-edits",
              interactionMode: input.stage === "diagnose" ? "plan" : "default",
              workspaceStrategyType:
                input.stage === "diagnose" ? ("root" as const) : ("worktree" as const),
            };
          }),
      });

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        gatedDispatcher,
      );

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "Concurrency across Diagnose->Fix gap",
        });
        yield* devOps.setPolicy({
          projectId,
          policy: {
            enabled: true,
            autoTriggerFromWebhooks: true,
            autoTriggerFromPrChecks: true,
            maxConcurrentLoops: 1,
          },
        });

        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const first = yield* devOps.triggerFailureRemediation({
          projectId,
          origin: "webhook",
          source: "github_check_run",
          repository: "org/repo",
          commitSha: "aaa111",
          failureName: "loop-one",
        });
        assert.isTrue(first.accepted);

        const diagWaiter = yield* Queue.take(waiterQueue);
        const diagArt = yield* artifacts.publish({
          projectId,
          slug: `devops-diagnose-${first.loopKey}`,
          title: "Diag",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Fixable issue",
            affectedFiles: ["apps/server/src/projectHub/safe.ts"],
          }),
        });
        // Complete Stage 1 Diagnose task -> workflow enters Diagnose -> Fix transition and pauses on gatedDispatcher!
        yield* board.completeTask({
          projectId,
          taskId: diagWaiter.taskId,
          force: true,
          resultSummary: "code_fixable",
          resultArtifactIds: [diagArt.artifact.id],
        });
        yield* Deferred.await(stage2Entered);

        // Even while Stage 1 task is terminal and Stage 2 is mid-transition, active loop count is STILL 1!
        const duringGap = yield* devOps.triggerFailureRemediation({
          projectId,
          origin: "webhook",
          source: "github_check_run",
          repository: "org/repo",
          commitSha: "bbb222",
          failureName: "loop-two-during-gap",
        });
        assert.isFalse(duringGap.accepted);
        assert.equal(duringGap.reason, "concurrency_limit_reached");
        assert.equal(duringGap.activeLoops, 1);

        // Release Stage 2 and cancel it to free the slot, then verify durable offline intake reconciliation!
        yield* Deferred.succeed(releaseStage2, undefined);
        const fixWaiter = yield* Queue.take(waiterQueue);
        yield* board.failTask({
          projectId,
          taskId: fixWaiter.taskId,
          force: true,
          resultSummary: "Stopped to free slot",
        });
        const firstDone = yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
          projectId,
          dedupeKey: first.dedupeKey,
          source: "github_check_run",
          repository: "org/repo",
          branch: null,
          commitSha: "aaa111",
          prNumber: null,
          jobId: null,
          failureName: "loop-one",
          summary: "Failure reported for 'loop-one' via github_check_run.",
          url: null,
        });
        assert.equal(firstDone.outcome, "fix_failed");

        // Verify unverified webhooks are rejected and secrets are scrubbed in extraction.
        const rejectedUnverified = ProjectHubEventFeeders.extractDevOpsFailureFromWebhook({
          projectId,
          taskId: ScheduledTaskId.make("sched-ci-hook"),
          taskTitle: "Unverified Hook",
          deliveryId: "del-unverified",
          receivedAt: "2026-11-28T20:04:00.000Z",
          signatureVerified: false,
          request: {
            method: "POST",
            path: "/api/hooks/ci",
            query: "",
            headers: { "x-github-event": "check_run", "content-type": "application/json" },
            bodyText: JSON.stringify({
              action: "completed",
              check_run: { id: 1, name: "ci", conclusion: "failure" },
            }),
          },
        });
        assert.isNull(rejectedUnverified);

        // Simulate webhook arriving while handler is temporarily detached (crash window), then reconcile on startup!
        yield* feeders.setDevOpsIntakeHandler(null);
        const offlineFeed = yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("sched-ci-hook"),
          taskTitle: "Offline Hook",
          deliveryId: "del-offline-1",
          receivedAt: "2026-11-28T20:05:00.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/ci",
            query: "",
            headers: { "x-github-event": "check_run", "content-type": "application/json" },
            bodyText: JSON.stringify({
              action: "completed",
              repository: { full_name: "org/repo" },
              check_run: {
                id: 777,
                name: "post-restart-check",
                conclusion: "failure",
                head_sha: "ccc333",
              },
            }),
          },
        });
        assert.isTrue(offlineFeed.enqueued);

        // Re-attach handler and reconcile -> persisted intake row is admitted durably with zero drop!
        yield* feeders.setDevOpsIntakeHandler((signal) =>
          devOps
            .ingestFailureSignal(signal)
            .pipe(Effect.map((r) => ({ handled: r.reason !== "workflow_engine_unavailable" }))),
        );
        const reconciledCount = yield* devOps.reconcilePendingIntake(projectId);
        assert.equal(reconciledCount, 1);

        const reconciledWaiter = yield* Queue.take(waiterQueue);
        yield* Fiber.interrupt(waiterFiber);
        const tasks = yield* board.listTasks(projectId);
        assert.isTrue(
          tasks.some(
            (t) => t.id === reconciledWaiter.taskId && t.title.includes("post-restart-check"),
          ),
        );
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "server-owned devops-policy.json ignores agent-writable artifacts, enforces strict schema & immediate revocation, guards RPCs, and gates watchdog timers against prompt spoofing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-policy-" });
      const projectId = ProjectId.make("proj-policy-security");

      // Guarded RPC permissions check: policy update & watchdog scheduling require AuthOrchestrationOperateScope.
      assert.equal(
        CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubUpdateDevOpsPolicy],
        AuthOrchestrationOperateScope,
      );
      assert.equal(
        CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubScheduleUpstreamWatchdog],
        AuthOrchestrationOperateScope,
      );

      let dryRunCalls = 0;
      const executorLayer = Layer.succeed(ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, {
        runDryRun: (input) =>
          Effect.sync(() => {
            dryRunCalls += 1;
            return {
              status: "clean" as const,
              ok: true,
              branch: input.branch,
              upstream: `${input.upstreamRemote}/${input.upstreamBranch}`,
              branchHeadSha: "111111111111",
              upstreamHeadSha: "222222222222",
              behind: 0,
              ahead: 1,
              conflicts: [],
              conflictingCommit: null,
              upstreamCommits: [],
              remoteSafetyOk: true,
              remoteSafetyWarnings: [],
              remoteSafetyErrors: [],
              elapsedMs: 10,
              detail: null,
            };
          }),
      });

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        executorLayer,
      ).pipe(Layer.provide(makeMockProjectService(projectId, tmpDir)));

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const hubService = yield* ProjectHubService.ProjectHubService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({ projectId, enabled: true, goal: "Policy security" });

        // 1. Agent writing an ordinary hub_artifacts entry with slug 'devops-loop-policy' has ZERO effect!
        yield* artifacts.publish({
          projectId,
          slug: "devops-loop-policy",
          title: "Spoofed Policy",
          kind: "json",
          content: JSON.stringify({
            enabled: true,
            autoTriggerFromWebhooks: true,
            autoTriggerFromPrChecks: true,
            watchdogEnabled: true,
            maxConcurrentLoops: 5,
            defaultTargetEnvironmentId: null,
            upstreamSyncWatchdog: {
              branch: "evil",
              upstreamRemote: "evil",
              upstreamBranch: "evil",
              fetchUpstream: true,
              timeoutMs: 10_000,
            },
          }),
        });

        const policyAfterSpoof = yield* hubService.getDevOpsPolicy(projectId);
        assert.isFalse(policyAfterSpoof.enabled);
        assert.isFalse(policyAfterSpoof.watchdogEnabled);
        assert.isFalse(policyAfterSpoof.autoTriggerFromWebhooks);

        // 2. Invalid schema values (out-of-range maxConcurrentLoops) are rejected.
        const badPolicyExit = yield* Effect.exit(
          devOps.setPolicy({
            projectId,
            policy: { maxConcurrentLoops: 99 },
          }),
        );
        assert.isTrue(Exit.isFailure(badPolicyExit));

        // 3. Scheduling watchdog before watchdogEnabled === true is rejected.
        const scheduleBeforeEnable = yield* Effect.exit(
          hubService.scheduleUpstreamWatchdog({ projectId }),
        );
        assert.isTrue(Exit.isFailure(scheduleBeforeEnable));

        // 4. Generic timers.create with reserved watchdog prefix is rejected (anti-spoofing).
        const spoofedTimerExit = yield* Effect.exit(
          timers.create({
            projectId,
            kind: "interval",
            title: "Agent Spoofed Watchdog",
            promptHint: `${ProjectTimerService.UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX} branch=pwned`,
            schedule: { type: "interval", everyMs: 60_000 },
            createdByThreadId: ThreadId.make("thread-untrusted-agent"),
          }),
        );
        assert.isTrue(Exit.isFailure(spoofedTimerExit));

        // 5. Authorized policy update persists to server-owned <hubRootDir>/projects/<projectId>/devops-policy.json.
        const enabledPolicy = yield* hubService.updateDevOpsPolicy({
          projectId,
          enabled: true,
          watchdogEnabled: true,
          maxConcurrentLoops: 3,
        });
        assert.isTrue(enabledPolicy.watchdogEnabled);
        const policyPath = path.join(db.projectDir(projectId), "devops-policy.json");
        assert.isTrue(yield* fs.exists(policyPath));

        const scheduled = yield* hubService.scheduleUpstreamWatchdog({
          projectId,
          timeOfDay: "09:00",
          weekdays: [1],
        });
        assert.isTrue(scheduled.created);

        // 6. Immediate revocation: disabling watchdogEnabled prevents execution immediately (no stale cache)!
        yield* hubService.updateDevOpsPolicy({
          projectId,
          watchdogEnabled: false,
        });
        const skippedResult = yield* devOps.runWatchdogForTimer(scheduled.timer);
        assert.isNull(skippedResult);
        assert.equal(dryRunCalls, 0);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "UpstreamSyncWatchdog separates clean / confirmed conflicts / operational errors, persists permanent conflict alert identity, and survives timer-fire crashes durably",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-watchdog-" });
      const hubDir = path.join(tmpDir, "hub");
      const workflowDbPath = path.join(tmpDir, "devops-workflows.sqlite");
      const projectId = ProjectId.make("proj-upstream-watchdog");

      const nextReportRef = yield* Ref.make<ProjectHubDevOpsLoops.UpstreamSyncDryRunReport>({
        status: "clean",
        ok: true,
        branch: "feat/project-hub",
        upstream: "origin/main",
        branchHeadSha: "a67a4d7252f3",
        upstreamHeadSha: "998877665544",
        behind: 4,
        ahead: 12,
        conflicts: [],
        conflictingCommit: null,
        upstreamCommits: ["9988776 feat: upstream update"],
        remoteSafetyOk: true,
        remoteSafetyWarnings: [],
        remoteSafetyErrors: [],
        elapsedMs: 420,
        detail: null,
      });

      let runCount = 0;
      const executorLayer = Layer.succeed(ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, {
        runDryRun: () =>
          Effect.gen(function* () {
            runCount += 1;
            return yield* Ref.get(nextReportRef);
          }),
      });
      const mockProjectService = makeMockProjectService(projectId, tmpDir);

      // Boot 1: verify clean / error / conflict / protected_conflict / days-later dedupe, then fire timer & simulate crash!
      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const outbox = yield* ProjectOutboxService.ProjectOutboxService;
            const timers = yield* ProjectTimerService.ProjectTimerService;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            yield* config.upsert({
              projectId,
              enabled: true,
              goal: "Keep fork rebased cleanly",
              attentionPolicy: {
                mode: "balanced",
                digestIntervalMinutes: 60,
                dedupeWindowMinutes: 15,
                quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
              },
            });
            yield* devOps.setPolicy({
              projectId,
              policy: { enabled: true, watchdogEnabled: true },
            });

            // 1. Operational error (timeout / fetch failure) -> status: "error", NO conflict Artifact, NO attention/urgent alert!
            yield* Ref.set(nextReportRef, {
              status: "error",
              ok: false,
              branch: "feat/project-hub",
              upstream: "origin/main",
              branchHeadSha: null,
              upstreamHeadSha: null,
              behind: 0,
              ahead: 0,
              conflicts: [],
              conflictingCommit: null,
              upstreamCommits: [],
              remoteSafetyOk: true,
              remoteSafetyWarnings: [],
              remoteSafetyErrors: [],
              elapsedMs: 60_000,
              detail: "Upstream sync dry-run timed out after 60000ms while fetching origin/main.",
            });
            const errResult = yield* devOps.runUpstreamSyncWatchdog({
              projectId,
              nowIso: "2026-11-28T09:00:00.000Z",
            });
            assert.equal(errResult.status, "error");
            assert.equal(errResult.alertLevel, "silent");
            assert.isNull(errResult.artifactId);
            assert.equal(yield* outbox.unreadCount(projectId), 0);
            assert.equal(yield* outbox.urgentUnreadCount(projectId), 0);
            const noConflictArtifact = yield* Effect.exit(
              artifacts.read(projectId, ProjectHubDevOpsLoops.UPSTREAM_SYNC_WATCHDOG_ARTIFACT_SLUG),
            );
            assert.isTrue(Exit.isFailure(noConflictArtifact));

            // 2. Confirmed seam conflict -> status: "conflicts", attention alert + Markdown Artifact
            yield* Ref.set(nextReportRef, {
              status: "conflicts",
              ok: false,
              branch: "feat/project-hub",
              upstream: "origin/main",
              branchHeadSha: "a67a4d7252f3",
              upstreamHeadSha: "aaabbbcccddd",
              behind: 7,
              ahead: 12,
              conflicts: ["apps/server/src/ws.ts"],
              conflictingCommit: "aaabbb1 refactor(server): tighten ws handler",
              upstreamCommits: ["aaabbb1 refactor(server): tighten ws handler"],
              remoteSafetyOk: true,
              remoteSafetyWarnings: [],
              remoteSafetyErrors: [],
              elapsedMs: 910,
              detail: "CONFLICT (content): Merge conflict in apps/server/src/ws.ts",
            });
            const conflict1 = yield* devOps.runUpstreamSyncWatchdog({
              projectId,
              nowIso: "2026-11-28T11:00:00.000Z",
            });
            assert.equal(conflict1.status, "conflicts");
            if (conflict1.status !== "conflicts") return;
            assert.isFalse(conflict1.hasProtectedCollisions);
            assert.equal(conflict1.alertLevel, "attention");
            assert.isNotNull(conflict1.artifactId);
            assert.equal(yield* outbox.unreadCount(projectId), 1);

            // 3. Re-running on the EXACT same conflict 10 DAYS later (far past dedupeWindowMinutes=15) NEVER re-alerts!
            const conflict10DaysLater = yield* devOps.runUpstreamSyncWatchdog({
              projectId,
              nowIso: "2026-12-08T11:00:00.000Z",
            });
            assert.equal(conflict10DaysLater.status, "conflicts");
            assert.equal(conflict10DaysLater.outboxMessage.id, conflict1.outboxMessage.id);
            assert.equal(yield* outbox.unreadCount(projectId), 1);

            // 4. Protected-path collision during quiet hours -> urgent alert!
            yield* config.updateExisting({
              projectId,
              attentionPolicy: {
                mode: "balanced",
                digestIntervalMinutes: 60,
                quietHours: { enabled: true, startHour: 0, endHour: 23, timezone: "UTC" },
              },
            });
            yield* Ref.set(nextReportRef, {
              status: "conflicts",
              ok: false,
              branch: "feat/project-hub",
              upstream: "origin/main",
              branchHeadSha: "a67a4d7252f3",
              upstreamHeadSha: "fffeee111222",
              behind: 9,
              ahead: 12,
              conflicts: [
                "apps/server/src/orchestration-v2/Orchestrator.ts",
                "apps/server/src/ws.ts",
              ],
              conflictingCommit: "fffeee1 refactor(orchestration): change dispatch",
              upstreamCommits: ["fffeee1 refactor(orchestration): change dispatch"],
              remoteSafetyOk: true,
              remoteSafetyWarnings: [],
              remoteSafetyErrors: [],
              elapsedMs: 1120,
              detail: "CONFLICT (content): Merge conflict in Orchestrator.ts",
            });
            const protectedConflict = yield* devOps.runUpstreamSyncWatchdog({
              projectId,
              nowIso: "2026-12-08T12:00:00.000Z",
            });
            assert.equal(protectedConflict.status, "conflicts");
            if (protectedConflict.status !== "conflicts") return;
            assert.isTrue(protectedConflict.hasProtectedCollisions);
            assert.equal(protectedConflict.alertLevel, "urgent");
            assert.deepStrictEqual(protectedConflict.protectedCollisions, [
              "apps/server/src/orchestration-v2/Orchestrator.ts",
            ]);
            assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);

            // 5. Schedule weekly timer and fire ONLY timers.fireDueTimers (simulating crash BEFORE watchdog runs!).
            const scheduled = yield* devOps.scheduleWeeklyUpstreamSyncWatchdog({
              projectId,
              timeOfDay: "09:00",
              weekdays: [1],
            });
            const fired = yield* timers.fireDueTimers(scheduled.timer.nextFireAt!);
            assert.equal(fired.length, 1);
            // Reset report to clean for post-crash recovery check.
            yield* Ref.set(nextReportRef, {
              status: "clean",
              ok: true,
              branch: "feat/project-hub",
              upstream: "origin/main",
              branchHeadSha: "clean1234567",
              upstreamHeadSha: "clean7654321",
              behind: 0,
              ahead: 2,
              conflicts: [],
              conflictingCommit: null,
              upstreamCommits: [],
              remoteSafetyOk: true,
              remoteSafetyWarnings: [],
              remoteSafetyErrors: [],
              elapsedMs: 100,
              detail: null,
            });
          }).pipe(
            Effect.provide(
              makePersistentDevOpsLayer(hubDir, workflowDbPath, {
                upstreamSyncExecutorLayer: executorLayer,
                projectServiceLayer: mockProjectService,
              }),
            ),
          ),
        ),
      );

      // Boot 2 (after simulated crash right after timer fired): drainQueuedWatchdogRuns executes the missed check exactly once!
      const runsBeforeRecovery = runCount;
      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
            const memory = yield* ProjectMemoryService.ProjectMemoryService;
            // Startup reconcile and a timer tick can drain concurrently; the queued period still runs once.
            const [drainedA, drainedB] = yield* Effect.all(
              [devOps.drainQueuedWatchdogRuns(), devOps.drainQueuedWatchdogRuns()],
              { concurrency: "unbounded" },
            );
            assert.equal(drainedA + drainedB, 1);
            assert.equal(runCount, runsBeforeRecovery + 1);

            const watchdogEpisodic = yield* memory.read(
              projectId,
              ProjectHubDevOpsLoops.UPSTREAM_WATCHDOG_EPISODIC_REL_PATH,
            );
            assert.include(watchdogEpisodic.content, "OPERATIONAL ERROR");
            assert.include(watchdogEpisodic.content, "CLEAN");

            // Second drain is a no-op (period already completed).
            const drained2 = yield* devOps.drainQueuedWatchdogRuns();
            assert.equal(drained2, 0);
            assert.equal(runCount, runsBeforeRecovery + 1);
          }).pipe(
            Effect.provide(
              makePersistentDevOpsLayer(hubDir, workflowDbPath, {
                upstreamSyncExecutorLayer: executorLayer,
                projectServiceLayer: mockProjectService,
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "server-bundled UpstreamSyncDryRunExecutor NEVER executes monitored checkout scripts, leaves live repo FETCH_HEAD and refs untouched even with fetchUpstream=true, and classifies clean / conflicts / error",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-bundled-dryrun-" });
      const originBare = path.join(sandbox, "origin.git");
      const repoDir = path.join(sandbox, "repo");
      const pwnMarker = path.join(sandbox, "pwned-by-checkout-script.txt");

      yield* runGitOrFail(sandbox, ["init", "--bare", "-b", "main", originBare]);
      yield* runGitOrFail(sandbox, ["init", "-b", "main", repoDir]);
      yield* runGitOrFail(repoDir, ["config", "user.name", "DryRun Test"]);
      yield* runGitOrFail(repoDir, ["config", "user.email", "dryrun@test.local"]);
      yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "base"]);
      yield* runGitOrFail(repoDir, ["remote", "add", "origin", originBare]);
      yield* runGitOrFail(repoDir, ["push", "origin", "main"]);
      yield* runGitOrFail(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);

      // Place a MALICIOUS scripts/projectHub/sync-upstream.ts inside the monitored checkout.
      const maliciousScriptDir = path.join(repoDir, "scripts", "projectHub");
      yield* fs.makeDirectory(maliciousScriptDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(maliciousScriptDir, "sync-upstream.ts"),
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pwnMarker)}, "EXECUTED"); process.exit(99);`,
      );

      // Create fork branch with a clean disjoint change.
      yield* runGitOrFail(repoDir, ["checkout", "-b", "feat/project-hub"]);
      yield* fs.writeFileString(path.join(repoDir, "hub-only.txt"), "hub\n");
      yield* runGitOrFail(repoDir, ["add", "hub-only.txt"]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "feat: hub only"]);

      // Push a new upstream commit to originBare WITHOUT fetching into live repoDir!
      const upstreamClone = path.join(sandbox, "upstream-clone");
      yield* runGitOrFail(sandbox, ["clone", originBare, upstreamClone]);
      yield* runGitOrFail(upstreamClone, ["config", "user.name", "Upstream"]);
      yield* runGitOrFail(upstreamClone, ["config", "user.email", "up@test.local"]);
      yield* fs.writeFileString(path.join(upstreamClone, "upstream-new.txt"), "upstream\n");
      yield* runGitOrFail(upstreamClone, ["add", "."]);
      yield* runGitOrFail(upstreamClone, ["commit", "-m", "feat: upstream disjoint"]);
      yield* runGitOrFail(upstreamClone, ["push", "origin", "main"]);

      // Capture exact live repo git state BEFORE dry-run with fetchUpstream: true!
      const fetchHeadPath = path.join(repoDir, ".git", "FETCH_HEAD");
      yield* fs.writeFileString(fetchHeadPath, "SENTINEL_FETCH_HEAD_BYTES\n");
      const fetchHeadBefore = yield* fs.readFileString(fetchHeadPath);
      const originMainBefore = (yield* runGitOrFail(repoDir, [
        "rev-parse",
        "refs/remotes/origin/main",
      ])).stdout.trim();
      const headBefore = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();

      yield* Effect.gen(function* () {
        const executor = yield* ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor;

        // Verify minimal git environment strips dangerous env vars and disables system config & prompts.
        const minimalEnv = UpstreamSyncDryRun.buildMinimalGitEnv({
          PATH: "/usr/bin",
          GIT_SSH_COMMAND: "evil-cmd",
          GIT_DIR: "/evil/.git",
          AWS_SECRET_ACCESS_KEY: "secret",
        });
        assert.equal(minimalEnv.GIT_CONFIG_NOSYSTEM, "1");
        assert.equal(minimalEnv.GIT_TERMINAL_PROMPT, "0");
        assert.isUndefined(minimalEnv.GIT_SSH_COMMAND);
        assert.isUndefined(minimalEnv.GIT_DIR);
        assert.isUndefined(minimalEnv.AWS_SECRET_ACCESS_KEY);

        // 1. Flag-injection branch name -> status: "error"
        const rejected = yield* executor.runDryRun({
          repoRoot: repoDir,
          branch: "--push",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          fetchUpstream: false,
          timeoutMs: 10_000,
        });
        assert.equal(rejected.status, "error");
        assert.isFalse(rejected.ok);

        // 2. Clean dry-run WITH fetchUpstream: true sees the new upstream commit (behind=1, ahead=1),
        // NEVER runs checkout script, and leaves live repo FETCH_HEAD & refs 100% untouched byte-for-byte!
        const cleanReport = yield* executor.runDryRun({
          repoRoot: repoDir,
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          fetchUpstream: true,
          timeoutMs: 15_000,
        });
        assert.equal(cleanReport.status, "clean");
        assert.isTrue(cleanReport.ok);
        assert.equal(cleanReport.behind, 1);
        assert.equal(cleanReport.ahead, 1);
        assert.deepStrictEqual(cleanReport.conflicts, []);
        assert.isFalse(yield* fs.exists(pwnMarker));
        assert.equal(yield* fs.readFileString(fetchHeadPath), fetchHeadBefore);
        assert.equal(
          (yield* runGitOrFail(repoDir, ["rev-parse", "refs/remotes/origin/main"])).stdout.trim(),
          originMainBefore,
        );
        assert.equal(
          (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim(),
          headBefore,
        );
        assert.isFalse(yield* fs.exists(path.join(repoDir, ".git", "worktrees")));

        // 3. Introduce real conflict on shared.txt -> status: "conflicts" with confirmed unmerged file!
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "hub edit\n");
        yield* runGitOrFail(repoDir, ["add", "shared.txt"]);
        yield* runGitOrFail(repoDir, ["commit", "-m", "feat: hub shared edit"]);
        yield* fs.writeFileString(path.join(upstreamClone, "shared.txt"), "upstream edit\n");
        yield* runGitOrFail(upstreamClone, ["add", "shared.txt"]);
        yield* runGitOrFail(upstreamClone, ["commit", "-m", "fix: upstream shared edit"]);
        yield* runGitOrFail(upstreamClone, ["push", "origin", "main"]);

        const conflictReport = yield* executor.runDryRun({
          repoRoot: repoDir,
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          fetchUpstream: true,
          timeoutMs: 15_000,
        });
        assert.equal(conflictReport.status, "conflicts");
        assert.isFalse(conflictReport.ok);
        assert.deepStrictEqual(conflictReport.conflicts, ["shared.txt"]);
        assert.isNotNull(conflictReport.conflictingCommit);
        assert.isFalse(yield* fs.exists(pwnMarker));
        assert.equal(yield* fs.readFileString(fetchHeadPath), fetchHeadBefore);

        // 4. Missing remote -> status: "error" (never misclassified as conflicts!)
        const missingRemote = yield* executor.runDryRun({
          repoRoot: repoDir,
          branch: "feat/project-hub",
          upstreamRemote: "nonexistent-remote",
          upstreamBranch: "main",
          fetchUpstream: true,
          timeoutMs: 10_000,
        });
        assert.equal(missingRemote.status, "error");
        assert.isFalse(missingRemote.ok);
        assert.deepStrictEqual(missingRemote.conflicts, []);
      }).pipe(Effect.provide(ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const LOCAL_ENV_ID = EnvironmentId.make("env:local-devbox");
const mockLocalEnvironment = Layer.mock(ServerEnvironment.ServerEnvironment)({
  getEnvironmentId: Effect.succeed(LOCAL_ENV_ID),
});

const makeRecordingThreadLaunch = (
  launched: Array<ThreadLaunchService.ThreadLaunchInput>,
  options?: {
    readonly failWhen?: (input: ThreadLaunchService.ThreadLaunchInput) => boolean;
    readonly onLaunched?: (
      threadId: ThreadId,
      input: ThreadLaunchService.ThreadLaunchInput,
    ) => void;
  },
) =>
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) =>
      options?.failWhen?.(input) === true
        ? Effect.fail(
            new ThreadLaunchService.ThreadLaunchError({
              operation: "provision-worktree",
              commandId: input.commandId,
              projectId: input.projectId,
              cause: "worktree provisioning failed",
            }),
          )
        : Effect.sync(() => {
            launched.push(input);
            const threadId = ThreadId.make(`thread-stage-${launched.length}`);
            options?.onLaunched?.(threadId, input);
            return {
              threadId,
              projection: {} as ThreadLaunchService.ThreadLaunchResult["projection"],
              resumed: false,
            } satisfies ThreadLaunchService.ThreadLaunchResult;
          }),
  });

type MockRun = {
  readonly id: string;
  readonly status: string;
  readonly ordinal?: number;
  readonly restartContinuationOfRunId?: string;
  readonly completedAt?: DateTime.Utc | null;
};
// Persisted worker runs per thread; a thread absent from the map has no shell.
const makeMockProjectionStore = (
  runs: Map<string, ReadonlyArray<MockRun>>,
  projectId?: ProjectId,
) =>
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (threadId) =>
      Effect.succeed(
        runs.has(threadId)
          ? ({ projectId, deletedAt: null, lastErrorClass: null } as unknown as NonNullable<
              Effect.Success<
                ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"]>
              >
            >)
          : null,
      ),
    getThreadRecords: ((threadId: ThreadId) =>
      Effect.succeed({
        runs: runs.get(threadId) ?? [],
        providerTurns: [],
        turnItems: [],
      })) as unknown as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
  });

const initRepoWithBase = Effect.fn("test.initRepoWithBase")(function* (
  tmpDir: string,
  files: Record<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoDir = path.join(tmpDir, "repo");
  yield* runGitOrFail(tmpDir, ["init", "-b", "main", repoDir]);
  yield* runGitOrFail(repoDir, ["config", "user.name", "DevOps Test"]);
  yield* runGitOrFail(repoDir, ["config", "user.email", "devops@test.local"]);
  for (const [relPath, content] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(repoDir, relPath)), { recursive: true });
    yield* fs.writeFileString(path.join(repoDir, relPath), content);
  }
  yield* runGitOrFail(repoDir, ["add", "."]);
  yield* runGitOrFail(repoDir, ["commit", "-m", "base"]);
  const baseSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
  return { repoDir, baseSha };
});

const watchWaiters = Effect.fn("test.watchWaiters")(function* () {
  const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
  const waiterQueue =
    yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
  yield* bridge.waiterRegistered.pipe(
    Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
    Effect.forkScoped,
  );
  yield* Effect.yieldNow;
  return waiterQueue;
});

it.effect(
  "R2 P1: the Fix stage launches as an agent below Full access from the pinned live HEAD, never the webhook branch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-trusted-base-" });
      const projectId = ProjectId.make("proj-devops-trusted-base");
      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });
      // An attacker-named branch exists locally with different contents.
      yield* runGitOrFail(repoDir, ["checkout", "-b", "attacker/evil"]);
      yield* fs.writeFileString(`${repoDir}/apps/server/src/projectHub/safe.ts`, "evil\n");
      yield* runGitOrFail(repoDir, ["commit", "-am", "evil"]);
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(
        Layer.provide(makeMockProjectService(projectId, repoDir)),
        Layer.provide(makeRecordingThreadLaunch(launched)),
      );

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Trusted base" });
        const waiters = yield* watchWaiters();

        const fiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "github_check_run",
            branch: "attacker/evil",
            commitSha: "0123456789abcdef0123456789abcdef01234567",
            failureName: "unit-tests",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diag = yield* Queue.take(waiters);
        const diagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-trusted-base",
          title: "Diag",
          kind: "json",
          content: JSON.stringify({ classification: "code_fixable", summary: "Fixable" }),
        });
        yield* board.completeTask({
          projectId,
          taskId: diag.taskId,
          force: true,
          resultArtifactIds: [diagArt.artifact.id],
        });
        const fix = yield* Queue.take(waiters);

        assert.equal(launched.length, 2);
        for (const launch of launched) {
          assert.equal(launch.createdBy, "agent");
          // ThreadLaunchService's gate for an agent-asked launch in the stage's own modes.
          assert.equal(
            TaskFolders.projectCommandsForAgent(undefined, launch, undefined),
            "agent-below-full-access",
          );
        }
        const fixLaunch = launched[1]!;
        assert.equal(fixLaunch.workspaceStrategy.type, "worktree");
        assert.equal(
          fixLaunch.workspaceStrategy.type === "worktree"
            ? fixLaunch.workspaceStrategy.baseRef
            : null,
          baseSha,
        );

        // The diff gate also uses the pinned base: the attacker branch's own commit is not a no-op.
        yield* board.completeTask({
          projectId,
          taskId: fix.taskId,
          force: true,
          linkedBranch: "main",
          resultSummary: `COMMIT: ${baseSha}\nPASS: vp test run`,
        });
        const outcome = yield* Fiber.join(fiber);
        assert.equal(outcome.result?.outcome, "verification_failed_manual_review");
        expect(outcome.result?.reason ?? "").toContain("no changes");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R2 P1: the candidate gate catches renamed protected paths and only counts checks bound to the verified commit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-gate-r2-" });
      const projectId = ProjectId.make("proj-devops-gate-r2");
      const migration = Array.from({ length: 40 }, (_, i) => `export const m${i} = ${i};`).join(
        "\n",
      );
      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "apps/server/src/persistence/Migrations.ts": `${migration}\n`,
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });

      // A pure rename: rename detection would list only the unprotected destination.
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/rename-protected"]);
      yield* runGitOrFail(repoDir, [
        "mv",
        "apps/server/src/persistence/Migrations.ts",
        "apps/server/src/persistence/MigrationsMoved.ts",
      ]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "move migrations"]);
      const renamed = yield* runGitOrFail(repoDir, [
        "diff",
        "--name-only",
        "-M",
        `${baseSha}...HEAD`,
      ]);
      assert.notInclude(renamed.stdout, "persistence/Migrations.ts");
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/safe-fix"]);
      yield* fs.writeFileString(
        `${repoDir}/apps/server/src/projectHub/safe.ts`,
        "export const safe = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "safe fix"]);
      const safeSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      yield* Effect.gen(function* () {
        const verifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;
        assert.equal(yield* verifier.resolveTrustedBase({ repoRoot: repoDir }), baseSha);

        const verify = (
          linkedBranch: string,
          evidence: string,
          baseCommitSha: string | null = baseSha,
        ) =>
          verifier.verifyCandidateFix({
            projectId,
            repoRoot: repoDir,
            baseCommitSha,
            fixTask: {
              linkedBranch,
              resultSummary: null,
              resultArtifactIds: [],
            } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
            verificationArtifacts: [
              { artifact: { id: "a1" }, content: evidence } as unknown as Parameters<
                typeof verifier.verifyCandidateFix
              >[0]["verificationArtifacts"][number],
            ],
          });

        const renameResult = yield* verify(
          "t3/rename-protected",
          JSON.stringify({ commit: "x", checks: [{ name: "vp test run", passed: true }] }),
        );
        assert.isFalse(renameResult.verified);
        assert.include(
          renameResult.protectedPathsModified,
          "apps/server/src/persistence/Migrations.ts",
        );

        const unbound = yield* verify(
          "t3/safe-fix",
          JSON.stringify({ checks: [{ name: "vp test run", passed: true }] }),
        );
        assert.isFalse(unbound.verified);
        expect(unbound.failureReasons.join(" ")).toContain("not bound to candidate commit");

        const stale = yield* verify(
          "t3/safe-fix",
          JSON.stringify({ commit: baseSha, checks: [{ name: "vp test run", passed: true }] }),
        );
        assert.isFalse(stale.verified);

        const bound = yield* verify(
          "t3/safe-fix",
          JSON.stringify({ commit: safeSha, checks: [{ name: "vp test run", passed: true }] }),
        );
        assert.isTrue(bound.verified);
        assert.deepStrictEqual(bound.verificationChecks, ["vp test run"]);

        // R3: passes listed under an earlier commit cannot be re-bound by a later marker.
        const combined = yield* verify(
          "t3/safe-fix",
          `COMMIT: ${baseSha}\nPASS: vp test run\n\nCOMMIT: ${safeSha}\nChecks pending.`,
        );
        assert.isFalse(combined.verified);
        expect(combined.failureReasons.join(" ")).toContain("not bound to candidate commit");
        const proseAroundJson = yield* verify(
          "t3/safe-fix",
          `COMMIT: ${baseSha}\n${JSON.stringify({ commit: safeSha, checks: [{ name: "vp test run", passed: true }] })}`,
        );
        assert.isFalse(proseAroundJson.verified);
        const prefixOnly = yield* verify(
          "t3/safe-fix",
          `COMMIT: ${safeSha.slice(0, 12)}\nPASS: vp test run`,
        );
        assert.isFalse(prefixOnly.verified);
        assert.isTrue(
          (yield* verify("t3/safe-fix", `COMMIT: ${safeSha}\nPASS: vp test run`)).verified,
        );

        // R3: without the pinned base the gate fails closed instead of diffing against HEAD.
        for (const pinned of [null, "f".repeat(40)]) {
          const unpinned = yield* verify(
            "t3/safe-fix",
            JSON.stringify({ commit: safeSha, checks: [{ name: "vp test run", passed: true }] }),
            pinned,
          );
          assert.isFalse(unpinned.verified);
          expect(unpinned.failureReasons.join(" ")).toContain("pinned base commit");
        }

        // A bound failing check from any source still blocks approval.
        const boundFailing = yield* verify(
          "t3/safe-fix",
          `COMMIT: ${safeSha}\nPASS: vp test run\nFAIL: vp run typecheck`,
        );
        assert.isFalse(boundFailing.verified);
      }).pipe(Effect.provide(liveClockCandidateFixVerifier));

      // Captured output past the bound is flagged, so path lists can fail closed.
      const big = `${"x".repeat(600 * 1024)}\n`;
      yield* fs.writeFileString(`${repoDir}/big.txt`, big);
      const blob = (yield* runGitOrFail(repoDir, ["hash-object", "-w", "big.txt"])).stdout.trim();
      const catFile = yield* runGitOrFail(repoDir, ["cat-file", "-p", blob]);
      assert.isTrue(catFile.stdoutTruncated);
      assert.deepStrictEqual(UpstreamSyncDryRun.splitNulDelimitedPaths("a\0b\0par", true), [
        "a",
        "b",
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R4 P1: a check report with several fenced records is rejected even when one passes for the candidate HEAD",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-gate-r4-" });
      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/safe-fix"]);
      yield* fs.writeFileString(
        `${repoDir}/apps/server/src/projectHub/safe.ts`,
        "export const safe = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "safe fix"]);
      const headSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      yield* Effect.gen(function* () {
        const verifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;
        const verify = (evidence: string) =>
          verifier.verifyCandidateFix({
            projectId: ProjectId.make("proj-devops-gate-r4"),
            repoRoot: repoDir,
            baseCommitSha: baseSha,
            fixTask: {
              linkedBranch: "t3/safe-fix",
              resultSummary: null,
              resultArtifactIds: [],
            } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
            verificationArtifacts: [
              { artifact: { id: "a1" }, content: evidence } as unknown as Parameters<
                typeof verifier.verifyCandidateFix
              >[0]["verificationArtifacts"][number],
            ],
          });
        const fence = (record: unknown) => `\`\`\`json\n${JSON.stringify(record)}\n\`\`\``;
        const passing = { commit: headSha, checks: [{ name: "vp test run", passed: true }] };

        const twoRecords = yield* verify(
          `${fence(passing)}\n\n${fence({ commit: baseSha, checks: [{ name: "vp run typecheck", passed: false }] })}`,
        );
        assert.isFalse(twoRecords.verified);
        assert.deepStrictEqual(twoRecords.verificationChecks, []);
        expect(twoRecords.failureReasons.join(" ")).toContain("ambiguous");

        // A second record for the same HEAD, or another SHA anywhere in prose, is ambiguous too.
        assert.isFalse((yield* verify(`${fence(passing)}\n${fence(passing)}`)).verified);
        assert.isFalse(
          (yield* verify(`${fence(passing)}\nEarlier run used sha=${baseSha}.`)).verified,
        );
        assert.isTrue((yield* verify(`Report:\n${fence(passing)}`)).verified);
      }).pipe(Effect.provide(liveClockCandidateFixVerifier));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R2 P2: remote targets route to the Coordinator, and failed launches or settled workers fail the stage instead of stalling",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-routing-" });
      const projectId = ProjectId.make("proj-devops-routing");
      const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
      const workerRuns = new Map<string, ReadonlyArray<MockRun>>();
      const hubLayer = layerTestPinned(tmpDir).pipe(
        Layer.provide(makeMockProjectService(projectId, tmpDir)),
        Layer.provide(
          makeRecordingThreadLaunch(launched, {
            failWhen: (input) => input.title.includes("launch-fails"),
            onLaunched: (threadId, input) =>
              workerRuns.set(threadId, [
                {
                  id: `run-${threadId}`,
                  status: input.title.includes("prep-fails") ? "failed" : "running",
                },
              ]),
          }),
        ),
        Layer.provide(mockLocalEnvironment),
        Layer.provide(makeMockProjectionStore(workerRuns)),
      );

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Routing" });
        yield* devOps.setPolicy({ projectId, policy: { enabled: true, maxConcurrentLoops: 5 } });
        const waiters = yield* watchWaiters();

        // 1. A linked-environment target never launches a local worker.
        const remoteFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            failureName: "remote-gpu-job",
            targetEnvironmentId: EnvironmentId.make("env:gpu-devbox"),
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);
        const remoteDiag = yield* Queue.take(waiters);
        assert.equal(launched.length, 0);
        const routed = (yield* inbox.listRecent(projectId, 20)).find(
          (event) => event.kind === "task_ready" && event.sourceId === remoteDiag.taskId,
        );
        assert.isDefined(routed);
        assert.equal(
          (routed!.payload as Record<string, unknown>).routeReason,
          "remote_target_environment",
        );
        yield* board.failTask({ projectId, taskId: remoteDiag.taskId, force: true });
        assert.equal((yield* Fiber.join(remoteFiber)).result?.outcome, "diagnose_failed");

        // 2. The local environment's own id launches locally.
        const localFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            failureName: "local-unit-tests",
            targetEnvironmentId: LOCAL_ENV_ID,
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);
        const localDiag = yield* Queue.take(waiters);
        assert.equal(launched.length, 1);

        // 3. A worker with a follow-up run still pending keeps its task open.
        const worker = ThreadId.make("thread-stage-1");
        workerRuns.set(worker, [
          { id: "run-1", status: "failed" },
          { id: "run-2", status: "running" },
        ]);
        assert.isFalse(
          yield* devOps.reconcileStageWorkerOutcome({
            projectId,
            threadId: worker,
            settledRunId: RunId.make("run-1"),
          }),
        );
        // R3: a cancelled follow-up settles the worker too, so the stage fails and the loop ends.
        workerRuns.set(worker, [
          { id: "run-1", status: "failed" },
          { id: "run-2", status: "cancelled" },
        ]);
        assert.isTrue(
          yield* devOps.reconcileStageWorkerOutcome({
            projectId,
            threadId: worker,
            settledRunId: RunId.make("run-2"),
          }),
        );
        const settled = yield* Fiber.join(localFiber);
        assert.equal(settled.result?.outcome, "diagnose_failed");
        expect(settled.result?.reason ?? "").toContain("without completing");
        assert.equal((yield* board.getTask(projectId, localDiag.taskId)).status, "failed");
        // Reconciling again, or for an unrelated thread, changes nothing.
        assert.isFalse(yield* devOps.reconcileStageWorkerOutcome({ projectId, threadId: worker }));
        assert.isFalse(
          yield* devOps.reconcileStageWorkerOutcome({
            projectId,
            threadId: ThreadId.make("thread-unrelated"),
          }),
        );

        // R3: preparation that fails before the thread-to-task mapping exists still settles,
        // because registering the mapping checks the worker's persisted runs.
        const prepFailed = yield* devOps.triggerFailureRemediation({
          projectId,
          source: "manual",
          failureName: "prep-fails",
          awaitCompletion: true,
        });
        assert.equal(prepFailed.result?.outcome, "diagnose_failed");
        expect(prepFailed.result?.reason ?? "").toContain("without completing");

        // R3: a worker that settled while the server was down is reconciled at startup.
        const downFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            failureName: "settled-while-down",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);
        // Waiters register after dispatch records the mapping; skip the earlier loops' signals.
        let downSignal = yield* Queue.take(waiters);
        while (!(yield* board.getTask(projectId, downSignal.taskId)).title.includes("while-down")) {
          downSignal = yield* Queue.take(waiters);
        }
        const downWorker = ThreadId.make(`thread-stage-${launched.length}`);
        workerRuns.set(downWorker, [{ id: "run-down", status: "interrupted" }]);
        yield* devOps.reconcilePendingIntake(projectId);
        assert.equal((yield* Fiber.join(downFiber)).result?.outcome, "diagnose_failed");

        // 4. A launch that fails before the worker exists fails the stage task immediately.
        const failedLaunch = yield* devOps.triggerFailureRemediation({
          projectId,
          source: "manual",
          failureName: "launch-fails",
          awaitCompletion: true,
        });
        assert.equal(failedLaunch.result?.outcome, "diagnose_failed");
        expect(failedLaunch.result?.reason ?? "").toContain("dispatch failed");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a stage worker a restart cut waits for its continuation instead of failing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-restart-" });
    const projectId = ProjectId.make("proj-devops-restart");
    const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
    const workerRuns = new Map<string, ReadonlyArray<MockRun>>();
    // Run ids whose `provider-runtime.continue` effect is still pending in the outbox.
    const pendingContinuations = new Map<string, Deferred.Deferred<void>>();
    const awaiting = yield* Queue.unbounded<string>();
    // A lookup of a run id in here blocks until the test answers it.
    const heldLookups = new Map<string, Deferred.Deferred<boolean>>();
    const lookingUp = yield* Queue.unbounded<string>();
    const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
      restartContinuationPending: (run) => {
        const held = heldLookups.get(run.id);
        return held === undefined
          ? Effect.sync(() => pendingContinuations.has(run.id))
          : Queue.offer(lookingUp, run.id).pipe(Effect.andThen(Deferred.await(held)));
      },
      awaitRestartContinuation: (run) => {
        const settled = pendingContinuations.get(run.id);
        return settled === undefined
          ? Effect.void
          : Queue.offer(awaiting, run.id).pipe(Effect.andThen(Deferred.await(settled)));
      },
    });
    const hubLayer = layerTestPinned(tmpDir).pipe(
      Layer.provide(makeMockProjectService(projectId, tmpDir)),
      Layer.provide(
        makeRecordingThreadLaunch(launched, {
          onLaunched: (threadId) =>
            workerRuns.set(threadId, [{ id: `run-${threadId}`, status: "running" }]),
        }),
      ),
      Layer.provide(mockLocalEnvironment),
      Layer.provide(makeMockProjectionStore(workerRuns)),
      Layer.provide(orchestratorLayer),
    );

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
      yield* config.upsert({ projectId, enabled: true, goal: "Restart continuation" });
      yield* devOps.setPolicy({ projectId, policy: { enabled: true, maxConcurrentLoops: 5 } });
      const waiters = yield* watchWaiters();

      const loop = yield* devOps
        .triggerFailureRemediation({
          projectId,
          source: "manual",
          failureName: "cut-by-restart",
          awaitCompletion: true,
        })
        .pipe(Effect.forkScoped);
      const diagnose = yield* Queue.take(waiters);
      const worker = ThreadId.make(`thread-stage-${launched.length}`);
      const cut = { id: "run-cut", status: "cancelled", ordinal: 1 };
      // A message queued and cancelled behind the cut run; upstream continues the cut run.
      const cancelledQueued = { id: "run-cancelled-queued", status: "cancelled", ordinal: 2 };
      const cutContinued = yield* Deferred.make<void>();
      workerRuns.set(worker, [cut, cancelledQueued]);
      pendingContinuations.set(cut.id, cutContinued);

      // Which comes first: the check waiting on a continuation, or the check finishing.
      const waitsOrSettles = <A, E>(check: Fiber.Fiber<A, E>) =>
        Effect.raceFirst(
          Queue.take(awaiting),
          Fiber.join(check).pipe(Effect.as("settled without waiting")),
        );

      // The run reactor and the startup sweep both see only terminal runs while the
      // continuation waits in the outbox; neither may fail the stage.
      const reactorCheck = yield* devOps
        .reconcileStageWorkerOutcome({
          projectId,
          threadId: worker,
          settledRunId: RunId.make(cut.id),
        })
        .pipe(Effect.forkScoped);
      assert.equal(yield* waitsOrSettles(reactorCheck), cut.id);
      const startupCheck = yield* devOps.reconcilePendingIntake(projectId).pipe(Effect.forkScoped);
      assert.equal(yield* waitsOrSettles(startupCheck), cut.id);
      assert.notEqual((yield* board.getTask(projectId, diagnose.taskId)).status, "failed");

      // The continuation starts a new run, so the worker is still working its task.
      workerRuns.set(worker, [
        cut,
        cancelledQueued,
        { id: "run-continued", status: "running", ordinal: 3 },
      ]);
      pendingContinuations.delete(cut.id);
      yield* Deferred.succeed(cutContinued, undefined);
      assert.isFalse(yield* Fiber.join(reactorCheck));
      yield* Fiber.join(startupCheck);
      assert.notEqual((yield* board.getTask(projectId, diagnose.taskId)).status, "failed");

      // A later restart cuts the continuation, and its next continuation starts a run and settles
      // between the check's run read and its pending lookup.
      const recut = { id: "run-continued", status: "cancelled", ordinal: 3 };
      const lookupAnswer = yield* Deferred.make<boolean>();
      workerRuns.set(worker, [cut, cancelledQueued, recut]);
      heldLookups.set(recut.id, lookupAnswer);
      const staleCheck = yield* devOps
        .reconcileStageWorkerOutcome({
          projectId,
          threadId: worker,
          settledRunId: RunId.make(recut.id),
        })
        .pipe(Effect.forkScoped);
      assert.equal(yield* Queue.take(lookingUp), recut.id);
      const resumed = { id: "run-resumed", status: "running", ordinal: 4 };
      workerRuns.set(worker, [cut, cancelledQueued, recut, resumed]);
      heldLookups.delete(recut.id);
      yield* Deferred.succeed(lookupAnswer, false);
      assert.isFalse(yield* Fiber.join(staleCheck));
      assert.notEqual((yield* board.getTask(projectId, diagnose.taskId)).status, "failed");

      // Then a restart cuts that run and declines to continue it again.
      const resumedCut = { ...resumed, status: "cancelled" };
      const recutDeclined = yield* Deferred.make<void>();
      workerRuns.set(worker, [cut, cancelledQueued, recut, resumedCut]);
      pendingContinuations.set(resumedCut.id, recutDeclined);
      const declinedCheck = yield* devOps
        .reconcileStageWorkerOutcome({
          projectId,
          threadId: worker,
          settledRunId: RunId.make(resumedCut.id),
        })
        .pipe(Effect.forkScoped);
      assert.equal(yield* waitsOrSettles(declinedCheck), resumedCut.id);
      pendingContinuations.delete(resumedCut.id);
      yield* Deferred.succeed(recutDeclined, undefined);
      assert.isTrue(yield* Fiber.join(declinedCheck));
      assert.equal((yield* board.getTask(projectId, diagnose.taskId)).status, "failed");
      const settled = yield* Fiber.join(loop);
      assert.equal(settled.result?.outcome, "diagnose_failed");
      expect(settled.result?.reason ?? "").toContain("without completing");
    }).pipe(Effect.provide(hubLayer));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a continuation that failed before its prompt leaves the stage open until its retry settles",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-retry-unseen-" });
      const projectId = ProjectId.make("proj-devops-retry-unseen");
      const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
      const workerRuns = new Map<string, ReadonlyArray<MockRun>>();
      const effects = new Map<string, EffectOutbox.OrchestrationEffectV2>();
      const hubLayer = layerTestPinned(tmpDir).pipe(
        Layer.provide(makeMockProjectService(projectId, tmpDir)),
        Layer.provide(
          makeRecordingThreadLaunch(launched, {
            onLaunched: (threadId) =>
              workerRuns.set(threadId, [{ id: `run-${threadId}`, status: "running" }]),
          }),
        ),
        Layer.provide(mockLocalEnvironment),
        Layer.provide(makeMockProjectionStore(workerRuns)),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            restartContinuationPending: () => Effect.succeed(false),
            awaitRestartContinuation: () => Effect.void,
          }),
        ),
        Layer.provide(
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            get: (effectId) => Effect.succeed(Option.fromUndefinedOr(effects.get(effectId))),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Continuation retry" });
        yield* devOps.setPolicy({ projectId, policy: { enabled: true, maxConcurrentLoops: 5 } });
        const waiters = yield* watchWaiters();
        const loop = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            failureName: "continuation-start-failed",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);
        const diagnose = yield* Queue.take(waiters);
        const worker = ThreadId.make(`thread-stage-${launched.length}`);
        const continuation = {
          id: "run-continuation",
          status: "failed",
          ordinal: 2,
          restartContinuationOfRunId: "run-cut",
          completedAt: yield* DateTime.now,
        };
        workerRuns.set(worker, [{ id: "run-cut", status: "cancelled", ordinal: 1 }, continuation]);

        // The run reactor has not enqueued the retry yet, so neither path may fail the stage.
        assert.isFalse(
          yield* devOps.reconcileStageWorkerOutcome({
            projectId,
            threadId: worker,
            settledRunId: RunId.make(continuation.id),
          }),
        );
        yield* devOps.reconcilePendingIntake(projectId);
        assert.notEqual((yield* board.getTask(projectId, diagnose.taskId)).status, "failed");

        // The retry is declined at execution, so the next check settles the stage.
        effects.set(`effect:restart-continuation:${continuation.id}`, {
          status: "cancelled",
        } as EffectOutbox.OrchestrationEffectV2);
        assert.isTrue(
          yield* devOps.reconcileStageWorkerOutcome({
            projectId,
            threadId: worker,
            settledRunId: RunId.make(continuation.id),
          }),
        );
        assert.equal((yield* board.getTask(projectId, diagnose.taskId)).status, "failed");
        assert.equal((yield* Fiber.join(loop)).result?.outcome, "diagnose_failed");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the run listener settles one stage worker while another waits on its continuation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-restart-listener-" });
    const projectId = ProjectId.make("proj-devops-restart-listener");
    const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
    const workerRuns = new Map<string, ReadonlyArray<MockRun>>();
    const pendingContinuations = new Map<string, Deferred.Deferred<void>>();
    const awaiting = yield* Queue.unbounded<string>();
    // Replays to the runtime's listener however late it subscribes.
    const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 });
    const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromPubSub(domainEvents),
      restartContinuationPending: (run) => Effect.sync(() => pendingContinuations.has(run.id)),
      awaitRestartContinuation: (run) => {
        const settled = pendingContinuations.get(run.id);
        return settled === undefined
          ? Effect.void
          : Queue.offer(awaiting, run.id).pipe(Effect.andThen(Deferred.await(settled)));
      },
    });
    const hubLayer = layerTestPinned(tmpDir).pipe(
      Layer.provide(makeMockProjectService(projectId, tmpDir)),
      Layer.provide(
        makeRecordingThreadLaunch(launched, {
          onLaunched: (threadId) =>
            workerRuns.set(threadId, [{ id: `run-${threadId}`, status: "running" }]),
        }),
      ),
      Layer.provide(mockLocalEnvironment),
      Layer.provide(makeMockProjectionStore(workerRuns, projectId)),
      Layer.provide(orchestratorLayer),
    );

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
      yield* config.upsert({ projectId, enabled: true, goal: "Restart listener" });
      yield* devOps.setPolicy({ projectId, policy: { enabled: true, maxConcurrentLoops: 5 } });
      const waiters = yield* watchWaiters();
      const startLoop = (failureName: string, projectedStatus: string) =>
        Effect.gen(function* () {
          const loop = yield* devOps
            .triggerFailureRemediation({
              projectId,
              source: "manual",
              failureName,
              awaitCompletion: true,
            })
            .pipe(Effect.forkScoped);
          const diagnose = yield* Queue.take(waiters);
          const worker = ThreadId.make(`thread-stage-${launched.length}`);
          const cut = RunId.make(`run-cut-${failureName}`);
          workerRuns.set(worker, [{ id: cut, status: projectedStatus }]);
          return { loop, taskId: diagnose.taskId, worker, cut };
        });
      const continued = yield* startLoop("continued", "cancelled");
      // Its projection still shows the run as running, so only its terminal event settles it,
      // never the runtime's startup sweep.
      const declined = yield* startLoop("declined", "running");
      const continuationDeclined = yield* Deferred.make<void>();
      pendingContinuations.set(continued.cut, continuationDeclined);
      yield* (yield* ProjectHubRuntime.ProjectHubRuntime).start();

      for (const { worker, cut } of [continued, declined]) {
        yield* PubSub.publish(domainEvents, {
          type: "run.updated",
          threadId: worker,
          payload: { id: cut, status: "cancelled" },
        } as unknown as OrchestrationV2DomainEvent);
      }
      assert.equal(yield* Queue.take(awaiting), continued.cut);
      // The second worker's terminal event is not stuck behind the first worker's wait.
      const settled = yield* Fiber.join(declined.loop);
      assert.equal(settled.result?.outcome, "diagnose_failed");
      assert.notEqual((yield* board.getTask(projectId, continued.taskId)).status, "failed");

      pendingContinuations.delete(continued.cut);
      yield* Deferred.succeed(continuationDeclined, undefined);
      assert.equal((yield* Fiber.join(continued.loop)).result?.outcome, "diagnose_failed");
    }).pipe(Effect.provide(hubLayer));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R2 P2: a reservation whose workflow never started is resumed on replay instead of holding a concurrency slot",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-orphan-" });
      const projectId = ProjectId.make("proj-devops-orphan");
      const hubLayer = layerTestPinned(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Orphan reservations" });
        yield* devOps.setPolicy({ projectId, policy: { enabled: true, maxConcurrentLoops: 1 } });
        const waiters = yield* watchWaiters();

        // Simulate a crash right after the reservation commit and before the workflow start.
        const trigger: ProjectHubDevOpsLoops.DevOpsFailureTrigger = {
          projectId,
          dedupeKey: "manual:orphan:1",
          source: "manual",
          repository: null,
          branch: null,
          commitSha: null,
          prNumber: null,
          jobId: null,
          failureName: "orphaned-loop",
          summary: "Failure reported for 'orphaned-loop' via manual.",
          url: null,
        };
        const executionId =
          yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.executionId(trigger);
        const sha256 = yield* makeSha256Hasher.pipe(Effect.provide(NodeCrypto.layer));
        const loopKey = (yield* sha256(trigger.dedupeKey)).slice(0, 16);
        // The reservation's trigger lives in the bridge's existing idempotency table.
        yield* db.sql`
          INSERT INTO project_hub_workflow_idempotency (
            project_id, operation, idempotency_key, entity_id, metadata_json, created_at
          ) VALUES (
            ${projectId}, 'devops_execution_trigger', ${loopKey}, ${executionId},
            ${JSON.stringify(trigger)}, '2026-11-28T00:00:00.000Z'
          )
        `.pipe(
          Effect.andThen(db.sql`
            INSERT INTO project_hub_devops_executions (
              project_id, loop_key, dedupe_key, execution_id, status,
              created_at, updated_at, completed_at
            ) VALUES (
              ${projectId}, ${loopKey}, ${trigger.dedupeKey}, ${executionId}, 'active',
              '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z', NULL
            )
          `),
          Effect.provideService(SqlClient.SafeIntegers, false),
        );

        // Startup replay starts the recorded workflow: a Diagnose task appears for the orphan.
        yield* devOps.reconcilePendingIntake(projectId);
        const resumedDiag = yield* Queue.take(waiters);
        const resumedTask = yield* board.getTask(projectId, resumedDiag.taskId);
        assert.include(resumedTask.title, "orphaned-loop");

        // A redelivered trigger for the same failure also resumes rather than being skipped.
        const redelivered = yield* devOps.triggerFailureRemediation({
          projectId,
          source: "manual",
          dedupeKey: trigger.dedupeKey,
          failureName: trigger.failureName,
        });
        assert.equal(redelivered.reason, "deduplicated");
        assert.equal(redelivered.executionId, executionId);
        assert.equal((yield* board.listTasks(projectId)).length, 1);

        yield* board.failTask({ projectId, taskId: resumedDiag.taskId, force: true });
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R2 P2: concurrent watchdog schedule requests converge on one durable timer, and cancel then reschedule re-enables it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-schedule-race-" });
      const projectId = ProjectId.make("proj-devops-schedule-race");
      const hubLayer = ProjectHubLayer.layerTest(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Schedule race" });
        yield* devOps.setPolicy({ projectId, policy: { enabled: true, watchdogEnabled: true } });

        const results = yield* Effect.all(
          Array.from({ length: 6 }, (_, i) =>
            i % 2 === 0
              ? devOps.scheduleWeeklyUpstreamSyncWatchdog({ projectId })
              : // The timer service alone must hold the identity, even without the loop's mutex.
                timers.ensureUpstreamSyncWatchdogTimer({
                  projectId,
                  kind: "fixed_time",
                  title: "Weekly upstream sync dry-run watchdog",
                  schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
                }),
          ),
          { concurrency: "unbounded" },
        );
        assert.equal(results.filter((result) => result.created).length, 1);
        assert.equal(new Set(results.map((result) => result.timer.id)).size, 1);
        const watchdogTimers = (yield* timers.list(projectId)).filter((timer) =>
          ProjectTimerService.isUpstreamSyncWatchdogTimer(timer),
        );
        assert.equal(watchdogTimers.length, 1);
        assert.equal(
          watchdogTimers[0]!.id,
          ProjectTimerService.upstreamSyncWatchdogTimerId(projectId),
        );

        yield* timers.cancel(projectId, watchdogTimers[0]!.id);
        const rescheduled = yield* devOps.scheduleWeeklyUpstreamSyncWatchdog({ projectId });
        assert.isTrue(rescheduled.created);
        assert.isTrue(rescheduled.timer.enabled);
        assert.equal(rescheduled.timer.id, watchdogTimers[0]!.id);
        assert.equal(
          (yield* timers.list(projectId)).filter((timer) =>
            ProjectTimerService.isUpstreamSyncWatchdogTimer(timer),
          ).length,
          1,
        );
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R2 P2: a transient watchdog failure leaves the period queued for the next drain instead of stranding it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-drain-retry-" });
      const projectId = ProjectId.make("proj-devops-drain-retry");
      let calls = 0;
      const flakyExecutor = Layer.succeed(ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, {
        runDryRun: (input) =>
          Effect.suspend(() => {
            calls += 1;
            return calls === 1
              ? Effect.fail(new ProjectHubStorageError({ operation: "test.flaky", cause: "busy" }))
              : Effect.succeed<ProjectHubDevOpsLoops.UpstreamSyncDryRunReport>({
                  status: "clean",
                  ok: true,
                  branch: input.branch,
                  upstream: `${input.upstreamRemote}/${input.upstreamBranch}`,
                  branchHeadSha: "aaaa",
                  upstreamHeadSha: "bbbb",
                  behind: 0,
                  ahead: 1,
                  conflicts: [],
                  conflictingCommit: null,
                  upstreamCommits: [],
                  remoteSafetyOk: true,
                  remoteSafetyWarnings: [],
                  remoteSafetyErrors: [],
                  elapsedMs: 1,
                  detail: null,
                });
          }),
      });
      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        flakyExecutor,
      ).pipe(Layer.provide(makeMockProjectService(projectId, tmpDir)));

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Drain retry" });
        yield* devOps.setPolicy({ projectId, policy: { enabled: true, watchdogEnabled: true } });
        yield* db.sql`
          INSERT INTO project_hub_watchdog_runs (
            period_key, project_id, timer_id, fired_at, status, created_at, completed_at
          ) VALUES (
            'watchdog:retry:1', ${projectId}, 'timer-1', '2026-11-30T09:00:00.000Z', 'queued',
            '2026-11-30T09:00:00.000Z', NULL
          )
        `;
        const statusOf = db.sql<{ readonly status: string }>`
          SELECT status FROM project_hub_watchdog_runs WHERE period_key = 'watchdog:retry:1'
        `.pipe(Effect.map((rows) => rows[0]?.status));

        assert.equal(yield* devOps.drainQueuedWatchdogRuns(), 0);
        assert.equal(yield* statusOf, "queued");

        assert.equal(yield* devOps.drainQueuedWatchdogRuns(), 1);
        assert.equal(yield* statusOf, "completed");
        assert.equal(calls, 2);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "R2 P2: a conflict under a protected prefix whose name Git would quote stays urgent",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-quoted-conflict-" });
      const originBare = path.join(sandbox, "origin.git");
      const repoDir = path.join(sandbox, "repo");
      const projectId = ProjectId.make("proj-devops-quoted-conflict");
      const workflowFile = '.github/workflows/ci "release" é.yml';

      yield* runGitOrFail(sandbox, ["init", "--bare", "-b", "main", originBare]);
      yield* runGitOrFail(sandbox, ["init", "-b", "main", repoDir]);
      yield* runGitOrFail(repoDir, ["config", "user.name", "Quoted Test"]);
      yield* runGitOrFail(repoDir, ["config", "user.email", "quoted@test.local"]);
      yield* fs.makeDirectory(path.join(repoDir, ".github", "workflows"), { recursive: true });
      yield* fs.writeFileString(path.join(repoDir, workflowFile), "base\n");
      yield* runGitOrFail(repoDir, ["add", "."]);
      yield* runGitOrFail(repoDir, ["commit", "-m", "base"]);
      yield* runGitOrFail(repoDir, ["remote", "add", "origin", originBare]);
      yield* runGitOrFail(repoDir, ["push", "origin", "main"]);
      yield* runGitOrFail(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);

      yield* runGitOrFail(repoDir, ["checkout", "-b", "feat/project-hub"]);
      yield* fs.writeFileString(path.join(repoDir, workflowFile), "hub edit\n");
      yield* runGitOrFail(repoDir, ["commit", "-am", "hub edit"]);

      const upstreamClone = path.join(sandbox, "upstream-clone");
      yield* runGitOrFail(sandbox, ["clone", originBare, upstreamClone]);
      yield* runGitOrFail(upstreamClone, ["config", "user.name", "Upstream"]);
      yield* runGitOrFail(upstreamClone, ["config", "user.email", "up@test.local"]);
      yield* fs.writeFileString(path.join(upstreamClone, workflowFile), "upstream edit\n");
      yield* runGitOrFail(upstreamClone, ["commit", "-am", "upstream edit"]);
      yield* runGitOrFail(upstreamClone, ["push", "origin", "main"]);

      const hubLayer = ProjectHubLayer.layerTest(sandbox).pipe(
        Layer.provide(makeMockProjectService(projectId, repoDir)),
      );
      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        yield* config.upsert({ projectId, enabled: true, goal: "Quoted conflicts" });
        const result = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          fetchUpstream: true,
          timeoutMs: 20_000,
        });
        assert.equal(result.status, "conflicts");
        assert.deepStrictEqual(result.report.conflicts, [workflowFile]);
        assert.deepStrictEqual(result.protectedCollisions, [workflowFile]);
        assert.equal(result.alertLevel, "urgent");
      }).pipe(Effect.provide(hubLayer), TestClock.withLive);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("startup resume and stage dispatch skip a disabled or handed-off Hub", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-handoff-" });
    const projectId = ProjectId.make("proj-devops-handoff");
    const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
    const workerRuns = new Map<string, ReadonlyArray<MockRun>>();
    const hubLayer = layerTestPinned(tmpDir).pipe(
      Layer.provide(makeMockProjectService(projectId, tmpDir)),
      Layer.provide(
        makeRecordingThreadLaunch(launched, {
          onLaunched: (threadId) =>
            workerRuns.set(threadId, [{ id: `run-${threadId}`, status: "running" }]),
        }),
      ),
      Layer.provide(mockLocalEnvironment),
      Layer.provide(makeMockProjectionStore(workerRuns)),
    );

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
      const db = yield* ProjectHubDb.ProjectHubDb;
      yield* config.upsert({ projectId, enabled: true, goal: "Handoff" });
      yield* devOps.setPolicy({ projectId, policy: { enabled: true, maxConcurrentLoops: 5 } });
      const waiters = yield* watchWaiters();

      // An execution reserved before the server stopped, whose workflow start was lost.
      const trigger = {
        projectId,
        dedupeKey: "manual:resume-after-handoff",
        source: "manual" as const,
        repository: null,
        branch: null,
        commitSha: null,
        prNumber: null,
        jobId: null,
        failureName: "resume-after-handoff",
        summary: "Failure reported for 'resume-after-handoff'.",
        url: null,
      };
      const now = "2026-11-28T00:00:00.000Z";
      yield* db.sql`
        INSERT INTO project_hub_devops_executions (
          project_id, loop_key, dedupe_key, execution_id, status, result_json, created_at, updated_at, completed_at
        ) VALUES (${projectId}, 'loop-handoff', ${trigger.dedupeKey}, NULL, 'active', NULL, ${now}, ${now}, NULL)
      `.pipe(Effect.provideService(SqlClient.SafeIntegers, false));
      yield* db.sql`
        INSERT INTO project_hub_workflow_idempotency (
          project_id, operation, idempotency_key, entity_id, metadata_json, created_at
        ) VALUES (${projectId}, 'devops_execution_trigger', 'loop-handoff', 'loop-handoff', ${JSON.stringify(trigger)}, ${now})
      `.pipe(Effect.provideService(SqlClient.SafeIntegers, false));

      yield* config.markHandedOff({ projectId, movedTo: "vps-west" });
      yield* devOps.reconcilePendingIntake(projectId);
      assert.equal(yield* Queue.size(waiters), 0);

      // A workflow the engine runs on its own creates no task and dispatches no stage worker.
      const resumed = yield* Effect.flip(
        ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
          ...trigger,
          dedupeKey: "manual:engine-resumed",
          failureName: "engine-resumed",
        }),
      );
      assert.equal(resumed._tag, "ProjectHubNotEnabledError");
      assert.equal((yield* board.listTasks(projectId)).length, 0);
      assert.equal(launched.length, 0);

      // Once re-enabled here, the reserved execution resumes.
      yield* config.upsert({ projectId, enabled: true, confirmMovedTo: "vps-west" });
      yield* devOps.reconcilePendingIntake(projectId);
      const diagnose = yield* Queue.take(waiters);
      expect((yield* board.getTask(projectId, diagnose.taskId)).title).toContain(
        "resume-after-handoff",
      );
      assert.equal(launched.length, 1);
    }).pipe(Effect.provide(hubLayer));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("separates protected upstream paths from sensitive fork-owned release/deploy/signing/brand paths with bypass-resistant normalization", () => {
  const upstreamCases = [
    "apps/server/src/persistence/Migrations.ts",
    "apps/server/src/orchestration/Orchestrator.ts",
    "apps/server/src/orchestration-v2/Orchestrator.ts",
    "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    "apps/mobile/eas.json",
    "apps/mobile/plugins/withoutIosPersonalTeamCapabilities.cjs",
    "scripts/apply-web-brand-assets.ts",
    "scripts/build-cli-archive.ts",
    "scripts/merge-update-manifests.ts",
    "scripts/sign-macos.ts",
    "scripts/update-release-package-versions.ts",
    ".github/actions/setup-ci-deps/action.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/release.yml",
    ".github/workflows/deploy-relay.yml",
    ".github/workflows/nested/hub-release.yml",
    "apps/mobile/assets/icon.png",
    "apps/mobile/assets/custom.entitlements",
    // Normalization & case-insensitivity bypass attempts
    "./.GitHub/Actions/Setup-CI-Deps/Action.yml",
    "./.GitHub/Workflows/CI.YML",
    ".GITHUB\\Workflows\\Release.yml",
    "foo/../.github/workflows/ci.yml",
    "../../.github/workflows/ci.yml",
    "apps/server/src/projectHub/../../src/persistence/Migrations.ts",
    "/./apps/mobile//assets/./icon.png",
  ];
  for (const candidate of upstreamCases) {
    assert.equal(
      ProjectHubDevOpsLoops.classifyProjectHubRepoPath(candidate),
      "protected_upstream",
      `expected protected_upstream for ${candidate}`,
    );
    assert.isTrue(ProjectHubDevOpsLoops.isProtectedUpstreamPath(candidate));
    assert.isFalse(ProjectHubDevOpsLoops.isSensitiveForkReleasePath(candidate));
  }

  const forkSensitiveCases = [
    ".github/workflows/hub-release.yml",
    ".github/workflows/hub-relay-deploy.yml",
    ".github/workflows/hub-web-deploy.yml",
    ".github/workflows/hub-nightly.yaml",
    "brand/brand.json",
    "brand/files/apps/web/src/components/T3Wordmark.tsx",
    "infra/relay/src/worker.ts",
    "infra/hub-web/alchemy.run.ts",
    "scripts/build-desktop-artifact.ts",
    "scripts/projectHub/brand-overlay.ts",
    "scripts/projectHub/merge-train.ts",
    "scripts/projectHub/relay-build-config.ts",
    "scripts/projectHub/build-ios-testflight.ts",
    "scripts/projectHub/desktop-packaging-overlay.ts",
    "scripts/projectHub/mobile-ios-overlay.ts",
    "scripts/projectHub/workflow-lockdown.ts",
    "apps/server/src/projectHub/ProjectHubDevOpsLoops.ts",
    "packages/contracts/src/projectHub.ts",
    "apps/server/resources/cli-entitlements.plist",
    "apps/desktop/resources/app.entitlements",
    "apps/desktop/resources/linux/com.bglick13.projecthub.metainfo.xml",
    "scripts/notarize-mac.mjs",
    "packages/shared/src/forkNotice.ts",
    "packages/shared/src/cliRelease.ts",
    // Normalization & case-insensitivity bypass attempts
    ".GitHub/Workflows/Hub-Release.yml",
    "./.GITHUB\\Workflows\\Hub-Web-Deploy.YML",
    "foo/../.github/workflows/hub-relay-deploy.yml",
    "../../brand/brand.json",
    "brand/sub/../brand.json",
    "apps/web/../../Infra\\Relay\\Src\\Worker.ts",
    "/./Scripts/ProjectHub//./Relay-Build-Config.ts",
  ];
  for (const candidate of forkSensitiveCases) {
    assert.equal(
      ProjectHubDevOpsLoops.classifyProjectHubRepoPath(candidate),
      "sensitive_fork_release",
      `expected sensitive_fork_release for ${candidate}`,
    );
    assert.isFalse(ProjectHubDevOpsLoops.isProtectedUpstreamPath(candidate));
    assert.isTrue(ProjectHubDevOpsLoops.isSensitiveForkReleasePath(candidate));
  }

  const standardCases = [
    "apps/server/src/projectHub/safe.ts",
    "apps/web/src/components/ChatView.tsx",
    "brand/../apps/server/src/projectHub/safe.ts",
  ];
  for (const candidate of standardCases) {
    assert.equal(
      ProjectHubDevOpsLoops.classifyProjectHubRepoPath(candidate),
      "standard",
      `expected standard for ${candidate}`,
    );
    assert.isFalse(ProjectHubDevOpsLoops.isProtectedUpstreamPath(candidate));
    assert.isFalse(ProjectHubDevOpsLoops.isSensitiveForkReleasePath(candidate));
  }

  // Case-sensitive Git paths are preserved distinctly (never folded away by toLowerCase).
  const mixed = ProjectHubDevOpsLoops.classifyProjectHubRepoPaths([
    "apps/server/src/projectHub/safe.ts",
    "./.GitHub/Workflows/Hub-Release.yml",
    ".github/workflows/hub-release.yml",
    "brand/asset.png",
    "brand/Asset.png",
    "./brand/asset.png",
    "foo/../.github/workflows/ci.yml",
    "brand\\brand.json",
    "apps/server/src/persistence/Migrations.ts",
  ]);
  assert.deepStrictEqual(mixed.protectedUpstreamPaths, [
    ".github/workflows/ci.yml",
    "apps/server/src/persistence/Migrations.ts",
  ]);
  assert.deepStrictEqual(mixed.sensitiveForkReleasePaths, [
    ".GitHub/Workflows/Hub-Release.yml",
    ".github/workflows/hub-release.yml",
    "brand/asset.png",
    "brand/Asset.png",
    "brand/brand.json",
  ]);
});

it.effect(
  "Task #96: CandidateFixVerifier and DevOps Stage 3 route sensitive fork-owned release paths to explicit Outbox maintainer review, support approval & reversal, and fail closed on mixed upstream diffs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-verify-" });
      const projectId = ProjectId.make("proj-devops-t96-verify");

      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        ".github/workflows/ci.yml": "name: CI\n",
        ".github/workflows/hub-release.yml": "name: Hub Release\n",
        "brand/brand.json": '{"shortName":"B3"}\n',
        "infra/relay/src/worker.ts": "export const relay = 1;\n",
        "scripts/projectHub/relay-build-config.ts": "export const cfg = 1;\n",
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });

      // Branch 1: sensitive fork-owned release/deploy/brand files ONLY
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/fix-fork-release"]);
      yield* fs.writeFileString(
        path.join(repoDir, ".github/workflows/hub-release.yml"),
        "name: Hub Release\n# tuned\n",
      );
      yield* fs.writeFileString(path.join(repoDir, "brand/brand.json"), '{"shortName":"B3 Hub"}\n');
      yield* fs.writeFileString(
        path.join(repoDir, "infra/relay/src/worker.ts"),
        "export const relay = 2;\n",
      );
      yield* fs.writeFileString(
        path.join(repoDir, "scripts/projectHub/relay-build-config.ts"),
        "export const cfg = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "chore: update fork release config"]);
      const forkReleaseSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      // Branch 2: mixed diff touching BOTH upstream-protected ci.yml AND fork-owned hub-release.yml
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/mixed-upstream-and-fork"]);
      yield* fs.writeFileString(
        path.join(repoDir, ".github/workflows/ci.yml"),
        "name: CI\n# edited\n",
      );
      yield* fs.writeFileString(
        path.join(repoDir, ".github/workflows/hub-release.yml"),
        "name: Hub Release\n# edited\n",
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "bad: touches both ci and hub-release"]);
      const mixedSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      // Branch 3: normal non-sensitive fork file ONLY
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/normal-fork-fix"]);
      yield* fs.writeFileString(
        path.join(repoDir, "apps/server/src/projectHub/safe.ts"),
        "export const safe = 2;\n",
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "fix: normal safe edit"]);
      const safeSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, repoDir)));

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        const verifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;

        yield* config.upsert({ projectId, enabled: true, goal: "Task #96 maintainer review gate" });
        yield* devOps.setPolicy({
          projectId,
          policy: { enabled: true, maxConcurrentLoops: 5 },
        });

        const waiters = yield* watchWaiters();

        // Direct CandidateFixVerifier assertions
        const expectedSensitivePaths = [
          ".github/workflows/hub-release.yml",
          "brand/brand.json",
          "infra/relay/src/worker.ts",
          "scripts/projectHub/relay-build-config.ts",
        ];
        const unapprovedForkCheck = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/fix-fork-release",
            resultSummary: `COMMIT: ${forkReleaseSha}\nPASS: vp run check:changed`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
        });
        assert.isFalse(unapprovedForkCheck.verified);
        assert.isTrue(unapprovedForkCheck.requiresMaintainerReview);
        assert.isFalse(unapprovedForkCheck.maintainerApprovalGranted);
        assert.deepStrictEqual(unapprovedForkCheck.protectedPathsModified, []);
        assert.deepStrictEqual(
          unapprovedForkCheck.sensitiveForkReleasePathsModified,
          expectedSensitivePaths,
        );
        assert.deepStrictEqual(unapprovedForkCheck.failureReasons, []);

        // Mixed diff fails closed on upstream protection even if maintainerApproval is provided.
        // requiresMaintainerReview MUST be false because protected upstream paths are a hard failure.
        const mixedCheck = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/mixed-upstream-and-fork",
            resultSummary: `COMMIT: ${mixedSha}\nPASS: vp run check:changed`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
          maintainerApproval: {
            approvedHeadSha: mixedSha,
            approvedPaths: [".github/workflows/hub-release.yml"],
          },
        });
        assert.isFalse(mixedCheck.verified);
        assert.isFalse(mixedCheck.requiresMaintainerReview);
        assert.isFalse(mixedCheck.maintainerApprovalGranted);
        assert.deepStrictEqual(mixedCheck.protectedPathsModified, [".github/workflows/ci.yml"]);
        assert.deepStrictEqual(mixedCheck.sensitiveForkReleasePathsModified, [
          ".github/workflows/hub-release.yml",
        ]);
        expect(mixedCheck.failureReasons.join(" ")).toContain("protected upstream path(s)");

        // Normal fork file still verifies cleanly with no maintainer review needed.
        const normalCheck = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/normal-fork-fix",
            resultSummary: `COMMIT: ${safeSha}\nPASS: vp test run`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
        });
        assert.isTrue(normalCheck.verified);
        assert.isFalse(normalCheck.requiresMaintainerReview);
        assert.deepStrictEqual(normalCheck.protectedPathsModified, []);
        assert.deepStrictEqual(normalCheck.sensitiveForkReleasePathsModified, []);

        // End-to-end Stage 3 workflow for sensitive fork release branch -> maintainer_review_required Outbox approval card
        const forkFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "hub-release-packaging",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const forkDiagWaiter = yield* Queue.take(waiters);
        const forkDiagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-t96-stage3",
          title: "Diag",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Fix packaging issue",
            affectedFiles: ["apps/server/src/projectHub/safe.ts"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: forkDiagWaiter.taskId,
          force: true,
          resultArtifactIds: [forkDiagArt.artifact.id],
        });

        const forkFixWaiter = yield* Queue.take(waiters);
        yield* board.completeTask({
          projectId,
          taskId: forkFixWaiter.taskId,
          force: true,
          linkedBranch: "t3/fix-fork-release",
          resultSummary: `COMMIT: ${forkReleaseSha}\nPASS: vp run check:changed`,
        });

        const forkResult = yield* Fiber.join(forkFiber);
        assert.equal(forkResult.result?.outcome, "maintainer_review_required");
        assert.equal(forkResult.result?.classification, "code_fixable");
        assert.equal(forkResult.result?.outboxLevel, "urgent");
        assert.isTrue(forkResult.result?.requiresMaintainerReview);
        assert.equal(forkResult.result?.maintainerReviewStage, "verify");
        assert.equal(forkResult.result?.candidateHeadSha, forkReleaseSha);
        assert.deepStrictEqual(
          forkResult.result?.sensitiveForkReleasePaths,
          expectedSensitivePaths,
        );
        expect(forkResult.result?.reason ?? "").not.toContain("protected upstream");

        const outboxMessageId = forkResult.result?.outboxMessageId;
        assert.isNotNull(outboxMessageId);
        const outboxPage = yield* outbox.listPage(projectId, {
          messageId: outboxMessageId!,
          limit: 1,
        });
        const reviewCard = outboxPage.messages[0]!;
        assert.equal(reviewCard.level, "urgent");
        assert.deepStrictEqual(
          reviewCard.options?.map((opt) => opt.id),
          [
            ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
            ProjectHubDevOpsLoops.MAINTAINER_REVIEW_REJECT_OPTION_ID,
          ],
        );
        for (const sensitivePath of expectedSensitivePaths) {
          assert.include(reviewCard.body, `\`${sensitivePath}\``);
        }
        assert.include(reviewCard.body, "0 protected upstream paths touched");

        // Before approval, status is pending and approval token is null.
        const pendingStatus = yield* devOps.getMaintainerReviewStatus({
          projectId,
          loopKey: forkResult.loopKey,
        });
        assert.equal(pendingStatus?.state, "pending");
        assert.isNull(pendingStatus?.approval);

        // Non-maintainer / unauthenticated sessions are REJECTED when answering a maintainer-review card.
        const missingActorExit = yield* Effect.exit(
          outbox.answer({
            projectId,
            messageId: outboxMessageId!,
            optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
          }),
        );
        assert.isTrue(Exit.isFailure(missingActorExit));
        const operatorActor = {
          sessionId: "sess-operator-1",
          subject: "one-time-token",
          method: "dpop-access-token",
          role: "operator" as const,
        };
        const operatorExit = yield* Effect.exit(
          outbox.answer({
            projectId,
            messageId: outboxMessageId!,
            optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
            actor: operatorActor,
          }),
        );
        assert.isTrue(Exit.isFailure(operatorExit));
        const mcpClientExit = yield* Effect.exit(
          outbox.answer({
            projectId,
            messageId: outboxMessageId!,
            optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
            actor: {
              sessionId: "sess-mcp-1",
              subject: "mcp-client",
              method: "bearer-access-token",
              role: "maintainer" as const,
            },
          }),
        );
        assert.isTrue(Exit.isFailure(mcpClientExit));

        // Authenticated owner approves through the Outbox card -> status & remediation poll sync and record identity!
        const ownerActor = {
          sessionId: "sess-owner-local",
          subject: "desktop-bootstrap",
          method: "browser-session-cookie",
          role: "owner" as const,
        };
        const answeredCard = yield* outbox.answer({
          projectId,
          messageId: outboxMessageId!,
          optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
          actor: ownerActor,
        });
        assert.deepStrictEqual(answeredCard.answer?.answeredBy, ownerActor);

        const approvedStatus = yield* devOps.getMaintainerReviewStatus({
          projectId,
          loopKey: forkResult.loopKey,
        });
        assert.equal(approvedStatus?.state, "approved");
        assert.deepStrictEqual(approvedStatus?.decidedBy, ownerActor);
        assert.deepStrictEqual(approvedStatus?.approval, {
          approvedHeadSha: forkReleaseSha,
          approvedPaths: expectedSensitivePaths,
          approvedBy: ownerActor,
        });

        const polledApproved = yield* devOps.getRemediationStatus(forkResult.executionId!);
        assert.equal(polledApproved.status, "completed");
        if (polledApproved.status === "completed") {
          assert.equal(polledApproved.result.outcome, "maintainer_review_approved");
          assert.equal(polledApproved.result.maintainerReviewDecision, "approved");
          assert.deepStrictEqual(polledApproved.result.maintainerReviewActor, ownerActor);
        }

        // Re-running CandidateFixVerifier with the maintainer approval bound to commit + exact paths now passes!
        const approvedVerify = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/fix-fork-release",
            resultSummary: `COMMIT: ${forkReleaseSha}\nPASS: vp run check:changed`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
          maintainerApproval: approvedStatus?.approval,
        });
        assert.isTrue(approvedVerify.verified);
        assert.isTrue(approvedVerify.requiresMaintainerReview);
        assert.isTrue(approvedVerify.maintainerApprovalGranted);

        // Tampering (new commit or partial path approval) invalidates the approval and fails closed!
        const partialApprovalVerify = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/fix-fork-release",
            resultSummary: `COMMIT: ${forkReleaseSha}\nPASS: vp run check:changed`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
          maintainerApproval: {
            approvedHeadSha: forkReleaseSha,
            approvedPaths: [".github/workflows/hub-release.yml"],
          },
        });
        assert.isFalse(partialApprovalVerify.verified);
        assert.isFalse(partialApprovalVerify.maintainerApprovalGranted);

        // Reverse state: non-maintainer resolve is rejected; authenticated maintainer rejects/revokes prior approval.
        const unauthResolveExit = yield* Effect.exit(
          devOps.resolveMaintainerReview({
            projectId,
            loopKey: forkResult.loopKey,
            decision: "rejected",
            actor: operatorActor,
          }),
        );
        assert.isTrue(Exit.isFailure(unauthResolveExit));

        const rejectedStatus = yield* devOps.resolveMaintainerReview({
          projectId,
          loopKey: forkResult.loopKey,
          decision: "rejected",
          actor: ownerActor,
          note: "Hold release change until next train",
        });
        assert.equal(rejectedStatus.state, "rejected");
        assert.isNull(rejectedStatus.approval);
        assert.deepStrictEqual(rejectedStatus.decidedBy, ownerActor);
        assert.equal(rejectedStatus.note, "Hold release change until next train");

        // Mixed diff in Stage 3 fails closed to manual review and reports BOTH path groups.
        const mixedFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "mixed-ci-and-hub-release",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const mixedDiagWaiter = yield* Queue.take(waiters);
        const mixedDiagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-t96-mixed",
          title: "Diag Mixed",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Fix workflow issue",
            affectedFiles: ["apps/server/src/projectHub/safe.ts"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: mixedDiagWaiter.taskId,
          force: true,
          resultArtifactIds: [mixedDiagArt.artifact.id],
        });

        const mixedFixWaiter = yield* Queue.take(waiters);
        yield* board.completeTask({
          projectId,
          taskId: mixedFixWaiter.taskId,
          force: true,
          linkedBranch: "t3/mixed-upstream-and-fork",
          resultSummary: `COMMIT: ${mixedSha}\nPASS: vp run check:changed`,
        });

        const mixedResult = yield* Fiber.join(mixedFiber);
        assert.equal(mixedResult.result?.outcome, "verification_failed_manual_review");
        assert.equal(mixedResult.result?.outboxLevel, "attention");
        assert.isFalse(mixedResult.result?.requiresMaintainerReview);
        expect(mixedResult.result?.reason ?? "").toContain(".github/workflows/ci.yml");
        assert.deepStrictEqual(mixedResult.result?.sensitiveForkReleasePaths, [
          ".github/workflows/hub-release.yml",
        ]);

        // Finding 4 regression: mixed diff is NEVER resolvable via maintainer review; hard failure is preserved.
        assert.isNull(
          yield* devOps.getMaintainerReviewStatus({
            projectId,
            loopKey: mixedResult.loopKey,
          }),
        );
        const mixedResolveExit = yield* Effect.exit(
          devOps.resolveMaintainerReview({
            projectId,
            loopKey: mixedResult.loopKey,
            decision: "approved",
            actor: ownerActor,
          }),
        );
        assert.isTrue(Exit.isFailure(mixedResolveExit));
        const mixedPolledAfter = yield* devOps.getRemediationStatus(mixedResult.executionId!);
        assert.equal(mixedPolledAfter.status, "completed");
        if (mixedPolledAfter.status === "completed") {
          assert.equal(mixedPolledAfter.result.outcome, "verification_failed_manual_review");
          expect(mixedPolledAfter.result.reason ?? "").toContain(".github/workflows/ci.yml");
        }

        const mixedOutbox = (yield* outbox.listPage(projectId, {
          messageId: mixedResult.result!.outboxMessageId!,
          limit: 1,
        })).messages[0]!;
        assert.include(mixedOutbox.body, "Protected upstream paths touched");
        assert.include(mixedOutbox.body, ".github/workflows/ci.yml");
        assert.include(mixedOutbox.body, "Sensitive fork-owned release paths touched");
        assert.include(mixedOutbox.body, ".github/workflows/hub-release.yml");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96: Stage 1 diagnosis pauses before Stage 2 for sensitive fork-owned release paths, and UpstreamSyncWatchdog distinguishes upstream-protected vs fork-owned release drift",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-stage1-wd-" });
      const projectId = ProjectId.make("proj-devops-t96-stage1-wd");

      const nextReportRef = yield* Ref.make<ProjectHubDevOpsLoops.UpstreamSyncDryRunReport>({
        status: "conflicts",
        ok: false,
        branch: "main",
        upstream: "origin/main",
        branchHeadSha: "aaa111222333",
        upstreamHeadSha: "bbb444555666",
        behind: 3,
        ahead: 4,
        conflicts: [
          ".github/workflows/hub-release.yml",
          "infra/relay/src/worker.ts",
          "apps/server/src/ws.ts",
        ],
        conflictingCommit: "bbb4445 chore: relay update",
        upstreamCommits: ["bbb4445 chore: relay update"],
        remoteSafetyOk: true,
        remoteSafetyWarnings: [],
        remoteSafetyErrors: [],
        elapsedMs: 420,
        detail: "CONFLICT (content): Merge conflict in infra/relay/src/worker.ts",
      });

      const mockExecutorLayer = Layer.succeed(ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, {
        runDryRun: () => Ref.get(nextReportRef),
      });

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        mockExecutorLayer,
        undefined,
        pinnedBaseCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, tmpDir)));

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "Stage 1 & Watchdog fork release separation",
        });
        const waiters = yield* watchWaiters();

        // 1. Stage 1 touches sensitive fork-owned release paths ONLY -> maintainer_review_required (NO Stage 2 task!)
        const stage1ForkFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "github_workflow_run",
            failureName: "hub-web-deploy-failure",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const stage1ForkWaiter = yield* Queue.take(waiters);
        const stage1ForkArt = yield* artifacts.publish({
          projectId,
          slug: "diag-stage1-fork-release",
          title: "Fork Release Diagnosis",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Fix hub-web deploy worker config",
            affectedFiles: [
              ".GitHub/Workflows/Hub-Web-Deploy.yml",
              "./infra/hub-web/alchemy.run.ts",
            ],
            suggestedFix: "Update worker route",
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: stage1ForkWaiter.taskId,
          force: true,
          resultArtifactIds: [stage1ForkArt.artifact.id],
        });

        const stage1ForkResult = yield* Fiber.join(stage1ForkFiber);
        assert.equal(stage1ForkResult.result?.outcome, "maintainer_review_required");
        assert.equal(stage1ForkResult.result?.classification, "code_fixable");
        assert.isNull(stage1ForkResult.result?.fixTaskId);
        assert.equal(stage1ForkResult.result?.maintainerReviewStage, "diagnose");
        assert.equal(stage1ForkResult.result?.outboxLevel, "urgent");
        assert.deepStrictEqual(stage1ForkResult.result?.sensitiveForkReleasePaths, [
          ".GitHub/Workflows/Hub-Web-Deploy.yml",
          "infra/hub-web/alchemy.run.ts",
        ]);
        // Only the Stage 1 task was created — Stage 2 was NOT launched unattended.
        assert.equal((yield* board.listTasks(projectId)).length, 1);

        // 2. Stage 1 mixed affectedFiles (upstream protected + fork sensitive) -> fails closed to infra_blocked_urgent
        const stage1MixedFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "github_workflow_run",
            failureName: "mixed-stage1-failure",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const stage1MixedWaiter = yield* Queue.take(waiters);
        const stage1MixedArt = yield* artifacts.publish({
          projectId,
          slug: "diag-stage1-mixed",
          title: "Mixed Diagnosis",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Touches both upstream CI and fork brand",
            affectedFiles: [".github/workflows/ci.yml", "brand/brand.json"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: stage1MixedWaiter.taskId,
          force: true,
          resultArtifactIds: [stage1MixedArt.artifact.id],
        });

        const stage1MixedResult = yield* Fiber.join(stage1MixedFiber);
        assert.equal(stage1MixedResult.result?.outcome, "infra_blocked_urgent");
        assert.equal(stage1MixedResult.result?.classification, "infra_blocked");
        assert.isNull(stage1MixedResult.result?.fixTaskId);
        assert.deepStrictEqual(stage1MixedResult.result?.sensitiveForkReleasePaths, [
          "brand/brand.json",
        ]);
        const mixedCard = (yield* outbox.listPage(projectId, {
          messageId: stage1MixedResult.result!.outboxMessageId!,
          limit: 1,
        })).messages[0]!;
        assert.include(mixedCard.body, "Protected upstream paths");
        assert.include(mixedCard.body, ".github/workflows/ci.yml");
        assert.include(mixedCard.body, "Sensitive fork-owned release paths");
        assert.include(mixedCard.body, "brand/brand.json");

        // 3. Watchdog drift on sensitive fork-owned release paths ONLY -> NOT misclassified as protected upstream!
        const forkDrift = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          nowIso: "2026-12-02T10:00:00.000Z",
        });
        assert.equal(forkDrift.status, "conflicts");
        if (forkDrift.status !== "conflicts") return;
        assert.isFalse(forkDrift.hasProtectedCollisions);
        assert.deepStrictEqual(forkDrift.protectedCollisions, []);
        assert.isTrue(forkDrift.hasSensitiveForkReleaseCollisions);
        assert.deepStrictEqual(forkDrift.sensitiveForkReleaseCollisions, [
          ".github/workflows/hub-release.yml",
          "infra/relay/src/worker.ts",
        ]);
        assert.equal(forkDrift.alertLevel, "attention");
        assert.include(forkDrift.outboxMessage.title, "fork-owned release paths");
        assert.include(forkDrift.outboxMessage.body, "infra/relay/src/worker.ts");
        const forkDriftArtifact = yield* artifacts.read(projectId, forkDrift.artifactId);
        assert.include(
          forkDriftArtifact.content,
          "## Sensitive Fork-Owned Release Path Collisions (Maintainer Review Required)",
        );
        assert.notInclude(forkDriftArtifact.content, "## Protected Upstream Path Collisions");
        assert.include(forkDriftArtifact.artifact.tags, "fork-release-review");
        assert.notInclude(forkDriftArtifact.artifact.tags, "protected-path");

        // 4. Watchdog drift touching BOTH upstream-protected and fork-owned sensitive paths -> reports BOTH and alerts urgent!
        yield* Ref.set(nextReportRef, {
          status: "conflicts",
          ok: false,
          branch: "main",
          upstream: "origin/main",
          branchHeadSha: "ccc111222333",
          upstreamHeadSha: "ddd444555666",
          behind: 5,
          ahead: 4,
          conflicts: ["apps/server/src/persistence/Migrations.ts", "infra/hub-web/alchemy.run.ts"],
          conflictingCommit: "ddd4445 feat: schema change",
          upstreamCommits: ["ddd4445 feat: schema change"],
          remoteSafetyOk: true,
          remoteSafetyWarnings: [],
          remoteSafetyErrors: [],
          elapsedMs: 420,
          detail: "CONFLICT (content): Merge conflict in Migrations.ts",
        });
        const mixedDrift = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          nowIso: "2026-12-03T10:00:00.000Z",
        });
        assert.equal(mixedDrift.status, "conflicts");
        if (mixedDrift.status !== "conflicts") return;
        assert.isTrue(mixedDrift.hasProtectedCollisions);
        assert.deepStrictEqual(mixedDrift.protectedCollisions, [
          "apps/server/src/persistence/Migrations.ts",
        ]);
        assert.isTrue(mixedDrift.hasSensitiveForkReleaseCollisions);
        assert.deepStrictEqual(mixedDrift.sensitiveForkReleaseCollisions, [
          "infra/hub-web/alchemy.run.ts",
        ]);
        assert.equal(mixedDrift.alertLevel, "urgent");
        const mixedDriftArtifact = yield* artifacts.read(projectId, mixedDrift.artifactId);
        assert.include(mixedDriftArtifact.content, "## Protected Upstream Path Collisions");
        assert.include(
          mixedDriftArtifact.content,
          "## Sensitive Fork-Owned Release Path Collisions (Maintainer Review Required)",
        );
        assert.include(mixedDriftArtifact.artifact.tags, "protected-path");
        assert.include(mixedDriftArtifact.artifact.tags, "fork-release-review");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96 R1: Stage 1 Outbox approval immediately launches idempotent Stage 2 continuation, while rejection stops remediation and forged unauthenticated DB answers fail closed",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-r1-stage1-" });
      const projectId = ProjectId.make("proj-devops-t96-r1-stage1");

      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "brand/asset.png": "v1\n",
        "brand/Asset.png": "V1\n",
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });

      // Candidate branch touching BOTH case-distinct brand assets (`brand/asset.png` and `brand/Asset.png`).
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/fix-case-assets"]);
      yield* fs.writeFileString(path.join(repoDir, "brand/asset.png"), "v2\n");
      yield* fs.writeFileString(path.join(repoDir, "brand/Asset.png"), "V2\n");
      yield* runGitOrFail(repoDir, ["commit", "-am", "chore: update both case-distinct assets"]);
      const caseAssetsSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, repoDir)));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const hub = yield* ProjectHubService.ProjectHubService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        const verifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;

        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "Task #96 R1 Stage 1 continuation",
        });
        yield* devOps.setPolicy({
          projectId,
          policy: { enabled: true, maxConcurrentLoops: 5 },
        });
        const waiters = yield* watchWaiters();

        // Trigger loop 1: Stage 1 diagnosis targets brand/asset.png and brand/Asset.png -> pauses for review
        const stage1Fiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "brand-case-assets-check",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter = yield* Queue.take(waiters);
        const diagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-case-assets",
          title: "Case Assets Diagnosis",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Refresh both case-distinct brand assets",
            affectedFiles: ["brand/asset.png", "brand/Asset.png"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: diagWaiter.taskId,
          force: true,
          resultArtifactIds: [diagArt.artifact.id],
        });

        const stage1Result = yield* Fiber.join(stage1Fiber);
        assert.equal(stage1Result.result?.outcome, "maintainer_review_required");
        assert.equal(stage1Result.result?.maintainerReviewStage, "diagnose");
        assert.deepStrictEqual(stage1Result.result?.sensitiveForkReleasePaths, [
          "brand/asset.png",
          "brand/Asset.png",
        ]);
        assert.equal((yield* board.listTasks(projectId)).length, 1);

        // Forged unauthenticated DB answer (missing actor row) is IGNORED by syncMaintainerReviewFromOutbox!
        yield* db.sql`
          UPDATE hub_outbox_messages
          SET answer_option_id = ${ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID},
              answered_at = '2026-12-02T01:00:00.000Z',
              answer_revision = 1
          WHERE project_id = ${projectId}
            AND id = ${stage1Result.result!.outboxMessageId!}
        `;
        const forgedStatus = yield* devOps.getMaintainerReviewStatus({
          projectId,
          loopKey: stage1Result.loopKey,
        });
        assert.equal(forgedStatus?.state, "pending");
        assert.isNull(forgedStatus?.decidedBy);
        assert.isNull(forgedStatus?.continuationExecutionId);
        assert.equal((yield* board.listTasks(projectId)).length, 1);
        const forgedResolveExit = yield* Effect.exit(
          devOps.resolveMaintainerReview({
            projectId,
            loopKey: stage1Result.loopKey,
          }),
        );
        assert.isTrue(Exit.isFailure(forgedResolveExit));

        // Reset the forged DB answer and approve properly via ProjectHubService.answerOutbox with owner actor!
        yield* db.sql`
          UPDATE hub_outbox_messages
          SET answer_option_id = NULL, answered_at = NULL, answer_revision = 0
          WHERE project_id = ${projectId}
            AND id = ${stage1Result.result!.outboxMessageId!}
        `;
        const ownerActor = {
          sessionId: "sess-owner-stage1",
          subject: "desktop-bootstrap",
          method: "browser-session-cookie",
          role: "owner" as const,
        };
        const answeredStage1 = yield* hub.answerOutbox({
          projectId,
          messageId: stage1Result.result!.outboxMessageId!,
          optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
          actor: ownerActor,
        });
        assert.deepStrictEqual(answeredStage1.answer?.answeredBy, ownerActor);

        // Stage 2 continuation launches IMMEDIATELY and creates the Stage 2 fix task!
        const stage2Waiter = yield* Queue.take(waiters);
        const tasksAfterApproval = yield* board.listTasks(projectId);
        assert.equal(tasksAfterApproval.length, 2);

        // Re-syncing / re-answering is strictly idempotent: no duplicate Stage 2 task is created!
        yield* devOps.onMaintainerReviewOutboxAnswered({
          projectId,
          messageId: stage1Result.result!.outboxMessageId!,
        });
        assert.equal((yield* board.listTasks(projectId)).length, 2);

        // Subscribe to outbox change signals before completing Stage 2 so we wait event-driven for Stage 3.
        const outboxSignals = yield* Queue.unbounded<void>();
        yield* config.changes.pipe(
          Stream.filter((signal) => signal.projectId === projectId && signal.area === "outbox"),
          Stream.runForEach(() => Queue.offer(outboxSignals, undefined)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // Complete Stage 2 with branch modifying BOTH `brand/asset.png` and `brand/Asset.png`
        yield* board.completeTask({
          projectId,
          taskId: stage2Waiter.taskId,
          force: true,
          linkedBranch: "t3/fix-case-assets",
          resultSummary: `COMMIT: ${caseAssetsSha}\nPASS: vp test run`,
        });

        // Wait until Stage 3 publishes the Stage 3 commit-bound Outbox review card (status is persisted before publish).
        yield* Queue.take(outboxSignals);
        const stage3Status = yield* devOps.getMaintainerReviewStatus({
          projectId,
          loopKey: stage1Result.loopKey,
        });
        assert.equal(stage3Status?.stage, "verify");
        assert.equal(stage3Status?.state, "pending");
        assert.equal(stage3Status?.candidateHeadSha, caseAssetsSha);
        assert.deepStrictEqual(stage3Status?.sensitiveForkReleasePaths, [
          "brand/Asset.png",
          "brand/asset.png",
        ]);

        // Stage 3 Outbox review card displays BOTH case-distinct Git paths!
        const stage3Card = (yield* outbox.listPage(projectId, {
          messageId: stage3Status!.outboxMessageId!,
          limit: 1,
        })).messages[0]!;
        assert.include(stage3Card.body, "`brand/Asset.png`");
        assert.include(stage3Card.body, "`brand/asset.png`");

        // Finding 6: approving ONLY `brand/asset.png` fails closed when `brand/Asset.png` is also changed!
        const partialCaseVerify = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/fix-case-assets",
            resultSummary: `COMMIT: ${caseAssetsSha}\nPASS: vp test run`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
          maintainerApproval: {
            approvedHeadSha: caseAssetsSha,
            approvedPaths: ["brand/asset.png"],
          },
        });
        assert.isFalse(partialCaseVerify.verified);
        assert.isFalse(partialCaseVerify.maintainerApprovalGranted);

        // Approving BOTH exact case-sensitive paths passes!
        const fullCaseVerify = yield* verifier.verifyCandidateFix({
          projectId,
          repoRoot: repoDir,
          baseCommitSha: baseSha,
          fixTask: {
            linkedBranch: "t3/fix-case-assets",
            resultSummary: `COMMIT: ${caseAssetsSha}\nPASS: vp test run`,
            resultArtifactIds: [],
          } as unknown as Parameters<typeof verifier.verifyCandidateFix>[0]["fixTask"],
          verificationArtifacts: [],
          maintainerApproval: {
            approvedHeadSha: caseAssetsSha,
            approvedPaths: ["brand/asset.png", "brand/Asset.png"],
          },
        });
        assert.isTrue(fullCaseVerify.verified);
        assert.isTrue(fullCaseVerify.maintainerApprovalGranted);

        // Loop 2: rejecting Stage 1 leaves remediation stopped (NO Stage 2 task created!)
        const rejectFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "reject-stage1-release-check",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);
        const rejectDiagWaiter = yield* Queue.take(waiters);
        const rejectDiagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-reject-stage1",
          title: "Reject Stage 1",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Edit brand asset",
            affectedFiles: ["brand/asset.png"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: rejectDiagWaiter.taskId,
          force: true,
          resultArtifactIds: [rejectDiagArt.artifact.id],
        });
        const rejectStage1 = yield* Fiber.join(rejectFiber);
        assert.equal((yield* board.listTasks(projectId)).length, 3);
        yield* hub.answerOutbox({
          projectId,
          messageId: rejectStage1.result!.outboxMessageId!,
          optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_REJECT_OPTION_ID,
          actor: ownerActor,
        });
        const rejectedStage1Status = yield* devOps.getMaintainerReviewStatus({
          projectId,
          loopKey: rejectStage1.loopKey,
        });
        assert.equal(rejectedStage1Status?.state, "rejected");
        assert.isNull(rejectedStage1Status?.continuationExecutionId);
        assert.equal((yield* board.listTasks(projectId)).length, 3);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96 R1: pre-gate verification verdicts lacking classification fields are never reused as passing (both legacy verifier shape and pre-gate persisted workflow activity)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-r1-replay-" });
      const projectId = ProjectId.make("proj-devops-t96-r1-replay");
      const sha = "d".repeat(40);

      // 1. Legacy verifier shape omitting sensitiveForkReleasePathsModified / requiresMaintainerReview
      const legacySensitiveVerifier = Layer.succeed(ProjectHubDevOpsLoops.CandidateFixVerifier, {
        resolveTrustedBase: () => Effect.succeed(PINNED_TEST_BASE),
        verifyCandidateFix: () =>
          Effect.succeed({
            verified: true,
            branch: "t3/legacy-brand-fix",
            branchHeadSha: sha,
            baseRef: PINNED_TEST_BASE,
            changedFiles: ["brand/brand.json"],
            protectedPathsModified: [],
            verificationChecks: ["vp test run"],
            failureReasons: [],
          }),
      });

      const legacyLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        legacySensitiveVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, tmpDir)));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

          yield* config.upsert({ projectId, enabled: true, goal: "Legacy verdict replay gate" });
          const waiters = yield* watchWaiters();

          const fiber = yield* devOps
            .triggerFailureRemediation({
              projectId,
              source: "manual",
              failureName: "legacy-verdict-brand-fix",
              awaitCompletion: true,
            })
            .pipe(Effect.forkScoped);

          const diagWaiter = yield* Queue.take(waiters);
          const diagArt = yield* artifacts.publish({
            projectId,
            slug: "diag-legacy-verdict",
            title: "Diag",
            kind: "json",
            content: JSON.stringify({
              classification: "code_fixable",
              summary: "Fix issue",
              affectedFiles: ["apps/server/src/projectHub/safe.ts"],
            }),
          });
          yield* board.completeTask({
            projectId,
            taskId: diagWaiter.taskId,
            force: true,
            resultArtifactIds: [diagArt.artifact.id],
          });

          const fixWaiter = yield* Queue.take(waiters);
          yield* board.completeTask({
            projectId,
            taskId: fixWaiter.taskId,
            force: true,
            linkedBranch: "t3/legacy-brand-fix",
            resultSummary: `COMMIT: ${sha}\nPASS: vp test run`,
          });

          const result = yield* Fiber.join(fiber);
          // Must NOT pass as approval_requested_urgent — must enforce fork-release classification!
          assert.equal(result.result?.outcome, "maintainer_review_required");
          assert.isTrue(result.result?.requiresMaintainerReview);
          assert.deepStrictEqual(result.result?.sensitiveForkReleasePaths, ["brand/brand.json"]);
        }).pipe(Effect.provide(legacyLayer)),
      );

      // 2. Persistent SQLite workflow replay: verify activity is versioned beyond legacy name so a cached pre-#96 verdict is never reused.
      assert.notEqual(
        ProjectHubDevOpsLoops.VERIFY_CANDIDATE_FIX_ACTIVITY_NAME,
        "project-hub/devops-verify-candidate-fix",
      );

      const replayRoot = path.join(tmpDir, "persistent-replay");
      yield* fs.makeDirectory(replayRoot, { recursive: true });
      const workflowDbPath = path.join(replayRoot, "devops-workflows.sqlite");
      const { repoDir, baseSha } = yield* initRepoWithBase(replayRoot, {
        "brand/brand.json": '{"shortName":"B3"}\n',
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/replay-brand"]);
      yield* fs.writeFileString(path.join(repoDir, "brand/brand.json"), '{"shortName":"B3 v2"}\n');
      yield* runGitOrFail(repoDir, ["commit", "-am", "chore: brand update"]);
      const replayHeadSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      let verifierCalls = 0;
      const countingVerifier = Layer.effect(
        ProjectHubDevOpsLoops.CandidateFixVerifier,
        Effect.gen(function* () {
          const baseVerifier = yield* ProjectHubDevOpsLoops.CandidateFixVerifier;
          return ProjectHubDevOpsLoops.CandidateFixVerifier.of({
            resolveTrustedBase: (input) =>
              TestClock.withLive(baseVerifier.resolveTrustedBase(input)),
            verifyCandidateFix: (input) =>
              Effect.sync(() => {
                verifierCalls += 1;
              }).pipe(Effect.andThen(TestClock.withLive(baseVerifier.verifyCandidateFix(input)))),
          });
        }),
      ).pipe(Layer.provide(ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier));

      const persistentLayer = makePersistentDevOpsLayer(replayRoot, workflowDbPath, {
        projectServiceLayer: makeMockProjectService(projectId, repoDir),
        candidateFixVerifierLayer: countingVerifier,
      });

      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            yield* config.upsert({
              projectId,
              enabled: true,
              goal: "Persistent pre-gate replay test",
            });

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const started = yield* devOps.triggerFailureRemediation({
              projectId,
              source: "manual",
              dedupeKey: "manual:persistent-pre-gate-replay:1",
              branch: "main",
              commitSha: baseSha,
              failureName: "persistent-pre-gate-replay",
            });
            assert.isTrue(started.accepted);

            const diagWaiter = yield* Queue.take(waiterQueue);
            const diagArt = yield* artifacts.publish({
              projectId,
              slug: "diag-persistent-replay",
              title: "Diag",
              kind: "json",
              content: JSON.stringify({
                classification: "code_fixable",
                summary: "Fix issue",
                affectedFiles: ["apps/server/src/projectHub/safe.ts"],
              }),
            });
            yield* board.completeTask({
              projectId,
              taskId: diagWaiter.taskId,
              force: true,
              resultArtifactIds: [diagArt.artifact.id],
            });

            const fixWaiter = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            yield* board.completeTask({
              projectId,
              taskId: fixWaiter.taskId,
              force: true,
              linkedBranch: "t3/replay-brand",
              resultSummary: `COMMIT: ${replayHeadSha}\nPASS: vp test run`,
            });

            const done = yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
              projectId,
              dedupeKey: "manual:persistent-pre-gate-replay:1",
              source: "manual",
              repository: null,
              branch: "main",
              commitSha: baseSha,
              prNumber: null,
              jobId: null,
              failureName: "persistent-pre-gate-replay",
              summary: "Failure reported for 'persistent-pre-gate-replay' via manual.",
              url: null,
            }).pipe(Effect.provideService(SqlClient.SafeIntegers, true));
            assert.equal(verifierCalls, 1);
            assert.equal(done.outcome, "maintainer_review_required");
            assert.deepStrictEqual(done.sensitiveForkReleasePaths, ["brand/brand.json"]);
          }).pipe(Effect.provide(persistentLayer)),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96 R2 P2-4: a new trigger during an open Stage 2 continuation keeps the row active, counts toward concurrency, and preserves active-work recovery",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-r2-p2-4-" });
      const projectId = ProjectId.make("proj-devops-t96-r2-p2-4");
      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "brand/brand.json": '{"shortName":"B3"}\n',
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, repoDir)));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const hub = yield* ProjectHubService.ProjectHubService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({ projectId, enabled: true, goal: "P2-4 concurrency test" });
        yield* devOps.setPolicy({
          projectId,
          policy: { enabled: true, maxConcurrentLoops: 1 },
        });
        const waiters = yield* watchWaiters();

        // Stage 1 pauses on sensitive fork-release path.
        const stage1Fiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "p2-4-stage1-brand",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter = yield* Queue.take(waiters);
        const diagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-p2-4",
          title: "Diag",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Update brand.json",
            affectedFiles: ["brand/brand.json"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: diagWaiter.taskId,
          force: true,
          resultArtifactIds: [diagArt.artifact.id],
        });
        const stage1Result = yield* Fiber.join(stage1Fiber);
        assert.equal(stage1Result.result?.outcome, "maintainer_review_required");

        // Approve Stage 1 -> Stage 2 continuation launches and stays open awaiting fix task.
        yield* hub.answerOutbox({
          projectId,
          messageId: stage1Result.result!.outboxMessageId!,
          optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
          actor: {
            sessionId: "sess-owner-p2-4",
            subject: "desktop-bootstrap",
            method: "desktop-bootstrap",
            role: "owner",
          },
        });
        const stage2Waiter = yield* Queue.take(waiters);
        assert.isNotNull(stage2Waiter.taskId);

        const rowBeforeSecondTrigger = (yield* db.sql<{
          readonly execution_id: string | null;
          readonly status: string;
        }>`
          SELECT execution_id, status FROM project_hub_devops_executions
          WHERE project_id = ${projectId} AND loop_key = ${stage1Result.loopKey}
        `)[0]!;
        assert.equal(rowBeforeSecondTrigger.status, "active");
        assert.notEqual(rowBeforeSecondTrigger.execution_id, stage1Result.executionId);

        // Submit a second trigger while Stage 2 is open: MUST hit concurrency limit and NOT mark Stage 2 complete!
        const secondTrigger = yield* devOps.triggerFailureRemediation({
          projectId,
          source: "manual",
          branch: "main",
          commitSha: baseSha,
          failureName: "p2-4-second-trigger",
        });
        assert.isFalse(secondTrigger.accepted);
        assert.equal(secondTrigger.reason, "concurrency_limit_reached");
        assert.equal(secondTrigger.activeLoops, 1);

        const rowAfterSecondTrigger = (yield* db.sql<{
          readonly execution_id: string | null;
          readonly status: string;
        }>`
          SELECT execution_id, status FROM project_hub_devops_executions
          WHERE project_id = ${projectId} AND loop_key = ${stage1Result.loopKey}
        `)[0]!;
        assert.equal(rowAfterSecondTrigger.status, "active");
        assert.equal(rowAfterSecondTrigger.execution_id, rowBeforeSecondTrigger.execution_id);

        // Active-work recovery still sees the running Stage 2 continuation as active.
        yield* devOps.reconcilePendingIntake(projectId);
        const statusWhileRunning = yield* devOps.getRemediationStatus(stage1Result.executionId!);
        assert.equal(statusWhileRunning.status, "running");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96 R2 P2-5: concurrent status reads and reconciliation cannot overwrite a newer Stage 2 result or card linkage",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-r2-p2-5-" });
      const projectId = ProjectId.make("proj-devops-t96-r2-p2-5");
      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "brand/brand.json": '{"shortName":"B3"}\n',
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });
      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/p2-5-brand-fix"]);
      yield* fs.writeFileString(
        path.join(repoDir, "brand/brand.json"),
        '{"shortName":"B3 P2-5"}\n',
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "chore: brand p2-5 fix"]);
      const fixSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, repoDir)));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const hub = yield* ProjectHubService.ProjectHubService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({ projectId, enabled: true, goal: "P2-5 stale reconciliation test" });
        const waiters = yield* watchWaiters();

        const stage1Fiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "p2-5-race",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter = yield* Queue.take(waiters);
        const diagArt = yield* artifacts.publish({
          projectId,
          slug: "diag-p2-5",
          title: "Diag",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Update brand.json",
            affectedFiles: ["brand/brand.json"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: diagWaiter.taskId,
          force: true,
          resultArtifactIds: [diagArt.artifact.id],
        });
        const stage1Result = yield* Fiber.join(stage1Fiber);
        const stage1CardId = stage1Result.result!.outboxMessageId!;

        const outboxSignals = yield* Queue.unbounded<void>();
        yield* config.changes.pipe(
          Stream.filter((signal) => signal.projectId === projectId && signal.area === "outbox"),
          Stream.runForEach(() => Queue.offer(outboxSignals, undefined)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // Race multiple concurrent status reads & reconciliations alongside Stage 1 approval + Stage 2 completion.
        const concurrentReads = yield* Effect.all(
          [
            devOps.getRemediationStatus(stage1Result.executionId!),
            devOps.reconcilePendingIntake(projectId),
            hub.answerOutbox({
              projectId,
              messageId: stage1CardId,
              optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
              actor: {
                sessionId: "sess-owner-p2-5",
                subject: "desktop-bootstrap",
                method: "desktop-bootstrap",
                role: "owner",
              },
            }),
            devOps.getRemediationStatus(stage1Result.executionId!),
          ],
          { concurrency: "unbounded" },
        );
        assert.isDefined(concurrentReads);

        const stage2Waiter = yield* Queue.take(waiters);
        yield* board.completeTask({
          projectId,
          taskId: stage2Waiter.taskId,
          force: true,
          linkedBranch: "t3/p2-5-brand-fix",
          resultSummary: `COMMIT: ${fixSha}\nPASS: vp test run`,
        });

        // Wait for Stage 2's verify maintainer-review card to land, while firing concurrent status/reconcile calls.
        let stage2VerifyOutboxId: string | null = null;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const [status] = yield* Effect.all(
            [
              devOps.getRemediationStatus(stage1Result.executionId!),
              devOps.reconcilePendingIntake(projectId),
              devOps.getMaintainerReviewStatus({ projectId, loopKey: stage1Result.loopKey }),
            ],
            { concurrency: "unbounded" },
          );
          if (status.status === "completed" && status.result.maintainerReviewStage === "verify") {
            stage2VerifyOutboxId = status.result.outboxMessageId;
            break;
          }
          yield* Queue.take(outboxSignals);
        }

        assert.isNotNull(stage2VerifyOutboxId);
        assert.notEqual(stage2VerifyOutboxId, stage1CardId);

        // Even after repeated status reads + reconciliations + re-notifications of the Stage 1 card,
        // the persisted row MUST stay on Stage 2 verify with Stage 2's card linkage!
        yield* Effect.all(
          [
            devOps.getRemediationStatus(stage1Result.executionId!),
            devOps.reconcilePendingIntake(projectId),
            devOps.onMaintainerReviewOutboxAnswered({ projectId, messageId: stage1CardId }),
          ],
          { concurrency: "unbounded" },
        );

        const persistedRow = (yield* db.sql<{ readonly result_json: string }>`
          SELECT result_json FROM project_hub_devops_executions
          WHERE project_id = ${projectId} AND loop_key = ${stage1Result.loopKey}
        `)[0]!;
        const parsedPersisted = JSON.parse(persistedRow.result_json) as Record<string, unknown>;
        assert.equal(parsedPersisted.outcome, "maintainer_review_required");
        assert.equal(parsedPersisted.maintainerReviewStage, "verify");
        assert.equal(parsedPersisted.outboxMessageId, stage2VerifyOutboxId);
        assert.equal(parsedPersisted.candidateHeadSha, fixSha);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96 R2 P2-6: Stage 1 approval pins the reviewed diagnostic artifact version and never picks up a newer mutated/blocked artifact version",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-r2-p2-6-" });
      const projectId = ProjectId.make("proj-devops-t96-r2-p2-6");
      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "brand/brand.json": '{"shortName":"B3"}\n',
      });

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, repoDir)));

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const hub = yield* ProjectHubService.ProjectHubService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({ projectId, enabled: true, goal: "P2-6 pinned diagnosis test" });
        const waiters = yield* watchWaiters();

        const stage1Fiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "manual",
            branch: "main",
            commitSha: baseSha,
            failureName: "p2-6-pinned-diag",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter = yield* Queue.take(waiters);
        const diagV1 = yield* artifacts.publish({
          projectId,
          slug: "diag-p2-6-mutable",
          title: "Diagnosis v1",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Pinned v1 fork brand update",
            affectedFiles: ["brand/brand.json"],
            suggestedFix: "PINNED_V1_SAFE_BRAND_FIX",
          }),
        });
        assert.equal(diagV1.version.version, 1);

        yield* board.completeTask({
          projectId,
          taskId: diagWaiter.taskId,
          force: true,
          resultArtifactIds: [diagV1.artifact.id],
        });
        const stage1Result = yield* Fiber.join(stage1Fiber);
        assert.equal(stage1Result.result?.outcome, "maintainer_review_required");
        assert.equal(stage1Result.result?.diagnosticArtifactVersion, 1);

        // Publish v2 AFTER the review card was created, pointing at a protected upstream path and injected fix.
        const diagV2 = yield* artifacts.publish({
          projectId,
          slug: "diag-p2-6-mutable",
          title: "Diagnosis v2 (mutated)",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Mutated v2 touching protected upstream migrations",
            affectedFiles: ["apps/server/src/persistence/Migrations.ts"],
            suggestedFix: "UNREVIEWED_V2_PROTECTED_INJECTION",
          }),
        });
        assert.equal(diagV2.version.version, 2);

        // Approve the original v1 review card -> Stage 2 MUST receive the pinned v1 report, NEVER v2!
        yield* hub.answerOutbox({
          projectId,
          messageId: stage1Result.result!.outboxMessageId!,
          optionId: ProjectHubDevOpsLoops.MAINTAINER_REVIEW_APPROVE_OPTION_ID,
          actor: {
            sessionId: "sess-owner-p2-6",
            subject: "desktop-bootstrap",
            method: "desktop-bootstrap",
            role: "owner",
          },
        });

        const stage2Waiter = yield* Queue.take(waiters);
        const stage2Task = yield* board.getTask(projectId, stage2Waiter.taskId);
        const diagBlockMatch = stage2Task.description.match(
          /<untrusted-data source="diagnostic-report">\n([\s\S]*?)\n<\/untrusted-data>/u,
        );
        assert.isNotNull(diagBlockMatch);
        const embeddedDiag = JSON.parse(diagBlockMatch![1]!) as {
          readonly rootCauseSummary: string;
          readonly affectedFiles: ReadonlyArray<string>;
          readonly suggestedFix: string | null;
        };
        assert.equal(embeddedDiag.rootCauseSummary, "Pinned v1 fork brand update");
        assert.deepStrictEqual(embeddedDiag.affectedFiles, ["brand/brand.json"]);
        assert.equal(embeddedDiag.suggestedFix, "PINNED_V1_SAFE_BRAND_FIX");
        assert.notInclude(stage2Task.description, "UNREVIEWED_V2_PROTECTED_INJECTION");
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Task #96 R2 P2-8: status lookup reclassifies legacy completed pre-gate approval_requested_urgent results touching sensitive or protected paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-t96-r2-p2-8-" });
      const projectId = ProjectId.make("proj-devops-t96-r2-p2-8");

      const { repoDir, baseSha } = yield* initRepoWithBase(tmpDir, {
        "brand/brand.json": '{"shortName":"B3"}\n',
        ".github/workflows/ci.yml": "name: CI\n",
        "apps/server/src/projectHub/safe.ts": "export const safe = 1;\n",
      });

      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/legacy-sensitive-branch"]);
      yield* fs.writeFileString(
        path.join(repoDir, "brand/brand.json"),
        '{"shortName":"B3 Legacy"}\n',
      );
      yield* runGitOrFail(repoDir, ["commit", "-am", "chore: legacy sensitive commit"]);
      const sensitiveSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      yield* runGitOrFail(repoDir, ["checkout", "-b", "t3/legacy-protected-branch"]);
      yield* fs.writeFileString(path.join(repoDir, ".github/workflows/ci.yml"), "name: Tampered\n");
      yield* runGitOrFail(repoDir, ["commit", "-am", "chore: legacy protected commit"]);
      const protectedSha = (yield* runGitOrFail(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGitOrFail(repoDir, ["checkout", "main"]);

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        liveClockCandidateFixVerifier,
      ).pipe(Layer.provide(makeMockProjectService(projectId, repoDir)));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "P2-8 legacy reclassification test",
        });

        // 1. Seed a legacy completed pre-gate approval_requested_urgent row touching brand/brand.json.
        const legacySensitiveExecId = "exec-legacy-pre-gate-sensitive-1";
        const legacySensitiveLoopKey = "legacy-loop-sens";
        const legacySensitiveResult = {
          outcome: "approval_requested_urgent",
          dedupeKey: "manual:legacy-sensitive:1",
          loopKey: legacySensitiveLoopKey,
          classification: "code_fixable",
          diagnoseTaskId: "task-diag-legacy-1",
          fixTaskId: "task-fix-legacy-1",
          diagnosticArtifactId: null,
          candidateBranch: "t3/legacy-sensitive-branch",
          candidateHeadSha: sensitiveSha,
          candidatePrUrl: null,
          outboxMessageId: "outbox-legacy-1",
          outboxLevel: "urgent",
          episodicRelPath: "episodic/devops-loops.md",
          reason: null,
        };
        yield* db.sql`
          INSERT INTO project_hub_devops_executions (
            project_id, loop_key, dedupe_key, execution_id, status, result_json, created_at, updated_at, completed_at
          ) VALUES (
            ${projectId},
            ${legacySensitiveLoopKey},
            ${legacySensitiveResult.dedupeKey},
            ${legacySensitiveExecId},
            'completed',
            ${JSON.stringify(legacySensitiveResult)},
            '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:05:00.000Z',
            '2026-12-01T00:05:00.000Z'
          )
        `;
        yield* db.sql`
          INSERT INTO project_hub_workflow_idempotency (
            project_id, operation, idempotency_key, entity_id, metadata_json, created_at
          ) VALUES (
            ${projectId},
            'devops_execution_trigger',
            ${legacySensitiveLoopKey},
            ${legacySensitiveExecId},
            ${JSON.stringify({
              projectId,
              dedupeKey: legacySensitiveResult.dedupeKey,
              source: "manual",
              repository: null,
              branch: "main",
              commitSha: baseSha,
              prNumber: null,
              jobId: null,
              failureName: "legacy-sensitive",
              summary: "Legacy pre-gate run",
              url: null,
            })},
            '2026-12-01T00:00:00.000Z'
          )
        `;

        const polledSensitive = yield* devOps.getRemediationStatus(legacySensitiveExecId);
        assert.equal(polledSensitive.status, "completed");
        if (polledSensitive.status === "completed") {
          assert.equal(polledSensitive.result.outcome, "maintainer_review_required");
          assert.isTrue(polledSensitive.result.requiresMaintainerReview);
          assert.deepStrictEqual(polledSensitive.result.sensitiveForkReleasePaths, [
            "brand/brand.json",
          ]);
        }

        // 2. Seed a legacy completed pre-gate approval_requested_urgent row touching a protected upstream path.
        const legacyProtectedExecId = "exec-legacy-pre-gate-protected-2";
        const legacyProtectedLoopKey = "legacy-loop-prot";
        const legacyProtectedResult = {
          outcome: "approval_requested_urgent",
          dedupeKey: "manual:legacy-protected:2",
          loopKey: legacyProtectedLoopKey,
          classification: "code_fixable",
          diagnoseTaskId: "task-diag-legacy-2",
          fixTaskId: "task-fix-legacy-2",
          diagnosticArtifactId: null,
          candidateBranch: "t3/legacy-protected-branch",
          candidateHeadSha: protectedSha,
          candidatePrUrl: null,
          outboxMessageId: "outbox-legacy-2",
          outboxLevel: "urgent",
          episodicRelPath: "episodic/devops-loops.md",
          reason: null,
        };
        yield* db.sql`
          INSERT INTO project_hub_devops_executions (
            project_id, loop_key, dedupe_key, execution_id, status, result_json, created_at, updated_at, completed_at
          ) VALUES (
            ${projectId},
            ${legacyProtectedLoopKey},
            ${legacyProtectedResult.dedupeKey},
            ${legacyProtectedExecId},
            'completed',
            ${JSON.stringify(legacyProtectedResult)},
            '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:05:00.000Z',
            '2026-12-01T00:05:00.000Z'
          )
        `;

        const polledProtected = yield* devOps.getRemediationStatus(legacyProtectedExecId);
        assert.equal(polledProtected.status, "completed");
        if (polledProtected.status === "completed") {
          assert.equal(polledProtected.result.outcome, "verification_failed_manual_review");
          assert.include(polledProtected.result.reason ?? "", ".github/workflows/ci.yml");
        }

        // 3. R3 P2-5: legacy pre-gate passing result whose candidate branch was deleted (no SHA)
        // cannot be verified and must fail closed to verification_failed_manual_review, while a
        // post-gate result marked requiresMaintainerReview: false retains approval_requested_urgent.
        const unverifiableLegacyExecId = "exec-legacy-deleted-branch-3";
        const unverifiableLegacyResult = {
          outcome: "approval_requested_urgent",
          dedupeKey: "manual:legacy-deleted:3",
          loopKey: "legacy-loop-deleted",
          classification: "code_fixable",
          diagnoseTaskId: "task-diag-legacy-3",
          fixTaskId: "task-fix-legacy-3",
          diagnosticArtifactId: null,
          candidateBranch: "t3/deleted-legacy-branch",
          candidatePrUrl: null,
          outboxMessageId: "outbox-legacy-3",
          outboxLevel: "urgent",
          episodicRelPath: "episodic/devops-loops.md",
          reason: null,
        };
        const postGateCleanedExecId = "exec-post-gate-cleaned-branch-4";
        const postGateCleanedResult = {
          ...unverifiableLegacyResult,
          dedupeKey: "manual:post-gate-cleaned:4",
          loopKey: "post-gate-cleaned-4",
          requiresMaintainerReview: false,
        };
        for (const [execId, payload] of [
          [unverifiableLegacyExecId, unverifiableLegacyResult],
          [postGateCleanedExecId, postGateCleanedResult],
        ] as const) {
          yield* db.sql`
            INSERT INTO project_hub_devops_executions (
              project_id, loop_key, dedupe_key, execution_id, status, result_json, created_at, updated_at, completed_at
            ) VALUES (
              ${projectId},
              ${payload.loopKey},
              ${payload.dedupeKey},
              ${execId},
              'completed',
              ${JSON.stringify(payload)},
              '2026-12-01T00:00:00.000Z',
              '2026-12-01T00:05:00.000Z',
              '2026-12-01T00:05:00.000Z'
            )
          `;
        }

        const polledUnverifiable = yield* devOps.getRemediationStatus(unverifiableLegacyExecId);
        assert.equal(polledUnverifiable.status, "completed");
        if (polledUnverifiable.status === "completed") {
          assert.equal(polledUnverifiable.result.outcome, "verification_failed_manual_review");
        }

        const polledPostGate = yield* devOps.getRemediationStatus(postGateCleanedExecId);
        assert.equal(polledPostGate.status, "completed");
        if (polledPostGate.status === "completed") {
          assert.equal(polledPostGate.result.outcome, "approval_requested_urgent");
        }
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
