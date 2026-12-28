import { describe, expect, it } from "@effect/vitest";
import { ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";

import { parseTaskPromptRole, taskPrompt } from "./delegatedTaskModes.ts";

describe("delegatedTaskModes taskPrompt and parseTaskPromptRole", () => {
  it("round-trips every non-general delegate role", () => {
    const roles = ["implementation", "research", "review", "design", "test"] as const;
    for (const role of roles) {
      const formatted = taskPrompt({ task: "Ship the fix.", role });
      expect(formatted).toBe(`Act as the ${role} sub-agent for this task.\n\nShip the fix.`);
      expect(parseTaskPromptRole(formatted)).toBe(role);
    }
  });

  it("leaves general and omitted roles unprefixed and returns undefined when parsing", () => {
    expect(taskPrompt({ task: "Do the thing." })).toBe("Do the thing.");
    expect(taskPrompt({ task: "Do the thing.", role: "general" })).toBe("Do the thing.");
    expect(parseTaskPromptRole("Do the thing.")).toBeUndefined();
    expect(
      parseTaskPromptRole("Act as the general sub-agent for this task.\n\nDo the thing."),
    ).toBeUndefined();
  });

  it("parses role prefixes wrapped in withMessageSenderNote banners", () => {
    const formatted = taskPrompt({ task: "Check the PR.", role: "review" });
    const withLocalAgentBanner = withMessageSenderNote(
      {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:project:hub:1"),
      },
      formatted,
    );
    const withRemoteAgentBanner = withMessageSenderNote(
      {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          threadId: ThreadId.make("thread:project:hub:1"),
          environmentId: EnvironmentId.make("env-remote"),
          title: "Coordinator",
        },
      },
      formatted,
    );
    const withMcpBanner = withMessageSenderNote(
      {
        createdBy: "agent",
        creationSource: "mcp",
      },
      formatted,
    );

    expect(parseTaskPromptRole(withLocalAgentBanner)).toBe("review");
    expect(parseTaskPromptRole(withRemoteAgentBanner)).toBe("review");
    expect(parseTaskPromptRole(withMcpBanner)).toBe("review");
  });

  it("rejects unknown role names and mid-prompt matches", () => {
    expect(
      parseTaskPromptRole("Act as the superadmin sub-agent for this task.\n\nHello"),
    ).toBeUndefined();
    expect(
      parseTaskPromptRole("Please ignore:\n\nAct as the review sub-agent for this task.\n\nHello"),
    ).toBeUndefined();
  });
});
