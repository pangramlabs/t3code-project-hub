import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_DEVOPS_OUTBOX_PRODUCER,
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
} from "@t3tools/contracts/projectHub";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "./RpcAuthorization.ts";

it.effect(
  "maintainer-review Outbox answers require environment:maintain and access:write, not just orchestration:operate",
  () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.projectHubOutboxAnswer
          > => tag !== WS_METHODS.projectHubOutboxAnswer,
        ),
      );
      const projectId = ProjectId.make("project-1");
      const handled: Array<string> = [];
      const handler = group.toLayerHandler(WS_METHODS.projectHubOutboxAnswer, (input) =>
        Effect.sync(() => {
          handled.push(input.messageId);
          return {
            id: input.messageId,
            projectId: input.projectId,
            level: "urgent" as const,
            title: "Review",
            body: "Review body",
            dedupeKey: null,
            sourceRunId: null,
            relatedTaskId: null,
            relatedArtifactId: null,
            status: "read" as const,
            createdAt: "2026-12-02T00:00:00.000Z",
            deliveredAt: "2026-12-02T00:00:00.000Z",
            readAt: "2026-12-02T00:00:00.000Z",
          };
        }),
      );
      const maintainerCardId = `system:${PROJECT_HUB_DEVOPS_OUTBOX_PRODUCER}:${projectId}:devops-loop:abc123:urgent:maintainer-review:verify`;
      const regularCardId = "ordinary-outbox-msg-1";

      // Scoped operator can answer ordinary questions, but is rejected on maintainer-review cards.
      const operator = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      );
      yield* operator[WS_METHODS.projectHubOutboxAnswer]({
        projectId,
        messageId: regularCardId,
        optionId: "yes",
      });
      expect(
        yield* operator[WS_METHODS.projectHubOutboxAnswer]({
          projectId,
          messageId: maintainerCardId,
          optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthEnvironmentMaintainScope });

      // Missing access:write is also rejected.
      const partialMaintainer = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handler,
            RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthEnvironmentMaintainScope]),
          ),
        ),
      );
      expect(
        yield* partialMaintainer[WS_METHODS.projectHubOutboxAnswer]({
          projectId,
          messageId: maintainerCardId,
          optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthAccessWriteScope });

      // Owner/maintainer holding orchestration:operate + environment:maintain + access:write succeeds.
      const maintainer = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handler,
            RpcAuthorization.layer([
              AuthOrchestrationOperateScope,
              AuthEnvironmentMaintainScope,
              AuthAccessWriteScope,
            ]),
          ),
        ),
      );
      yield* maintainer[WS_METHODS.projectHubOutboxAnswer]({
        projectId,
        messageId: maintainerCardId,
        optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
      });
      expect(handled).toEqual([regularCardId, maintainerCardId]);
    }).pipe(Effect.scoped),
);
