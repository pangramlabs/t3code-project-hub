import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubConfigService from "../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubLayer from "../projectHub/ProjectHubLayer.ts";
import * as ProjectHubRemoteThreadService from "../projectHub/ProjectHubRemoteThreadService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

const LOCAL_ENV = EnvironmentId.make("env-devbox");
const REMOTE_ENV = EnvironmentId.make("env-macbook");
const HUB_PROJECT_ID = ProjectId.make("project-hub");
const NON_HUB_PROJECT_ID = ProjectId.make("project-plain");
const REMOTE_PROJECT_ID = ProjectId.make("project-remote");
const PARENT_THREAD_ID = ThreadId.make("thread-coordinator");
const PARENT_RUN_ID = RunId.make("run-parent-1");
const PARENT_ROOT_NODE_ID = NodeId.make("node-root-1");
const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

const localDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: LOCAL_ENV,
  label: "Devbox",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: { repositoryIdentity: false },
};

interface WaitStep {
  readonly status: "running" | "completed" | "failed";
  readonly runId: RunId | null;
  readonly pendingQuestionRequestIds?: ReadonlyArray<RuntimeRequestId>;
  readonly errorMessage?: string | null;
}

const makeHarness = (options: {
  readonly suffix: string;
  readonly parentProjectId: ProjectId;
  readonly remoteThreadId: ThreadId;
  readonly waitSteps: ReadonlyArray<WaitStep>;
  readonly remoteReply?: string;
  readonly onTaskCompleted?: Deferred.Deferred<void>;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-remote-delegation-hub-${options.suffix}-`,
      });
      const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
        name: `remote-delegation-hub-${options.suffix}`,
        prefix: `t3-remote-delegation-base-${options.suffix}-`,
        environmentDescriptor: localDescriptor,
      });
      const subagentsRef = yield* Ref.make<Array<OrchestrationV2Subagent>>([]);
      const waitIndexRef = yield* Ref.make(0);
      let taskCounter = 0;

      const parentShell = {
        id: PARENT_THREAD_ID,
        projectId: options.parentProjectId,
        title: "Coordinator",
        providerInstanceId: INSTANCE_ID,
        modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell;

      const activeParentRun = {
        id: PARENT_RUN_ID,
        threadId: PARENT_THREAD_ID,
        ordinal: 1,
        status: "running",
        providerInstanceId: INSTANCE_ID,
        rootNodeId: PARENT_ROOT_NODE_ID,
      };

      const peerLinksOverride = Layer.effect(
        PeerLinks.PeerLinks,
        Effect.map(PeerLinks.PeerLinks, (real) =>
          PeerLinks.PeerLinks.of({
            ...real,
            get: (envId) =>
              envId === REMOTE_ENV
                ? Effect.succeedSome({
                    environmentId: REMOTE_ENV,
                    label: "MacBook Pro",
                    access: "full-access",
                  } as never)
                : real.get(envId),
          }),
        ),
      );

      const peerForwardingOverride = Layer.effect(
        PeerForwarding.PeerForwarding,
        Effect.map(PeerForwarding.PeerForwarding, (real) =>
          PeerForwarding.PeerForwarding.of({
            ...real,
            call: (_scope, _tool, _envId, input) => {
              const requestedProjectId = (input as { readonly projectId?: ProjectId } | undefined)
                ?.projectId;
              return Effect.succeed({
                threadId: options.remoteThreadId,
                projectId: requestedProjectId ?? REMOTE_PROJECT_ID,
                modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-6" },
                runId: RunId.make("run-remote-1"),
                status: "running",
              } as never);
            },
            waitForThread: () =>
              Effect.gen(function* () {
                const idx = yield* Ref.getAndUpdate(waitIndexRef, (n) => n + 1);
                const step = options.waitSteps[Math.min(idx, options.waitSteps.length - 1)]!;
                return {
                  status: step.status,
                  runId: step.runId,
                  timedOut:
                    step.pendingQuestionRequestIds !== undefined
                      ? false
                      : step.status === "running",
                  ...(step.pendingQuestionRequestIds === undefined
                    ? {}
                    : { pendingQuestionRequestIds: step.pendingQuestionRequestIds }),
                  ...(step.errorMessage === undefined ? {} : { errorMessage: step.errorMessage }),
                } as never;
              }),
            readThread: () =>
              Effect.succeed({
                thread: { activeRunId: null },
                recentRuns: options.waitSteps
                  .filter((step) => step.status === "failed" && step.runId !== null)
                  .map((step) => ({
                    runId: step.runId,
                    status: "failed",
                    errorMessage: step.errorMessage ?? null,
                  })),
                items: [
                  {
                    id: "item-1",
                    runId: RunId.make("run-remote-1"),
                    type: options.waitSteps.some((step) => step.status === "failed")
                      ? "error"
                      : "assistant_message",
                    text:
                      options.waitSteps.find((step) => step.status === "failed")?.errorMessage ??
                      options.remoteReply ??
                      "Done on MacBook",
                  },
                ],
              } as never),
            interruptThread: () => Effect.succeed({} as never),
          }),
        ),
      );

      const projectionOverride = Layer.effect(
        ProjectionStore.ProjectionStoreV2,
        Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
          ProjectionStore.ProjectionStoreV2.of({
            ...real,
            getThreadRecords: (_threadId, _records, opts) =>
              Ref.get(subagentsRef).pipe(
                Effect.map(
                  (subagents) =>
                    ({
                      thread: parentShell,
                      runs: [activeParentRun],
                      subagents:
                        opts?.subagentIds === undefined
                          ? subagents
                          : subagents.filter((s) => opts.subagentIds!.includes(s.id)),
                    }) as never,
                ),
              ),
          }),
        ),
      );

      const threadManagementOverride = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (real) =>
          ThreadManagement.ThreadManagementService.of({
            ...real,
            getThreadEventSequence: () => Effect.succeed(1),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: (_threadId, _records, opts) =>
              Ref.get(subagentsRef).pipe(
                Effect.map(
                  (subagents) =>
                    ({
                      thread: parentShell,
                      runs: [activeParentRun],
                      subagents:
                        opts?.subagentIds === undefined
                          ? subagents
                          : subagents.filter((s) => opts.subagentIds!.includes(s.id)),
                    }) as never,
                ),
              ),
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type === "delegated_task.remote.request") {
                  taskCounter += 1;
                  const taskId = NodeId.make(`node-remote-task-${taskCounter}`);
                  const subagent = {
                    id: taskId,
                    runId: PARENT_RUN_ID,
                    title: command.title ?? null,
                    driver: ProviderDriverKind.make("remote"),
                    providerInstanceId: INSTANCE_ID,
                    model: "claude-opus-5-6",
                    status: "running",
                    result: null,
                    remoteChild: command.remoteChild,
                  } as unknown as OrchestrationV2Subagent;
                  yield* Ref.update(subagentsRef, (items) => [...items, subagent]);
                  return {
                    storedEvents: [
                      {
                        event: {
                          type: "subagent.updated",
                          payload: { id: taskId, result: null },
                        },
                      },
                    ],
                  } as never;
                }
                if (command.type === "delegated_task.remote.complete") {
                  yield* Ref.update(subagentsRef, (items) =>
                    items.map((item) =>
                      item.id === command.taskId
                        ? ({
                            ...item,
                            status: command.status,
                            result: command.result ?? "",
                          } as unknown as OrchestrationV2Subagent)
                        : item,
                    ),
                  );
                  if (options.onTaskCompleted !== undefined) {
                    yield* Deferred.succeed(options.onTaskCompleted, undefined);
                  }
                }
                return { storedEvents: [] } as never;
              }),
          }),
        ),
      );

      const supportLayer = Layer.mergeAll(
        peerLinksOverride,
        peerForwardingOverride,
        projectionOverride,
        threadManagementOverride,
        ProjectHubLayer.layerTest(rootDir),
        Layer.succeed(RemoteDelegation.FollowRetrySchedule, Schedule.recurs(0)),
      ).pipe(
        Layer.provideMerge(baseLayer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      return RemoteDelegation.layer.pipe(
        Layer.provideMerge(supportLayer),
        Layer.provide(NodeCrypto.layer),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const callerScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: LOCAL_ENV,
  requestNamespace: "mcp:session-1",
  thread: {
    threadId: PARENT_THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: INSTANCE_ID,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const awaitRemoteStatus = (
  config: ProjectHubConfigService.ProjectHubConfigService["Service"],
  remoteThreads: ProjectHubRemoteThreadService.ProjectHubRemoteThreadService["Service"],
  projectId: ProjectId,
  expected: string,
) =>
  config.changes.pipe(
    Stream.filter((sig) => sig.projectId === projectId && sig.area === "remote_threads"),
    Stream.mapEffect(() => remoteThreads.listRemoteThreads(projectId)),
    Stream.map((rows) => rows[0]),
    Stream.filter((row) => row?.lastStatus === expected),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );

it.live(
  "RemoteDelegation tracks working -> waiting -> working -> completed lifecycle and reopens on followUp",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
        const delegation = yield* RemoteDelegation.RemoteDelegation;

        const remoteThreadId = ThreadId.make("thread-mac-lifecycle-1");
        yield* config.upsert({
          projectId: HUB_PROJECT_ID,
          enabled: true,
          goal: "Delegation lifecycle",
          coordinatorThreadId: PARENT_THREAD_ID,
        });

        const observedStatuses: string[] = [];
        const reachedCompleted = yield* Deferred.make<void>();
        const statusCollector = yield* config.changes.pipe(
          Stream.filter((sig) => sig.projectId === HUB_PROJECT_ID && sig.area === "remote_threads"),
          Stream.runForEach(() =>
            remoteThreads.listRemoteThreads(HUB_PROJECT_ID).pipe(
              Effect.flatMap((rows) => {
                const status = rows[0]?.lastStatus;
                if (status !== undefined) {
                  observedStatuses.push(status);
                  if (status === "completed") {
                    return Deferred.succeed(reachedCompleted, undefined).pipe(Effect.asVoid);
                  }
                }
                return Effect.void;
              }),
            ),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        yield* delegation.delegate(callerScope, {
          task: "Run iOS build",
          title: "iOS build worker",
          target: {
            environmentId: REMOTE_ENV,
            projectId: REMOTE_PROJECT_ID,
          },
        });

        yield* Deferred.await(reachedCompleted);
        const completed = (yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID))[0];
        expect(completed).toMatchObject({
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId,
          remoteProjectId: REMOTE_PROJECT_ID,
          remoteEnvironmentLabel: "MacBook Pro",
          title: "iOS build worker",
          sourceKind: "delegate_task",
          sourceThreadId: PARENT_THREAD_ID,
          lastStatus: "completed",
          lastError: null,
        });
        expect(observedStatuses).toContain("working");
        expect(observedStatuses).toContain("waiting");
        expect(observedStatuses).toContain("completed");

        // Follow-up transitions the settled thread back to working and bumps updatedAt.
        const previousUpdatedAt = completed!.updatedAt;
        yield* remoteThreads.settleRemoteThread({
          projectId: HUB_PROJECT_ID,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId,
          settled: true,
        });
        yield* delegation.followUp(callerScope, REMOTE_ENV, { message: "Check logs too" }, {
          threadId: remoteThreadId,
          messageId: "msg-followup-1" as never,
          runId: RunId.make("run-remote-2"),
          delivery: "started",
        } as never);

        const afterFollowUp = (yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID))[0]!;
        expect(afterFollowUp.settledAt).toBeNull();
        expect(afterFollowUp.updatedAt >= previousUpdatedAt).toBe(true);
        expect(["working", "completed"]).toContain(afterFollowUp.lastStatus);

        yield* Fiber.interrupt(statusCollector);
      }),
    ).pipe(
      Effect.provide(
        makeHarness({
          suffix: "lifecycle",
          parentProjectId: HUB_PROJECT_ID,
          remoteThreadId: ThreadId.make("thread-mac-lifecycle-1"),
          waitSteps: [
            {
              status: "running",
              runId: RunId.make("run-remote-1"),
              pendingQuestionRequestIds: [RuntimeRequestId.make("req-q1")],
            },
            {
              status: "running",
              runId: RunId.make("run-remote-1"),
              pendingQuestionRequestIds: [],
            },
            {
              status: "completed",
              runId: RunId.make("run-remote-1"),
            },
          ],
        }),
      ),
    ),
);

it.live(
  "RemoteDelegation records failed status + error without post-completion syncQuestions clobbering it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
        const delegation = yield* RemoteDelegation.RemoteDelegation;

        yield* config.upsert({
          projectId: HUB_PROJECT_ID,
          enabled: true,
          goal: "Failure retention",
          coordinatorThreadId: PARENT_THREAD_ID,
        });

        const failedWaiter = yield* awaitRemoteStatus(
          config,
          remoteThreads,
          HUB_PROJECT_ID,
          "failed",
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        yield* delegation.delegate(callerScope, {
          task: "Run failing test",
          title: "Failing worker",
          target: {
            environmentId: REMOTE_ENV,
            projectId: REMOTE_PROJECT_ID,
          },
        });

        const failed = yield* Fiber.await(failedWaiter);
        expect(failed._tag).toBe("Success");
        // Yield to let trailing `andThen(syncQuestions(..., []))` cleanup execute.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const afterCleanup = (yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID))[0];

        expect(afterCleanup?.lastStatus).toBe("failed");
        expect(afterCleanup?.lastError).toContain("Xcode signing failed");
      }),
    ).pipe(
      Effect.provide(
        makeHarness({
          suffix: "failed-retention",
          parentProjectId: HUB_PROJECT_ID,
          remoteThreadId: ThreadId.make("thread-mac-fail-1"),
          waitSteps: [
            {
              status: "running",
              runId: RunId.make("run-remote-1"),
              pendingQuestionRequestIds: [RuntimeRequestId.make("req-q-fail")],
            },
            {
              status: "failed",
              runId: RunId.make("run-remote-1"),
              errorMessage: "Xcode signing failed",
            },
          ],
        }),
      ),
    ),
);

it.live("RemoteDelegation ignores non-Hub projects cleanly", () =>
  Effect.gen(function* () {
    const completedDeferred = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
        const delegation = yield* RemoteDelegation.RemoteDelegation;

        yield* delegation.delegate(callerScope, {
          task: "Plain project task",
          title: "Non-hub worker",
          target: {
            environmentId: REMOTE_ENV,
            projectId: REMOTE_PROJECT_ID,
          },
        });
        yield* Deferred.await(completedDeferred);

        expect(yield* remoteThreads.listRemoteThreads(NON_HUB_PROJECT_ID)).toEqual([]);
      }),
    ).pipe(
      Effect.provide(
        makeHarness({
          suffix: "non-hub",
          parentProjectId: NON_HUB_PROJECT_ID,
          remoteThreadId: ThreadId.make("thread-mac-nonhub-1"),
          waitSteps: [{ status: "completed", runId: RunId.make("run-remote-1") }],
          onTaskCompleted: completedDeferred,
        }),
      ),
    );
  }),
);
