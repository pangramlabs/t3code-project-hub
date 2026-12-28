import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { idleThreadProjection } from "./McpToolAccess.testkit.ts";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProjectHubStorageError } from "../projectHub/ProjectHubErrors.ts";
import * as ProjectInboxService from "../projectHub/ProjectInboxService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { ServerConfig } from "../config.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-delivery-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
);

describe("OrchestratorMcpService thread lookup", () => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    sent: Ref.Ref<number>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
  ) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            sendToThread: () => Ref.update(sent, (count) => count + 1).pipe(Effect.as({} as never)),
            ...overrides,
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );

  it.effect(
    "sendToThread enforces abortIfSettled, verifies peerDelivery project binding, and ignores peerDelivery from non-linked callers",
    () =>
      Effect.gen(function* () {
        const projectA = ProjectId.make("project:peer-send-a");
        const projectB = ProjectId.make("project:peer-send-b");
        const target = {
          ...liveThreadShell(ThreadId.make("thread:peer-send-target")),
          projectId: projectA,
        };
        const makeLinkedScope = (
          peerDelivery: NonNullable<McpInvocationScope["client"]>["peerDelivery"],
        ): McpInvocationScope => ({
          ...client,
          client: {
            sessionId: "link-session-1",
            label: "Hub A",
            access: "full-access",
            linked: true,
            peerEnvironmentId: EnvironmentId.make("env-hub-a"),
            peerDelivery,
          },
        });
        const inputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
        const sent = yield* Ref.make(0);

        // 1. Linked peerDelivery with matching project stamps remote peer-delivery messageId & passes abortIfSettled.
        const okSent = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.sendToThread(
            makeLinkedScope({
              expectedProjectId: projectA,
              postId: "post-123",
              abortIfSettled: true,
            }),
            {
              threadId: target.id,
              message: "peer notice",
              mode: "queue",
            },
          );
        }).pipe(
          Effect.provide(
            service([target], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
              sendToThread: (input) => {
                inputs.push(input);
                return Effect.succeed({
                  run: { id: RunId.make("run:peer-ok"), status: "queued" },
                  delivery: "queued",
                  dispatch: { sequence: 1, storedEvents: [] },
                } as never);
              },
            }),
          ),
        );
        assert.isTrue(okSent.messageId.startsWith("project-hub:remote-peer-mention-msg:"));
        assert.equal(inputs[0]?.abortIfSettled, true);
        assert.equal(inputs[0]?.messageId, okSent.messageId);

        // 2. Linked peerDelivery with mismatched expectedProjectId is denied before dispatch.
        const wrongProjectErr = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp
            .sendToThread(
              makeLinkedScope({
                expectedProjectId: projectB,
                postId: "post-wrong",
                abortIfSettled: true,
              }),
              {
                threadId: target.id,
                message: "wrong project notice",
                mode: "queue",
              },
            )
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            service([target], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
              sendToThread: () => Effect.die("must not dispatch to mismatched project"),
            }),
          ),
        );
        assert.equal(wrongProjectErr.code, "capability_denied");

        // 3. Settled target with abortIfSettled: true fails with thread_not_sendable instead of reviving.
        const settledErr = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp
            .sendToThread(
              makeLinkedScope({
                expectedProjectId: projectA,
                postId: "post-settled",
                abortIfSettled: true,
              }),
              {
                threadId: target.id,
                message: "settled peer notice",
                mode: "queue",
              },
            )
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            service([target], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
              sendToThread: () =>
                Effect.fail(
                  new ThreadManagementService.ThreadManagementThreadSettledError({
                    threadId: target.id,
                  }),
                ),
            }),
          ),
        );
        assert.equal(settledErr.code, "thread_not_sendable");

        // 4. Non-linked external client carrying peerDelivery metadata is ignored and gets a standard MCP messageId.
        const nonLinkedSent = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.sendToThread(
            {
              ...client,
              client: {
                sessionId: "external-oauth",
                label: "Outside Client",
                access: "full-access",
                linked: false,
                peerDelivery: {
                  expectedProjectId: projectA,
                  postId: "post-forged",
                  abortIfSettled: true,
                },
              },
            },
            {
              threadId: target.id,
              message: "forged peer notice",
              mode: "queue",
            },
          );
        }).pipe(
          Effect.provide(
            service([target], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
              sendToThread: () =>
                Effect.succeed({
                  run: { id: RunId.make("run:non-linked"), status: "queued" },
                  delivery: "queued",
                  dispatch: { sequence: 1, storedEvents: [] },
                } as never),
            }),
          ),
        );
        assert.isFalse(nonLinkedSent.messageId.startsWith("project-hub:remote-peer-mention-msg:"));
        assert.isTrue(nonLinkedSent.messageId.startsWith("message:mcp:"));

        // 5. Transient storage failure persisting inbound peer-delivery provenance fails BEFORE dispatching any turn,
        //    then succeeds once provenance persistence recovers.
        let failProvenanceWrite = true;
        let provenanceWrites = 0;
        const guardedInputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
        const inboxLayer = Layer.mock(ProjectInboxService.ProjectInboxService)({
          recordInboundRemotePeerDelivery: () => {
            provenanceWrites += 1;
            if (failProvenanceWrite) {
              return Effect.fail(
                new ProjectHubStorageError({
                  operation: "inbox.recordInboundRemotePeerDelivery",
                  cause: new Error("sqlite locked"),
                }),
              );
            }
            return Effect.succeed(true);
          },
          attachInboundRemotePeerDeliveryRun: () => Effect.void,
        });
        const guardedService = layerOrchestratorService.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              inboxLayer,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed(threadId === target.id ? target : null),
                getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
                sendToThread: (input) => {
                  guardedInputs.push(input);
                  return Effect.succeed({
                    run: {
                      id: RunId.make(`run:peer-guarded-${guardedInputs.length}`),
                      status: "queued",
                    },
                    delivery: "queued",
                    dispatch: { sequence: 1, storedEvents: [] },
                  } as never);
                },
              }),
              ServerSettings.layerTest(),
              Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([]),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedNone,
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const failErr = yield* mcp
            .sendToThread(
              makeLinkedScope({
                expectedProjectId: projectA,
                postId: "post-prov-retry",
                abortIfSettled: true,
              }),
              {
                threadId: target.id,
                message: "must not dispatch without provenance",
                mode: "queue",
              },
            )
            .pipe(Effect.flip);
          assert.equal(failErr.code, "orchestration_error");
          assert.equal(provenanceWrites, 1);
          assert.equal(guardedInputs.length, 0);

          failProvenanceWrite = false;
          const recovered = yield* mcp.sendToThread(
            makeLinkedScope({
              expectedProjectId: projectA,
              postId: "post-prov-retry",
              abortIfSettled: true,
            }),
            {
              threadId: target.id,
              message: "succeeds after provenance recovery",
              mode: "queue",
            },
          );
          assert.equal(provenanceWrites, 2);
          assert.equal(guardedInputs.length, 1);
          assert.isTrue(recovered.messageId.startsWith("project-hub:remote-peer-mention-msg:"));
        }).pipe(Effect.provide(guardedService));
      }),
  );
});
