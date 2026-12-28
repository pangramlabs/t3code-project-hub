import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const readBare = (
  existing: ReadonlyArray<OrchestrationV2ThreadShell | ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) => {
  const shells = existing.map((shell) =>
    typeof shell === "string" ? liveThreadShell(shell) : shell,
  );
  return readThread(threadId).pipe(
    Effect.flip,
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
      }),
    ),
  );
};

it.effect("points a delegated task command id at its local delegated child thread", () =>
  Effect.gen(function* () {
    const commandId = `command:mcp:${bareId}:delegate-task:0e7d2c41-6b9a-4f3e-8d15-a2c4b6e8f019`;
    const encoded = ThreadId.make(`thread:delegated-task:${encodeURIComponent(commandId)}`);
    const error = yield* readBare([encoded], client, ThreadId.make(commandId));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain(`\`${encoded}\``);
  }),
);

it.effect(
  "tells a caller pasting a remote thread link which environmentId and threadId to pass",
  () =>
    Effect.gen(function* () {
      const remoteEnv = "environment:remote-box";
      const remoteThread = "thread-remote-42";
      const remoteLink = ThreadId.make(`t3-thread://v2/${remoteEnv}/${remoteThread}`);

      const withLinks = yield* readBare([], { ...client, linkedEnvironments: true }, remoteLink);
      expect(withLinks.code).toBe("thread_not_found");
      expect(withLinks.message).toContain("t3_environment_links");
      expect(withLinks.message).toContain(remoteEnv);
      expect(withLinks.message).toContain(remoteThread);

      const linksOff = yield* readBare([], { ...client, linkedEnvironments: false }, remoteLink);
      expect(linksOff.code).toBe("thread_not_found");
      expect(linksOff.message).toContain("another environment");
      expect(linksOff.message).not.toContain("t3_environment_links");

      // Local thread link on a custom hosted app URL still resolves to the local thread id.
      const customHosted = ThreadId.make(
        `https://t3.example.com/threads/${encodeURIComponent(client.environmentId)}/${encodeURIComponent(bareId)}`,
      );
      const localHosted = yield* readBare(
        [bareId],
        {
          ...client,
          client: { ...claudeCode, hostedAppUrl: "https://t3.example.com" },
        },
        customHosted,
      );
      expect(localHosted.code).toBe("thread_not_found");
      expect(localHosted.message).toBe(
        `\`${customHosted}\` is a thread link, not a thread id. Pass \`${bareId}\` instead.`,
      );
    }),
);
