import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectHubConfigService from "../../../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubRemoteThreadService from "../../../projectHub/ProjectHubRemoteThreadService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const LOCAL_ENV = EnvironmentId.make("env-devbox");
const REMOTE_ENV = EnvironmentId.make("env-macbook");
const HUB_PROJECT_ID = ProjectId.make("project-hub-launch");
const REMOTE_PROJECT_ID = ProjectId.make("project-mac-launch");
const CALLER_THREAD_ID = ThreadId.make("thread-caller-coord");
const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

const localDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: LOCAL_ENV,
  label: "Devbox",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: { repositoryIdentity: false },
};

const makeLaunchLayer = (options: {
  readonly suffix: string;
  readonly callerProjectId: ProjectId;
  readonly remoteLaunchedThreadId: ThreadId;
  readonly remoteRunId: RunId | null;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-launch-remote-${options.suffix}-`,
      });
      const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
        name: `launch-remote-${options.suffix}`,
        prefix: `t3-launch-remote-base-${options.suffix}-`,
        environmentDescriptor: localDescriptor,
      });
      const callerThread: OrchestrationV2ThreadShell = {
        ...liveThreadShell(CALLER_THREAD_ID),
        projectId: options.callerProjectId,
        providerInstanceId: INSTANCE_ID,
        modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-6" },
      };

      const threadOverride = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (real) =>
          ThreadManagement.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              threadId === CALLER_THREAD_ID
                ? Effect.succeed(callerThread)
                : real.getThreadShell(threadId),
          }),
        ),
      );

      const peerLinksOverride = Layer.effect(
        PeerLinks.PeerLinks,
        Effect.map(PeerLinks.PeerLinks, (real) =>
          PeerLinks.PeerLinks.of({
            ...real,
            get: (envId) =>
              envId === REMOTE_ENV
                ? Effect.succeedSome({
                    environmentId: REMOTE_ENV,
                    label: "MacBook Air",
                    access: "full-access",
                  } as never)
                : real.get(envId),
          }),
        ),
      );

      // Stub only the remote peer network forwarding boundary; all local services are real.
      const peerForwardingOverride = Layer.effect(
        PeerForwarding.PeerForwarding,
        Effect.map(PeerForwarding.PeerForwarding, (real) =>
          PeerForwarding.PeerForwarding.of({
            ...real,
            call: (scope, tool, envId, input, callOptions) => {
              if (envId === REMOTE_ENV && tool.name === "t3_thread_launch") {
                return Effect.succeed({
                  threadId: options.remoteLaunchedThreadId,
                  projectId: REMOTE_PROJECT_ID,
                  modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-6" },
                  runId: options.remoteRunId,
                  status: options.remoteRunId === null ? null : "running",
                } as never);
              }
              if (envId === REMOTE_ENV && tool.name === "t3_thread_group") {
                return Effect.succeed({} as never);
              }
              return real.call(scope, tool, envId, input, callOptions);
            },
          }),
        ),
      );

      const supportLayer = Layer.mergeAll(
        threadOverride,
        peerLinksOverride,
        peerForwardingOverride,
        ProjectHubLayer.layerTest(rootDir),
        DocumentText.layer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: LOCAL_ENV,
          requestNamespace: "mcp:launch-test",
          thread: {
            threadId: CALLER_THREAD_ID,
            providerSessionId: "provider-session-launch",
            providerInstanceId: INSTANCE_ID,
          },
          client: undefined,
          issuedAt: 0,
          capabilities: new Set(["orchestration" as const]),
        }),
      ).pipe(
        Layer.provideMerge(baseLayer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      return McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(supportLayer),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "t3_thread_launch records remote Hub threads (working when runId present, idle when absent) and ignores delegatedFrom & local launches",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
      const projectService = yield* Project.ProjectService;
      const fs = yield* FileSystem.FileSystem;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-ws-" });

      const localProject = yield* projectService.create({
        commandId: CommandId.make("cmd-create-hub-proj"),
        projectId: HUB_PROJECT_ID,
        title: "Hub Project",
        workspaceRoot: workspaceDir,
        defaultModelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-6" },
      });

      yield* config.upsert({
        projectId: HUB_PROJECT_ID,
        enabled: true,
        goal: "Launch remote thread test",
        coordinatorThreadId: CALLER_THREAD_ID,
      });

      const toolkit = yield* ProjectToolkit;

      // 1. Remote launch with a message -> runId present -> lastStatus: "working".
      const launchedWorking = yield* toolkit
        .handle("t3_thread_launch", {
          environmentId: REMOTE_ENV,
          projectId: REMOTE_PROJECT_ID,
          title: "Remote Chrome session",
          message: "Inspect app",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(launchedWorking.at(-1)?.isFailure).toBe(false);

      const rowsAfterWorking = yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID);
      expect(rowsAfterWorking).toHaveLength(1);
      expect(rowsAfterWorking[0]).toMatchObject({
        projectId: HUB_PROJECT_ID,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: ThreadId.make("thread-remote-working"),
        remoteProjectId: REMOTE_PROJECT_ID,
        remoteEnvironmentLabel: "MacBook Air",
        title: "Remote Chrome session",
        sourceKind: "thread_launch",
        sourceThreadId: CALLER_THREAD_ID,
        lastStatus: "working",
      });

      // 2. Remote launch with delegatedFrom set must NOT overwrite or insert via thread_launch.
      yield* toolkit
        .handle("t3_thread_launch", {
          environmentId: REMOTE_ENV,
          projectId: REMOTE_PROJECT_ID,
          title: "Should be ignored because delegatedFrom is set",
          delegatedFrom: {
            environmentId: LOCAL_ENV,
            threadId: CALLER_THREAD_ID,
            title: "Coordinator",
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const rowsAfterDelegated = yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID);
      expect(rowsAfterDelegated[0]?.title).toBe("Remote Chrome session");

      // 3. Local launch (no environmentId) must NOT add a remote thread entry.
      yield* toolkit
        .handle("t3_thread_launch", {
          projectId: localProject.id,
          title: "Local worker thread",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID)).toHaveLength(1);
    }).pipe(
      Effect.provide(
        makeLaunchLayer({
          suffix: "working",
          callerProjectId: HUB_PROJECT_ID,
          remoteLaunchedThreadId: ThreadId.make("thread-remote-working"),
          remoteRunId: RunId.make("run-remote-working"),
        }),
      ),
    ),
);

it.effect("t3_thread_launch records idle status when remote launch starts no run", () =>
  Effect.gen(function* () {
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

    yield* config.upsert({
      projectId: HUB_PROJECT_ID,
      enabled: true,
      goal: "Idle launch test",
    });

    const toolkit = yield* ProjectToolkit;
    yield* toolkit
      .handle("t3_thread_launch", {
        environmentId: REMOTE_ENV,
        projectId: REMOTE_PROJECT_ID,
        title: "Idle remote thread",
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    const rows = yield* remoteThreads.listRemoteThreads(HUB_PROJECT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      remoteThreadId: ThreadId.make("thread-remote-idle"),
      sourceKind: "thread_launch",
      lastStatus: "idle",
    });
  }).pipe(
    Effect.provide(
      makeLaunchLayer({
        suffix: "idle",
        callerProjectId: HUB_PROJECT_ID,
        remoteLaunchedThreadId: ThreadId.make("thread-remote-idle"),
        remoteRunId: null,
      }),
    ),
  ),
);

it.effect("t3_thread_launch ignores remote launches from non-Hub projects", () =>
  Effect.gen(function* () {
    const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
    const plainProjectId = ProjectId.make("project-plain-no-hub");

    const toolkit = yield* ProjectToolkit;
    yield* toolkit
      .handle("t3_thread_launch", {
        environmentId: REMOTE_ENV,
        projectId: REMOTE_PROJECT_ID,
        title: "Plain remote thread",
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(yield* remoteThreads.listRemoteThreads(plainProjectId)).toEqual([]);
  }).pipe(
    Effect.provide(
      makeLaunchLayer({
        suffix: "non-hub",
        callerProjectId: ProjectId.make("project-plain-no-hub"),
        remoteLaunchedThreadId: ThreadId.make("thread-remote-nonhub"),
        remoteRunId: RunId.make("run-remote-nonhub"),
      }),
    ),
  ),
);
