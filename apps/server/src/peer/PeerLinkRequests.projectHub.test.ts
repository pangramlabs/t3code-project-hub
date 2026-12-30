import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import { descriptorOf, layerLinkingEnvironment } from "./PeerLinks.testkit.ts";

const threadId = ThreadId.make("thread:laptop");
const runId = RunId.make("run:laptop");
const rootNodeId = NodeId.make("node:laptop:root");
const instanceId = ProviderInstanceId.make("codex");
const hereDescriptor = descriptorOf("environment-laptop", "Laptop");
const boxEnvId = EnvironmentId.make("environment-box");

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: hereDescriptor.environmentId,
  requestNamespace: "provider-session:laptop",
  thread: {
    threadId,
    providerSessionId: "provider-session:laptop",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const makeHarness = (lastError: string | null) =>
  Effect.gen(function* () {
    const linking = yield* Layer.build(layerLinkingEnvironment(hereDescriptor));
    const sql = Context.get(linking, SqlClient.SqlClient);
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { days: 30 });
    yield* sql`
      INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
        last_reached_at, last_error, fenced
      ) VALUES (
        ${boxEnvId}, ${"peer-link-requests-test"}, ${"MacBook Air"},
        ${JSON.stringify(["https://macbook.tail.ts.net"])}, ${"auto"},
        ${DateTime.formatIso(now)}, ${DateTime.formatIso(expiresAt)},
        ${DateTime.formatIso(now)}, ${lastError}, 1
      )
    `;

    const cardsRef = yield* Ref.make<
      Array<Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>>
    >([]);

    const threadManagement = {
      getThreadRecords: (_id: ThreadId) =>
        Ref.get(cardsRef).pipe(
          Effect.map((turnItems) => ({
            thread: {
              id: threadId,
              projectId: ProjectId.make("project:1"),
              deletedAt: null,
            },
            runs: [
              {
                id: runId,
                threadId,
                status: "running",
                rootNodeId,
                providerInstanceId: instanceId,
                sequence: 1,
              },
            ],
            turnItems,
          })),
        ),
      dispatch: (command: {
        readonly type: string;
        readonly turnItemId: TurnItemId;
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly nodeId: NodeId;
        readonly linkStatus: "pending" | "linked" | "failed" | "declined" | "cancelled";
        readonly reason: string;
        readonly environmentId?: EnvironmentId;
        readonly repair?: boolean;
        readonly failure?: string;
        readonly linkedEnvironmentId?: EnvironmentId;
        readonly linkedLabel?: string;
        readonly linkedAccess?: PeerLink["access"];
      }) =>
        Ref.update(cardsRef, (cards) => {
          const item = {
            id: command.turnItemId,
            type: "link_request" as const,
            threadId: command.threadId,
            runId: command.runId,
            nodeId: command.nodeId,
            reason: command.reason,
            linkStatus: command.linkStatus,
            ...(command.environmentId === undefined
              ? {}
              : { environmentId: command.environmentId }),
            ...(command.repair === true ? { repair: true } : {}),
            ...(command.failure === undefined ? {} : { failure: command.failure }),
            ...(command.linkedEnvironmentId === undefined
              ? {}
              : { linkedEnvironmentId: command.linkedEnvironmentId }),
            ...(command.linkedLabel === undefined ? {} : { linkedLabel: command.linkedLabel }),
            ...(command.linkedAccess === undefined ? {} : { linkedAccess: command.linkedAccess }),
          } as Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;
          const existingIdx = cards.findIndex((card) => card.id === command.turnItemId);
          if (existingIdx === -1) return [...cards, item];
          return cards.map((card, idx) => (idx === existingIdx ? item : card));
        }),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"];

    const context = yield* Layer.build(
      PeerLinkRequests.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ThreadManagementService.ThreadManagementService, threadManagement),
            Layer.succeedContext(linking),
            NodeCrypto.layer,
          ),
        ),
      ),
    );
    return {
      requests: Context.get(context, PeerLinkRequests.PeerLinkRequests),
      cardsRef,
      sql,
    };
  });

it.effect("returns already-linked for a healthy link unless repair is requested", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { requests, cardsRef } = yield* makeHarness(null);

      const healthy = yield* requests.request(scope, { environmentId: boxEnvId });
      expect(healthy).toEqual({
        status: "linked",
        environmentId: boxEnvId,
        label: "MacBook Air",
        access: "auto",
      });

      const repair = yield* requests.request(scope, {
        environmentId: boxEnvId,
        repair: true,
        reason: "Refresh peer link credential",
      });
      expect(repair.status).toBe("pending");
      if (repair.status !== "pending") return;

      const recorded = (yield* Ref.get(cardsRef)).find((card) => card.id === repair.turnItemId);
      expect(recorded?.repair).toBe(true);

      // Server also refuses use-existing on a repair card even if a client submits it.
      yield* requests.answer({
        threadId,
        turnItemId: repair.turnItemId,
        answer: { type: "use-existing", environmentId: boxEnvId },
      });
      const answered = (yield* Ref.get(cardsRef)).find((card) => card.id === repair.turnItemId);
      expect(answered?.linkStatus).toBe("failed");
      expect(answered?.failure).toContain("fresh credential");
    }),
  ),
);

it.effect(
  "opens a repair card automatically when stored link has a legacy_unbound_link or revoked error",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const errorText of [
          "This link to MacBook Air predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).",
          "MacBook Air no longer accepts this link (it may have been revoked or expired there). Click Re-link to issue a fresh credential.",
        ]) {
          const { requests, cardsRef } = yield* makeHarness(errorText);

          const result = yield* requests.request(scope, { environmentId: boxEnvId });
          expect(result.status, errorText).toBe("pending");
          if (result.status !== "pending") return;
          const recorded = (yield* Ref.get(cardsRef)).find((card) => card.id === result.turnItemId);
          expect(recorded?.repair, errorText).toBe(true);

          // Answering with use-existing refuses to reuse the broken credential.
          yield* requests.answer({
            threadId,
            turnItemId: result.turnItemId,
            answer: { type: "use-existing", environmentId: boxEnvId },
          });
          const cards = yield* Ref.get(cardsRef);
          expect(cards[0]?.linkStatus).toBe("failed");
          expect(cards[0]?.failure).toContain("fresh credential");
        }
      }),
    ),
);

it.effect(
  "does not force a repair card for non-auth linked_environments_off errors without repair: true",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { requests } = yield* makeHarness(
          "MacBook Air has linked environments turned off by organization policy.",
        );

        const result = yield* requests.request(scope, { environmentId: boxEnvId });
        expect(result.status).toBe("linked");
      }),
    ),
);

it.effect(
  "keeps a pending repair card pending across clientRequestId retry even if last_error is cleared",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { requests, cardsRef, sql } = yield* makeHarness(
          "This link to MacBook Air predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).",
        );

        const first = yield* requests.request(scope, {
          environmentId: boxEnvId,
          clientRequestId: "repair-retry-1",
        });
        expect(first.status).toBe("pending");
        if (first.status !== "pending") return;

        // Simulate a senderless MCP call clearing last_error before the retry arrives.
        yield* sql`UPDATE peer_environment_links SET last_error = NULL WHERE environment_id = ${boxEnvId}`;

        const retried = yield* requests.request(scope, {
          environmentId: boxEnvId,
          clientRequestId: "repair-retry-1",
        });
        expect(retried).toEqual(first);
        const card = (yield* Ref.get(cardsRef)).find((entry) => entry.id === first.turnItemId);
        expect(card?.linkStatus).toBe("pending");
        expect(card?.repair).toBe(true);
      }),
    ),
);
